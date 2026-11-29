// Opportunistic edges come from the vault redemption rate versus the pool quote, not a directional
// or carry assumption. Idle WETH is never staked; a discounted buy is redeemed in later decisions.
import {
  encodeFunctionData,
  parseAbi,
  parseUnits,
  type Address,
  type Hex,
} from "viem";
import type {
  AgentAction,
  AgentContext,
  AgentObservation,
  LstObservation,
} from "@eris/sdk";
import { LST, TOKENS } from "@eris/sdk/constants.js";
import { curveStableSwapNgAbi, lstVaultAbi } from "@eris/sdk/abis.js";
import {
  resolveSweepExecutorAddress,
  sweepApprovalAction,
} from "./flash-cross-venue.js";

const WAD = 10n ** 18n;
const BPS = 10_000n;
const PPM = 1_000_000n;
const erc20ApproveAbi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const sweepExecutorAbi = parseAbi([
  "function execute((address target, bytes data)[] calls, address pullToken, uint256 pullAmount, address profitToken, uint256 minProfit, address[] sweepTokens) returns (bool ok, uint256 profit)",
]);
let premiumRouteSentRound = -1;
let premiumRouteSentKey: string | null = null;

export type LstPendingKind = "claim" | "queue" | "premium" | "buy";

export type LstOpportunisticConfig = {
  enabled: boolean;
  premiumMinBps: number;
  discountMinBps: number;
  premiumSizesWethWei: bigint[];
  maxWethWei: bigint;
  wethReserveWei: bigint;
  poolShareBps: number;
  mintDriftPpm: bigint;
  sellBufferBps: number;
  minNetUsd: number;
  gasUnits: bigint;
  discountLifecycleGasUnits: bigint;
  queueMarginBlocks: number;
  minActionWei: bigint;
  pendingRounds: number;
  discountSlippageBps: number;
};

export type LstPrefilter = {
  quoted: boolean;
  premiumBps: number;
  buyEdgeBps: number;
};

export type LstNativeDecision =
  | { kind: "claim" }
  | { kind: "queue"; lstIn: bigint }
  | { kind: "buy"; wethIn: bigint };

type LstCall = { target: Address; data: Hex };

function envNumber(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const value = env[name];
  if (value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envWeth(
  env: Record<string, string | undefined>,
  name: string,
  fallback: bigint,
): bigint {
  const value = env[name];
  if (value === undefined) return fallback;
  try {
    const parsed = parseUnits(value, 18);
    return parsed >= 0n ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function envBigInt(
  env: Record<string, string | undefined>,
  name: string,
  fallback: bigint,
): bigint {
  const value = env[name];
  if (value === undefined) return fallback;
  try {
    const parsed = BigInt(value);
    return parsed >= 0n ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function envPremiumSizes(env: Record<string, string | undefined>): bigint[] {
  const value = env.ASCON_LST_PREMIUM_SIZES_WETH;
  if (value === undefined) return [250_000_000_000_000_000n, 500_000_000_000_000_000n, WAD, 2n * WAD];
  const sizes = value.split(",").flatMap((part) => {
    try {
      const amount = parseUnits(part.trim(), 18);
      return amount > 0n ? [amount] : [];
    } catch {
      return [];
    }
  });
  return sizes.length > 0
    ? [...new Set(sizes)]
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, 8)
    : [250_000_000_000_000_000n, 500_000_000_000_000_000n, WAD, 2n * WAD];
}

export function lstConfigFromEnv(
  env: Record<string, string | undefined>,
): LstOpportunisticConfig {
  const bounded = (value: number, min: number, max: number): number =>
    Math.min(max, Math.max(min, Math.floor(value)));
  return {
    enabled: env.ASCON_LST !== "0",
    premiumMinBps: bounded(envNumber(env, "ASCON_LST_PREMIUM_MIN_BPS", 200), 0, 10_000),
    discountMinBps: bounded(envNumber(env, "ASCON_LST_DISCOUNT_MIN_BPS", 200), 0, 10_000),
    premiumSizesWethWei: envPremiumSizes(env),
    maxWethWei: envWeth(env, "ASCON_LST_MAX_WETH", 2n * WAD),
    wethReserveWei: envWeth(env, "ASCON_LST_WETH_RESERVE", WAD / 2n),
    poolShareBps: bounded(envNumber(env, "ASCON_LST_POOL_SHARE_BPS", 1_000), 0, 10_000),
    mintDriftPpm: minBI(envBigInt(env, "ASCON_LST_MINT_DRIFT_PPM", 10n), PPM - 1n),
    sellBufferBps: bounded(envNumber(env, "ASCON_LST_SELL_BUFFER_BPS", 10), 0, 10_000),
    minNetUsd: Math.max(0, envNumber(env, "ASCON_LST_MIN_NET_USD", 2)),
    gasUnits: envBigInt(env, "ASCON_LST_GAS_UNITS", 450_000n) || 1n,
    // Measured on anvil: lstSwap 164,184 + lstRequestWithdraw 197,894 + lstClaimWithdraw 85,982 + WETH approval 46,155 = 494,215.
    discountLifecycleGasUnits:
      envBigInt(env, "ASCON_LST_DISCOUNT_LIFECYCLE_GAS_UNITS", 495_000n) || 1n,
    queueMarginBlocks: bounded(envNumber(env, "ASCON_LST_QUEUE_MARGIN_BLOCKS", 24), 0, Number.MAX_SAFE_INTEGER),
    minActionWei: envBigInt(env, "ASCON_LST_MIN_ACTION_WEI", 10n ** 16n) || 1n,
    pendingRounds: bounded(envNumber(env, "ASCON_LST_PENDING_ROUNDS", 3), 0, Number.MAX_SAFE_INTEGER),
    discountSlippageBps: bounded(envNumber(env, "ASCON_LST_DISCOUNT_SLIPPAGE_BPS", 50), 0, 1_000),
  };
}

function safeBigInt(value: string | undefined): bigint {
  try {
    return BigInt(value ?? "0");
  } catch {
    return 0n;
  }
}

function minBI(...values: bigint[]): bigint {
  return values.reduce((min, value) => (value < min ? value : min));
}

function rateWad(lst: LstObservation): bigint {
  const shares = safeBigInt(lst.lstBalanceWei);
  const assets = safeBigInt(lst.lstRedemptionValueWethWei);
  if (shares > 0n && assets > 0n) return (assets * WAD) / shares;
  const rate = lst.redemptionRateWeth;
  if (!Number.isFinite(rate) || rate <= 0) return 0n;
  return BigInt(Math.round(rate * 1e18));
}

function quotedPriceEdge(
  redemptionRateWeth: number,
  marketPriceWeth: number | undefined,
): number {
  if (
    marketPriceWeth === undefined ||
    !Number.isFinite(marketPriceWeth) ||
    marketPriceWeth <= 0 ||
    !Number.isFinite(redemptionRateWeth) ||
    redemptionRateWeth <= 0
  ) {
    return Number.NEGATIVE_INFINITY;
  }
  return ((redemptionRateWeth - marketPriceWeth) / redemptionRateWeth) * 10_000;
}

export function lstPrefilter(
  lst: LstObservation | undefined,
  cfg: LstOpportunisticConfig,
): LstPrefilter | null {
  if (!cfg.enabled || !lst || lst.stale) return null;
  const quoted = lst.marketQuoted !== false;
  const premiumBps =
    quoted && lst.marketSellPriceWeth !== undefined && lst.redemptionRateWeth > 0
      ? (lst.marketSellPriceWeth / lst.redemptionRateWeth - 1) * 10_000
      : Number.NEGATIVE_INFINITY;
  const buyEdgeBps = !quoted
    ? Number.NEGATIVE_INFINITY
    : lst.marketBuyPriceWeth
      ? quotedPriceEdge(lst.redemptionRateWeth, lst.marketBuyPriceWeth)
      : lst.discountBps;
  return {
    quoted,
    premiumBps: Number.isFinite(premiumBps) ? premiumBps : Number.NEGATIVE_INFINITY,
    buyEdgeBps: Number.isFinite(buyEdgeBps) ? buyEdgeBps : Number.NEGATIVE_INFINITY,
  };
}

function poolWethCap(
  lst: LstObservation,
  cfg: LstOpportunisticConfig,
  side: "weth" | "lst",
): bigint | null {
  if (!lst.poolReserves) return null;
  const reserve = safeBigInt(lst.poolReserves[side]);
  if (reserve <= 0n) return 0n;
  const cap = (reserve * BigInt(Math.max(0, Math.floor(cfg.poolShareBps)))) / BPS;
  if (side === "weth") return cap;
  const rate = rateWad(lst);
  return rate > 0n ? (cap * rate) / WAD : 0n;
}

function wethAvailable(
  obs: AgentObservation,
  lst: LstObservation,
  cfg: LstOpportunisticConfig,
  side: "weth" | "lst",
): bigint {
  const balance = safeBigInt(obs.balances.wethWei);
  const walletCap = balance > cfg.wethReserveWei ? balance - cfg.wethReserveWei : 0n;
  const poolCap = poolWethCap(lst, cfg, side);
  return minBI(cfg.maxWethWei, walletCap, poolCap ?? cfg.maxWethWei);
}

function premiumSizes(
  obs: AgentObservation,
  lst: LstObservation,
  cfg: LstOpportunisticConfig,
): bigint[] {
  const cap = wethAvailable(obs, lst, cfg, "lst");
  return cfg.premiumSizesWethWei
    .filter((size) => size >= cfg.minActionWei && size <= cap)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function lstPremiumCanQuote(
  obs: AgentObservation,
  prefilter: LstPrefilter | null,
  cfg: LstOpportunisticConfig,
  revertSuppressed: boolean,
  wethCrashing: boolean,
): boolean {
  const lst = obs.protocols.lst;
  return Boolean(
    cfg.enabled &&
      LST &&
      lst &&
      prefilter?.quoted &&
      prefilter.premiumBps >= cfg.premiumMinBps &&
      !revertSuppressed &&
      !wethCrashing &&
      (obs.blocksRemaining === undefined || obs.blocksRemaining >= 6) &&
      premiumSizes(obs, lst, cfg).length > 0,
  );
}

function fits(blocksRemaining: number | undefined, delay: number, margin: number): boolean {
  return blocksRemaining === undefined || blocksRemaining > delay + margin;
}

function sizeDelay(
  wethWei: bigint,
  firstWethDelay: number,
  throughputWeiPerBlock: bigint,
): number {
  const marginalWeth = wethWei > WAD ? wethWei - WAD : 0n;
  return (
    firstWethDelay +
    (throughputWeiPerBlock > 0n
      ? Number(marginalWeth) / Number(throughputWeiPerBlock)
      : 0)
  );
}

function hasUnfitPendingWithdrawal(
  input: {
    lst: LstObservation;
    blocksRemaining?: number;
    blockNumber?: string | number;
  },
  cfg: LstOpportunisticConfig,
): boolean {
  if (safeBigInt(input.lst.pendingWithdrawalWethWei) > 0n) return true;
  if (input.blocksRemaining === undefined) return false;
  const blockNumber = Number(input.blockNumber ?? 0);
  const pending = input.lst.pendingWithdrawals ?? [];
  if (pending.length > 0) {
    return pending.some((withdrawal) => {
      if (withdrawal.claimable) return false;
      const wait = Math.max(0, Number(withdrawal.claimableAtBlock) - blockNumber);
      return !fits(input.blocksRemaining, wait, cfg.queueMarginBlocks);
    });
  }
  return false;
}

export function lstNativeDecide(
  input: {
    lst: LstObservation;
    wethBalanceWei: bigint;
    blocksRemaining?: number;
    blockNumber?: string | number;
    revertSuppressed: boolean;
    wethCrashing: boolean;
    exitsAllowed?: boolean;
    pendingKinds?: ReadonlySet<LstPendingKind>;
  },
  cfg: LstOpportunisticConfig,
): LstNativeDecision | null {
  if (!cfg.enabled) return null;
  const { lst } = input;
  const prefilter = lstPrefilter(lst, cfg);
  if (!prefilter) return null;
  const pendingKinds = input.pendingKinds ?? new Set<LstPendingKind>();
  const exitsAllowed = input.exitsAllowed !== false;
  const claimable = safeBigInt(lst.claimableWithdrawalWethWei);

  if (
    exitsAllowed &&
    claimable > 0n &&
    !pendingKinds.has("claim")
  ) {
    return { kind: "claim" };
  }

  const lstBalance = safeBigInt(lst.lstBalanceWei);
  if (
    exitsAllowed &&
    lstBalance >= cfg.minActionWei &&
    !pendingKinds.has("queue")
  ) {
    let lstIn = 0n;
    const fullQueueDelay = lst.estimatedQueueDelayBlocks ?? lst.withdrawalDelayBlocks;
    if (fits(input.blocksRemaining, fullQueueDelay, cfg.queueMarginBlocks)) {
      lstIn = lstBalance;
    } else if (input.blocksRemaining !== undefined) {
      const firstWethDelay =
        lst.queueDelayPerWethBlocks ??
        lst.estimatedQueueDelayBlocks ??
        lst.withdrawalDelayBlocks;
      if (fits(input.blocksRemaining, firstWethDelay, cfg.queueMarginBlocks)) {
        const throughput = safeBigInt(lst.queueThroughputWeiPerBlock);
        if (throughput === 0n) {
          lstIn = lstBalance;
        } else {
          const additionalBlocks = Math.floor(
            input.blocksRemaining - firstWethDelay - cfg.queueMarginBlocks - 1,
          );
          const rate = rateWad(lst);
          if (additionalBlocks >= 0 && rate > 0n) {
            const maxWeth = WAD + BigInt(additionalBlocks) * throughput;
            lstIn = minBI(lstBalance, (maxWeth * WAD) / rate);
          }
        }
      }
    }
    if (lstIn >= cfg.minActionWei) return { kind: "queue", lstIn };
  }

  if (
    input.revertSuppressed ||
    input.wethCrashing ||
    !prefilter.quoted ||
    prefilter.buyEdgeBps < cfg.discountMinBps ||
    lstBalance >= cfg.minActionWei ||
    hasUnfitPendingWithdrawal(input, cfg)
  ) {
    return null;
  }

  const wethIn = minBI(
    cfg.maxWethWei,
    input.wethBalanceWei > cfg.wethReserveWei
      ? input.wethBalanceWei - cfg.wethReserveWei
      : 0n,
    poolWethCap(lst, cfg, "weth") ?? cfg.maxWethWei,
  );
  if (
    wethIn < cfg.minActionWei ||
    pendingKinds.has("buy") ||
    pendingKinds.has("premium")
  ) {
    return null;
  }

  const throughput = safeBigInt(lst.queueThroughputWeiPerBlock);
  const marketBuyPriceWethWad =
    lst.marketBuyPriceWeth !== undefined &&
    Number.isFinite(lst.marketBuyPriceWeth) &&
    lst.marketBuyPriceWeth > 0
      ? BigInt(Math.round(lst.marketBuyPriceWeth * 1e18))
      : 0n;
  const rate = rateWad(lst);
  let expectedWeth: bigint;
  if (marketBuyPriceWethWad > 0n && rate > 0n) {
    expectedWeth = (wethIn * WAD) / marketBuyPriceWethWad;
    expectedWeth = (expectedWeth * rate) / WAD;
  } else {
    const bpsScale = 1_000_000n;
    const denominator =
      10_000n * bpsScale -
      BigInt(Math.round(prefilter.buyEdgeBps * Number(bpsScale)));
    expectedWeth =
      denominator > 0n
        ? (wethIn * 10_000n * bpsScale + denominator - 1n) / denominator
        : wethIn;
  }
  const entryDelay = sizeDelay(
    expectedWeth,
    lst.estimatedQueueDelayBlocks ?? lst.withdrawalDelayBlocks,
    throughput,
  ) + 1;
  if (
    input.blocksRemaining !== undefined &&
    input.blocksRemaining <=
      entryDelay + cfg.queueMarginBlocks + 2
  ) {
    return null;
  }
  return { kind: "buy", wethIn };
}

export async function lstQuoteDiscountBuy(
  obs: AgentObservation,
  ctx: AgentContext,
  wethIn: bigint,
  cfg: LstOpportunisticConfig,
  startedAt: number,
): Promise<{ wethIn: bigint; profitUsdc: number } | null> {
  const lst = obs.protocols.lst;
  const publicClient = ctx.publicClient;
  if (!lst || !publicClient || !LST) return null;
  const rate = rateWad(lst);
  if (rate <= 0n) return null;

  let size = wethIn;
  while (size >= cfg.minActionWei) {
    const quoteBudget = 2_500 - (Date.now() - startedAt);
    if (quoteBudget <= 0) return null;
    let sharesOut: bigint;
    try {
      const quoted = await raceAbort(
        publicClient.readContract({
          address: LST.pool,
          abi: curveStableSwapNgAbi,
          functionName: "get_dy",
          args: [
            BigInt(LST.poolWethIndex),
            BigInt(LST.poolLstIndex),
            size,
          ],
        }),
        quoteBudget,
      );
      if (quoted === null) return null;
      sharesOut = quoted as bigint;
    } catch {
      return null;
    }
    const valueWeth = (sharesOut * rate) / WAD;
    if (
      valueWeth > size &&
      (valueWeth - size) * 10_000n >= size * BigInt(cfg.discountMinBps)
    ) {
      return {
        wethIn: size,
        profitUsdc:
          (Number(valueWeth - size) / 1e18) * obs.fairPriceUsdcPerWeth,
      };
    }
    if (size === cfg.minActionWei) return null;
    const half = size / 2n;
    size = half < cfg.minActionWei ? cfg.minActionWei : half;
  }
  return null;
}

function premiumProfitEstimate(
  obs: AgentObservation,
  lst: LstObservation,
  prefilter: LstPrefilter,
  cfg: LstOpportunisticConfig,
): number {
  const sizes = premiumSizes(obs, lst, cfg);
  if (
    prefilter.premiumBps < cfg.premiumMinBps ||
    sizes.length === 0 ||
    !(obs.fairPriceUsdcPerWeth > 0)
  ) {
    return 0;
  }
  const sizeWeth = Number(sizes[sizes.length - 1]) / 1e18;
  return (prefilter.premiumBps / 10_000) * sizeWeth * obs.fairPriceUsdcPerWeth;
}

export function lstEstimatedProfitUsdc(
  obs: AgentObservation,
  cfg: LstOpportunisticConfig,
): number {
  const lst = obs.protocols.lst;
  const prefilter = lstPrefilter(lst, cfg);
  if (!lst || !prefilter || !(obs.fairPriceUsdcPerWeth > 0)) return 0;

  const premium = premiumProfitEstimate(obs, lst, prefilter, cfg);
  let discount = 0;
  if (
    prefilter.quoted &&
    prefilter.buyEdgeBps >= cfg.discountMinBps &&
    safeBigInt(lst.lstBalanceWei) < cfg.minActionWei
  ) {
    const size = wethAvailable(obs, lst, cfg, "weth");
    discount =
      (Number(size) / 1e18) *
      (prefilter.buyEdgeBps / 10_000) *
      obs.fairPriceUsdcPerWeth;
  }
  return Math.max(premium, discount);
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

export async function lstDiscountLifecycleGasUsd(
  obs: AgentObservation,
  ctx: AgentContext,
  buyFeeWei: bigint,
  cfg: LstOpportunisticConfig,
  startedAt: number,
): Promise<number | null> {
  const publicClient = ctx.publicClient;
  if (!publicClient) return null;
  let latestBlock: Awaited<ReturnType<typeof publicClient.getBlock>> | null;
  try {
    latestBlock = await raceAbort(
      publicClient.getBlock(),
      Math.max(150, 3_700 - (Date.now() - startedAt)),
    );
  } catch {
    return null;
  }
  if (
    latestBlock === null ||
    Date.now() - startedAt > 3_800 ||
    latestBlock.baseFeePerGas === undefined ||
    latestBlock.baseFeePerGas === null ||
    !(obs.fairPriceUsdcPerWeth > 0)
  ) {
    return null;
  }
  const defaultPriorityFeeWei = BigInt(
    obs.limits.defaultPriorityFeePerGasWei,
  );
  const perGas =
    latestBlock.baseFeePerGas +
    (buyFeeWei > defaultPriorityFeeWei ? buyFeeWei : defaultPriorityFeeWei);
  return (
    (Number(cfg.discountLifecycleGasUnits * perGas) / 1e18) *
    obs.fairPriceUsdcPerWeth
  );
}

function minOutWithBuffer(dy: bigint, sellBufferBps: number): bigint {
  const buffer = BigInt(Math.min(10_000, Math.max(0, Math.floor(sellBufferBps))));
  return (dy * (BPS - buffer)) / BPS;
}

export function resetLstPremiumRouteForTest(): void {
  premiumRouteSentRound = -1;
  premiumRouteSentKey = null;
}

export function lstMarkPremiumRouteSent(round: number): void {
  premiumRouteSentKey = "lst-premium";
  premiumRouteSentRound = round;
}

function usdToWethWeiCeil(usd: number, wethFair: number): bigint {
  if (!(usd > 0) || !(wethFair > 0)) return 0n;
  const usdMicros = BigInt(Math.ceil(usd * 1_000_000));
  const fairMicros = BigInt(Math.max(1, Math.floor(wethFair * 1_000_000)));
  return (usdMicros * WAD + fairMicros - 1n) / fairMicros;
}

export async function lstPremiumAction(
  obs: AgentObservation,
  ctx: AgentContext,
  signals: Record<string, number>,
  competitiveBid: (
    obs: AgentObservation,
    profitUsdc: number,
    wethFair: number,
    signals: Record<string, number>,
    gasUnits?: bigint,
  ) => bigint,
  startedAt: number,
  sweepAddr: Address,
  cfg: LstOpportunisticConfig,
): Promise<{ action: AgentAction; reason: string; profitUsdc?: number } | null> {
  const lst = obs.protocols.lst;
  const publicClient = ctx.publicClient;
  const prefilter = lstPrefilter(lst, cfg);
  if (
    !lst ||
    !LST ||
    !publicClient ||
    !prefilter ||
    !prefilter.quoted ||
    prefilter.premiumBps < cfg.premiumMinBps ||
    (obs.blocksRemaining !== undefined && obs.blocksRemaining < 6) ||
    Date.now() - startedAt > 2_500
  ) {
    return null;
  }
  const sizes = premiumSizes(obs, lst, cfg);
  if (sizes.length === 0) return null;
  const routeKey = "lst-premium";
  if (premiumRouteSentKey === routeKey && obs.round <= premiumRouteSentRound + 1) {
    return null;
  }

  const allowanceStatus = { ready: false };
  const approval = await sweepApprovalAction(
    obs,
    ctx,
    TOKENS.WETH.address,
    cfg.maxWethWei * 4n,
    allowanceStatus,
  );
  if (approval) {
    return { action: approval, reason: "approve WETH for LST premium executor" };
  }
  if (!allowanceStatus.ready) return null;

  const quoteBudget = Math.max(250, 3_400 - (Date.now() - startedAt));
  const quoted = await raceAbort(
    Promise.all(
      sizes.map(async (wethIn): Promise<{
        wethIn: bigint;
        sellDx: bigint;
        dy: bigint;
        profitWeth: bigint;
      } | null> => {
        try {
          const shares = (await publicClient.readContract({
            address: LST!.vault,
            abi: lstVaultAbi,
            functionName: "previewDeposit",
            args: [wethIn],
          })) as bigint;
          if (shares <= 0n) return null;
          const sellDx = (shares * (PPM - cfg.mintDriftPpm)) / PPM;
          if (sellDx <= 0n) return null;
          const dy = (await publicClient.readContract({
            address: LST!.pool,
            abi: curveStableSwapNgAbi,
            functionName: "get_dy",
            args: [
              BigInt(LST!.poolLstIndex),
              BigInt(LST!.poolWethIndex),
              sellDx,
            ],
          })) as bigint;
          const profitWeth = dy - wethIn;
          return profitWeth > 0n ? { wethIn, sellDx, dy, profitWeth } : null;
        } catch {
          return null;
        }
      }),
    ),
    quoteBudget,
  );
  if (quoted === null) return null;
  const plan = quoted
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => (a.profitWeth > b.profitWeth ? -1 : a.profitWeth < b.profitWeth ? 1 : 0))[0];
  if (!plan) return null;

  const profitUsdc =
    (Number(plan.profitWeth) / 1e18) * obs.fairPriceUsdcPerWeth;
  const fee = competitiveBid(
    obs,
    profitUsdc,
    obs.fairPriceUsdcPerWeth,
    signals,
    cfg.gasUnits,
  );
  let latestBlock: Awaited<ReturnType<typeof publicClient.getBlock>> | null;
  try {
    latestBlock = await raceAbort(
      publicClient.getBlock(),
      Math.max(150, 3_700 - (Date.now() - startedAt)),
    );
  } catch {
    return null;
  }
  if (latestBlock === null || Date.now() - startedAt > 3_800) return null;
  const gasCostUsdc =
    (Number(cfg.gasUnits * (fee + (latestBlock.baseFeePerGas ?? 0n))) / 1e18) *
    obs.fairPriceUsdcPerWeth;
  const requiredProfitUsd = cfg.minNetUsd + gasCostUsdc;
  if (!(profitUsdc > requiredProfitUsd)) return null;

  const minProfit = usdToWethWeiCeil(
    requiredProfitUsd,
    obs.fairPriceUsdcPerWeth,
  );
  const calls: LstCall[] = [
    {
      target: TOKENS.WETH.address,
      data: encodeFunctionData({
        abi: erc20ApproveAbi,
        functionName: "approve",
        args: [LST.vault, plan.wethIn],
      }),
    },
    {
      target: LST.vault,
      data: encodeFunctionData({
        abi: lstVaultAbi,
        functionName: "deposit",
        args: [plan.wethIn, sweepAddr],
      }),
    },
    {
      target: LST.lstToken,
      data: encodeFunctionData({
        abi: erc20ApproveAbi,
        functionName: "approve",
        args: [LST.pool, plan.sellDx],
      }),
    },
    {
      target: LST.pool,
      data: encodeFunctionData({
        abi: curveStableSwapNgAbi,
        functionName: "exchange",
        args: [
          BigInt(LST.poolLstIndex),
          BigInt(LST.poolWethIndex),
          plan.sellDx,
          minOutWithBuffer(plan.dy, cfg.sellBufferBps),
        ],
      }),
    },
  ];
  const args = [
    calls.map((call) => ({ target: call.target, data: call.data })),
    TOKENS.WETH.address,
    plan.wethIn,
    TOKENS.WETH.address,
    minProfit,
    [LST.lstToken],
  ] as const;
  if (Date.now() - startedAt > 3_800) return null;

  try {
    const sim = await raceAbort(
      publicClient.simulateContract({
        account: ctx.address as Address,
        address: sweepAddr,
        abi: sweepExecutorAbi,
        functionName: "execute",
        args,
      }),
      Math.max(150, 4_300 - (Date.now() - startedAt)),
    );
    if (sim === null) return null;
    const result = sim.result as unknown;
    const ok = Array.isArray(result)
      ? (result[0] as boolean)
      : (result as { ok: boolean }).ok;
    const simulatedProfit = Array.isArray(result)
      ? result[1]
      : (result as { profit?: bigint }).profit;
    // State can move before inclusion; that leaves only a gas-paid noop, not a revert or principal loss.
    if (
      !ok ||
      typeof simulatedProfit !== "bigint" ||
      simulatedProfit < minProfit
    ) return null;
  } catch {
    return null;
  }

  const data = encodeFunctionData({
    abi: sweepExecutorAbi,
    functionName: "execute",
    args,
  });
  signals.lstPremiumBps = prefilter.premiumBps;
  signals.lstBuyEdgeBps = prefilter.buyEdgeBps;
  signals.lstKind = 3;
  signals.lstProfitUsd = profitUsdc;
  return {
    action: {
      type: "rawBundle",
      txs: [{ to: sweepAddr, data }],
      maxPriorityFeePerGasWei: fee.toString(),
    } as AgentAction,
    reason: `LST premium mint and sell, estimated +$${profitUsdc.toFixed(2)}`,
    profitUsdc,
  };
}
