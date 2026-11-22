// momentum-math.ts — pure decisions for the gap-following momentum sleeve.
// Split from momentum-lane.ts so the state transitions are unit-testable
// without an RPC (same math/lane split as lp-math/edge-math).

export const BPS = 10_000n;

export interface FairTick {
  ts: bigint;
  px: bigint; // USD8 per base unit
}

export type AnchorMode = "min" | "start";

// "min": the level an up-gap is measured against. Gaps under §3.2 are
// permanent steps, so the window LOW (not the last tick, not an average) is
// the right anchor: a real gap keeps px far above every pre-gap tick, while
// slow drift only lifts px marginally above the window low.
// "start": px at the window's start edge — the newest tick at-or-before
// nowTs - anchorSecs, or the oldest in-window tick when history is already
// pruned to the window — px-vs-lookback-start, i.e. signed drift. The gap
// lane's min anchor measures a BOUNCE off the window low, which fires on
// knife-catches in a downtrend too; a trend sleeve that is meant to hold
// only while drift is positive needs the start anchor.
export function anchorPx(
  hist: readonly FairTick[],
  nowTs: bigint,
  anchorSecs: number,
  mode: AnchorMode = "min",
): bigint {
  if (mode === "start") {
    const edge = nowTs - BigInt(anchorSecs);
    let px = 0n;
    for (const h of hist) {
      if (h.ts <= edge) px = h.px;
      else break;
    }
    return px !== 0n ? px : hist.length > 0 ? hist[0].px : 0n;
  }
  let lo = hist.length > 0 ? hist[hist.length - 1].px : 0n;
  for (const h of hist) {
    if (nowTs - h.ts > anchorSecs) continue;
    if (h.px < lo) lo = h.px;
  }
  return lo;
}

// Signed bps move of px vs the anchor ((px-anchor)/anchor * 1e4).
export function gapMoveBps(px: bigint, anchor: bigint): bigint {
  if (anchor <= 0n) return 0n;
  return ((px - anchor) * BPS) / anchor;
}

// Fair level at which a long exits: trailing stop below the running peak.
export function stopPx(peakFairUsd8: bigint, stopBps: bigint): bigint {
  return (peakFairUsd8 * (BPS - stopBps)) / BPS;
}

// USDC to commit on an entry: the smaller of the notional cap and the wallet
// budget share. Zero-budget or empty wallet -> 0 (skip).
export function entrySpend(usdcBalUnits: bigint, budgetBps: bigint, maxUnits: bigint): bigint {
  if (usdcBalUnits <= 0n) return 0n;
  const byBudget = (usdcBalUnits * budgetBps) / BPS;
  return byBudget < maxUnits ? byBudget : maxUnits;
}

// Confirmation state machine per eval: armed counts consecutive evals with
// moveBps >= gapBps; resets to 0 when the move collapses (spike, not gap).
export function nextArmed(armed: number, moveBps: bigint, gapBps: bigint): number {
  return moveBps >= gapBps ? armed + 1 : 0;
}

// Exit decision for a held long: trailing stop on the fair peak, or hold
// timeout. Returns the reason or null to keep holding.
export function exitReason(
  px: bigint,
  peakFairUsd8: bigint,
  stopBps: bigint,
  block: bigint,
  entryBlock: bigint,
  holdBlocks: bigint,
): "trailing-stop" | "timeout" | null {
  if (holdBlocks > 0n && block - entryBlock >= holdBlocks) return "timeout";
  if (px <= stopPx(peakFairUsd8, stopBps)) return "trailing-stop";
  return null;
}
