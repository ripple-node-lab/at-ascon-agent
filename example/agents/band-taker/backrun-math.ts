// backrun-math.ts — pure detection/sampling math for the informed-flow
// backrun lane in executor-runner.ts (BACKRUN_* envs). Scalar bigint only so
// the trigger semantics are unit-testable without a chain.
//
// Model: per band (market+venue) the edge scan's quote wave yields an implied
// px (usd8 per whole base unit) each block, per direction. A block-over-block
// venue move past BACKRUN_TRIGGER_BPS while the fair feed moved under half
// that is informed flow landing on the venue — the venue now sits off fair
// and the first rebalancing leg collects the band. Oracle drift moves venue
// and fair together and never arms.
//
// Sample discipline: buy and sell px series are kept SEPARATE (bid/ask — a
// mix would read the spread itself as a move), and each direction stores the
// fair stamped AT its px's block, so a quote that goes missing for a while
// re-compares over the true interval, not a shorter one.

// One direction's retained sample: px = implied usd8/base-unit, fair = the
// feed answer stamped at the same block. px = 0 means "never measured".
export interface BandSample {
  px: bigint;
  fair: bigint;
}

// Per-band retained state (two independent series).
export interface BandRecord {
  buy: BandSample;
  sell: BandSample;
}

// This block's measured px for a venue (0 = no quote this block).
export interface VenuePx {
  buy: bigint;
  sell: bigint;
}

export const EMPTY_SAMPLE: BandSample = { px: 0n, fair: 0n };

export const bpsDelta = (now: bigint, prev: bigint): bigint =>
  ((now > prev ? now - prev : prev - now) * 10_000n) / prev;

// Pick the series to compare this block: prefer sell (the venue's
// USDC-per-base ask) when both sides were measured; fall back to buy. null =
// no like-for-like pair exists (no prior sample, or the matching direction
// had no quote either block).
export function backrunCompare(
  prev: BandRecord,
  cur: VenuePx,
): { pxPrev: bigint; pxNow: bigint; fairPrev: bigint } | null {
  if (prev.sell.px > 0n && cur.sell > 0n && prev.sell.fair > 0n) {
    return { pxPrev: prev.sell.px, pxNow: cur.sell, fairPrev: prev.sell.fair };
  }
  if (prev.buy.px > 0n && cur.buy > 0n && prev.buy.fair > 0n) {
    return { pxPrev: prev.buy.px, pxNow: cur.buy, fairPrev: prev.buy.fair };
  }
  return null;
}

// The trigger: venue dislocation at/above triggerBps AND the fair move under
// half of it (strictly under — half is still "the venue moved alone").
export function backrunArmed(
  pxPrev: bigint,
  pxNow: bigint,
  fairPrev: bigint,
  fairNow: bigint,
  triggerBps: bigint,
): { armed: boolean; dislocBps: bigint; fairMoveBps: bigint } {
  if (pxPrev <= 0n || pxNow <= 0n || fairPrev <= 0n) {
    return { armed: false, dislocBps: 0n, fairMoveBps: 0n };
  }
  const dislocBps = bpsDelta(pxNow, pxPrev);
  const fairMoveBps = bpsDelta(fairNow, fairPrev);
  return {
    armed: dislocBps >= triggerBps && fairMoveBps * 2n <= dislocBps,
    dislocBps,
    fairMoveBps,
  };
}

// Rebalance direction: the venue sits under fair -> buy it back toward fair;
// above -> sell into it. px == fair degenerates to sell (no edge either way).
export function backrunDirection(pxNow: bigint, fair: bigint): "buy" | "sell" {
  return pxNow < fair ? "buy" : "sell";
}

// Estimated mark edge of a buy at the measured px — feeds the inventory
// headroom bound (the realized fill at a larger size can only be worse, so
// this estimate is conservative for the cap).
export function backrunEstEdgeBps(pxNow: bigint, fair: bigint): bigint {
  return fair > pxNow ? ((fair - pxNow) * 10_000n) / fair : 0n;
}

// Next retained record: a measured direction re-dates BOTH px and fair to
// this block; an unmeasured direction keeps its last pair untouched.
export function backrunNext(
  prev: BandRecord | undefined,
  cur: VenuePx,
  fair: bigint,
): BandRecord {
  return {
    buy:
      cur.buy > 0n
        ? { px: cur.buy, fair }
        : { px: prev?.buy.px ?? 0n, fair: prev?.buy.fair ?? fair },
    sell:
      cur.sell > 0n
        ? { px: cur.sell, fair }
        : { px: prev?.sell.px ?? 0n, fair: prev?.sell.fair ?? fair },
  };
}
