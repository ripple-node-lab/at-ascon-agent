// sweep-runner.ts — always-on multi-venue arbitrage runner for
// contracts/SweepExecutor.sol (issue #94: the tomato-arb second tier).
//
// Same per-block eval shape as executor-runner's pair scan: quote USDC ->
// base on venue A and base -> USDC on venue B at real size for every ordered
// venue pair, rank candidates by net-of-gas profit, send ONE
// SweepExecutor.execute tx carrying the best route. The difference is the
// failure mode: SweepExecutor runs the route inside an external self-call and
// try/catch, so a stale quote lands as a cheap successful noop instead of a
// revert — the lane can fire near every block without accumulating reverts
// (the competitor's dedicated executor showed 5,380 sends / 0 reverts).
//
// Dispatch is still sim-gated: a candidate is only sent when
// simulateContract(execute) returns ok=true AND the simulated profit clears
// gas + SWEEP_MIN_NET_USD. The contract's own minProfit assert rides the tx,
// so a window that closed between sim and inclusion ends as a noop — a
// receipt-status success that pays only the failed attempt's gas.
//
// Isolation (ops/parallel-lanes.md): this runner is meant to live on its own
// EOA + its own SweepExecutor instance, so its nonce and revert domains stay
// disjoint from the ArbExecutor lanes — a burst of noop sends here can never
// queue behind, or get muted alongside, the selective lanes.
//
//   npx tsx example/agents/band-taker/sweep-runner.ts [--deploy] [--once] [--dry-run]
//
// Env (SWEEP_* prefix, following the ARB_*/EDGE_*/LIQ_* conventions):
//   AGENT_PRIVATE_KEY        required. The SWEEP EOA — a DIFFERENT key than
//                            the executor-runner wallet; this runner and the
//                            executor contract it drives are scoped to it.
//   RPC_URL                  default https://ascon-rpc.nyx.foundation/
//   ERIS_RPC_HEADERS         JSON object merged into RPC headers (same as
//                            sdk/src/chain.ts; carries {"X-ASCON-Key":"..."}).
//   CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET — Cloudflare Access token.
//   SWEEP_EXECUTOR_ADDRESS   deployed SweepExecutor (not needed with --deploy,
//                            which prints it).
//   SWEEP_VENUES             JSON segment override for this runner; falls back
//                            to ARB_VENUES (shared with executor-runner launchers)
//                            then the built-in segment.
//   SWEEP_BASES              comma-separated bases to trade, default all
//                            segment markets (e.g. "WBTC" scopes the whole
//                            runner — every venue pair — to one base).
//   SWEEP_MAX_USDC           principal per round trip, default 10000. The
//                            effective principal is min(this, owner USDC
//                            balance) per block — the owner balance is read
//                            fresh every block (shared-wallet rule).
//   SWEEP_MIN_NET_USD        net-of-gas profit floor in USDC, default 5 —
//                            thinner than BAND_MIN_PROFIT_USD because a
//                            missed window costs a cheap noop, not a revert.
//   SWEEP_SEND_ON_POSITIVE_EST  "1" admits a route as a fallback plan even
//                            when simulateContract reports it landing as a
//                            noop, as long as the off-chain estimate cleared
//                            the net floor — during fast moves the sim
//                            verdict is already stale and the contract's
//                            noop fallback caps the miss cost at ~75k gas.
//                            A clean sim still outranks any override plan.
//                            Default "0" (skip).
//   SWEEP_SLIPPAGE_BPS       discount applied to the buy leg's minOut, default 300.
//   SWEEP_ETH_USD            integer USD price costing gas against profit,
//                            default 3000.
//   SWEEP_MAX_CANDIDATES     cap on the per-block estimate/simulate wave over
//                            the top gross contenders, default 6.
//   SWEEP_FEE_CAP_WEI        fee ceiling, default 500000000 (0.5 gwei) — the
//                            sweep-leg fee convention: the chain charges the
//                            whole maxFeePerGas, and rivals land these legs
//                            at ~0.1 gwei, so paying the arb bid just donates
//                            margin on a lane that fires most blocks.
//   SWEEP_PRIORITY_BID_WEI   priority bid over baseFee, default 100000000
//                            (0.1 gwei) — flat, clamped at the cap.
//   SWEEP_APPROVAL_ROUNDS    USDC pull allowance granted to the executor =
//                            SWEEP_MAX_USDC times this, default 10 — bounded
//                            instead of maxUint256 so a leaked owner key can
//                            only pull the trading budget, not the wallet.
//                            Renewed automatically when the grant drops below
//                            the block's principal.
//   SWEEP_POLL_MS            block poll interval, default 500 (~2s blocks).
//   SWEEP_EVAL_CONCURRENCY   in-flight RPC bound for read waves, default 6.
//   SWEEP_EVAL_BATCH         collapse each read wave into one eth_call via a
//                            state-override aggregate reader, default 1.
//   SWEEP_EVAL_MIN_RPC_GAP_MS  min ms between RPC dispatches, default 30.
//   SWEEP_EVAL_RPC_RETRIES   bounded 429 retries for idempotent reads, default 3.
//   SWEEP_DEADLINE_SECS      swap deadline offset, default 60.
//   SWEEP_LOG_PATH           JSONL decision log, default sweep-runner.jsonl.
//
// Log events: quote / quote-error / skip / skip-net / sim-noop (candidate
// simulated as a noop — not sent) / sim-noop-override (same verdict,
// admitted as a fallback plan under SWEEP_SEND_ON_POSITIVE_EST — fired only
// when no clean sim exists; the actual send carries noopOverride:true) /
// sent / landed-executed / landed-noop /
// reverted (should never fire — that is the metric the lane is judged on) /
// approve / approve-reverted / stats (sends, execs, noops, reverts, gas
// percentiles of recent sends).

import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  decodeFunctionResult,
  encodeFunctionData,
  http,
  parseAbi,
  parseUnits,
  zeroAddress,
} from "viem";
import type { Address, Hex, PublicClient, TransactionReceipt } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { appendFileSync, readFileSync } from "node:fs";
import {
  EvalLanes,
  makeRpcLimiter,
  parseEvalConcurrency,
  runWithRateLimitRetry,
  type ReadOutcome,
} from "./eval-lanes.js";
import { brokenSpec, runSpecs, type EvalCallSpec } from "./eval-batch.js";
import { DEPLOY_GAS_LIMIT } from "./deploy-gas.js";
import {
  allowanceDecrements,
  pickSweepPlan,
  type SweepSendOutcome,
} from "./sweep-math.js";
import {
  DEFAULT_SEGMENT,
  parseSegmentConfig,
  type ArbMarket,
  type SegmentConfig,
  type Venue,
} from "./segment-config.js";

const sweepExecutorAbi = parseAbi([
  "function execute((address target, bytes data)[] calls, address pullToken, uint256 pullAmount, address profitToken, uint256 minProfit, address[] sweepTokens) returns (bool ok, uint256 profit)",
  "event Executed(address indexed profitToken, uint256 profit)",
  "event Noop()",
]);
const erc20Abi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
]);
const quoterV2Abi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);
const swapRouterAbi = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
]);
// twocrypto-ng: indices are uint256 (not the int128 of stableswap-ng).
const curveTwocryptoAbi = parseAbi([
  "function get_dy(uint256 i, uint256 j, uint256 dx) view returns (uint256)",
  "function exchange(uint256 i, uint256 j, uint256 dx, uint256 min_dy)",
]);
const balancerVaultAbi = parseAbi([
  "function swap((bytes32 poolId, uint8 kind, address assetIn, address assetOut, uint256 amount, bytes userData) singleSwap, (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds, uint256 limit, uint256 deadline) payable returns (uint256 amountCalculated)",
]);
const balancerQueriesAbi = parseAbi([
  "function querySwap((bytes32 poolId, uint8 kind, address assetIn, address assetOut, uint256 amount, bytes userData) singleSwap, (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds) returns (uint256)",
]);
const ownerViewAbi = parseAbi(["function owner() view returns (address)"]);

interface Call {
  target: Address;
  data: Hex;
}

const BPS = 10_000n;
// 2026-10-05 rules: 10M gas per tx; over-budget refused at RPC.
const GAS_BUDGET = 10_000_000n;
// Lower bound for a send's gas limit: estimateGas can measure the ~75k
// noop path when legs revert at estimate time, but if prices recover by
// send time the full route executes — an under-funded limit would OOG
// into a reverted receipt. Also prices gasUsdc conservatively.
const MIN_ROUTE_GAS = 1_000_000n;

function envStr(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== "") return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`missing env ${name}`);
}

function applySlippage(amount: bigint, bps: bigint): bigint {
  return (amount * (BPS - bps)) / BPS;
}

// ---- env ------------------------------------------------------------------

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const ONCE = args.includes("--once");
const DEPLOY = args.includes("--deploy");

const rpcUrl = envStr("RPC_URL", "https://ascon-rpc.nyx.foundation/");
const segmentRaw: SegmentConfig = process.env.SWEEP_VENUES
  ? parseSegmentConfig(process.env.SWEEP_VENUES, "SWEEP_VENUES")
  : process.env.ARB_VENUES
    ? parseSegmentConfig(process.env.ARB_VENUES)
    : DEFAULT_SEGMENT;
// SWEEP_BASES scopes the whole runner (pair quotes AND sends) to the listed
// bases — the knob a WBTC-only second instance runs under. Unset = every
// segment market.
const sweepBases = new Set(
  envStr("SWEEP_BASES", "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== ""),
);
const segment: SegmentConfig =
  sweepBases.size === 0
    ? segmentRaw
    : {
        ...segmentRaw,
        markets: segmentRaw.markets.filter((m) => sweepBases.has(m.base)),
      };
const usdcCap = parseUnits(envStr("SWEEP_MAX_USDC", "10000"), 6);
const minNet = parseUnits(envStr("SWEEP_MIN_NET_USD", "5"), 6);
const ethUsd = BigInt(envStr("SWEEP_ETH_USD", "3000"));
const slippageBps = BigInt(envStr("SWEEP_SLIPPAGE_BPS", "300"));
const maxCandidates = Number(envStr("SWEEP_MAX_CANDIDATES", "6"));
const feeCap = BigInt(envStr("SWEEP_FEE_CAP_WEI", "500000000"));
const priorityBid = BigInt(envStr("SWEEP_PRIORITY_BID_WEI", "100000000"));
const approvalRounds = BigInt(envStr("SWEEP_APPROVAL_ROUNDS", "10"));
const pollMs = Number(envStr("SWEEP_POLL_MS", "500"));
const deadlineSecs = BigInt(envStr("SWEEP_DEADLINE_SECS", "60"));
const logPath = envStr("SWEEP_LOG_PATH", "sweep-runner.jsonl");
const evalBatchReads = envStr("SWEEP_EVAL_BATCH", "1") !== "0";
const evalRpcGapMs = Number(envStr("SWEEP_EVAL_MIN_RPC_GAP_MS", "30"));
const evalRpcRetries = Number(envStr("SWEEP_EVAL_RPC_RETRIES", "3"));
const sendOnPositiveEst = envStr("SWEEP_SEND_ON_POSITIVE_EST", "0") !== "0";

// ---- logging --------------------------------------------------------------

const evalLanes = new EvalLanes((line) => {
  appendFileSync(logPath, `${line}\n`);
  console.log(line);
});

function logLine(record: Record<string, unknown>): void {
  evalLanes.writeLine(
    JSON.stringify({ ts: new Date().toISOString(), ...record }),
  );
}

// ---- venue adapters (copied from executor-runner.ts — the issue's contract:
// read the shared helpers, don't refactor them) -----------------------------

// One venue quote as a batchable spec — the same calldata the individual
// pc.call below sends, so a quote wave can collapse into one eth_call (see
// eval-batch.ts). decode mirrors each adapter's own readContract/call decode.
function quoteSpec(
  venue: Venue,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): EvalCallSpec<bigint> {
  const label =
    venue.kind === "uniswapV3"
      ? "quoteExactInputSingle"
      : venue.kind === "curveTwocrypto"
        ? "get_dy"
        : "querySwap";
  // A spec that fails to build (e.g. an out-of-range venue fee) must only
  // fail its own quote — the per-call loop caught the same throw per call.
  try {
    return quoteSpecInner(venue, tokenIn, tokenOut, amountIn, label);
  } catch (err) {
    return brokenSpec(label, err);
  }
}

function quoteSpecInner(
  venue: Venue,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  label: string,
): EvalCallSpec<bigint> {
  if (venue.kind === "uniswapV3") {
    const data = encodeFunctionData({
      abi: quoterV2Abi,
      functionName: "quoteExactInputSingle",
      args: [
        {
          tokenIn,
          tokenOut,
          amountIn,
          fee: venue.fee,
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
    return {
      to: venue.quoter,
      data,
      label,
      decode: (ret) => {
        const [amountOut] = decodeFunctionResult({
          abi: quoterV2Abi,
          functionName: "quoteExactInputSingle",
          data: ret,
        });
        return amountOut;
      },
    };
  }
  if (venue.kind === "curveTwocrypto") {
    const buying = tokenIn === segment.usdc;
    return {
      to: venue.pool,
      data: encodeFunctionData({
        abi: curveTwocryptoAbi,
        functionName: "get_dy",
        args: [
          BigInt(buying ? venue.usdcIndex : venue.baseIndex),
          BigInt(buying ? venue.baseIndex : venue.usdcIndex),
          amountIn,
        ],
      }),
      label,
      decode: (ret) =>
        decodeFunctionResult({
          abi: curveTwocryptoAbi,
          functionName: "get_dy",
          data: ret,
        }),
    };
  }
  const data = encodeFunctionData({
    abi: balancerQueriesAbi,
    functionName: "querySwap",
    args: [
      {
        poolId: venue.poolId,
        kind: 0, // GIVEN_IN
        assetIn: tokenIn,
        assetOut: tokenOut,
        amount: amountIn,
        userData: "0x",
      },
      {
        sender: zeroAddress,
        fromInternalBalance: false,
        recipient: zeroAddress,
        toInternalBalance: false,
      },
    ],
  });
  return {
    to: venue.queries,
    data,
    label,
    decode: (ret) =>
      decodeFunctionResult({
        abi: balancerQueriesAbi,
        functionName: "querySwap",
        data: ret,
      }),
  };
}

// One venue-quote wave in a single eth_call (fallback: the same calls
// individually). Outcomes stay in request order.
function quoteWave(
  pc: PublicClient,
  reqs: readonly {
    venue: Venue;
    tokenIn: Address;
    tokenOut: Address;
    amountIn: bigint;
  }[],
): Promise<ReadOutcome<bigint>[]> {
  return runSpecs(
    pc,
    reqs.map((r) => quoteSpec(r.venue, r.tokenIn, r.tokenOut, r.amountIn)),
    evalBatchReads,
  );
}

// approve + swap pair for one leg. Approvals are exact-amount; any leftover
// allowance is harmless because the executor holds zero balance between txs.
function legCalls(
  venue: Venue,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  minOut: bigint,
  executor: Address,
  deadline: bigint,
): Call[] {
  if (venue.kind === "uniswapV3") {
    return [
      approveCall(tokenIn, venue.router, amountIn),
      {
        target: venue.router,
        data: encodeFunctionData({
          abi: swapRouterAbi,
          functionName: "exactInputSingle",
          args: [
            {
              tokenIn,
              tokenOut,
              fee: venue.fee,
              recipient: executor,
              deadline,
              amountIn,
              amountOutMinimum: minOut,
              sqrtPriceLimitX96: 0n,
            },
          ],
        }),
      },
    ];
  }
  if (venue.kind === "curveTwocrypto") {
    const buying = tokenIn === segment.usdc;
    return [
      approveCall(tokenIn, venue.pool, amountIn),
      {
        target: venue.pool,
        data: encodeFunctionData({
          abi: curveTwocryptoAbi,
          functionName: "exchange",
          args: [
            BigInt(buying ? venue.usdcIndex : venue.baseIndex),
            BigInt(buying ? venue.baseIndex : venue.usdcIndex),
            amountIn,
            minOut,
          ],
        }),
      },
    ];
  }
  return [
    approveCall(tokenIn, venue.vault, amountIn),
    {
      target: venue.vault,
      data: encodeFunctionData({
        abi: balancerVaultAbi,
        functionName: "swap",
        args: [
          {
            poolId: venue.poolId,
            kind: 0,
            assetIn: tokenIn,
            assetOut: tokenOut,
            amount: amountIn,
            userData: "0x",
          },
          {
            sender: executor,
            fromInternalBalance: false,
            recipient: executor,
            toInternalBalance: false,
          },
          minOut, // GIVEN_IN limit = min amount out
          deadline,
        ],
      }),
    },
  ];
}

function approveCall(token: Address, spender: Address, amount: bigint): Call {
  return {
    target: token,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [spender, amount],
    }),
  };
}

// Sweep-lane fee fields: the chain charges the whole maxFeePerGas, so both
// fields carry the clamped bid (same convention as executor-runner's
// sweepFeeFields — a flat low bid, not the arb lane's dynamic tip).
function feeFields(baseFee: bigint | null): {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
} {
  const bid = (baseFee ?? 0n) + priorityBid;
  const fee = bid <= feeCap ? bid : feeCap;
  return { maxFeePerGas: fee, maxPriorityFeePerGas: fee };
}

// ---- runner ----------------------------------------------------------------

interface Candidate {
  market: ArbMarket;
  buy: Venue;
  sell: Venue;
  baseOut: bigint;
  sellIn: bigint;
  usdcBack: bigint;
  profit: bigint;
}

interface Plan {
  c: Candidate;
  pull: bigint;
  data: Hex;
  gas: bigint;
  net: bigint;
  // Set when the plan was admitted under SWEEP_SEND_ON_POSITIVE_EST despite
  // the contract's own noop verdict — a clean sim always outranks it.
  noopOverride?: boolean;
}

// Per-block counters for the lane's headline metric: sends that land as
// reverts should stay at zero — every stale fill is a noop instead.
const stats = { sends: 0, execs: 0, noops: 0, reverts: 0, gasUsed: [] as number[] };

// The landed outcome lives in the receipt's events, not its status — a noop
// is still a successful receipt by design. Used by sendPlan and by the
// caller's second-chance receipt wait after a broadcast threw.
function landedOutcome(receipt: TransactionReceipt): "landed-executed" | "landed-noop" | "landed" {
  if (receipt.status !== "success") return "landed";
  for (const log of receipt.logs) {
    try {
      const decoded = decodeEventLog({
        abi: sweepExecutorAbi,
        data: log.data,
        topics: log.topics,
      });
      if (decoded.eventName === "Executed") return "landed-executed";
      if (decoded.eventName === "Noop") return "landed-noop";
    } catch {
      // not our event — venue/erc20 logs inside the route
    }
  }
  return "landed";
}

function pct(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

function logStats(event = "stats"): void {
  const sorted = [...stats.gasUsed].sort((a, b) => a - b);
  logLine({
    event,
    sends: stats.sends,
    execs: stats.execs,
    noops: stats.noops,
    reverts: stats.reverts,
    gasP50: pct(sorted, 0.5),
    gasP95: pct(sorted, 0.95),
    gasP99: pct(sorted, 0.99),
    gasMax: pct(sorted, 1),
  });
}

async function main(): Promise<void> {
  const account = privateKeyToAccount(envStr("AGENT_PRIVATE_KEY") as Hex);
  const headers: Record<string, string> = {};
  const cfId = process.env.CF_ACCESS_CLIENT_ID;
  const cfSecret = process.env.CF_ACCESS_CLIENT_SECRET;
  if (cfId && cfSecret) {
    headers["CF-Access-Client-Id"] = cfId;
    headers["CF-Access-Client-Secret"] = cfSecret;
  }
  if (process.env.ERIS_RPC_HEADERS) {
    try {
      Object.assign(headers, JSON.parse(process.env.ERIS_RPC_HEADERS));
    } catch {
      // malformed ERIS_RPC_HEADERS is ignored, same as sdk/src/chain.ts
    }
  }
  // Same gateway shaping as executor-runner: bounded in-flight requests plus
  // a per-dispatch gap; a block's read waves land as a few round-trips, never
  // a burst the shared key's limiter rejects wholesale.
  const withRpcSlot = makeRpcLimiter(
    parseEvalConcurrency(envStr("SWEEP_EVAL_CONCURRENCY", "6")),
    evalRpcGapMs,
  );
  const httpTransport = http(rpcUrl, {
    timeout: 60_000,
    retryCount: 3,
    fetchOptions: Object.keys(headers).length ? { headers } : undefined,
    // Same as sdk chain.ts: the gateway 403s eth_fillTransaction and viem pays ~450 ms/send
    // retrying it; excluding it fails locally and viem falls back to the individual calls.
    methods: { exclude: ["eth_fillTransaction"] },
  });
  const transport: ReturnType<typeof http> = (opts) => {
    const inner = httpTransport(opts);
    return {
      ...inner,
      request: (req, reqOpts) =>
        withRpcSlot(() =>
          // Bounded 429 retry inside the slot; eth_send* never retries.
          runWithRateLimitRetry(() => inner.request(req, reqOpts), {
            method: req.method,
            retries: evalRpcRetries,
          }),
        ),
    };
  };
  const chain = {
    id: 31337,
    name: "ascon-devnet",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  } as const;
  const pc = createPublicClient({ chain, transport });
  const wc = createWalletClient({ chain, transport, account });

  // Local nonce manager (the PR #88 pattern): seed once from pending, +1 per
  // dispatched tx, serialize allocations through a lock. This runner is the
  // sole sender on the sweep EOA — the dedicated-key isolation is what makes
  // an in-process counter exact — so a sent tx can never collide with the
  // selective lanes' queue. Any send failure drops the counter to null and the
  // next send resyncs from pending.
  let nextNonce: number | null = null;
  let nonceLock: Promise<unknown> = Promise.resolve();
  function allocNonce(): Promise<number> {
    const alloc = nonceLock.then(async () => {
      if (nextNonce === null) {
        nextNonce = await pc.getTransactionCount({
          address: account.address,
          blockTag: "pending",
        });
      }
      return nextNonce++;
    });
    nonceLock = alloc.then(
      () => undefined,
      () => undefined,
    );
    return alloc;
  }
  const sendTx = async (
    txArgs: Parameters<typeof wc.sendTransaction>[0],
  ): Promise<Hex> => {
    const nonce = await allocNonce();
    try {
      return await wc.sendTransaction({ ...txArgs, nonce });
    } catch (err) {
      nextNonce = null;
      throw err;
    }
  };
  const writeTx = async <T extends Parameters<typeof wc.writeContract>[0]>(
    txArgs: T,
  ) => {
    const nonce = await allocNonce();
    try {
      return await wc.writeContract({ ...txArgs, nonce });
    } catch (err) {
      nextNonce = null;
      throw err;
    }
  };
  const deployTx = async <T extends Parameters<typeof wc.deployContract>[0]>(
    txArgs: T,
  ) => {
    const nonce = await allocNonce();
    try {
      return await wc.deployContract({ ...txArgs, nonce });
    } catch (err) {
      nextNonce = null;
      throw err;
    }
  };

  if (DEPLOY) {
    const artifact = JSON.parse(
      readFileSync("out/SweepExecutor.sol/SweepExecutor.json", "utf8"),
    ) as { bytecode: { object: Hex } };
    const hash = await deployTx({
      abi: sweepExecutorAbi,
      bytecode: artifact.bytecode.object,
      // explicit limit — see deploy-gas.ts (node estimate under-reports deploys)
      gas: DEPLOY_GAS_LIMIT,
      ...feeFields((await pc.getBlock()).baseFeePerGas),
    });
    const receipt = await pc.waitForTransactionReceipt({ hash });
    console.log(`SWEEP_EXECUTOR_ADDRESS=${receipt.contractAddress}`);
    return;
  }

  const executor = envStr("SWEEP_EXECUTOR_ADDRESS") as Address;

  // Startup identity check, once, before the funding approve: a wrong-address
  // or wrong-owner config would otherwise silently noop (or revert on
  // onlyOwner) on every send. Cheap — not a per-block read.
  const code = await pc.getCode({ address: executor });
  if (!code || code === "0x") {
    throw new Error(`preflight executor: no code at ${executor}`);
  }
  const execOwner = await pc.readContract({
    address: executor,
    abi: ownerViewAbi,
    functionName: "owner",
  });
  if (execOwner.toLowerCase() !== account.address.toLowerCase()) {
    throw new Error(
      `preflight executor-owner: ${executor} owned by ${execOwner} != ${account.address} — sweep executor must be deployed by the sweep EOA`,
    );
  }

  // One-time bounded funding grant: the executor pulls principal via
  // transferFrom from inside attempt(), so an exhausted grant fails INTO the
  // noop path — never a revert — but still wastes a send. Kept bounded
  // (cap x rounds), renewed below when a block would otherwise send nothing.
  const usdcApproveTarget = usdcCap * approvalRounds;
  // Read even in --dry-run: the allowance gate and simulateContract's pull
  // both need the real value — skipping the read would make every dry-run
  // block skip on a phantom-zero allowance.
  let usdcAllowance = await pc.readContract({
    address: segment.usdc,
    abi: erc20Abi,
    functionName: "allowance",
    args: [account.address, executor],
  });
  // Retry gate for failed approve sends — a reverting top-up must not burn
  // one send every block.
  let approveCooldownUntil = 0n;
  if (!DRY_RUN) {
    if (usdcAllowance < usdcApproveTarget) {
      const hash = await writeTx({
        address: segment.usdc,
        abi: erc20Abi,
        functionName: "approve",
        args: [executor, usdcApproveTarget],
        ...feeFields((await pc.getBlock()).baseFeePerGas),
      });
      const receipt = await pc.waitForTransactionReceipt({ hash });
      if (receipt.status === "success") {
        usdcAllowance = usdcApproveTarget;
        logLine({ event: "approve", executor, tx: hash });
      } else {
        // A reverted grant must NOT advance the local counter — sends
        // would pull against a nonexistent allowance and every route
        // would land as a wasted noop. The idle-block top-up retries it.
        logLine({ event: "approve-reverted", executor, tx: hash });
      }
    }
  }

  // One block's eval: quote waves -> gross ranking -> estimate + net gate +
  // simulate per contender -> best plan. Returns null when nothing clears.
  const evaluate = async (
    blockNumber: bigint,
    deadline: bigint,
    maxFeePerGas: bigint,
  ): Promise<Plan | null> => {
    // Fresh balance read every block — never cached across sends (the owner
    // EOA may be touched by operator ops between blocks).
    const ownerUsdc = await pc.readContract({
      address: segment.usdc,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [account.address],
    });
    const usdcIn = ownerUsdc < usdcCap ? ownerUsdc : usdcCap;
    if (usdcIn < minNet) {
      logLine({
        event: "skip",
        block: blockNumber.toString(),
        reason: "owner-usdc-below-min-net",
        ownerUsdc: ownerUsdc.toString(),
      });
      return null;
    }
    if (usdcAllowance < usdcIn) {
      logLine({
        event: "skip",
        block: blockNumber.toString(),
        reason: "executor-usdc-allowance-low",
        allowanceUnits: usdcAllowance.toString(),
        neededUnits: usdcIn.toString(),
      });
      return null;
    }

    const triples: { market: ArbMarket; buy: Venue; sell: Venue }[] = [];
    for (const market of segment.markets) {
      for (const buy of market.venues) {
        for (const sell of market.venues) {
          if (buy === sell) continue;
          triples.push({ market, buy, sell });
        }
      }
    }
    if (triples.length === 0) {
      logLine({
        event: "skip",
        block: blockNumber.toString(),
        reason: "no-venue-pairs",
      });
      return null;
    }
    // Buy quotes for every triple — one request. The sell leg sizes to its
    // buy's slippage floor (that amount is guaranteed on hand even at the
    // floor fill; dust above it goes home via sweepTokens as base).
    const buyOuts = await quoteWave(
      pc,
      triples.map(({ market, buy }) => ({
        venue: buy,
        tokenIn: segment.usdc,
        tokenOut: market.baseToken,
        amountIn: usdcIn,
      })),
    );
    const sellTriples = triples
      .map((t, i) => ({ t, i }))
      .filter(({ i }) => buyOuts[i].ok)
      .map(({ t, i }) => ({
        t,
        i,
        sellIn: applySlippage(
          (buyOuts[i] as { ok: true; value: bigint }).value,
          slippageBps,
        ),
      }));
    const sellOuts = await quoteWave(
      pc,
      sellTriples.map(({ t, sellIn }) => ({
        venue: t.sell,
        tokenIn: t.market.baseToken,
        tokenOut: segment.usdc,
        amountIn: sellIn,
      })),
    );
    const sellBy = new Map(sellTriples.map((s, j) => [s.i, sellOuts[j]]));
    const candidates: Candidate[] = [];
    triples.forEach(({ market, buy, sell }, i) => {
      const bo = buyOuts[i];
      if (!bo.ok) {
        logLine({
          event: "quote-error",
          block: blockNumber.toString(),
          base: market.base,
          buy: buy.id,
          sell: sell.id,
          error: String(bo.err).slice(0, 300),
        });
        return;
      }
      const sellIn = applySlippage(bo.value, slippageBps);
      const so = sellBy.get(i);
      if (!so || !so.ok) {
        logLine({
          event: "quote-error",
          block: blockNumber.toString(),
          base: market.base,
          buy: buy.id,
          sell: sell.id,
          error: String(so && !so.ok ? so.err : "").slice(0, 300),
        });
        return;
      }
      candidates.push({
        market,
        buy,
        sell,
        baseOut: bo.value,
        sellIn,
        usdcBack: so.value,
        profit: so.value - usdcIn,
      });
    });
    candidates.sort((a, b) => (a.profit > b.profit ? -1 : 1));
    for (const c of candidates.slice(0, 6)) {
      logLine({
        event: "quote",
        block: blockNumber.toString(),
        base: c.market.base,
        buy: c.buy.id,
        sell: c.sell.id,
        baseOut: c.baseOut.toString(),
        usdcBack: c.usdcBack.toString(),
        profitUnits: c.profit.toString(),
      });
    }
    const contenders = candidates
      .filter((c) => c.profit > 0n)
      .slice(0, maxCandidates);
    if (contenders.length === 0) {
      const best = candidates[0];
      logLine({
        event: "skip",
        block: blockNumber.toString(),
        best: best
          ? `${best.market.base} ${best.buy.id}->${best.sell.id} ${best.profit}`
          : "none",
      });
      return null;
    }

    // Gas is data-independent for this fixed call shape: estimate once per
    // contender, net-gate on profit - gasUsdc >= SWEEP_MIN_NET_USD, then
    // rebuild with the net-aware floor (minProfit = minNet + gasUsdc, so the
    // landed tx clears the floor after paying gas) and read the contract's
    // own ok flag from simulateContract — the pre-send verdict the noop
    // design exists to make meaningful.
    const buildPlan = (c: Candidate, floor: bigint) => {
      const calls: Call[] = [
        ...legCalls(
          c.buy,
          segment.usdc,
          c.market.baseToken,
          usdcIn,
          c.sellIn,
          executor,
          deadline,
        ),
        ...legCalls(
          c.sell,
          c.market.baseToken,
          segment.usdc,
          c.sellIn,
          usdcIn + floor, // sell leg itself must return principal + floor
          executor,
          deadline,
        ),
      ];
      return [
        calls,
        segment.usdc,
        usdcIn,
        segment.usdc,
        floor,
        [c.market.baseToken],
      ] as const;
    };
    const evalCandidate = async (c: Candidate): Promise<Plan | null> => {
      const probe = encodeFunctionData({
        abi: sweepExecutorAbi,
        functionName: "execute",
        args: buildPlan(c, 0n),
      });
      let gas: bigint;
      try {
        // estimateGas cannot revert on this contract (execute always
        // succeeds): a candidate that would noop just measures the cheap
        // path — still a valid upper bound for the send's gas limit.
        gas =
          ((await pc.estimateGas({
            account: account.address,
            to: executor,
            data: probe,
          })) *
            130n) /
          100n;
        if (gas < MIN_ROUTE_GAS) gas = MIN_ROUTE_GAS;
      } catch (err) {
        logLine({
          event: "simulate-fail",
          block: blockNumber.toString(),
          base: c.market.base,
          buy: c.buy.id,
          sell: c.sell.id,
          error: String(err).slice(0, 300),
        });
        return null;
      }
      if (gas > GAS_BUDGET) {
        logLine({
          event: "gas-over-budget",
          block: blockNumber.toString(),
          base: c.market.base,
          gas: gas.toString(),
        });
        return null;
      }
      // fee * gas * $/ETH -> USDC units
      const gasUsdc = (gas * maxFeePerGas * ethUsd * 1_000_000n) / 10n ** 18n;
      const net = c.profit - gasUsdc;
      if (net < minNet) {
        logLine({
          event: "skip-net",
          block: blockNumber.toString(),
          base: c.market.base,
          buy: c.buy.id,
          sell: c.sell.id,
          grossUnits: c.profit.toString(),
          gasUsdc: gasUsdc.toString(),
          netUnits: net.toString(),
        });
        return null;
      }
      const executeArgs = buildPlan(c, minNet + gasUsdc);
      const data = encodeFunctionData({
        abi: sweepExecutorAbi,
        functionName: "execute",
        args: executeArgs,
      });
      try {
        const sim = await pc.simulateContract({
          account,
          address: executor,
          abi: sweepExecutorAbi,
          functionName: "execute",
          args: executeArgs,
        });
        // Multi-output: viem returns the decoded tuple — array or named
        // object depending on version; normalize both.
        const r = sim.result as unknown;
        const ok = Array.isArray(r)
          ? (r[0] as boolean)
          : (r as { ok: boolean }).ok;
        if (!ok) {
          // The contract itself says this route lands as a noop right now.
          // Default: sending would only burn the cheap path's gas — skip.
          // Under SWEEP_SEND_ON_POSITIVE_EST the off-chain estimate already
          // cleared the net floor, so admit it as a fallback plan: a stale
          // verdict costs a ~75k-gas noop, a correct-but-sim-starved window
          // costs the trade. sim-noop-override is logged per candidate,
          // before best-plan selection — it is an admission, not a send.
          logLine({
            event: sendOnPositiveEst ? "sim-noop-override" : "sim-noop",
            block: blockNumber.toString(),
            base: c.market.base,
            buy: c.buy.id,
            sell: c.sell.id,
            grossUnits: c.profit.toString(),
          });
          if (!sendOnPositiveEst) return null;
          return { c, pull: usdcIn, data, gas, net, noopOverride: true };
        }
      } catch (err) {
        logLine({
          event: "simulate-fail",
          block: blockNumber.toString(),
          base: c.market.base,
          buy: c.buy.id,
          sell: c.sell.id,
          error: String(err).slice(0, 300),
        });
        return null;
      }
      return { c, pull: usdcIn, data, gas, net };
    };
    const plans = await evalLanes.run(
      contenders.map((c) => () => evalCandidate(c)),
    );
    // A clean sim always outranks a noop-override plan regardless of net:
    // the lane sends one tx per block, so an override must only fire when
    // nothing executable was found (sweep-math.pickSweepPlan).
    const viable = plans.filter((p): p is Plan => p !== null);
    return pickSweepPlan(viable);
  };

  const sendPlan = async (
    best: Plan,
    blockNumber: bigint,
    baseFee: bigint | null,
  ): Promise<"landed-executed" | "landed-noop" | "landed" | "dry-run"> => {
    if (DRY_RUN) {
      logLine({
        event: "dry-run",
        block: blockNumber.toString(),
        base: best.c.market.base,
        buy: best.c.buy.id,
        sell: best.c.sell.id,
        profitUnits: best.c.profit.toString(),
        gasUsdc: (best.c.profit - best.net).toString(),
        netUnits: best.net.toString(),
        noopOverride: best.noopOverride ?? false,
      });
      return "dry-run";
    }
    const { maxFeePerGas } = feeFields(baseFee);
    const hash = await sendTx({
      to: executor,
      data: best.data,
      gas: best.gas,
      maxFeePerGas,
      maxPriorityFeePerGas: maxFeePerGas,
    });
    stats.sends += 1;
    logLine({
      event: "sent",
      block: blockNumber.toString(),
      base: best.c.market.base,
      buy: best.c.buy.id,
      sell: best.c.sell.id,
      profitUnits: best.c.profit.toString(),
      netUnits: best.net.toString(),
      noopOverride: best.noopOverride ?? false,
      tx: hash,
    });
    let receipt: TransactionReceipt;
    try {
      receipt = await pc.waitForTransactionReceipt({ hash });
    } catch (err) {
      // The broadcast may already be out — carry the hash on the error so the
      // caller can still resolve the landing before touching the grant.
      (err as { hash?: Hex }).hash = hash;
      throw err;
    }
    stats.gasUsed.push(Number(receipt.gasUsed));
    // Rolling window — the lane runs for days; an unbounded history grows
    // memory and the per-send sort cost without adding information.
    if (stats.gasUsed.length > 512) stats.gasUsed.splice(0, 256);
    const outcome = landedOutcome(receipt);
    if (receipt.status !== "success") stats.reverts += 1;
    if (outcome === "landed-executed") stats.execs += 1;
    if (outcome === "landed-noop") stats.noops += 1;
    if (receipt.status !== "success") {
      logLine({
        event: "reverted", // should never fire — this count is the metric
        tx: hash,
        gasUsed: receipt.gasUsed.toString(),
      });
    } else {
      logLine({
        event: outcome,
        tx: hash,
        gasUsed: receipt.gasUsed.toString(),
      });
    }
    logStats();
    return outcome;
  };

  // Main loop: one eval per new head. Sends are serialized — waitForTransactionReceipt
  // before the next block's send keeps one in-flight tx on the sweep EOA.
  let last = 0n;
  for (;;) {
    let block;
    try {
      block = await pc.getBlock();
    } catch (err) {
      logLine({ event: "poll-error", error: String(err).slice(0, 300) });
      await new Promise((r) => setTimeout(r, pollMs));
      continue;
    }
    const blockNumber = block.number ?? last;
    if (blockNumber <= last) {
      await new Promise((r) => setTimeout(r, pollMs));
      continue;
    }
    last = blockNumber;
    const deadline = block.timestamp + deadlineSecs;
    const { maxFeePerGas } = feeFields(block.baseFeePerGas);
    let plan: Plan | null = null;
    try {
      plan = await evaluate(blockNumber, deadline, maxFeePerGas);
    } catch (err) {
      logLine({
        event: "eval-error",
        block: blockNumber.toString(),
        error: String(err).slice(0, 300),
      });
    }
    if (plan) {
      try {
        // The pull inside attempt() spends the grant — track it locally so
        // the next block's gate sees the draw-down without a fresh read.
        // Clean sends decrement unconditionally (overshoot corrected by the
        // periodic refresh); an override decrements only on a confirmed
        // Executed — noop and reverted receipts both prove the pull rolled
        // back. When sendPlan throws the landing is unknown, so resync the
        // real allowance rather than guess either direction.
        let outcome: SweepSendOutcome = "send-error";
        try {
          outcome = await sendPlan(plan, blockNumber, block.baseFeePerGas);
        } catch (err) {
          // sendPlan threw after broadcasting (receipt poll failed before the
          // tx mined): wait once more for that receipt so the grant update
          // below reflects the real landing, not a stale pre-send read.
          const hash = (err as { hash?: Hex }).hash;
          if (hash !== undefined && !DRY_RUN) {
            try {
              const rc = await pc.waitForTransactionReceipt({ hash });
              outcome = landedOutcome(rc);
              stats.gasUsed.push(Number(rc.gasUsed));
              if (stats.gasUsed.length > 512) stats.gasUsed.splice(0, 256);
              if (rc.status !== "success") stats.reverts += 1;
              if (outcome === "landed-executed") stats.execs += 1;
              if (outcome === "landed-noop") stats.noops += 1;
              logLine({
                event: rc.status !== "success" ? "reverted" : outcome,
                tx: hash,
                gasUsed: rc.gasUsed.toString(),
                recovered: true,
              });
              logStats();
            } catch {
              // Still unresolved — outcome stays "send-error" and the resync
              // path below keeps the allowance honest.
            }
          }
          if (outcome === "send-error") throw err;
        } finally {
          if (
            !DRY_RUN &&
            allowanceDecrements(plan.noopOverride ?? false, outcome)
          ) {
            usdcAllowance =
              usdcAllowance > plan.pull ? usdcAllowance - plan.pull : 0n;
          } else if (
            !DRY_RUN &&
            (plan.noopOverride ?? false) &&
            outcome === "send-error"
          ) {
            try {
              usdcAllowance = await pc.readContract({
                address: segment.usdc,
                abi: erc20Abi,
                functionName: "allowance",
                args: [account.address, executor],
              });
            } catch {
              // Keep the stale estimate — the periodic refresh resyncs it.
            }
          }
        }
      } catch (err) {
        logLine({
          event: "send-error",
          block: blockNumber.toString(),
          error: String(err).slice(0, 300),
        });
      }
    } else if (
      !DRY_RUN &&
      blockNumber >= approveCooldownUntil &&
      usdcAllowance < usdcApproveTarget &&
      usdcAllowance < usdcCap
    ) {
      // Idle block + a grant too thin to fund a full-size route: spend the
      // block's single send renewing the bounded allowance instead of idling
      // (executor-runner's approve-topup convention).
      try {
        const hash = await writeTx({
          address: segment.usdc,
          abi: erc20Abi,
          functionName: "approve",
          args: [executor, usdcApproveTarget],
          ...feeFields(block.baseFeePerGas),
        });
        const receipt = await pc.waitForTransactionReceipt({ hash });
        if (receipt.status === "success") {
          usdcAllowance = usdcApproveTarget;
          logLine({ event: "approve", executor, tx: hash, topUp: true });
        } else {
          logLine({ event: "approve-reverted", executor, tx: hash, topUp: true });
          // Back off — a systematically-reverting approve must not burn a
          // send every block.
          approveCooldownUntil = blockNumber + 16n;
        }
      } catch (err) {
        logLine({ event: "approve-error", error: String(err).slice(0, 300) });
        // A receipt-poll failure ≠ a revert — the grant may have landed.
        // Resync the real allowance before backing off, or the allowance
        // gate skips trades against a valid on-chain grant.
        try {
          usdcAllowance = await pc.readContract({
            address: segment.usdc,
            abi: erc20Abi,
            functionName: "allowance",
            args: [account.address, executor],
          });
        } catch {
          // keep the local estimate
        }
        if (usdcAllowance < usdcApproveTarget) {
          approveCooldownUntil = blockNumber + 16n;
        }
      }
    } else if (blockNumber % 100n === 0n && !DRY_RUN) {
      // Periodic allowance resync — a noop never spent the pull the local
      // counter assumed, so drift is corrected here, not at send time.
      try {
        usdcAllowance = await pc.readContract({
          address: segment.usdc,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account.address, executor],
        });
      } catch {
        // keep the local estimate
      }
    }
    if (ONCE) return;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
