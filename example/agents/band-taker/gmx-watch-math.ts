// gmx-watch-math.ts — pure math for the GMX venue watcher (read-only monitor).
//
// The watcher tracks whether the ETH_USD perp can absorb new positions at all:
// every side's reserve headroom (pool collateral value * openInterestReserveFactor
// minus the reserved notional), the flow account's position sizes, and the mock
// oracle's deviation from the fair feed. All monetary values here are USD * 1e8
// ("usd8"), the same unit edge-math.ts uses, so thresholds are exact bigints.
//
// On-chain formula (deployer/vendor/gmx-src/contracts/market/MarketUtils.sol):
//   poolUsd(isLong)        = poolAmount(market, isLong ? longToken : shortToken) * tokenPrice.min
//   maxReservedUsd         = poolUsd * openInterestReserveFactor / 1e30
//   reservedUsd (longs)    = openInterestInTokens(longs) * indexTokenPrice.max
//   reservedUsd (shorts)   = openInterest(shorts)                       // stored as USD * 1e30
// An increase reverts with InsufficientReserve when reservedUsd > maxReservedUsd.

// GMX scales USD and factors by 1e30.
export const FACTOR_1E30 = 10n ** 30n;
export const USD_1E30 = 10n ** 30n;

// A GMX stored price is usd * 10^(30 - tokenDecimals); usd8 = usd * 1e8.
export function gmxPriceToUsd8(rawPrice: bigint, tokenDecimals: number): bigint {
  const shift = BigInt(tokenDecimals - 22);
  return shift >= 0n ? rawPrice * 10n ** shift : rawPrice / 10n ** -shift;
}

// Token amount (native decimals) * usd8 price -> usd8.
export function amountToUsd8(
  amount: bigint,
  tokenDecimals: number,
  priceUsd8: bigint,
): bigint {
  return (amount * priceUsd8) / 10n ** BigInt(tokenDecimals);
}

// USD * 1e30 (DataStore open interest) -> usd8.
export function usd1e30ToUsd8(value: bigint): bigint {
  return value / (USD_1E30 / 10n ** 8n);
}

// maxReservedUsd for a side: poolUsd * factor / 1e30, all in usd8.
export function reserveCapUsd8(
  poolUsd8: bigint,
  reserveFactor1e30: bigint,
): bigint {
  return (poolUsd8 * reserveFactor1e30) / FACTOR_1E30;
}

// Signed mark-minus-fair deviation in bps of fair (0 on a dead feed).
export function deviationBps(markUsd8: bigint, fairUsd8: bigint): bigint {
  if (fairUsd8 <= 0n) return 0n;
  return ((markUsd8 - fairUsd8) * 10_000n) / fairUsd8;
}

// savedFundingFactorPerSecond (signed, 1e30 scale) -> bps per hour * 1e6.
// Positive = longs pay shorts. Scaled so sub-bps rates (the current ~0.0044)
// stay visible in the event payload instead of truncating to zero.
export function fundingPerHourBpsE6(savedPerSecond: bigint): bigint {
  return (savedPerSecond * 3600n * 10_000n * 1_000_000n) / FACTOR_1E30;
}

// ---- trigger decision ------------------------------------------------------

// One side's numbers at a block. freeUsd8 is cap minus reserved (can be <= 0).
export interface SideState {
  oiUsd8: bigint;
  capUsd8: bigint;
  freeUsd8: bigint;
}

export interface WatchState {
  long: SideState;
  short: SideState;
  // Mock oracle max price vs fair feed, signed bps.
  markDevBps: bigint;
  // Flow account position size per side, each in its own price-stable unit:
  // longs in index tokens (sizeInUsd drifts with the index price), shorts in usd8.
  flowLongTokens: bigint;
  flowShortUsd8: bigint;
}

export interface WatchThresholds {
  // A side counts as open only above this much headroom (usd8).
  minFreeUsd8: bigint;
  // Fire on |deviationBps| crossings above this.
  deviationBps: bigint;
  // Minimum flow-position drop to report, per side's unit above.
  flowDropLongTokens: bigint;
  flowDropShortUsd8: bigint;
}

// Reason ids returned by watchReasons. "init" marks the first sample of a run so
// the JSONL stream always starts with one full-state record.
export type WatchReason =
  | "init"
  | "headroom-long"
  | "headroom-short"
  | "flow-decrease"
  | "mark-deviation";

// Edge-triggered: a reason fires on the sample where its condition becomes true,
// not while it stays true — a book that stays open emits once, a deviation that
// stays hot emits once, and each fresh flow-position drop emits again.
export function watchReasons(
  prev: WatchState | null,
  cur: WatchState,
  th: WatchThresholds,
): WatchReason[] {
  const reasons: WatchReason[] = [];
  if (prev === null) reasons.push("init");
  const longOpenNow = cur.long.freeUsd8 > th.minFreeUsd8;
  const longOpenPrev =
    prev !== null && prev.long.freeUsd8 > th.minFreeUsd8;
  if (longOpenNow && !longOpenPrev) reasons.push("headroom-long");
  const shortOpenNow = cur.short.freeUsd8 > th.minFreeUsd8;
  const shortOpenPrev =
    prev !== null && prev.short.freeUsd8 > th.minFreeUsd8;
  if (shortOpenNow && !shortOpenPrev) reasons.push("headroom-short");
  if (prev !== null) {
    // drop > 0 keeps a zero epsilon (GMX_WATCH_FLOW_DROP_USD=0, or a dead index
    // price) from reporting "decrease" on an unchanged position.
    const longDrop = prev.flowLongTokens - cur.flowLongTokens;
    const shortDrop = prev.flowShortUsd8 - cur.flowShortUsd8;
    if (
      (longDrop > 0n && longDrop >= th.flowDropLongTokens) ||
      (shortDrop > 0n && shortDrop >= th.flowDropShortUsd8)
    )
      reasons.push("flow-decrease");
  }
  const dev = cur.markDevBps < 0n ? -cur.markDevBps : cur.markDevBps;
  const pDev =
    prev === null
      ? 0n
      : prev.markDevBps < 0n
        ? -prev.markDevBps
        : prev.markDevBps;
  if (dev > th.deviationBps && pDev <= th.deviationBps)
    reasons.push("mark-deviation");
  return reasons;
}

// Inputs to watchThresholds. indexUsd8 is the index-token mark to convert the
// long-side USD epsilon with — pass the block's live price so the token cutoff
// tracks the market, with a startup price only as the dead-oracle fallback.
export interface WatchThresholdSpec {
  minFreeUsd8: bigint;
  deviationBps: bigint;
  flowDropUsd8: bigint;
  indexDecimals: number;
  indexUsd8: bigint;
}

// Build thresholds from USD env values: the flow-drop epsilon arrives in usd8
// but the long side is tracked in index tokens (its sizeInUsd drifts with the
// index price), so convert it at the current mark. A zero/negative mark leaves
// the token epsilon at 0 — a side that cannot be priced accepts every drop.
export function watchThresholds(opts: WatchThresholdSpec): WatchThresholds {
  return {
    minFreeUsd8: opts.minFreeUsd8,
    deviationBps: opts.deviationBps,
    flowDropLongTokens:
      opts.indexUsd8 > 0n
        ? (opts.flowDropUsd8 * 10n ** BigInt(opts.indexDecimals)) /
          opts.indexUsd8
        : 0n,
    flowDropShortUsd8: opts.flowDropUsd8,
  };
}
