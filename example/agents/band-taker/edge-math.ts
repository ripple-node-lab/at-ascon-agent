// edge-math.ts — pure unit conversion for the single-leg fair-edge strategy in
// executor-runner.ts. Everything here is scalar bigint math so the sizing/floor
// formulas the runner applies are unit-testable without a chain.
//
// Conventions: fair is USD with 8 decimals per whole base token (AggregatorV3);
// USDC carries 6 decimals and prices USD 1:1 in this runner, so 8-dec USD =
// USDC units * USD8_PER_USDC. scale = 10^baseDecimals.

import { parseUnits } from "viem";

export const USD8_PER_USDC = 100n;

// Gross mark-to-fair edge of quoting `baseOut` base for a USDC leg whose notional
// is `notionalUsd8` (= usdcIn * USD8_PER_USDC). Positive = venue below fair.
export function buyEdgeUsd8(
  baseOut: bigint,
  fair: bigint,
  scale: bigint,
  notionalUsd8: bigint,
): bigint {
  return (baseOut * fair) / scale - notionalUsd8;
}

// Gross edge of quoting `usdcOut` USDC for a base leg worth `notionalUsd8` at
// fair. Positive = venue above fair.
export function sellEdgeUsd8(usdcOut: bigint, notionalUsd8: bigint): bigint {
  return usdcOut * USD8_PER_USDC - notionalUsd8;
}

// Base units the execute() minProfit floor must assert so a buy leg returns at
// least (notional + floorUsd8) valued at fair — i.e. floorUsd8 = gas + alpha
// makes a landed fill provably net-positive. Rounds UP so a fill at exactly the
// floor still covers the required value.
export function buyFloorBase(
  notionalUsd8: bigint,
  floorUsd8: bigint,
  scale: bigint,
  fair: bigint,
): bigint {
  const num = (notionalUsd8 + floorUsd8) * scale;
  return (num + fair - 1n) / fair;
}

// USDC units the minProfit floor must assert so a sell leg of `amountIn` base
// returns its fair value plus floorUsd8.
export function sellFloorUsdc(
  amountIn: bigint,
  fair: bigint,
  floorUsd8: bigint,
  scale: bigint,
): bigint {
  // (amountIn * fair / scale + floorUsd8) / USD8_PER_USDC, flattened to one
  // division and rounded UP so the asserted floor never under-covers.
  const den = scale * USD8_PER_USDC;
  return (amountIn * fair + floorUsd8 * scale + den - 1n) / den;
}

// Base units a USD leg of `legUsd8` corresponds to at fair.
export function legNeedBase(
  legUsd8: bigint,
  fair: bigint,
  scale: bigint,
): bigint {
  return (legUsd8 * scale) / fair;
}

// Sell-leg size: the full leg unless the owner's base balance covers less.
export function sellLegSize(
  ownerBase: bigint,
  legUsd8: bigint,
  fair: bigint,
  scale: bigint,
): bigint {
  const need = legNeedBase(legUsd8, fair, scale);
  return ownerBase < need ? ownerBase : need;
}

// Inventory guard: buys pause while the owner's base holding valued at fair
// exceeds the cap (bounds accumulation in persistent one-direction regimes).
export function buyAllowedAtFair(
  ownerBase: bigint,
  fair: bigint,
  scale: bigint,
  maxUsd8: bigint,
): boolean {
  return (ownerBase * fair) / scale <= maxUsd8;
}

// Feed guard: treat the feed as unusable when the answer is nonpositive or the
// writer has not updated within staleSecs of the block timestamp. A future
// updatedAt (feed read at head against an older block) counts as fresh.
export function feedIsStale(
  answer: bigint,
  updatedAt: bigint,
  blockTs: bigint,
  staleSecs: bigint,
): boolean {
  return answer <= 0n || blockTs - updatedAt > staleSecs;
}

// Bounded base allowance target for the startup approve: legUsd8 * rounds worth
// of base at fair.
export function approveTargetBase(
  legUsd8: bigint,
  rounds: bigint,
  fair: bigint,
  scale: bigint,
): bigint {
  return (legUsd8 * rounds * scale) / fair;
}

// Edge in basis points of notional (truncates toward zero; callers guard the
// zero-notional case).
export function edgeBpsOf(edgeUsd8: bigint, notionalUsd8: bigint): bigint {
  if (notionalUsd8 <= 0n) return 0n;
  return (edgeUsd8 * 10_000n) / notionalUsd8;
}

// Plausibility cap for a quoted edge: a quote-vs-fair above `capBps` is a
// broken read (mis-scaled reserves, wrong pool, stale venue state) — a mature
// venue never fills at that markup, so the runner rejects it before it can
// reach a candidate list, the venuePx series, or the spike ladder. On the
// practice devnet, uniswap/curve WETH sells quoted ~+99% vs a ~1x real fill:
// every send landed at cost while the div ledger booked the full phantom edge.
// capBps <= 0 disables the guard entirely; boundary values pass (edge == cap
// is still plausible).
export function edgeQuotePlausible(edgeBps: bigint, capBps: bigint): boolean {
  return capBps <= 0n || edgeBps <= capBps;
}

// Runner default for EDGE_IMPLAUSIBLE_BPS, exported so tests can pin the
// shipped default instead of re-typing the literal (a silent default bump
// would reopen the phantom-quote lane). Kept next to the predicate.
export const EDGE_IMPLAUSIBLE_DEFAULT_BPS = 1_000n;

// Whether a transferFrom pull provably reverts: only when the allowance is
// known AND below the pulled amount. An unknown allowance (annotation read
// failed) must not masquerade as a pull failure.
export function pullWouldFail(
  allowance: bigint | null,
  amountIn: bigint,
): boolean {
  return allowance !== null && allowance < amountIn;
}

// A pull-token allowance that must be renewed before a quoted leg can execute.
export interface ApproveNeed {
  token: `0x${string}`;
  amount: bigint;
  label: string; // "USDC" or the base symbol, for logging
  edgeUsd8: bigint; // gross edge of the best leg blocked on this token
  // Spender the grant is for. Legs routed through ArbExecutor leave this unset
  // (the runner tops up approve(executor, amount)); EOA-direct legs like
  // eusd-redeem-slow name their own spender (the pool or the redemption helper).
  spender?: `0x${string}`;
}

// Keep the highest-edge blocked leg per token+spender — one top-up renews the
// grant for every leg on that pair, so only the best candidate matters.
export function mergeApproveNeed(
  needs: Map<string, ApproveNeed>,
  need: ApproveNeed,
): void {
  const key = `${need.token}:${need.spender ?? ""}`;
  const prev = needs.get(key);
  if (!prev || need.edgeUsd8 > prev.edgeUsd8) needs.set(key, need);
}

// The token an idle block should renew first: the one whose blocked leg had
// the highest gross edge. Undefined when nothing was blocked.
export function chooseTopupNeed(
  needs: Iterable<ApproveNeed>,
): ApproveNeed | undefined {
  let best: ApproveNeed | undefined;
  for (const n of needs) {
    if (!best || n.edgeUsd8 > best.edgeUsd8) best = n;
  }
  return best;
}

// Adaptive spike sizing: effective amountIns for a base-size quote whose edge
// cleared EDGE_SPIKE_BPS. Each configured USDC size is reduced by `cap` to
// what the leg can actually pull (owner USDC for a buy, the sleeve's
// fair-valued base for a sell), and only sizes that still land strictly above
// the already-quoted amountIn are worth a second quote — anything at or below
// it adds nothing the base quote did not already see. Duplicates collapse
// (two ladder entries can clamp to the same balance-capped size); order
// follows the configured ladder.
export function spikeAmountIns(
  sizesUsdc: readonly bigint[],
  baseAmountIn: bigint,
  cap: (sizeUsdc: bigint) => bigint,
): bigint[] {
  const out: bigint[] = [];
  const seen = new Set<bigint>();
  for (const s of sizesUsdc) {
    const a = cap(s);
    if (a <= baseAmountIn || seen.has(a)) continue;
    seen.add(a);
    out.push(a);
  }
  return out;
}

// Parses an EDGE_SPIKE_SIZES-style comma list into USDC units. Each entry is
// CLAMPED at `maxUsdc` ("capped at", not dropped — an entry above the max
// still probes at the max rather than silently disabling the ladder), and
// non-positive results are dropped. Malformed entries throw via parseUnits,
// the same fail-fast as the other size lists in the runner.
export function parseUsdcLadder(raw: string, maxUsdc: bigint): bigint[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "")
    .map((s) => parseUnits(s, 6))
    .map((s) => (s > maxUsdc ? maxUsdc : s))
    .filter((s) => s > 0n);
}

// The USDC input whose buy output at fair stays inside `headroomUsd8` of
// remaining EDGE_MAX_BASE_USD capacity. A buy's output at fair is input x
// (1 + edge), and a bigger size can only worsen on the armed quote's edgeBps
// (price impact grows with size), so scaling the headroom down by that
// quote's edge keeps held + output below the cap for any size this quote
// could yield. edgeBps is positive here — callers only arm above the trigger.
export function buyHeadroomUsdc(headroomUsd8: bigint, edgeBps: bigint): bigint {
  return (headroomUsd8 * 10_000n) / (10_000n + edgeBps) / USD8_PER_USDC;
}

// ---- drawdown-regime buy throttle -------------------------------------------
// A Schmitt trigger on the shared fair-drawdown signal (the same peak-vs-cur
// drawdownBps the sleeve guard computes off its rolling window). Suppression
// arms when the drawdown reaches `triggerBps` and then HOLDS until the
// drawdown recovers below `resumeBps` — hysteresis so a dip -> dead-cat
// bounce -> dip stair cannot release the gate at every local top, which is
// exactly where the stale-quote buys are worst. A `resumeBps` of 0 holds
// until the drawdown fully heals to zero (a new window high); it does NOT
// latch forever. `triggerBps` <= 0 means the gate is disabled: it can never
// arm.
export function edgeBuyThrottleNext(
  suppressed: boolean,
  ddBps: bigint,
  triggerBps: bigint,
  resumeBps: bigint,
): boolean {
  if (triggerBps <= 0n) return false;
  if (suppressed) return ddBps > 0n && ddBps >= resumeBps;
  return ddBps >= triggerBps;
}

// A throttled buy keeps `scaleBps` of its normal size — applied by the runner
// to the base leg and to every armed EDGE_SPIKE_SIZES buy alike (a
// spike-sized buy is still a buy). scaleBps = 0 yields 0: the caller skips
// the leg outright.
export function throttledBuySizeUsdc(
  sizeUsdc: bigint,
  scaleBps: bigint,
): bigint {
  return (sizeUsdc * scaleBps) / 10_000n;
}

// ---- executable-exit gate ---------------------------------------------------
// The fair-edge floors guarantee a fill is worth cost+floor AT THE ORACLE
// FAIR — the mark the scorer uses — but nothing guarantees the bought base
// can be resold for its cost in the only markets that exist. On the phantom
// run every venue sat 10-45% under fair for hours: each floor-honoring buy
// booked +edge at mark while its realizable exit was already underwater.
// The exit gate re-bounds the candidate at the venue system's realizable
// price: the best quoted resale of the bought amount across the market's
// venues must cover the leg's full required outlay — notional + gas + alpha —
// by `minBps` of margin. costUsd8 is the same (gas + alpha)-inclusive figure
// the minProfit floor already encodes, so an accepted buy provably pays for
// itself on immediate resale, not just on paper.
export function exitRequirementUsd8(costUsd8: bigint, minBps: bigint): bigint {
  return (costUsd8 * (10_000n + minBps)) / 10_000n;
}

// The resale quote (USDC units x USD8_PER_USDC) covers the requirement when
// it is at least the required value — a quote equal to the bound passes, so
// the degenerate zero-margin arb is still executable, just not profitable.
export function exitCovered(
  exitUsd8: bigint,
  requirementUsd8: bigint,
): boolean {
  return exitUsd8 >= requirementUsd8;
}

// Fair-value floor for the bought base itself: the resale must pay back at
// least (1 - discountBps/10000) of what `baseOut` is worth at the oracle
// fair — a mark-relative bound, not a cost-relative one. Callers should pass
// the EXPECTED fill (the buy quote's amountOut): the floor fill's fair value
// is the cost basis by construction, so a discounted floor on it is strictly
// weaker than the cost cover and never binds. In a phantom-edge regime every
// venue quotes far under fair, so a resale that merely covers cost still
// passes the cost gate while it can never realize anywhere near the mark:
// the base piles up as inventory marked at fair that nobody will pay for,
// and its mark decays with every adverse gap. Requiring the resale to reach
// near the fair value of the bought amount is what separates a real arb
// (buy under fair, exit near fair) from liquidity for a broken pool.
export function exitFairFloorUsd8(
  baseOut: bigint,
  fair: bigint,
  scale: bigint,
  discountBps: bigint,
): bigint {
  if (discountBps <= 0n) return 0n;
  const clamped = discountBps > 10_000n ? 10_000n : discountBps;
  return ((baseOut * fair) / scale) * (10_000n - clamped) / 10_000n;
}

// Degraded-feed band: lag beyond the strict staleness bound but still inside
// degradedSecs trades at tier 1 (quoted normally, gated harder at the send
// margin) instead of idling the block outright. degradedSecs 0 disables.
export function feedTier(
  answer: bigint,
  updatedAt: bigint,
  blockTs: bigint,
  staleSecs: bigint,
  degradedSecs: bigint,
): 0 | 1 | 2 {
  if (!feedIsStale(answer, updatedAt, blockTs, staleSecs)) return 0;
  if (
    degradedSecs > 0n &&
    !feedIsStale(answer, updatedAt, blockTs, degradedSecs)
  ) {
    return 1;
  }
  return 2;
}

// Degraded-feed margin: a block quoting off a stale-but-usable feed must clear
// floorUsd * multBps / 10_000 to send, paying a wider margin for staleness risk.
export function degradedMarginOk(
  net: bigint,
  floor: bigint,
  multBps: bigint,
): boolean {
  return net * 10_000n >= floor * multBps;
}
