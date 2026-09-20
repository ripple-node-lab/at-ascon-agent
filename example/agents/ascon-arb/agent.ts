/**
 * ascon-arb: base-agnostic cross-venue arbitrage with competition-aware bidding.
 *
 * Core loop (per block):
 *   1) Prefer 2-leg delta-neutral arbitrage — when the cross-venue spread for some base exceeds
 *      both venue fees + safety margin, buy base with USDC on the cheapest venue and sell it back
 *      on the most expensive one in a single bundle (the sell leg spends the buy leg's output).
 *   2) Fall back to a single leg pulling the most deviated (base, venue) back toward fair when no
 *      funded 2-leg exists.
 *
 * On top of multi-arb it adds competition-aware priority-fee bidding (like adaptive-arb): bid just
 * above the top competitor's last-block fee, never above the trade's own expected-profit ceiling.
 */
import type { AgentAction, AgentContext, AgentObservation } from "@eris/sdk";
import { marketViews, type MarketView } from "../lib/markets.js";
import { balanceOf, canFund } from "../lib/affordable.js";

// Tunables are env-overridable (ASCON_*) so the roster and the LLM revision loop can adjust them
// without code rewrites.
const num = (v: string | undefined, d: number): number => {
  const n = v === undefined ? d : Number(v);
  return Number.isFinite(n) ? n : d;
};
const SAFETY_2LEG_BPS = num(process.env.ASCON_SAFETY_2LEG_BPS, 50); // round-trip margin
const SAFETY_1LEG_BPS = num(process.env.ASCON_SAFETY_1LEG_BPS, 15); // public-set ablation: 15bps beat 30bps merged (49.9 vs 48.4 weighted T)
const MIN_SIZE_BPS = num(process.env.ASCON_MIN_SIZE_BPS, 150);
const MAX_SIZE_BPS = num(process.env.ASCON_MAX_SIZE_BPS, 2500);
// Crash defense: if a base's fair price fell more than ASCON_CRASH_BPS over the last
// ASCON_CRASH_WINDOW observations, stop buying it — sell-side legs (reducing exposure)
// still run. ASCON_DEFENSE=0 disables the switch. Measured on own seeds: real crashes
// (crash, cdp-incident) plunge one base past -1600bps in 12 blocks while calm, informed
// flow and cex-drift stay within ±250bps, so a deep single-base threshold separates the
// regimes that shallow or breadth-gated triggers confuse with noise.
const CRASH_BPS = num(process.env.ASCON_CRASH_BPS, -400);
const CRASH_WINDOW = Math.max(2, Math.floor(num(process.env.ASCON_CRASH_WINDOW, 12)));
const CRASH_MIN_BASES = Math.max(1, Math.floor(num(process.env.ASCON_CRASH_MIN_BASES, 1)));
const DEFENSE_ON = process.env.ASCON_DEFENSE !== "0";
// Trend-following entry: when fair drifts |>= ASCON_DRIFT_BPS| over the window but hasn't
// crashed (still above ASCON_CRASH_BPS), venues keep lagging the move — thin gaps along the
// trend stay profitable block after block (venue-arb's cex-drift edge). In the band we drop
// the fee+margin gate to ASCON_DRIFT_GAP_BPS for the trend-aligned direction only.
const DRIFT_BPS = num(process.env.ASCON_DRIFT_BPS, 100);
const DRIFT_GAP_BPS = num(process.env.ASCON_DRIFT_GAP_BPS, 10);
// Trend picks are deliberately thin (volume play): any dollar floor filters them all —
// 10bps gap on a 3%-of-balance ticket is ~$1 of edge. The 10bps gap gate is the filter.
const EV_MIN_TREND_USD = num(process.env.ASCON_EV_MIN_TREND_USD, 0);
// Skip trades whose expected net profit is below this — thin-edge small tickets are where
// noop beats the field.
const EV_MIN_USD = num(process.env.ASCON_EV_MIN_USD, 50);
// Peg module (depeg/depeg-persist): buy a market-quoted stable below par, sell once it re-pegs.
// Excludes EUSD — redemption enforces par there and is the strictly better instrument.
const PEG_BUY_BPS = num(process.env.ASCON_PEG_BUY_BPS, 120); // public-set ablation: deep-only peg buys beat 60bps merged
const PEG_SELL_BPS = num(process.env.ASCON_PEG_SELL_BPS, 10);
const PEG_SIZE_BPS = num(process.env.ASCON_PEG_SIZE_BPS, 2000);
// Don't open a peg position this close to the end — an open discount at the last block marks at
// the pool price, and depeg-persist never comes back.
const PEG_MIN_BLOCKS_LEFT = Math.floor(num(process.env.ASCON_PEG_MIN_BLOCKS, 20));
const STABLE_SLIPPAGE_BPS = 100;

// Rolling fair-price history per base. Module state persists across decides inside one worker;
// a worker restart (after a timeout) clears it, which is safe — the window just refills.
const fairHist = new Map<string, number[]>();
function pushFair(base: string, price: number): void {
  const h = fairHist.get(base) ?? [];
  h.push(price);
  if (h.length > CRASH_WINDOW) h.shift();
  fairHist.set(base, h);
}
// Return (fraction) of the fair price over the history window; null until the window is full.
function crashReturn(base: string): number | null {
  const h = fairHist.get(base);
  if (!h || h.length < CRASH_WINDOW) return null;
  const first = h[0];
  return first > 0 ? h[h.length - 1] / first - 1 : null;
}
const SPREAD_GAIN = 200_000;
const GAP_GAIN = 200_000;
const LEG_SLIPPAGE_BPS = 120;
const SINGLE_SLIPPAGE_BPS = 75;

// Bidding: bid competitorMax + margin, but never more than BID_PROFIT_CEIL of expected profit
// converted to a per-gas ceiling. Gas estimate is rough on purpose — it only bounds the bid.
const GAS_UNITS_ESTIMATE = 400_000n; // bundle of two swaps
const BID_PROFIT_CEIL_FRAC = 0.8;
const BID_MARGIN_NUM = 20n; // +20% over the top competitor …
const BID_MARGIN_NUM_STRESSED = 60n; // … or +60% when we keep getting front-run (reverts)
const ONE_GWEI = 1_000_000_000n;

function baseToFloat(amountBaseWei: bigint, decimals: number): number {
  return Number(amountBaseWei) / 10 ** decimals;
}
function floatToBase(amount: number, decimals: number): bigint {
  return BigInt(Math.max(0, Math.floor(amount * 10 ** decimals)));
}

type TwoLeg = {
  base: string;
  spread: number;
  netEdge: number;
  cheap: MarketView["venues"][number];
  rich: MarketView["venues"][number];
  usdcIn: bigint;
  baseSell: bigint;
};

type SingleLeg = {
  base: string;
  venue: MarketView["venues"][number];
  gapAbs: number;
  costFrac: number;
  tokenIn: string;
  amountIn: bigint;
  withTrend: boolean;
};

// When every gap on offer needs inventory we don't hold (USDC-only funding starts with no base),
// buy the base on the cheapest venue — but only when the cross-venue spread still pays the round
// trip. Below that it's naked beta with extra fees.
type StableView = { symbol: string; balance: bigint; decimals: number; discountBps: number };

function quotedStables(obs: AgentObservation): StableView[] {
  const out: StableView[] = [];
  for (const [symbol, s] of Object.entries(obs.balances.stables ?? {})) {
    if (symbol === "USDC" || symbol === "EUSD" || !s.marketQuoted) continue;
    out.push({
      symbol,
      balance: BigInt(s.balance),
      decimals: s.decimals,
      discountBps: (1 - s.priceUsdc) * 10_000,
    });
  }
  return out;
}

function pegModule(
  obs: AgentObservation,
  signals: Record<string, number>,
): Record<string, unknown> | null {
  const stables = quotedStables(obs);
  if (stables.length === 0) return null;
  const widest = [...stables].sort((a, b) => b.discountBps - a.discountBps)[0];
  signals.pegWidestBps = widest.discountBps;

  const fee = obs.limits.defaultPriorityFeePerGasWei;
  // Sell first: a holding back at/above par has played out its thesis.
  const rich = stables
    .filter((s) => s.balance >= 10n ** BigInt(s.decimals) && s.discountBps <= PEG_SELL_BPS)
    .sort((a, b) => a.discountBps - b.discountBps)[0];
  if (rich) {
    signals.pegReason = `sell ${rich.symbol} at ${rich.discountBps.toFixed(1)}bps from par` as never;
    return {
      type: "stableSwap",
      stable: rich.symbol,
      tokenIn: rich.symbol,
      amountIn: rich.balance.toString(),
      slippageBps: STABLE_SLIPPAGE_BPS,
      maxPriorityFeePerGasWei: fee,
    };
  }

  // Too close to the end to open: whatever the pool pays at the last block is the mark.
  if (obs.blocksRemaining !== undefined && obs.blocksRemaining < PEG_MIN_BLOCKS_LEFT)
    return null;

  const cheap = stables
    .filter((s) => s.discountBps >= PEG_BUY_BPS)
    .sort((a, b) => b.discountBps - a.discountBps)[0];
  if (!cheap) return null;
  const usdc = BigInt(obs.balances.usdcUnits || "0");
  const size = (usdc * BigInt(Math.floor(PEG_SIZE_BPS))) / 10_000n;
  if (size < 1_000_000n) return null;
  signals.pegReason = `buy ${cheap.symbol} at ${cheap.discountBps.toFixed(1)}bps from par` as never;
  return {
    type: "stableSwap",
    stable: cheap.symbol,
    tokenIn: "USDC",
    amountIn: size.toString(),
    slippageBps: STABLE_SLIPPAGE_BPS,
    maxPriorityFeePerGasWei: fee,
  };
}

function acquireInventory(
  obs: AgentObservation,
  views: MarketView[],
  usdcBal: bigint,
  crashing: Set<string>,
  signals: Record<string, number>,
): Record<string, unknown> | null {
  if (usdcBal <= 0n) return null;
  for (const view of views) {
    if (crashing.has(view.base)) continue;
    if (view.venues.length < 2) continue;
    let cheap = view.venues[0];
    let rich = view.venues[0];
    for (const v of view.venues) {
      if (v.price < cheap.price) cheap = v;
      if (v.price > rich.price) rich = v;
    }
    if (cheap.price <= 0 || rich.price <= 0) continue;
    const spread = rich.price / cheap.price - 1;
    const roundtripCost = (cheap.feeBps + rich.feeBps + SAFETY_2LEG_BPS) / 10000;
    if (spread <= roundtripCost) continue;
    const sizeBps = Math.min(MAX_SIZE_BPS, Math.max(MIN_SIZE_BPS, Math.floor(spread * SPREAD_GAIN)));
    const amountIn = (usdcBal * BigInt(sizeBps)) / 10000n;
    if (amountIn <= 0n) continue;
    if (baseToFloat(amountIn, 6) * (spread - roundtripCost) < EV_MIN_USD) continue;
    const action: Record<string, unknown> = {
      type: cheap.swapType,
      tokenIn: "USDC",
      amountIn: amountIn.toString(),
      maxPriorityFeePerGasWei: obs.limits.defaultPriorityFeePerGasWei,
      slippageBps: SINGLE_SLIPPAGE_BPS,
    };
    if (view.base !== "WETH") action.base = view.base;
    signals.acquireSpreadBps = spread * 10_000;
    return action;
  }
  return null;
}

// Per-gas bid ceiling derived from the trade's expected profit in USD.
function bidCeilingPerGas(profitUsdc: number, wethFair: number): bigint {
  if (!(profitUsdc > 0) || !(wethFair > 0)) return 0n;
  const profitWei = BigInt(Math.floor((profitUsdc / wethFair) * 1e9)) * ONE_GWEI;
  const ceilNum = BigInt(Math.floor(BID_PROFIT_CEIL_FRAC * 10_000));
  return (profitWei * ceilNum) / 10_000n / GAS_UNITS_ESTIMATE;
}

// Competition-aware bid: the minimum needed to win, capped by the trade's own value.
function competitiveBid(
  obs: AgentObservation,
  profitUsdc: number,
  wethFair: number,
  signals: Record<string, number>,
): bigint {
  const comp = obs.competition;
  const competitorMax = BigInt(comp?.maxCompetitorPriorityFeeWei ?? "0");
  const revertRate = comp?.recentRevertRate ?? 0;
  signals.competitorMaxGwei = Number(competitorMax / ONE_GWEI);
  signals.revertRate = revertRate;

  const marginNum =
    revertRate > 0.4 ? BID_MARGIN_NUM_STRESSED : BID_MARGIN_NUM;
  let margin = (competitorMax * marginNum) / 100n;
  if (margin < ONE_GWEI) margin = ONE_GWEI;
  let bid = competitorMax + margin;

  const ceiling = bidCeilingPerGas(profitUsdc, wethFair);
  signals.ceilingGwei = Number(ceiling / ONE_GWEI);
  if (ceiling > 0n && bid > ceiling) bid = ceiling;

  const minBid = BigInt(obs.limits.defaultPriorityFeePerGasWei);
  const maxBid = BigInt(obs.limits.maxPriorityFeePerGasWei);
  if (bid < minBid) bid = minBid;
  if (bid > maxBid) bid = maxBid;
  signals.bidGwei = Number(bid / ONE_GWEI);
  return bid;
}

export function decide(
  obs: AgentObservation,
  ctx: AgentContext,
): AgentAction | Record<string, unknown> | null {
  const signals: Record<string, number> = {};
  const views = marketViews(obs);
  const usdcBal = balanceOf(obs, "USDC");
  const wethFair = obs.fairPriceUsdcPerWeth;

  // Update fair history, then mark defense only when enough bases breached together.
  const breached = new Set<string>();
  const rets = new Map<string, number>();
  let basesWithHistory = 0;
  for (const view of views) {
    pushFair(view.base, view.fair);
    const ret = crashReturn(view.base);
    if (ret === null) continue;
    basesWithHistory++;
    rets.set(view.base, ret);
    signals[`ret_${view.base}_bps`] = ret * 10_000;
    if (ret * 10_000 < CRASH_BPS) breached.add(view.base);
  }
  const need = Math.min(CRASH_MIN_BASES, Math.max(1, basesWithHistory));
  const crashing = DEFENSE_ON && breached.size >= need ? breached : new Set<string>();
  if (crashing.size > 0) signals.defense = 1;

  // ---- 0) peg module: a depegged stable is this regime's main trade. Sell any holding that
  // re-pegged first (unwinding takes priority), then buy the deepest discount big enough to clear
  // the threshold.
  const pegAction = pegModule(obs, signals);
  if (pegAction) {
    ctx.log({
      round: obs.round,
      action: pegAction as unknown as AgentAction,
      signals,
      reason: signals.pegReason ? String(signals.pegReason) : "peg trade",
    });
    return pegAction;
  }

  // ---- 1) 2-leg cross-venue arbitrage (largest spread among bases with >= 2 venues) ----
  let bestTwo: TwoLeg | null = null;
  for (const view of views) {
    if (view.venues.length < 2) continue;
    let cheap = view.venues[0];
    let rich = view.venues[0];
    for (const v of view.venues) {
      if (v.price < cheap.price) cheap = v;
      if (v.price > rich.price) rich = v;
    }
    if (cheap.price <= 0 || rich.price <= 0) continue;
    // 2-leg buys the base on the cheap venue — while its fair is crashing that is knife-catching.
    if (crashing.has(view.base)) continue;
    const spread = rich.price / cheap.price - 1;
    const roundtripCost =
      (cheap.feeBps + rich.feeBps + SAFETY_2LEG_BPS) / 10000;
    if (spread <= roundtripCost) continue;
    if (usdcBal <= 0n) continue;
    const netEdge = spread - roundtripCost;
    const sizeBps = Math.min(
      MAX_SIZE_BPS,
      Math.max(MIN_SIZE_BPS, Math.floor(netEdge * SPREAD_GAIN)),
    );
    const usdcIn = (usdcBal * BigInt(sizeBps)) / 10000n;
    if (usdcIn <= 0n) continue;
    const boughtBase = baseToFloat(usdcIn, 6) / cheap.price;
    const baseSell = floatToBase(boughtBase * 0.98, view.baseDecimals);
    if (baseSell <= 0n) continue;
    if (!bestTwo || spread > bestTwo.spread)
      bestTwo = { base: view.base, spread, netEdge, cheap, rich, usdcIn, baseSell };
  }

  let profitTwoUsdc = 0;
  if (bestTwo) {
    profitTwoUsdc =
      baseToFloat(bestTwo.usdcIn, 6) * bestTwo.netEdge; // spread minus round-trip cost
    if (profitTwoUsdc < EV_MIN_USD) bestTwo = null;
  }

  if (bestTwo) {
    const fee = competitiveBid(obs, profitTwoUsdc, wethFair, signals);
    signals.spreadBps = bestTwo.spread * 10_000;
    const withBase = (a: Record<string, unknown>): Record<string, unknown> =>
      bestTwo!.base === "WETH" ? a : { ...a, base: bestTwo!.base };
    const bundle = {
      type: "bundle",
      actions: [
        withBase({
          type: bestTwo.cheap.swapType,
          tokenIn: "USDC",
          amountIn: bestTwo.usdcIn.toString(),
          slippageBps: LEG_SLIPPAGE_BPS,
        }),
        withBase({
          type: bestTwo.rich.swapType,
          tokenIn: bestTwo.base,
          amountIn: bestTwo.baseSell.toString(),
          slippageBps: LEG_SLIPPAGE_BPS,
        }),
      ],
      maxPriorityFeePerGasWei: fee.toString(),
    };
    ctx.log({
      round: obs.round,
      action: bundle as unknown as AgentAction,
      signals,
      reason: `${bestTwo.base} 2-leg spread ${(bestTwo.spread * 10_000).toFixed(1)}bps ${bestTwo.cheap.protocol}->${bestTwo.rich.protocol}`,
    });
    return bundle;
  }

  // ---- 2) single-leg fallback on the most deviated fundable (base, venue) ----
  let bestOne: SingleLeg | null = null;
  for (const view of views) {
    for (const venue of view.venues) {
      const gap = view.fair / venue.price - 1;
      const gapAbs = Math.abs(gap);
      const buyBase = gap > 0;
      // Trend-following loosening: fair drifting (>= DRIFT_BPS, shallower than a crash) leaves
      // venues persistently lagging — take the thin gaps venue-arb sweeps up in cex-drift.
      const retBps = (rets.get(view.base) ?? 0) * 10_000;
      const withTrend = !crashing.has(view.base) && retBps > CRASH_BPS &&
        (buyBase ? retBps >= DRIFT_BPS : retBps <= -DRIFT_BPS);
      const singleLegCost = withTrend
        ? DRIFT_GAP_BPS / 10000
        : (venue.feeBps + SAFETY_1LEG_BPS) / 10000;
      if (gapAbs <= singleLegCost) continue;
      if (withTrend) signals.trend = buyBase ? 1 : -1;
      // In defense mode only the sell side runs (tokenIn = base): it unwinds exposure into USDC.
      if (crashing.has(view.base) && buyBase) continue;
      const tokenIn = buyBase ? "USDC" : view.base;
      if (!canFund(obs, tokenIn)) continue;
      const cap = balanceOf(obs, tokenIn);
      const sizeBps = Math.min(
        MAX_SIZE_BPS,
        Math.max(MIN_SIZE_BPS, Math.floor(gapAbs * GAP_GAIN)),
      );
      const amountIn = (cap * BigInt(sizeBps)) / 10000n;
      if (amountIn <= 0n) continue;
      if (!bestOne || gapAbs > bestOne.gapAbs)
        bestOne = { base: view.base, venue, gapAbs, costFrac: singleLegCost, tokenIn, amountIn, withTrend };
    }
  }

  if (!bestOne) {
    // Inventory acquisition (venue-arb pattern): when the widest gaps all need base inventory we
    // don't hold, buying base on the cheapest venue is the entry ticket — but only when the
    // cross-venue spread pays the round trip, otherwise it's naked beta with extra fees.
    const acquire = acquireInventory(obs, views, usdcBal, crashing, signals);
    if (acquire) {
      ctx.log({ round: obs.round, action: acquire as unknown as AgentAction, signals, reason: "acquire inventory on cheapest venue" });
      return acquire;
    }
    const action: AgentAction = { type: "noop", reason: "no funded venue gap" };
    ctx.log({ round: obs.round, action, signals });
    return action;
  }

  const sizeUsdc =
    bestOne.tokenIn === "USDC"
      ? baseToFloat(bestOne.amountIn, 6)
      : baseToFloat(bestOne.amountIn, bestOne.base === "WETH" ? 18 : (obs.baseDecimals?.[bestOne.base] ?? 18)) *
        (views.find((v) => v.base === bestOne!.base)?.fair ?? wethFair);
  const profitUsdc = sizeUsdc * Math.max(0, bestOne.gapAbs - bestOne.costFrac);
  const evFloor = bestOne.withTrend ? EV_MIN_TREND_USD : EV_MIN_USD;
  if (profitUsdc < evFloor) {
    const action: AgentAction = { type: "noop", reason: "edge below EV floor" };
    ctx.log({ round: obs.round, action, signals });
    return action;
  }
  const fee = competitiveBid(obs, profitUsdc, wethFair, signals);
  signals.gapBps = bestOne.gapAbs * 10_000;

  const action: Record<string, unknown> = {
    type: bestOne.venue.swapType,
    tokenIn: bestOne.tokenIn,
    amountIn: bestOne.amountIn.toString(),
    maxPriorityFeePerGasWei: fee.toString(),
    slippageBps: SINGLE_SLIPPAGE_BPS,
  };
  if (bestOne.base !== "WETH") action.base = bestOne.base;
  ctx.log({
    round: obs.round,
    action: action as unknown as AgentAction,
    signals,
    reason: `${bestOne.base} single-leg gap ${(bestOne.gapAbs * 10_000).toFixed(1)}bps on ${bestOne.venue.protocol}`,
  });
  return action;
}
