import {
  encodeFunctionData,
  parseAbi,
  maxUint256,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import type { AgentAction, AgentContext, AgentObservation } from "@eris/sdk";
import {
  AAVE,
  BALANCER,
  MARKET_LEGS,
  TOKENS,
  UNISWAP,
} from "@eris/sdk/constants.js";
import type { MarketView } from "./markets.js";
import {
  currentNonce,
  deployAction,
  findDeployedContracts,
} from "./deployContract.js";
import {
  amountWordOffset,
  runQuoteChains,
  type QuoteCall,
  type QuoteChain,
  type QuoteChainCaller,
} from "./quote-chain-batch.js";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type RawTx = { to: Address; data: Hex };
export type VenueKind = "uniswap" | "balancer" | "curve";
type VenueMeta =
  | {
      kind: "uniswap";
      router: Address;
      quoter: Address;
      fee: number;
    }
  | {
      kind: "balancer";
      vault: Address;
      queries: Address;
      poolId: Hex;
    }
  | {
      kind: "curve";
      pool: Address;
      baseIndex: number;
      quoteIndex: number;
    };

type Candidate = {
  base: string;
  baseToken: Address;
  cheap: VenueMeta;
  rich: VenueMeta;
  spread: number;
  netEdge: number;
};

type FlashPlan = {
  c: Candidate;
  amount: bigint;
  buyOut: bigint;
  sellIn: bigint;
  sellOut: bigint;
  profitUsdc: number;
  premiumUsdc?: number;
};

const erc20Abi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);
const swapRouterAbi = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
]);
const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);
const balancerVaultAbi = parseAbi([
  "function swap((bytes32 poolId, uint8 kind, address assetIn, address assetOut, uint256 amount, bytes userData) singleSwap, (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds, uint256 limit, uint256 deadline) payable returns (uint256 amountCalculated)",
]);
const balancerQueriesAbi = parseAbi([
  "function querySwap((bytes32 poolId, uint8 kind, address assetIn, address assetOut, uint256 amount, bytes userData) singleSwap, (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds) returns (uint256)",
]);
const curveAbi = parseAbi([
  "function get_dy(uint256 i, uint256 j, uint256 dx) view returns (uint256)",
  "function exchange(uint256 i, uint256 j, uint256 dx, uint256 min_dy)",
]);
const aavePoolAbi = parseAbi([
  "function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)",
]);
const flashExecutorAbi = parseAbi([
  "function run((address target, bytes data)[] calls, uint256 amount, address profitToken, uint256 minProfit, address[] sweepTokens)",
]);
const flashExecutorViewAbi = parseAbi([
  "function owner() view returns (address)",
  "function aavePool() view returns (address)",
  "function usdc() view returns (address)",
]);
const sweepExecutorAbi = parseAbi([
  "function execute((address target, bytes data)[] calls, address pullToken, uint256 pullAmount, address profitToken, uint256 minProfit, address[] sweepTokens) returns (bool ok, uint256 profit)",
  "function owner() view returns (address)",
]);
const atomicRedeemViewAbi = parseAbi([
  "function weth() view returns (address)",
]);

const BPS = 10_000n;
const USDC_SCALE = 1_000_000n;
// Bounded first production port: quote a small ladder in parallel, choose the
// best atomic net. The $50k cap matches the measured devnet flash ceiling while
// still fitting inside the Aave liquidity shown in observations.
const FLASH_SIZE_LADDER_USD = [10_000, 25_000, 50_000];
// With dependent quote chains batched into one eth_call (quote-chain-batch.ts)
// a finer ladder costs no extra round trip: 3 candidates x 6 rungs are 18
// chains in 3 concurrent calls instead of 18 sequential-pair reads. It is a
// strict superset of FLASH_SIZE_LADDER_USD, so the chosen plan can only gain
// quoted profit; the per-quote fallback keeps the original ladder because
// there each extra rung costs two more reads inside the same 5s budget.
const FLASH_BATCH_LADDER_USD = [10_000, 15_000, 20_000, 25_000, 35_000, 50_000];
const FLASH_MAX_USDC_UNITS = 50_000n * USDC_SCALE;
const FLASH_MIN_USDC_UNITS = 1_000n * USDC_SCALE;
const FLASH_LIQUIDITY_RESERVE_BPS = 1_000n;
// Quoted output buffers only protect same-block movement; the executor's
// minProfit is still the atomic profitability gate.
const BUY_BUFFER_BPS = 20n;
const SELL_BUFFER_BPS = 20n;
const MIN_EDGE_BPS = 65; // venue costs + flash premium + safety
const DEPLOY_SCAN_ROUNDS = 24;
const DEPLOY_MAX_ATTEMPTS = 2;
const EXECUTOR_RESTORE_MAX_TRIES = 4;
// Successful flash runs measured about 397k-452k gas across venue pairs;
// keep a roughly 30% execution-cost buffer for the economic floor.
const FLASH_GAS_UNITS = 600_000n;
// Inventory-funded atomic sweep: smaller clips than the flash lane and no
// flash premium. The successful-noop executor lets a stale window land as a
// cheap no-op instead of a wallet-endangering partial fill.
// Batched quotes run as parallel chunked eth_calls (one round trip) for any candidate count;
// legacy per-quote reads stay top-1 to avoid extra serial RPC.
const INVENTORY_SWEEP_BATCH_CANDIDATES = 3;
const INVENTORY_SWEEP_SIZES_USD = [800, 3_200, 10_000];
// Superset of INVENTORY_SWEEP_SIZES_USD for the batched path; same reasoning
// as FLASH_BATCH_LADDER_USD.
const INVENTORY_SWEEP_BATCH_SIZES_USD = [800, 1_600, 3_200, 5_000, 10_000];
const INVENTORY_SWEEP_MAX_USDC_UNITS = 50_000n * USDC_SCALE;
// Per-lane consecutive decides whose every batch call failed (gateway refusing
// state override, transport error, out of gas) before that lane's batched path
// is turned off for this process. A single success resets that lane's streak.
// Each failed decide still falls back to the per-quote path, so this only
// saves the wasted round trip on a gateway that never supports it.
const QUOTE_BATCH_MAX_FAIL_STREAK = 3;
const SWEEP_MIN_EDGE_BPS = 20;
// Keep the inventory buffer below the 20bps entry floor: the unused
// balance fraction is a direct cost, while the executor minProfit still
// protects principal if the quote moves against us.
const SWEEP_BUFFER_BPS = 10n;
const SWEEP_GAS_UNITS = 500_000n;
// The executor is immutable and owner-only, so a bounded allowance only adds
// re-approval transactions and can exhaust inside one 360-block epoch.
const SWEEP_APPROVAL_UNITS = maxUint256;

let flashAddr: Address | null = null;
let flashDeploySent = false;
let flashDeployAttempts = 0;
let flashNonceFrom = 0;
let flashScanLeft = 0;
// Only mark restoration loaded after a definitive result so transient RPC failures can retry.
let flashStateLoaded = false;
let flashRestoreTries = 0;
let flashRestoreTriedRound = -1;
let flashPremiumBps: bigint | null = null;
let flashRouteSentKey: string | null = null;
let flashRouteSentRound = -1;
let sweepAddr: Address | null = null;
let sweepAllowanceReadyAddr: Address | null = null;
let sweepDeploySent = false;
let sweepDeployAttempts = 0;
let sweepNonceFrom = 0;
let sweepScanLeft = 0;
const sweepApproveSentRounds = new Map<string, number>();
let sweepRouteSentKey: string | null = null;
let sweepRouteSentRound = -1;
const quoteBatchFailStreak = new Map<string, number>();
const quoteBatchDisabled = new Set<string>();

export function resetFlashCrossVenueForTest(): void {
  flashAddr = null;
  flashDeploySent = false;
  flashDeployAttempts = 0;
  flashNonceFrom = 0;
  flashScanLeft = 0;
  flashStateLoaded = false;
  flashRestoreTries = 0;
  flashRestoreTriedRound = -1;
  flashPremiumBps = null;
  flashRouteSentKey = null;
  flashRouteSentRound = -1;
  sweepAddr = null;
  sweepAllowanceReadyAddr = null;
  sweepDeploySent = false;
  sweepDeployAttempts = 0;
  sweepNonceFrom = 0;
  sweepScanLeft = 0;
  sweepApproveSentRounds.clear();
  sweepRouteSentKey = null;
  sweepRouteSentRound = -1;
  sweepStateLoaded = false;
  sweepRestoreTries = 0;
  sweepRestoreTriedRound = -1;
  quoteBatchFailStreak.clear();
  quoteBatchDisabled.clear();
}

function num(v: string | undefined, d: number): number {
  const n = v === undefined ? d : Number(v);
  return Number.isFinite(n) ? n : d;
}
const FLASH_ON = process.env.ASCON_FLASH_ARB !== "0";
const SWEEP_ON = process.env.ASCON_INVENTORY_SWEEP !== "0";
const SWEEP_MIN_NET_USD = num(process.env.ASCON_INVENTORY_SWEEP_MIN_NET_USD, 1);
const FLASH_MIN_PROFIT_USD = num(process.env.ASCON_FLASH_MIN_PROFIT_USD, 15);
const FLASH_MIN_PROFIT_UNITS = BigInt(
  Math.max(1, Math.floor(FLASH_MIN_PROFIT_USD)),
) * USDC_SCALE;

function venueMeta(base: string, kind: VenueKind): VenueMeta | null {
  if (kind === "uniswap") {
    const leg = MARKET_LEGS.uniswap?.[base];
    if (!leg || !UNISWAP.swapRouter || !UNISWAP.quoterV2) return null;
    return {
      kind,
      router: UNISWAP.swapRouter,
      quoter: UNISWAP.quoterV2,
      fee: leg.fee,
    };
  }
  if (kind === "balancer") {
    const leg = MARKET_LEGS.balancer?.[base];
    if (!leg || leg.stable.toLowerCase() !== TOKENS.USDC.address.toLowerCase())
      return null;
    return {
      kind,
      vault: BALANCER.vault,
      queries: BALANCER.queries,
      poolId: leg.poolId,
    };
  }
  const leg = MARKET_LEGS.curve?.[base];
  if (!leg || leg.stable.toLowerCase() !== TOKENS.USDC.address.toLowerCase())
    return null;
  return {
    kind,
    pool: leg.pool,
    baseIndex: leg.baseIndex,
    quoteIndex: leg.quoteIndex,
  };
}

function rankedCandidates(
  views: MarketView[],
  minEdgeBps = MIN_EDGE_BPS,
  subtractFees = true,
): Candidate[] {
  const out: Candidate[] = [];
  for (const view of views) {
    const baseToken = TOKENS[view.base]?.address;
    if (!baseToken || view.venues.length < 2) continue;
    const metas = view.venues
      .map((v) => ({ v, m: venueMeta(view.base, v.protocol) }))
      .filter((x): x is { v: MarketView["venues"][number]; m: VenueMeta } => !!x.m);
    for (const cheap of metas) {
      for (const rich of metas) {
        if (cheap.m === rich.m || rich.v.price <= cheap.v.price) continue;
        const spread = rich.v.price / cheap.v.price - 1;
        const netEdge = spread - (subtractFees ? (cheap.v.feeBps + rich.v.feeBps) / 10_000 : 0);
        if (netEdge * 10_000 < minEdgeBps) continue;
        out.push({
          base: view.base,
          baseToken,
          cheap: cheap.m,
          rich: rich.m,
          spread,
          netEdge,
        });
      }
    }
  }
  return out.sort((a, b) => b.netEdge - a.netEdge);
}

async function quote(
  ctx: AgentContext,
  venue: VenueMeta,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): Promise<bigint | null> {
  try {
    if (venue.kind === "uniswap") {
      const ret = await ctx.publicClient.readContract({
        address: venue.quoter,
        abi: quoterAbi,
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
      return (ret as readonly bigint[])[0];
    }
    if (venue.kind === "curve") {
      const buying = tokenIn === TOKENS.USDC.address;
      return (await ctx.publicClient.readContract({
        address: venue.pool,
        abi: curveAbi,
        functionName: "get_dy",
        args: [
          BigInt(buying ? venue.quoteIndex : venue.baseIndex),
          BigInt(buying ? venue.baseIndex : venue.quoteIndex),
          amountIn,
        ],
      })) as bigint;
    }
    return (await ctx.publicClient.readContract({
      address: venue.queries,
      abi: balancerQueriesAbi,
      functionName: "querySwap",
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
          sender: zeroAddress,
          fromInternalBalance: false,
          recipient: zeroAddress,
          toInternalBalance: false,
        },
      ],
    })) as bigint;
  } catch {
    return null;
  }
}

export async function quoteVenueExact(
  ctx: AgentContext,
  base: string,
  protocol: VenueKind,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): Promise<bigint | null> {
  const venue = venueMeta(base, protocol);
  if (!venue || !ctx.publicClient) return null;
  return quote(ctx, venue, tokenIn, tokenOut, amountIn);
}

// The exact calldata quote() sends, for the batched chain path.
export function quoteCall(
  venue: VenueMeta,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): QuoteCall {
  if (venue.kind === "uniswap") {
    return {
      to: venue.quoter,
      data: encodeFunctionData({
        abi: quoterAbi,
        functionName: "quoteExactInputSingle",
        args: [{ tokenIn, tokenOut, amountIn, fee: venue.fee, sqrtPriceLimitX96: 0n }],
      }),
    };
  }
  if (venue.kind === "curve") {
    const buying = tokenIn === TOKENS.USDC.address;
    return {
      to: venue.pool,
      data: encodeFunctionData({
        abi: curveAbi,
        functionName: "get_dy",
        args: [
          BigInt(buying ? venue.quoteIndex : venue.baseIndex),
          BigInt(buying ? venue.baseIndex : venue.quoteIndex),
          amountIn,
        ],
      }),
    };
  }
  return {
    to: venue.queries,
    data: encodeFunctionData({
      abi: balancerQueriesAbi,
      functionName: "querySwap",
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
          sender: zeroAddress,
          fromInternalBalance: false,
          recipient: zeroAddress,
          toInternalBalance: false,
        },
      ],
    }),
  };
}

type ChainQuote = { c: Candidate; amount: bigint; buyOut: bigint; sellOut: bigint };

function quoteBatchOn(lane: string): boolean {
  return process.env.ASCON_FLASH_QUOTE_BATCH !== "0" && !quoteBatchDisabled.has(lane);
}

// Batched buy -> dependent sell quotes. Returns "unavailable" when every
// batch call failed as a whole (or no chain could be built), so the caller can fall back to the per-quote path; a
// venue revert inside a chain is a skipped chain, exactly like quote()
// returning null. sellIn is buyOut less bufferBps with the same integer
// floor the per-quote path uses, computed inside the call.
async function batchChainQuotes(
  ctx: AgentContext,
  candidatePool: Candidate[],
  sizes: bigint[],
  bufferBps: bigint,
  signals: Record<string, number>,
  signalPrefix: string,
): Promise<(ChainQuote | null)[] | "unavailable"> {
  const reqs: { c: Candidate; amount: bigint; chain: QuoteChain }[] = [];
  for (const c of candidatePool) {
    const sellAmountOffset = amountWordOffset(
      (a) => quoteCall(c.rich, c.baseToken, TOKENS.USDC.address, a).data,
    );
    if (sellAmountOffset === null) continue;
    for (const amount of sizes) {
      reqs.push({
        c,
        amount,
        chain: {
          buy: quoteCall(c.cheap, TOKENS.USDC.address, c.baseToken, amount),
          // Placeholder amount; the batch call patches in the resized sell.
          sell: quoteCall(c.rich, c.baseToken, TOKENS.USDC.address, 1n),
          sellAmountOffset,
        },
      });
    }
  }
  if (reqs.length === 0) return "unavailable";
  const res = await runQuoteChains(
    ctx.publicClient as unknown as QuoteChainCaller,
    reqs.map((r) => r.chain),
    bufferBps,
  );
  if (res.calls > 0 && res.failedCalls === res.calls) {
    const failStreak = (quoteBatchFailStreak.get(signalPrefix) ?? 0) + 1;
    quoteBatchFailStreak.set(signalPrefix, failStreak);
    signals[`${signalPrefix}QuoteBatchFailed`] = 1;
    if (failStreak >= QUOTE_BATCH_MAX_FAIL_STREAK) {
      quoteBatchDisabled.add(signalPrefix);
      signals.quoteBatchDisabled = 1;
    }
    return "unavailable";
  }
  quoteBatchFailStreak.set(signalPrefix, 0);
  signals[`${signalPrefix}QuoteBatch`] = res.calls;
  return reqs.map((r, i) => {
    const out = res.outcomes[i];
    return out?.ok
      ? { c: r.c, amount: r.amount, buyOut: out.baseOut, sellOut: out.usdcOut }
      : null;
  });
}

function approveCall(token: Address, spender: Address, amount: bigint): RawTx {
  return {
    to: token,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [spender, amount],
    }),
  };
}

function legCalls(
  venue: VenueMeta,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  minOut: bigint,
  executor: Address,
  deadline: bigint,
): RawTx[] {
  if (venue.kind === "uniswap") {
    return [
      approveCall(tokenIn, venue.router, amountIn),
      {
        to: venue.router,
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
  if (venue.kind === "curve") {
    const buying = tokenIn === TOKENS.USDC.address;
    return [
      approveCall(tokenIn, venue.pool, amountIn),
      {
        to: venue.pool,
        data: encodeFunctionData({
          abi: curveAbi,
          functionName: "exchange",
          args: [
            BigInt(buying ? venue.quoteIndex : venue.baseIndex),
            BigInt(buying ? venue.baseIndex : venue.quoteIndex),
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
      to: venue.vault,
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
          minOut,
          deadline,
        ],
      }),
    },
  ];
}

async function deployOrFind(
  obs: AgentObservation,
  ctx: AgentContext,
  signals: Record<string, number>,
): Promise<AgentAction | null> {
  if (flashAddr) return null;
  if (!flashStateLoaded && flashRestoreTriedRound === obs.round) {
    signals.flashRestoreRetry = flashRestoreTries;
    return null;
  }
  if (!flashStateLoaded) {
    const cached = readExecutorStateAddress("flash-executor.json", obs.runId);
    if (!cached || !ctx.publicClient) {
      flashStateLoaded = true;
    } else {
      flashRestoreTriedRound = obs.round;
      let verified: readonly unknown[] | null = null;
      try {
        verified = await raceAbort(
          Promise.all([
            ctx.publicClient.readContract({ address: cached, abi: flashExecutorViewAbi, functionName: "owner" }),
            ctx.publicClient.readContract({ address: cached, abi: flashExecutorViewAbi, functionName: "aavePool" }),
            ctx.publicClient.readContract({ address: cached, abi: flashExecutorViewAbi, functionName: "usdc" }),
          ]),
          900,
        );
      } catch {
        // Transient RPC failures are retried before considering a new deployment.
      }
      if (verified === null) {
        flashRestoreTries++;
        signals.flashRestoreRetry = flashRestoreTries;
        if (flashRestoreTries < EXECUTOR_RESTORE_MAX_TRIES) return null;
        flashStateLoaded = true;
        signals.flashRestoreGaveUp = 1;
        ctx.log({
          round: obs.round,
          reason: `flash executor restore gave up after ${flashRestoreTries} tries at ${cached}`,
          signals,
        });
      } else {
        flashStateLoaded = true;
        const [owner, pool, usdc] = verified;
        if (
          (owner as Address).toLowerCase() === ctx.address.toLowerCase() &&
          (pool as Address).toLowerCase() === AAVE.Pool.toLowerCase() &&
          (usdc as Address).toLowerCase() === TOKENS.USDC.address.toLowerCase()
        ) {
          flashAddr = cached;
          signals.flashExecutor = 1;
          ctx.log({ round: obs.round, reason: `flash executor restored at ${cached}`, signals });
          return null;
        }
      }
    }
  }
  if (!flashDeploySent && flashDeployAttempts < DEPLOY_MAX_ATTEMPTS) {
    if (ctx.publicClient) {
      const nonce = await raceAbort(currentNonce(ctx.publicClient, ctx.address as Address).catch(() => null), 600);
      if (nonce === null) return null;
      flashNonceFrom = nonce;
    }
    flashDeploySent = true;
    flashDeployAttempts++;
    flashScanLeft = DEPLOY_SCAN_ROUNDS;
    signals.flashDeploy = 1;
    try {
      return deployAction("ArbFlashExecutor", [AAVE.Pool, TOKENS.USDC.address], {
        reason: "deploy ArbFlashExecutor (flash-funded cross-venue arb)",
        maxPriorityFeePerGasWei: obs.limits.defaultPriorityFeePerGasWei,
      }) as unknown as AgentAction;
    } catch {
      // Docker self-test images omit forge artifacts even though submission
      // bundles carry them. A missing artifact must disable only this module,
      // not throw the whole strategy into decide-error backoff.
      signals.flashArtifactMissing = 1;
      flashDeploySent = false;
      flashDeployAttempts = DEPLOY_MAX_ATTEMPTS;
      return null;
    }
  }
  if (flashDeploySent && flashScanLeft > 0 && ctx.publicClient) {
    const nonce = await raceAbort(currentNonce(ctx.publicClient, ctx.address as Address).catch(() => null), 600);
    if (nonce === null) return null;
    const found = await raceAbort(
      findDeployedContracts(ctx.publicClient, ctx.address as Address, {
        fromNonce: flashNonceFrom,
        toNonce: Math.max(flashNonceFrom, nonce + 1),
      }).catch(() => null),
      1_200,
    );
    if (found === null) return null;
    flashScanLeft--;
    for (const addr of found) {
      try {
        // AtomicRedeem exposes the same owner/aavePool/usdc immutables. It is
        // the one contract this strategy may deploy in the same nonce window,
        // so reject that shape explicitly before binding the flash executor.
        const probe = await raceAbort(
          Promise.all([
            ctx.publicClient.readContract({
              address: addr,
              abi: atomicRedeemViewAbi,
              functionName: "weth",
            }).then(() => true).catch(() => false),
            ctx.publicClient.readContract({
              address: addr,
              abi: flashExecutorViewAbi,
              functionName: "owner",
            }).catch(() => null),
            ctx.publicClient.readContract({
              address: addr,
              abi: flashExecutorViewAbi,
              functionName: "aavePool",
            }).catch(() => null),
            ctx.publicClient.readContract({
              address: addr,
              abi: flashExecutorViewAbi,
              functionName: "usdc",
            }).catch(() => null),
          ]),
          900,
        );
        if (probe === null) continue;
        const [looksAtomic, owner, pool, usdc] = probe;
        if (looksAtomic) continue;
        if (
          (owner as Address).toLowerCase() === ctx.address.toLowerCase() &&
          (pool as Address).toLowerCase() === AAVE.Pool.toLowerCase() &&
          (usdc as Address).toLowerCase() === TOKENS.USDC.address.toLowerCase()
        ) {
          flashAddr = addr;
          writeExecutorStateAddress("flash-executor.json", obs.runId, addr);
          signals.flashExecutor = 1;
          ctx.log({ round: obs.round, reason: `flash executor live at ${flashAddr}`, signals });
          break;
        }
      } catch {
        // Another deployed contract (for example AtomicRedeem) does not expose
        // this shape; keep scanning rather than binding the wrong address.
      }
    }
    if (!flashAddr && flashScanLeft === 0) {
      flashDeploySent = false;
    }
  }
  return null;
}

function stateRunId(runId: string): string {
  return runId || "";
}

function stateRunIdMatches(stored: string | undefined, runId: string): boolean {
  const current = stateRunId(runId);
  // Keep chain-free test doubles compatible with legacy unscoped files;
  // production observations always have a non-empty id and compare strictly.
  return stored === current || (current === "" && stored === undefined);
}

function executorStatePath(name: string): string | null {
  const dir = process.env.ERIS_AGENT_STATE_DIR;
  return dir === undefined || dir === "" ? null : join(dir, name);
}

function readExecutorStateAddress(name: string, runId: string): Address | null {
  const path = executorStatePath(name);
  if (path === null) return null;
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as {
      runId?: string;
      address?: string;
    };
    // Executor addresses are chain-local. The state directory persists across
    // epoch resets, so only restore an address written by this run.
    if (!stateRunIdMatches(value.runId, runId)) return null;
    return typeof value.address === "string" && /^0x[0-9a-fA-F]{40}$/.test(value.address)
      ? (value.address as Address)
      : null;
  } catch {
    return null;
  }
}

function writeExecutorStateAddress(name: string, runId: string, address: Address): void {
  const path = executorStatePath(name);
  if (path === null) return;
  try {
    writeFileSync(path, JSON.stringify({ runId: stateRunId(runId), address }) + "\n");
  } catch {
    // Contract persistence is an optimization; never stall the decide path.
  }
}

// Only mark restoration loaded after a definitive result so transient RPC failures can retry.
let sweepStateLoaded = false;
let sweepRestoreTries = 0;
let sweepRestoreTriedRound = -1;

export async function resolveSweepExecutorAddress(
  obs: AgentObservation,
  ctx: AgentContext,
  signals: Record<string, number>,
): Promise<Address | null> {
  if (sweepAddr || sweepStateLoaded) return sweepAddr;
  if (sweepRestoreTriedRound === obs.round) {
    signals.inventorySweepRestoreTimedOut = 1;
    return null;
  }
  const cached = readExecutorStateAddress("sweep-executor.json", obs.runId);
  if (!cached || !ctx.publicClient) {
    sweepStateLoaded = true;
    return null;
  }

  sweepRestoreTriedRound = obs.round;
  let owner: unknown = null;
  let restoreFailed = false;
  try {
    owner = await raceAbort(
      ctx.publicClient.readContract({
        address: cached,
        abi: sweepExecutorAbi,
        functionName: "owner",
      }),
      600,
    );
    restoreFailed = owner === null;
  } catch {
    restoreFailed = true;
  }
  if (restoreFailed) {
    sweepRestoreTries++;
    signals.inventorySweepRestoreTimedOut = 1;
    if (sweepRestoreTries < EXECUTOR_RESTORE_MAX_TRIES) return null;
    sweepStateLoaded = true;
    delete signals.inventorySweepRestoreTimedOut;
    signals.inventorySweepRestoreGaveUp = 1;
    ctx.log({
      round: obs.round,
      reason: `inventory sweep executor restore gave up after ${sweepRestoreTries} tries at ${cached}`,
      signals,
    });
    return null;
  }

  sweepStateLoaded = true;
  if (typeof owner === "string" && owner.toLowerCase() === ctx.address.toLowerCase()) {
    sweepAddr = cached;
    signals.inventorySweepExecutor = 1;
    ctx.log({
      round: obs.round,
      reason: `inventory sweep executor restored at ${cached}`,
      signals,
    });
  }
  return sweepAddr;
}

async function deployOrFindSweep(
  obs: AgentObservation,
  ctx: AgentContext,
  signals: Record<string, number>,
): Promise<AgentAction | null> {
  if (sweepAddr) return null;
  if (!sweepStateLoaded) {
    if (!signals.inventorySweepRestoreTimedOut) {
      await resolveSweepExecutorAddress(obs, ctx, signals);
    }
    if (!sweepStateLoaded && !sweepAddr) return null;
  }
  if (sweepAddr) return null;
  if (!sweepDeploySent && sweepDeployAttempts < DEPLOY_MAX_ATTEMPTS) {
    if (ctx.publicClient) {
      const nonce = await raceAbort(currentNonce(ctx.publicClient, ctx.address as Address).catch(() => null), 600);
      if (nonce === null) return null;
      sweepNonceFrom = nonce;
    }
    sweepDeploySent = true;
    sweepDeployAttempts++;
    sweepScanLeft = DEPLOY_SCAN_ROUNDS;
    signals.inventorySweepDeploy = 1;
    try {
      return deployAction("SweepExecutor", [], {
        reason: "deploy SweepExecutor (inventory atomic cross-venue arb)",
        maxPriorityFeePerGasWei: obs.limits.defaultPriorityFeePerGasWei,
      }) as unknown as AgentAction;
    } catch {
      signals.inventorySweepArtifactMissing = 1;
      sweepDeploySent = false;
      sweepDeployAttempts = DEPLOY_MAX_ATTEMPTS;
      return null;
    }
  }
  if (!sweepDeploySent || sweepScanLeft <= 0 || !ctx.publicClient) return null;
  const nonce = await raceAbort(currentNonce(ctx.publicClient, ctx.address as Address).catch(() => null), 600);
  if (nonce === null) return null;
  const found = await raceAbort(
    findDeployedContracts(ctx.publicClient, ctx.address as Address, {
      fromNonce: sweepNonceFrom,
      toNonce: Math.max(sweepNonceFrom, nonce + 1),
    }).catch(() => null),
    1_200,
  );
  if (found === null) return null;
  sweepScanLeft--;
  for (const addr of found) {
    try {
      // Flash/AtomicRedeem have Aave-shaped accessors. SweepExecutor only
      // exposes owner(), so reject those shapes before binding it.
      const probe = await raceAbort(
        Promise.all([
          ctx.publicClient.readContract({
            address: addr,
            abi: atomicRedeemViewAbi,
            functionName: "weth",
          }).then(() => true).catch(() => false),
          ctx.publicClient.readContract({
            address: addr,
            abi: flashExecutorViewAbi,
            functionName: "aavePool",
          }).then(() => true).catch(() => false),
          ctx.publicClient.readContract({
            address: addr,
            abi: sweepExecutorAbi,
            functionName: "owner",
          }).catch(() => null),
        ]),
        900,
      );
      if (probe === null) continue;
      const [looksAtomic, looksFlash, owner] = probe;
      if (looksAtomic || looksFlash) continue;
      if ((owner as Address).toLowerCase() === ctx.address.toLowerCase()) {
        sweepAddr = addr;
        writeExecutorStateAddress("sweep-executor.json", obs.runId, addr);
        signals.inventorySweepExecutor = 1;
        ctx.log({ round: obs.round, reason: `inventory sweep executor live at ${sweepAddr}`, signals });
        break;
      }
    } catch {
      // Keep scanning; deployment reads are best-effort while the tx is pending.
    }
  }
  if (!sweepAddr && sweepScanLeft === 0) sweepDeploySent = false;
  return null;
}

export async function sweepExecutorDeployAction(
  obs: AgentObservation,
  ctx: AgentContext,
  signals: Record<string, number>,
): Promise<AgentAction | null> {
  return deployOrFindSweep(obs, ctx, signals);
}

export async function sweepApprovalAction(
  obs: AgentObservation,
  ctx: AgentContext,
  token: Address,
  units: bigint,
  allowanceStatus?: { ready: boolean },
): Promise<AgentAction | null> {
  if (allowanceStatus) allowanceStatus.ready = false;
  if (!sweepAddr || !ctx.publicClient) return null;
  let allowance: bigint;
  try {
    const value = await raceAbort(
      ctx.publicClient.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "allowance",
        args: [ctx.address as Address, sweepAddr],
      }) as Promise<bigint>,
      600,
    );
    if (value === null) return null;
    allowance = value;
  } catch {
    return null;
  }
  if (allowance >= units / 2n) {
    if (allowanceStatus) allowanceStatus.ready = true;
    return null;
  }
  // The approval is visible only one block later. Suppress duplicates while
  // the first one is in flight instead of spending several approval txs.
  const tokenKey = token.toLowerCase();
  const sentRound = sweepApproveSentRounds.get(tokenKey) ?? -1;
  if (sentRound >= 0 && obs.round <= sentRound + 1) return null;
  sweepApproveSentRounds.set(tokenKey, obs.round);
  return {
    type: "rawTx",
    tx: {
      to: token,
      data: encodeFunctionData({
        abi: erc20Abi,
        functionName: "approve",
        args: [sweepAddr, units],
      }),
    },
    maxPriorityFeePerGasWei: obs.limits.defaultPriorityFeePerGasWei,
  } as unknown as AgentAction;
}

// Inventory-funded atomic cross-venue sweep. This is the production-shaped
// port of the band-taker small/high-frequency sweep lane: fixed clips, exact
// venue quotes, a low edge floor, atomic principal+profit enforcement, and a
// one-block route dedupe. It runs after the flash route check so the proven
// fast path is not delayed; when flash is unavailable this captures smaller
// positive edges that do not cover the flash premium.
export async function inventorySweepAction(
  obs: AgentObservation,
  ctx: AgentContext,
  views: MarketView[],
  signals: Record<string, number>,
  revertSuppressed: boolean,
  competitiveBid: (
    obs: AgentObservation,
    profitUsdc: number,
    wethFair: number,
    signals: Record<string, number>,
    gasUnits?: bigint,
  ) => bigint,
  decideStartedAt?: number,
): Promise<{ action: AgentAction; reason: string } | null> {
  if (!SWEEP_ON || revertSuppressed || !ctx.publicClient) return null;
  const startedAt = decideStartedAt ?? Date.now();
  if (obs.blocksRemaining !== undefined && obs.blocksRemaining < 6) return null;
  // The sweep floor is the band-taker gross-spread floor. Exact venue quotes
  // already price fees/impact; subtracting them again here would make the
  // proven 20-40bps small-sweep band unreachable.
  const candidates = rankedCandidates(views, SWEEP_MIN_EDGE_BPS, false);
  if (candidates.length === 0) return null;

  await resolveSweepExecutorAddress(obs, ctx, signals);
  if (signals.inventorySweepRestoreTimedOut) return null;

  const deploymentAction = await deployOrFindSweep(obs, ctx, signals);
  if (deploymentAction) return { action: deploymentAction, reason: "deploy inventory sweep executor" };
  if (!sweepAddr) return null;

  const allowanceStatus = { ready: false };
  const approvalAction = await sweepApprovalAction(
    obs,
    ctx,
    TOKENS.USDC.address,
    SWEEP_APPROVAL_UNITS,
    allowanceStatus,
  );
  sweepAllowanceReadyAddr = allowanceStatus.ready ? sweepAddr : null;
  if (approvalAction) return { action: approvalAction, reason: "approve inventory sweep executor" };

  const usdcBal = BigInt(obs.balances.usdcUnits);
  const maxAmount = usdcBal < INVENTORY_SWEEP_MAX_USDC_UNITS ? usdcBal : INVENTORY_SWEEP_MAX_USDC_UNITS;
  const ladder = (usd: number[]) =>
    usd.map((x) => BigInt(x) * USDC_SCALE).filter((x) => x <= maxAmount);
  const sizes = ladder(INVENTORY_SWEEP_SIZES_USD);
  if (sizes.length === 0) return null;
  const batchCandidatePool = candidates.slice(0, INVENTORY_SWEEP_BATCH_CANDIDATES);
  const legacyCandidatePool = candidates.slice(0, 1);

  // Do not start a fresh quote wave late in the runtime's 5s decide budget:
  // a timed-out worker reload resets module state and costs far more than one
  // skipped sweep opportunity.
  if (Date.now() - startedAt > 2_500) {
    signals.inventorySweepLate = 1;
    return null;
  }
  const sweepPlan = (q: ChainQuote | null): FlashPlan | null => {
    if (!q) return null;
    const sellIn = (q.buyOut * (BPS - SWEEP_BUFFER_BPS)) / BPS;
    const profitRaw = q.sellOut - q.amount;
    if (profitRaw <= 0n) return null;
    return { ...q, sellIn, profitUsdc: Number(profitRaw) / 1e6 };
  };
  let quoted: (FlashPlan | null)[] | null = null;
  if (quoteBatchOn("inventorySweep")) {
    const batched = await raceAbort(
      batchChainQuotes(
        ctx,
        batchCandidatePool,
        ladder(INVENTORY_SWEEP_BATCH_SIZES_USD),
        SWEEP_BUFFER_BPS,
        signals,
        "inventorySweep",
      ),
      Math.max(250, 3_400 - (Date.now() - startedAt)),
    );
    if (batched === null) {
      signals.inventorySweepLate = 1;
      return null;
    }
    if (batched !== "unavailable") quoted = batched.map(sweepPlan);
  }
  if (quoted === null) {
    if (Date.now() - startedAt > 2_500) {
      signals.inventorySweepLate = 1;
      return null;
    }
    const legacy = await raceAbort(
      Promise.all(
        legacyCandidatePool.flatMap((c) =>
          sizes.map(async (amount): Promise<FlashPlan | null> => {
            const buyOut = await quote(ctx, c.cheap, TOKENS.USDC.address, c.baseToken, amount);
            if (!buyOut || buyOut <= 0n) return null;
            const sellIn = (buyOut * (BPS - SWEEP_BUFFER_BPS)) / BPS;
            const sellOut = await quote(ctx, c.rich, c.baseToken, TOKENS.USDC.address, sellIn);
            if (!sellOut || sellOut <= 0n) return null;
            return sweepPlan({ c, amount, buyOut, sellOut });
          }),
        ),
      ),
      Math.max(250, 3_400 - (Date.now() - startedAt)),
    );
    if (legacy === null) {
      signals.inventorySweepLate = 1;
      return null;
    }
    quoted = legacy;
  }
  const plan = quoted
    .filter((x): x is FlashPlan => !!x)
    .sort((a, b) => b.profitUsdc - a.profitUsdc)[0];
  if (!plan) return null;

  const routeKey = `sweep:${plan.c.base}:${plan.c.cheap.kind}->${plan.c.rich.kind}`;
  if (sweepRouteSentKey === routeKey && obs.round <= sweepRouteSentRound + 1) return null;

  const latestBlock = await raceAbort(
    ctx.publicClient.getBlock(),
    Math.max(150, 3_700 - (Date.now() - startedAt)),
  );
  if (latestBlock === null) {
    signals.inventorySweepLate = 1;
    return null;
  }
  const baseFee = latestBlock.baseFeePerGas ?? 0n;
  const deadline = latestBlock.timestamp + 60n;
  const fee = competitiveBid(
    obs,
    plan.profitUsdc,
    obs.fairPriceUsdcPerWeth,
    signals,
    SWEEP_GAS_UNITS,
  );
  const gasCostUsdc =
    (Number(SWEEP_GAS_UNITS * (fee + baseFee)) / 1e18) * obs.fairPriceUsdcPerWeth;
  const requiredProfitUsd = SWEEP_MIN_NET_USD + gasCostUsdc;
  if (!(plan.profitUsdc > requiredProfitUsd)) return null;
  const minProfit = BigInt(Math.ceil(requiredProfitUsd * 1e6));

  const calls = [
    ...legCalls(
      plan.c.cheap,
      TOKENS.USDC.address,
      plan.c.baseToken,
      plan.amount,
      plan.sellIn,
      sweepAddr,
      deadline,
    ),
    ...legCalls(
      plan.c.rich,
      plan.c.baseToken,
      TOKENS.USDC.address,
      plan.sellIn,
      (plan.sellOut * (BPS - SWEEP_BUFFER_BPS)) / BPS,
      sweepAddr,
      deadline,
    ),
  ];
  const args = [
    calls.map((x) => ({ target: x.to, data: x.data })),
    TOKENS.USDC.address,
    plan.amount,
    TOKENS.USDC.address,
    minProfit,
    [plan.c.baseToken],
  ] as const;
  if (Date.now() - startedAt > 3_800) {
    signals.inventorySweepLate = 1;
    return null;
  }
  try {
    const sim = await raceAbort(
      ctx.publicClient.simulateContract({
        account: ctx.address as Address,
        address: sweepAddr,
        abi: sweepExecutorAbi,
        functionName: "execute",
        args,
      }),
      Math.max(150, 4_300 - (Date.now() - startedAt)),
    );
    if (sim === null) {
      signals.inventorySweepLate = 1;
      return null;
    }
    const r = sim.result as unknown;
    const ok = Array.isArray(r) ? (r[0] as boolean) : (r as { ok: boolean }).ok;
    if (!ok) {
      signals.inventorySweepSimNoop = 1;
      return null;
    }
  } catch {
    return null;
  }

  const data = encodeFunctionData({
    abi: sweepExecutorAbi,
    functionName: "execute",
    args,
  });
  signals.inventorySweepSizeUsd = Number(plan.amount) / 1e6;
  signals.inventorySweepProfitUsd = plan.profitUsdc;
  sweepRouteSentKey = routeKey;
  sweepRouteSentRound = obs.round;
  return {
    action: {
      type: "rawBundle",
      txs: [{ to: sweepAddr, data }],
      maxPriorityFeePerGasWei: fee.toString(),
    } as AgentAction,
    reason: `inventory sweep ${plan.c.base} ${(Number(plan.amount) / 1e6).toFixed(0)} USDC ${plan.c.cheap.kind}->${plan.c.rich.kind} est +$${plan.profitUsdc.toFixed(2)}`,
  };
}

async function raceAbort<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  if (ms <= 0) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function flashCrossVenueAction(
  obs: AgentObservation,
  ctx: AgentContext,
  views: MarketView[],
  signals: Record<string, number>,
  revertSuppressed: boolean,
  competitiveBid: (
    obs: AgentObservation,
    profitUsdc: number,
    wethFair: number,
    signals: Record<string, number>,
    gasUnits?: bigint,
  ) => bigint,
  opts: { candidateRank?: number; enabled?: boolean; decideStartedAt?: number } = {},
): Promise<{ action: AgentAction; reason: string } | null> {
  if (opts.enabled === false || !FLASH_ON || revertSuppressed || !ctx.publicClient) return null;
  const startedAt = opts.decideStartedAt ?? Date.now();
  if (!obs.enabledProtocols.includes("aave") || obs.blocksRemaining !== undefined && obs.blocksRemaining < 8)
    return null;

  // Do not spend the deployment transaction in a market shape with no possible
  // cross-venue route at all (for example Aave plus only one exchange).
  const candidates = rankedCandidates(views);
  if (candidates.length === 0) return null;

  const deploymentAction = await deployOrFind(obs, ctx, signals);
  if (deploymentAction) return { action: deploymentAction, reason: "deploy flash executor" };
  if (!flashAddr) return null;

  if (flashPremiumBps === null) {
    try {
      const premium = await raceAbort(
        ctx.publicClient.readContract({
          address: AAVE.Pool,
          abi: aavePoolAbi,
          functionName: "FLASHLOAN_PREMIUM_TOTAL",
        }) as Promise<bigint>,
        600,
      );
      if (premium === null) return null;
      flashPremiumBps = premium;
    } catch {
      return null;
    }
  }

  const candidatePool = opts.candidateRank === undefined
    ? candidates.slice(0, 3)
    : candidates.slice(opts.candidateRank, opts.candidateRank + 1);
  if (candidatePool.length === 0) return null;
  const poolUsdcRaw = obs.protocols?.aave?.poolLiquidity?.USDC;
  if (!poolUsdcRaw || !/^[0-9]+$/.test(poolUsdcRaw)) return null;
  const usable = (BigInt(poolUsdcRaw) * (BPS - FLASH_LIQUIDITY_RESERVE_BPS)) / BPS;
  if (usable < FLASH_MIN_USDC_UNITS) return null;
  const maxAmount = usable < FLASH_MAX_USDC_UNITS ? usable : FLASH_MAX_USDC_UNITS;

  const walletUsdc = BigInt(obs.balances?.usdcUnits ?? "0");
  const sweepCovers = (amount: bigint): boolean =>
    sweepAddr !== null &&
    sweepAllowanceReadyAddr === sweepAddr &&
    amount <= walletUsdc &&
    amount <= INVENTORY_SWEEP_MAX_USDC_UNITS;
  const ladder = (usd: number[]) =>
    usd.map((x) => BigInt(x) * USDC_SCALE).filter((x) => x <= maxAmount);
  const sizes = ladder(FLASH_SIZE_LADDER_USD);
  if (sizes.length === 0) return null;

  const elapsedMs = Date.now() - startedAt;
  if (elapsedMs > 2_200) {
    signals.flashLate = 1;
    return null;
  }
  const flashPlan = (q: ChainQuote | null): FlashPlan | null => {
    if (!q) return null;
    const sellIn = (q.buyOut * (BPS - BUY_BUFFER_BPS)) / BPS;
    const premium = (q.amount * (flashPremiumBps ?? 0n)) / BPS;
    const profitRaw = q.sellOut - q.amount - premium;
    if (profitRaw <= 0n) return null;
    return {
      ...q,
      sellIn,
      profitUsdc: Number(profitRaw) / 1e6,
      premiumUsdc: Number(premium) / 1e6,
    };
  };
  let quoted: (FlashPlan | null)[] | null = null;
  if (quoteBatchOn("flash")) {
    const batched = await raceAbort(
      batchChainQuotes(
        ctx,
        candidatePool,
        ladder(FLASH_BATCH_LADDER_USD),
        BUY_BUFFER_BPS,
        signals,
        "flash",
      ),
      Math.max(250, 3_400 - elapsedMs),
    );
    if (batched === null) {
      signals.flashLate = 1;
      return null;
    }
    if (batched !== "unavailable") quoted = batched.map(flashPlan);
  }
  if (quoted === null) {
    // The per-quote fallback starts only while the original entry gate
    // would still have admitted it.
    if (Date.now() - startedAt > 2_200) {
      signals.flashLate = 1;
      return null;
    }
    const legacy = await raceAbort(
      Promise.all(
        candidatePool.flatMap((c) =>
          sizes.map(async (amount): Promise<FlashPlan | null> => {
            const buyOut = await quote(ctx, c.cheap, TOKENS.USDC.address, c.baseToken, amount);
            if (!buyOut || buyOut <= 0n) return null;
            const sellIn = (buyOut * (BPS - BUY_BUFFER_BPS)) / BPS;
            const sellOut = await quote(ctx, c.rich, c.baseToken, TOKENS.USDC.address, sellIn);
            if (!sellOut || sellOut <= 0n) return null;
            return flashPlan({ c, amount, buyOut, sellOut });
          }),
        ),
      ),
      Math.max(250, 3_400 - (Date.now() - startedAt)),
    );
    if (legacy === null) {
      signals.flashLate = 1;
      return null;
    }
    quoted = legacy;
  }
  if (Date.now() - startedAt > 3_700) {
    signals.flashLate = 1;
    return null;
  }
  const plan = quoted
    .filter((x): x is FlashPlan => !!x)
    .sort((a, b) => b.profitUsdc - a.profitUsdc)[0];
  if (!plan || plan.profitUsdc < Number(FLASH_MIN_PROFIT_UNITS / USDC_SCALE)) return null;

  // A landed flash transaction is only visible one or more blocks later. The
  // same cross-venue edge often persists into the next block, so without a
  // short local suppression window the runtime sends a duplicate while the
  // first rawBundle is still in flight.
  const routeKey = `${plan.c.base}:${plan.c.cheap.kind}->${plan.c.rich.kind}`;
  if (flashRouteSentKey === routeKey && obs.round <= flashRouteSentRound + 1)
    return null;

  // Chain timestamps in local epochs can diverge from wall-clock time (forked
  // state starts at the snapshot clock, then blocks are mined in real time).
  // Venue deadlines must therefore be relative to the chain, not Date.now().
  const latestBlock = await raceAbort(
    ctx.publicClient.getBlock(),
    Math.max(150, 4_250 - (Date.now() - startedAt)),
  );
  if (latestBlock === null) {
    signals.flashLate = 1;
    return null;
  }
  const deadline = latestBlock.timestamp + 60n;
  const calls = [
    ...legCalls(
      plan.c.cheap,
      TOKENS.USDC.address,
      plan.c.baseToken,
      plan.amount,
      (plan.buyOut * (BPS - BUY_BUFFER_BPS)) / BPS,
      flashAddr,
      deadline,
    ),
    ...legCalls(
      plan.c.rich,
      plan.c.baseToken,
      TOKENS.USDC.address,
      plan.sellIn,
      (plan.sellOut * (BPS - SELL_BUFFER_BPS)) / BPS,
      flashAddr,
      deadline,
    ),
  ];
  const baseFee = latestBlock.baseFeePerGas ?? 0n;
  let fee = competitiveBid(obs, plan.profitUsdc, obs.fairPriceUsdcPerWeth, signals, FLASH_GAS_UNITS);
  const reserveUsd = Number(FLASH_MIN_PROFIT_UNITS / USDC_SCALE);
  const baseCostUsdc =
    (Number(FLASH_GAS_UNITS * baseFee) / 1e18) * obs.fairPriceUsdcPerWeth;
  const profitAfterBaseAndReserve = plan.profitUsdc - reserveUsd - baseCostUsdc;
  if (!(profitAfterBaseAndReserve > 0)) return null;
  const maxPriorityNum =
    ((profitAfterBaseAndReserve / obs.fairPriceUsdcPerWeth) * 1e18) / Number(FLASH_GAS_UNITS);
  if (!Number.isFinite(maxPriorityNum)) return null;
  const maxPriorityWei = BigInt(Math.floor(maxPriorityNum));
  // competitiveBid adds a margin over the last observed competitor. If that
  // margin would consume the whole profit, use the largest affordable fee that
  // still strictly beats the observed competitor instead of discarding the
  // route outright.
  if (fee > maxPriorityWei) {
    const competitorMax = BigInt(obs.competition?.maxCompetitorPriorityFeeWei ?? "0");
    const minLimit = BigInt(obs.limits.defaultPriorityFeePerGasWei);
    const minViable = competitorMax + 1n > minLimit ? competitorMax + 1n : minLimit;
    if (maxPriorityWei < minViable) return null;
    fee = maxPriorityWei;
    signals.flashFeeTrimmed = 1;
  }
  const gasCostUsdc =
    (Number(FLASH_GAS_UNITS * (fee + baseFee)) / 1e18) * obs.fairPriceUsdcPerWeth;
  const requiredProfitUsd = reserveUsd + gasCostUsdc;
  // The executor's in-transaction floor must cover the priority fee we are
  // about to pay. Otherwise a quote can decay inside its slippage buffer, still
  // clear a small positive USDC floor, and lose money after gas.
  if (plan.profitUsdc < requiredProfitUsd) return null;

  // A covered flash rung is strictly dominated by the inventory sweep on the
  // same quote and slippage envelope: the sweep pays no flash premium and uses
  // less gas. Larger flash rungs can still win, so compare exact quoted plans instead of dropping the
  // small flash rung blindly. When the sweep wins, simulate and dispatch it
  // here; if that exact simulation fails, fall through to the flash plan.
  const sweepRouteBlocked = (c: Candidate): boolean =>
    sweepRouteSentKey === `sweep:${c.base}:${c.cheap.kind}->${c.rich.kind}` &&
    obs.round <= sweepRouteSentRound + 1;
  const covered = quoted
    .filter((x): x is FlashPlan => !!x && sweepCovers(x.amount) && !sweepRouteBlocked(x.c))
    .sort((a, b) =>
      (b.profitUsdc + (b.premiumUsdc ?? 0)) -
      (a.profitUsdc + (a.premiumUsdc ?? 0))
    )[0];
  if (covered && sweepAddr) {
    const sweepGasCostUsdc =
      (Number(SWEEP_GAS_UNITS * (fee + baseFee)) / 1e18) * obs.fairPriceUsdcPerWeth;
    const sweepNetUsdc =
      covered.profitUsdc + (covered.premiumUsdc ?? 0) - sweepGasCostUsdc;
    const flashNetUsdc = plan.profitUsdc - gasCostUsdc;
    if (sweepNetUsdc >= flashNetUsdc && Date.now() - startedAt <= 3_000) {
      const sweepSellIn = (covered.buyOut * (BPS - BUY_BUFFER_BPS)) / BPS;
      const sweepCalls = [
        ...legCalls(
          covered.c.cheap,
          TOKENS.USDC.address,
          covered.c.baseToken,
          covered.amount,
          (covered.buyOut * (BPS - BUY_BUFFER_BPS)) / BPS,
          sweepAddr,
          deadline,
        ),
        ...legCalls(
          covered.c.rich,
          covered.c.baseToken,
          TOKENS.USDC.address,
          sweepSellIn,
          (covered.sellOut * (BPS - SELL_BUFFER_BPS)) / BPS,
          sweepAddr,
          deadline,
        ),
      ];
      const sweepRequiredProfitUsd = SWEEP_MIN_NET_USD + sweepGasCostUsdc;
      const sweepMinProfit = BigInt(Math.ceil(sweepRequiredProfitUsd * 1e6));
      const sweepArgs = [
        sweepCalls.map((x) => ({ target: x.to, data: x.data })),
        TOKENS.USDC.address,
        covered.amount,
        TOKENS.USDC.address,
        sweepMinProfit,
        [covered.c.baseToken],
      ] as const;
      try {
        const sim = await raceAbort(
          ctx.publicClient.simulateContract({
            account: ctx.address as Address,
            address: sweepAddr,
            abi: sweepExecutorAbi,
            functionName: "execute",
            args: sweepArgs,
          }),
          Math.min(700, Math.max(120, 3_900 - (Date.now() - startedAt))),
        );
        if (sim !== null) {
          const r = sim.result as unknown;
          const ok = Array.isArray(r) ? (r[0] as boolean) : (r as { ok: boolean }).ok;
          if (ok) {
            const data = encodeFunctionData({
              abi: sweepExecutorAbi,
              functionName: "execute",
              args: sweepArgs,
            });
            signals.flashCoveredBySweep = 1;
            signals.inventorySweepSizeUsd = Number(covered.amount) / 1e6;
            signals.inventorySweepProfitUsd = covered.profitUsdc + (covered.premiumUsdc ?? 0);
            sweepRouteSentKey = `sweep:${covered.c.base}:${covered.c.cheap.kind}->${covered.c.rich.kind}`;
            sweepRouteSentRound = obs.round;
            flashRouteSentKey = `${covered.c.base}:${covered.c.cheap.kind}->${covered.c.rich.kind}`;
            flashRouteSentRound = obs.round;
            return {
              action: {
                type: "rawBundle",
                txs: [{ to: sweepAddr, data }],
                maxPriorityFeePerGasWei: fee.toString(),
              } as AgentAction,
              reason: `inventory sweep ${covered.c.base} ${(Number(covered.amount) / 1e6).toFixed(0)} USDC ${covered.c.cheap.kind}->${covered.c.rich.kind} est +$${(covered.profitUsdc + (covered.premiumUsdc ?? 0)).toFixed(2)}`,
            };
          }
          signals.flashCoveredSweepSimNoop = 1;
        } else {
          signals.flashCoveredSweepLate = 1;
        }
      } catch {
        signals.flashCoveredSweepSimRejected = 1;
      }
    }
  }

  const minProfit = BigInt(Math.ceil(requiredProfitUsd * 1e6));
  const runArgs = [
    calls.map((x) => ({ target: x.to, data: x.data })),
    plan.amount,
    TOKENS.USDC.address,
    minProfit,
    // Sweep the base-token residue back to the scored wallet. The fixed-size
    // sell leg intentionally uses the buffered minOut, so up to BUY_BUFFER_BPS
    // of bought base can remain in the executor. That residue is real value:
    // leaving it in the executor makes it invisible to the operator-side
    // scorer, while sweeping it only adds bounded inventory that later lanes
    // can manage. The USDC profit calculation already excludes the residue.
    [plan.c.baseToken],
  ] as const;
  if (Date.now() - startedAt > 4_100) {
    signals.flashLate = 1;
    return null;
  }
  // A quote can already be dead before dispatch. Simulate the exact flash run
  // once so those cases become zero-gas local skips rather than mined reverts;
  // the simulation cannot prevent later same-block movement, but it removes
  // the deterministic failure class and preserves the atomic minProfit gate.
  try {
    const sim = await raceAbort(
      ctx.publicClient.simulateContract({
        account: ctx.address as Address,
        address: flashAddr,
        abi: flashExecutorAbi,
        functionName: "run",
        args: runArgs,
      }),
      // Cap the final simulation itself: a hung read must not consume the
      // whole five-second decide budget after the quote wave already spent
      // most of it. One second is ample for the production-internal RPC and
      // still turns gateway congestion into a skip rather than a worker timeout.
      Math.min(1_000, Math.max(150, 4_800 - (Date.now() - startedAt))),
    );
    if (sim === null) {
      signals.flashLate = 1;
      return null;
    }
  } catch {
    signals.flashSimRejected = 1;
    return null;
  }
  const data = encodeFunctionData({
    abi: flashExecutorAbi,
    functionName: "run",
    args: runArgs,
  });
  signals.flashSizeUsd = Number(plan.amount) / 1e6;
  signals.flashProfitUsd = plan.profitUsdc;
  flashRouteSentKey = routeKey;
  flashRouteSentRound = obs.round;
  return {
    action: {
      type: "rawBundle",
      txs: [{ to: flashAddr, data }],
      maxPriorityFeePerGasWei: fee.toString(),
    } as AgentAction,
    reason: `flash ${plan.c.base} ${(Number(plan.amount) / 1e6).toFixed(0)} USDC ${plan.c.cheap.kind}->${plan.c.rich.kind} est +$${plan.profitUsdc.toFixed(2)}`,
  };
}
