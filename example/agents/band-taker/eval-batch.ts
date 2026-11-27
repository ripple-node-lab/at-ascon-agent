// Batched read waves for the per-block eval pipeline in executor-runner.ts.
//
// A read wave that used to fan out N eth_calls (each paying a gateway
// round-trip through the shared ARB_EVAL_CONCURRENCY limiter) collapses into
// ONE eth_call against a minimal aggregate contract whose runtime code is
// injected via the state override — no deployment, no touched account, and
// every sub-call sees the same block state. CALL mode (not STATICCALL) is
// required: the Uniswap quoter resolves through a swap-and-revert trick that
// needs a writable frame, and fetchPrice-style reads may write transiently.
// Writes still roll back with the outer eth_call, and every read here is
// msg.sender-agnostic, so siblings cannot contaminate each other.
//
// If the aggregate request itself fails (a gateway that does not honor state
// overrides, a transport error), each call falls back to running as its own
// eth_call — the exact pre-batch behavior. estimateGas and simulateContract
// calls never go through here: simulate calls would see each other's writes
// inside one overlay, and estimateGas is a different RPC method.
//
// The bytecode below is solc 0.8.20 / optimizer 200 / evm paris output for:
//
//   contract EvalBatchRead {
//       function run(
//           address[] calldata targets,
//           bytes[] calldata datas
//       ) external returns (bool[] memory oks, bytes[] memory rets) {
//           uint256 n = targets.length;
//           oks = new bool[](n);
//           rets = new bytes[](n);
//           for (uint256 i = 0; i < n; ++i) {
//               (bool ok, bytes memory ret) = targets[i].call(datas[i]);
//               oks[i] = ok;
//               rets[i] = ret;
//           }
//       }
//   }

import {
  decodeErrorResult,
  decodeFunctionResult,
  encodeFunctionData,
  parseAbi,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { attempt, isAbortLikeError, type ReadOutcome } from "./eval-lanes.js";

// Arbitrary burner-looking address the injected code is addressed under — it
// only exists inside the state override, so anything valid works. All
// lowercase: mixed-case strings must pass viem's EIP-55 checksum check.
export const EVAL_BATCH_ADDR =
  "0x0000000000000000000000000000000000eba7c1" as Address;

export const EVAL_BATCH_RUNTIME =
  "0x608060405234801561001057600080fd5b506004361061002b5760003560e01c80634d618e3b14610030575b600080fd5b61004361003e366004610256565b61005a565b6040516100519291906102c2565b60405180910390f35b606080848067ffffffffffffffff8111156100775761007761038b565b6040519080825280602002602001820160405280156100a0578160200160208202803683370190505b5092508067ffffffffffffffff8111156100bc576100bc61038b565b6040519080825280602002602001820160405280156100ef57816020015b60608152602001906001900390816100da5790505b50915060005b818110156101ff57600080898984818110610112576101126103a1565b905060200201602081019061012791906103b7565b6001600160a01b0316888885818110610142576101426103a1565b905060200281019061015491906103e7565b60405161016292919061042e565b6000604051808303816000865af19150503d806000811461019f576040519150601f19603f3d011682016040523d82523d6000602084013e6101a4565b606091505b5091509150818684815181106101bc576101bc6103a1565b602002602001019015159081151581525050808584815181106101e1576101e16103a1565b60200260200101819052505050806101f89061043e565b90506100f5565b505094509492505050565b60008083601f84011261021c57600080fd5b50813567ffffffffffffffff81111561023457600080fd5b6020830191508360208260051b850101111561024f57600080fd5b9250929050565b6000806000806040858703121561026c57600080fd5b843567ffffffffffffffff8082111561028457600080fd5b6102908883890161020a565b909650945060208701359150808211156102a957600080fd5b506102b68782880161020a565b95989497509550505050565b604080825283519082018190526000906020906060840190828701845b828110156102fd5781511515845292840192908401906001016102df565b50505083810382850152845180825282820190600581901b8301840187850160005b8381101561037c57601f19808785030186528251805180865260005b81811015610356578281018b01518782018c01528a0161033b565b5060008682018b015296890196601f01909116909301870192509086019060010161031f565b50909998505050505050505050565b634e487b7160e01b600052604160045260246000fd5b634e487b7160e01b600052603260045260246000fd5b6000602082840312156103c957600080fd5b81356001600160a01b03811681146103e057600080fd5b9392505050565b6000808335601e198436030181126103fe57600080fd5b83018035915067ffffffffffffffff82111561041957600080fd5b60200191503681900382131561024f57600080fd5b8183823760009101908152919050565b60006001820161045e57634e487b7160e01b600052601160045260246000fd5b506001019056fea26469706673582212200770984a6be3ed85eaa21d5191109e1323ea705136184c5d5e420ca5413231e064736f6c63430008140033" as Hex;

const evalBatchAbi = parseAbi([
  "function run(address[] targets, bytes[] datas) returns (bool[] oks, bytes[] rets)",
]);

// The narrow slice of PublicClient.call this module drives — kept structural so
// unit tests can stand in a fake without viem plumbing.
export interface EvalBatchCaller {
  call(args: {
    to: Address;
    data: Hex;
    stateOverride?: { address: Address; code: Hex }[];
  }): Promise<{ data?: Hex | undefined }>;
}

// One batched call plus the decode for its return data. label mirrors the
// viem readContract error text ("The contract function \"X\" reverted") so a
// reverted sub-call's reason lands in error fields like the serial path's.
export interface EvalCallSpec<T> {
  to: Address;
  data: Hex;
  label: string;
  decode: (ret: Hex) => T;
  // Set when the spec itself could not be built (brokenSpec): runSpecs
  // short-circuits to this error without trusting the placeholder call, so a
  // transport failure cannot mask a config bug as an RPC failure.
  buildError?: unknown;
}

// A sub-call whose own frame reverted. String(err) in the event stream shows
// the decoded revert reason, matching the shape callers already log.
function specRevertError(label: string, ret: Hex): Error {
  let reason: string;
  try {
    const decoded = decodeErrorResult({ data: ret });
    const args =
      decoded.args && decoded.args.length > 0
        ? `(${decoded.args.map((a) => String(a)).join(", ")})`
        : "";
    reason = `${decoded.errorName}${args}`;
  } catch {
    reason = ret.length > 2 ? `unrecognized revert data ${ret.slice(0, 66)}` : "no revert reason";
  }
  return new Error(`The contract function "${label}" reverted: ${reason}`);
}

// Run a wave of calls: one eth_call carrying the aggregate contract in a
// state override, else every call as its own eth_call. Outcomes stay in spec
// order either way, so the wave's downstream event order is unchanged.
export async function batchCalls(
  pc: EvalBatchCaller,
  specs: readonly { to: Address; data: Hex; label: string }[],
  batched: boolean,
): Promise<ReadOutcome<Hex>[]> {
  const perCall = (): Promise<ReadOutcome<Hex>[]> =>
    Promise.all(
      specs.map((s) =>
        attempt(pc.call({ to: s.to, data: s.data })).then((o) =>
          o.ok ? { ok: true as const, value: o.value.data ?? "0x" } : o,
        ),
      ),
    );
  if (specs.length === 0) return [];
  if (!batched) return perCall();
  try {
    const res = await pc.call({
      to: EVAL_BATCH_ADDR,
      data: encodeFunctionData({
        abi: evalBatchAbi,
        functionName: "run",
        args: [specs.map((s) => s.to), specs.map((s) => s.data)],
      }),
      stateOverride: [{ address: EVAL_BATCH_ADDR, code: EVAL_BATCH_RUNTIME }],
    });
    const [oks, rets] = decodeFunctionResult({
      abi: evalBatchAbi,
      functionName: "run",
      data: res.data ?? "0x",
    }) as unknown as [readonly boolean[], readonly Hex[]];
    if (oks.length !== specs.length || rets.length !== specs.length) {
      return perCall();
    }
    return specs.map((s, i) =>
      oks[i]
        ? { ok: true as const, value: rets[i] }
        : { ok: false as const, err: specRevertError(s.label, rets[i]) },
    );
  } catch (err) {
    // A timed-out aggregate is already stale on a fast chain. Retrying every
    // leg individually would hand each fallback a fresh timeout budget and
    // multiply the stall; ordinary gateway/override failures still fall back.
    if (isAbortLikeError(err)) {
      return specs.map(() => ({ ok: false as const, err }));
    }
    return perCall();
  }
}

// Batch a wave of specs and decode each result — failures (batch or decode)
// surface per spec in order, identical to awaiting them individually.
export async function runSpecs<T>(
  pc: EvalBatchCaller,
  specs: readonly EvalCallSpec<T>[],
  batched: boolean,
): Promise<ReadOutcome<T>[]> {
  const outs = await batchCalls(pc, specs, batched);
  return outs.map((o, i) => {
    if (specs[i].buildError !== undefined) {
      return { ok: false, err: specs[i].buildError };
    }
    if (!o.ok) return o;
    try {
      return { ok: true, value: specs[i].decode(o.value) };
    } catch (err) {
      return { ok: false, err };
    }
  });
}

// A spec whose construction itself failed (encode threw — e.g. an
// out-of-range venue param). It carries a harmless empty call plus the
// buildError marker, and runSpecs short-circuits to that error — one bad spec
// degrades to its own {ok:false,err} outcome instead of taking the whole wave
// down (the serial try/catch loop's isolation), and a transport failure on
// the placeholder call cannot mask the config bug behind an RPC error.
export function brokenSpec<T>(label: string, err: unknown): EvalCallSpec<T> {
  return {
    to: zeroAddress,
    data: "0x",
    label,
    decode: () => {
      throw err;
    },
    buildError: err,
  };
}

// A readContract-shaped spec: same wire call ({to, data} eth_call), decode by
// the read's own ABI.
export function readSpec<T = unknown>(read: {
  address: Address;
  abi: Abi;
  functionName: string;
  args?: readonly unknown[];
}): EvalCallSpec<T> {
  try {
    const data = encodeFunctionData({
      abi: read.abi,
      functionName: read.functionName,
      args: read.args as never,
    } as never);
    return {
      to: read.address,
      data,
      label: read.functionName,
      decode: (ret) =>
        decodeFunctionResult({
          abi: read.abi,
          functionName: read.functionName,
          data: ret,
        } as never) as T,
    };
  } catch (err) {
    return brokenSpec(read.functionName, err);
  }
}
