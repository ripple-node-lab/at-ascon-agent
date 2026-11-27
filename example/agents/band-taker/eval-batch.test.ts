// Unit tests for eval-batch.ts — the state-override aggregate call that turns
// a read wave into one eth_call: spec encoding, the batched path, the per-call
// fallback, and per-spec error mapping.
// Run: node --import tsx --test example/agents/band-taker/eval-batch.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  decodeFunctionData,
  encodeFunctionResult,
  isAddress,
  isHex,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import {
  batchCalls,
  brokenSpec,
  EVAL_BATCH_ADDR,
  EVAL_BATCH_RUNTIME,
  readSpec,
  runSpecs,
  type EvalBatchCaller,
  type EvalCallSpec,
} from "./eval-batch.js";

const runAbi = parseAbi([
  "function run(address[] targets, bytes[] datas) returns (bool[] oks, bytes[] rets)",
]);
const erc20 = parseAbi([
  "function balanceOf(address) returns (uint256)",
  "function totalSupply() returns (uint256)",
]);

const A = "0x000000000000000000000000000000000000000a" as Address;
const B = "0x000000000000000000000000000000000000000b" as Address;

type CallArgs = {
  to: Address;
  data: Hex;
  stateOverride?: { address: Address; code: Hex }[];
};

// A caller recording every invocation; `handler` resolves each call — either a
// real eth_call answer (per-call path) or the aggregate run() return (batch
// path, distinguished by args.to === EVAL_BATCH_ADDR).
function fakeCaller(
  handler: (args: CallArgs, i: number) => { data?: Hex } | Promise<{ data?: Hex }>,
): { pc: EvalBatchCaller; calls: CallArgs[] } {
  const calls: CallArgs[] = [];
  return {
    calls,
    pc: {
      call: async (args) => {
        calls.push(args);
        return handler(args, calls.length - 1);
      },
    },
  };
}

// Answers a batch run() by decoding its args and replying per sub-call.
function batchReply(
  args: CallArgs,
  fn: (to: Address, data: Hex, i: number) => { ok: boolean; ret: Hex },
): { data: Hex } {
  assert.equal(args.to, EVAL_BATCH_ADDR);
  assert.deepEqual(args.stateOverride, [
    { address: EVAL_BATCH_ADDR, code: EVAL_BATCH_RUNTIME },
  ]);
  const decoded = decodeFunctionData({ abi: runAbi, data: args.data });
  const [targets, datas] = decoded.args as [Address[], Hex[]];
  const oks: boolean[] = [];
  const rets: Hex[] = [];
  targets.forEach((t, i) => {
    const r = fn(t, datas[i], i);
    oks.push(r.ok);
    rets.push(r.ret);
  });
  return {
    data: encodeFunctionResult({
      abi: runAbi,
      functionName: "run",
      result: [oks, rets],
    }),
  };
}

const u256 = (v: bigint): Hex =>
  (`0x${v.toString(16).padStart(64, "0")}`) as Hex;

// Solidity's built-in Error(string) revert payload.
const errorString = (s: string): Hex => {
  const data = Buffer.from(s, "utf8").toString("hex");
  const padded = data.padEnd(Math.ceil(data.length / 64) * 64, "0");
  return `0x08c379a0${"0".repeat(62)}20${s.length.toString(16).padStart(64, "0")}${padded}` as Hex;
};

// -------------------------------------------------------------- constants

test("EVAL_BATCH_ADDR is a viem-valid address (bad strings throw on send)", () => {
  // Regression: an earlier literal was 38 chars — pc.call threw client-side
  // and every wave silently fell back to per-call.
  assert.ok(isAddress(EVAL_BATCH_ADDR));
  assert.ok(isHex(EVAL_BATCH_RUNTIME));
});

// ----------------------------------------------------------------- readSpec

test("readSpec encodes to/data/label like readContract and decodes by abi", () => {
  const spec = readSpec<bigint>({
    address: A,
    abi: erc20,
    functionName: "balanceOf",
    args: [B],
  });
  assert.equal(spec.to, A);
  assert.equal(spec.label, "balanceOf");
  assert.equal(spec.data.slice(0, 10), "0x70a08231"); // balanceOf selector
  assert.equal(spec.decode(u256(12345n)), 12345n);
});

// --------------------------------------------------------------- batchCalls

test("batched=false runs every spec as its own eth_call in order", async () => {
  const { pc, calls } = fakeCaller((args) => ({
    data: args.to === A ? u256(1n) : u256(2n),
  }));
  const specs: EvalCallSpec<Hex>[] = [
    { to: A, data: "0x01", label: "a", decode: (r) => r },
    { to: B, data: "0x02", label: "b", decode: (r) => r },
  ];
  const outs = await batchCalls(pc, specs, false);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].to, A);
  assert.equal(calls[1].to, B);
  assert.deepEqual(
    outs.map((o) => (o.ok ? o.value : null)),
    [u256(1n), u256(2n)],
  );
});

test("batched path sends one state-override call and maps outcomes in order", async () => {
  const seen: Address[] = [];
  const { pc, calls } = fakeCaller((args) =>
    batchReply(args, (to, data, i) => {
      seen.push(to);
      assert.equal(data, `0x0${i + 1}`);
      return { ok: true, ret: u256(BigInt(i + 100)) };
    }),
  );
  const specs: EvalCallSpec<Hex>[] = [
    { to: A, data: "0x01", label: "a", decode: (r) => r },
    { to: B, data: "0x02", label: "b", decode: (r) => r },
  ];
  const outs = await batchCalls(pc, specs, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(
    seen.map((t) => t.toLowerCase()),
    [A, B],
  );
  assert.deepEqual(
    outs.map((o) => (o.ok ? o.value : null)),
    [u256(100n), u256(101n)],
  );
});

test("failed sub-call maps to a reverted outcome with the spec's label", async () => {
  const { pc } = fakeCaller((args) =>
    batchReply(args, (_t, _d, i) =>
      i === 0
        ? { ok: true, ret: u256(7n) }
        : { ok: false, ret: errorString("zero amount") },
    ),
  );
  const specs: EvalCallSpec<Hex>[] = [
    { to: A, data: "0x01", label: "getRate", decode: (r) => r },
    { to: B, data: "0x02", label: "get_dy", decode: (r) => r },
  ];
  const outs = await batchCalls(pc, specs, true);
  assert.ok(outs[0].ok);
  assert.equal(outs[0].ok && outs[0].value, u256(7n));
  assert.ok(!outs[1].ok);
  const msg = String(!outs[1].ok && outs[1].err);
  assert.match(msg, /The contract function "get_dy" reverted/);
  assert.match(msg, /zero amount/);
});

test("unrecognized revert data still surfaces as a labeled revert", async () => {
  const { pc } = fakeCaller((args) =>
    batchReply(args, () => ({ ok: false, ret: "0xdeadbeef" })),
  );
  const outs = await batchCalls(
    pc,
    [{ to: A, data: "0x01", label: "quote" }],
    true,
  );
  assert.ok(!outs[0].ok);
  assert.match(
    String(!outs[0].ok && outs[0].err),
    /The contract function "quote" reverted: unrecognized revert data 0xdeadbeef/,
  );
});

test("aggregate request failure falls back to per-call eth_calls", async () => {
  const { pc, calls } = fakeCaller((args) => {
    if (args.to === EVAL_BATCH_ADDR) throw new Error("gateway 429");
    return { data: u256(args.to === A ? 3n : 4n) };
  });
  const specs: EvalCallSpec<Hex>[] = [
    { to: A, data: "0x01", label: "a", decode: (r) => r },
    { to: B, data: "0x02", label: "b", decode: (r) => r },
  ];
  const outs = await batchCalls(pc, specs, true);
  assert.equal(calls.length, 3); // the failed batch + both fallbacks
  assert.deepEqual(
    outs.map((o) => (o.ok ? o.value : null)),
    [u256(3n), u256(4n)],
  );
});

test("aborted aggregate request does not restart the timeout in per-call fallback", async () => {
  const abort = new Error("This operation was aborted");
  abort.name = "AbortError";
  const { pc, calls } = fakeCaller((args) => {
    if (args.to === EVAL_BATCH_ADDR) throw abort;
    return { data: u256(5n) };
  });
  const specs: EvalCallSpec<Hex>[] = [
    { to: A, data: "0x01", label: "a", decode: (r) => r },
    { to: B, data: "0x02", label: "b", decode: (r) => r },
  ];
  const outs = await batchCalls(pc, specs, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(
    outs.map((o) => !o.ok && o.err === abort),
    [true, true],
  );
});

test("an ordinary gateway error mentioning abort still falls back per-call", async () => {
  const { pc, calls } = fakeCaller((args) => {
    if (args.to === EVAL_BATCH_ADDR) throw new Error("gateway abort conflict");
    return { data: u256(args.to === A ? 6n : 7n) };
  });
  const outs = await batchCalls(
    pc,
    [
      { to: A, data: "0x01", label: "a", decode: (r) => r },
      { to: B, data: "0x02", label: "b", decode: (r) => r },
    ],
    true,
  );
  assert.equal(calls.length, 3);
  assert.deepEqual(
    outs.map((o) => (o.ok ? o.value : null)),
    [u256(6n), u256(7n)],
  );
});

test("malformed aggregate decode falls back to per-call eth_calls", async () => {
  const { pc, calls } = fakeCaller((args) =>
    args.to === EVAL_BATCH_ADDR ? { data: "0x" } : { data: u256(9n) },
  );
  const outs = await batchCalls(
    pc,
    [{ to: A, data: "0x01", label: "a" }],
    true,
  );
  assert.equal(calls.length, 2);
  assert.ok(outs[0].ok);
  assert.equal(outs[0].ok && outs[0].value, u256(9n));
});

test("length-mismatched aggregate result falls back to per-call", async () => {
  const { pc, calls } = fakeCaller((args) => {
    if (args.to === EVAL_BATCH_ADDR) {
      return {
        data: encodeFunctionResult({
          abi: runAbi,
          functionName: "run",
          result: [[true], [u256(5n)]], // 1 entry for 2 specs
        }),
      };
    }
    return { data: u256(6n) };
  });
  const specs: EvalCallSpec<Hex>[] = [
    { to: A, data: "0x01", label: "a", decode: (r) => r },
    { to: B, data: "0x02", label: "b", decode: (r) => r },
  ];
  const outs = await batchCalls(pc, specs, true);
  assert.equal(calls.length, 3);
  assert.deepEqual(
    outs.map((o) => (o.ok ? o.value : null)),
    [u256(6n), u256(6n)],
  );
});

test("empty spec list makes no calls", async () => {
  const { pc, calls } = fakeCaller(() => ({ data: u256(0n) }));
  assert.deepEqual(await batchCalls(pc, [], true), []);
  assert.equal(calls.length, 0);
});

test("per-call transport errors surface as per-spec outcomes", async () => {
  const { pc } = fakeCaller((args) => {
    if (args.to === B) throw new Error("boom");
    return { data: u256(1n) };
  });
  const outs = await batchCalls(
    pc,
    [
      { to: A, data: "0x01", label: "a" },
      { to: B, data: "0x02", label: "b" },
    ],
    false,
  );
  assert.ok(outs[0].ok);
  assert.ok(!outs[1].ok);
  assert.match(String(!outs[1].ok && outs[1].err), /boom/);
});

// ----------------------------------------------------------------- runSpecs

test("runSpecs decodes each ok outcome and isolates decode failures", async () => {
  const { pc } = fakeCaller((args) =>
    batchReply(args, (_t, _d, i) => ({
      ok: true,
      ret: i === 1 ? "0x00" : u256(42n), // second spec decodes garbage
    })),
  );
  const outs = await runSpecs<bigint>(
    pc,
    [
      {
        to: A,
        data: "0x01",
        label: "a",
        decode: () => 42n,
      },
      {
        to: B,
        data: "0x02",
        label: "b",
        decode: () => {
          throw new Error("cannot decode");
        },
      },
      {
        to: A,
        data: "0x03",
        label: "c",
        decode: () => 7n,
      },
    ],
    true,
  );
  assert.deepEqual(
    outs.map((o) => (o.ok ? o.value : "err")),
    [42n, "err", 7n],
  );
});

test("runSpecs passes through failed sub-calls untouched", async () => {
  const { pc } = fakeCaller((args) =>
    batchReply(args, (_t, _d, i) =>
      i === 0 ? { ok: false, ret: "0x" } : { ok: true, ret: u256(1n) },
    ),
  );
  const outs = await runSpecs<bigint>(
    pc,
    [
      { to: A, data: "0x01", label: "a", decode: () => 1n },
      { to: B, data: "0x02", label: "b", decode: () => 2n },
    ],
    true,
  );
  assert.ok(!outs[0].ok);
  assert.ok(outs[1].ok && outs[1].value === 2n);
});

// --------------------------------------------------------- real abi pairing

test("readSpec + runSpecs round-trips a real erc20-shaped wave", async () => {
  const { pc } = fakeCaller((args) =>
    batchReply(args, (to, data) => {
      const sel = data.slice(0, 10);
      if (sel === "0x70a08231") {
        // balanceOf — return the target's last byte as the balance.
        return { ok: true, ret: u256(BigInt(to)) };
      }
      if (sel === "0x18160ddd") return { ok: true, ret: u256(999n) }; // totalSupply
      return { ok: false, ret: "0x" };
    }),
  );
  const outs = await runSpecs<bigint>(
    pc,
    [
      readSpec<bigint>({
        address: A,
        abi: erc20,
        functionName: "balanceOf",
        args: [B],
      }),
      readSpec<bigint>({
        address: B,
        abi: erc20,
        functionName: "totalSupply",
      }),
    ],
    true,
  );
  assert.deepEqual(
    outs.map((o) => (o.ok ? o.value : null)),
    [BigInt(A), 999n],
  );
});

// ------------------------------------------------------------- brokenSpec

test("a spec-build failure degrades to its own outcome, batched path", async () => {
  const { pc } = fakeCaller((args) =>
    batchReply(args, (_t, _d, i) => ({
      ok: true,
      ret: i === 1 ? "0x" : u256(9n),
    })),
  );
  const buildErr = new Error("fee out of range");
  const outs = await runSpecs<bigint>(
    pc,
    [
      readSpec<bigint>({
        address: A,
        abi: erc20,
        functionName: "totalSupply",
      }),
      brokenSpec<bigint>("quoteExactInputSingle", buildErr),
      readSpec<bigint>({
        address: B,
        abi: erc20,
        functionName: "totalSupply",
      }),
    ],
    true,
  );
  assert.deepEqual(outs.map((o) => (o.ok ? o.value : "err")), [9n, "err", 9n]);
  assert.equal(!outs[1].ok && outs[1].err, buildErr);
});

test("a spec-build failure degrades to its own outcome, per-call path", async () => {
  const { pc } = fakeCaller(() => ({ data: u256(5n) }));
  const buildErr = new Error("poolId malformed");
  const outs = await runSpecs<bigint>(
    pc,
    [
      {
        to: A,
        data: "0x01",
        label: "a",
        decode: () => 5n,
      },
      brokenSpec<bigint>("querySwap", buildErr),
    ],
    false,
  );
  assert.deepEqual(outs.map((o) => (o.ok ? o.value : "err")), [5n, "err"]);
  assert.equal(!outs[1].ok && outs[1].err, buildErr);
});

test("readSpec itself contains encode failures the same way", async () => {
  const { pc } = fakeCaller((args) =>
    batchReply(args, () => ({ ok: true, ret: u256(2n) })),
  );
  const outs = await runSpecs<bigint>(
    pc,
    [
      readSpec<bigint>({
        address: A,
        abi: erc20,
        functionName: "balanceOf",
        args: ["not-an-address" as unknown as Address],
      }),
      readSpec<bigint>({
        address: B,
        abi: erc20,
        functionName: "totalSupply",
      }),
    ],
    true,
  );
  assert.ok(!outs[0].ok);
  assert.ok(outs[1].ok && outs[1].value === 2n);
});

test("a failing placeholder call cannot mask the build error", async () => {
  // The zero-address placeholder call errors too — the stored buildError must
  // win over the transport error in the outcome.
  const { pc } = fakeCaller(() => {
    throw new Error("gateway 429");
  });
  const buildErr = new Error("fee out of range");
  const outs = await runSpecs<bigint>(
    pc,
    [brokenSpec<bigint>("quoteExactInputSingle", buildErr)],
    false,
  );
  assert.ok(!outs[0].ok);
  assert.equal(!outs[0].ok && outs[0].err, buildErr);
});
