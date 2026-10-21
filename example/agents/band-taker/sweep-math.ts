// sweep-math.ts — scalar math and the leg-failure cooldown state for the
// 2-tx sweeper leg in executor-runner.ts. Same convention as edge-math.ts /
// stable-math.ts: bigint only, USDC in 6dp units, USD8 = 8 decimals, fair =
// USD8 per whole base token, scale = 10^baseDecimals. No chain access — the
// runner feeds it quotes and it produces floors, spreads and state.
import { USD8_PER_USDC } from "./edge-math.js";

const BPS = 10_000n;

// Quoted round-trip spread in bps of the USDC input: (usdcBack - usdcIn)/usdcIn.
// Signed — a negative spread means the venues net a loss before gas.
export function spreadBps(usdcBack: bigint, usdcIn: bigint): bigint {
  if (usdcIn <= 0n) return 0n;
  return ((usdcBack - usdcIn) * BPS) / usdcIn;
}

// The spread bps the atomic route needs on the same notional to break even:
// (its modeled gas + BAND_MIN_PROFIT_USD floor) / notional. Both arguments in
// USDC units. The mode decision compares the quoted spread against this —
// below it the atomic path cannot fire, which is the band the sweep exists for.
export function atomicBreakevenBps(
  costUsdc: bigint,
  notionalUsdc: bigint,
): bigint {
  if (notionalUsdc <= 0n) return 0n;
  return (costUsdc * BPS) / notionalUsdc;
}

// Implied USD8-per-whole-base price of a buy quote: usdcIn(6dp) -> baseOut.
// Rounds down — a per-unit mark that slightly understates the venue's ask.
export function buyPxUsd8(
  usdcIn: bigint,
  baseOut: bigint,
  scale: bigint,
): bigint {
  if (baseOut <= 0n) return 0n;
  return (usdcIn * USD8_PER_USDC * scale) / baseOut;
}

// Implied USD8-per-whole-base price of a sell quote: baseIn -> usdcOut(6dp).
export function sellPxUsd8(
  usdcOut: bigint,
  baseIn: bigint,
  scale: bigint,
): bigint {
  if (baseIn <= 0n) return 0n;
  return (usdcOut * USD8_PER_USDC * scale) / baseIn;
}

// |px - fair| in bps of fair — the oracle-vs-pool dislocation a stressed pool
// shows before the spread itself looks wrong. 0 when fair is unreadable.
export function divergenceBps(pxUsd8: bigint, fairUsd8: bigint): bigint {
  if (fairUsd8 <= 0n) return 0n;
  const d = pxUsd8 > fairUsd8 ? pxUsd8 - fairUsd8 : fairUsd8 - pxUsd8;
  return (d * BPS) / fairUsd8;
}

// Market-stress divergence with the candidate's own leg venues exempted: a
// dislocation ON the pair's venues is what the round trip captures (the (b)
// case — one pool off fair while the rest track it), not evidence the market
// is stressed. The gate only wants divergence among venues the trade does not
// use. Returns the max divBps over the non-exempt venues.
export function pairExemptDivergence(
  divByVenue: ReadonlyMap<string, bigint>,
  exemptIds: readonly string[],
): bigint {
  let max = 0n;
  for (const [id, d] of divByVenue) {
    if (exemptIds.includes(id)) continue;
    if (d > max) max = d;
  }
  return max;
}

// A venue's divergence at one ladder size, falling back to its cross-size
// max when that rung produced no quote (scaled rungs stay off the base
// ladder's signal by design, and a failed quote leaves no reading — the
// venue max is the conservative choice in both cases).
export function venueDivAtSize(
  divByVenueSize: ReadonlyMap<string, ReadonlyMap<bigint, bigint>>,
  divByVenue: ReadonlyMap<string, bigint>,
  venueId: string,
  size: bigint,
): bigint {
  return (
    divByVenueSize.get(venueId)?.get(size) ?? divByVenue.get(venueId) ?? 0n
  );
}

// The divergence gate's per-candidate view in one step, all at the
// candidate's own size: `exemptId` is the pair's more-dislocated leg venue
// (argmax div at candSize), and `stressBps` is the pair-exempt divergence
// computed over every venue's div AT THAT SIZE — a venue off fair only at a
// bigger rung is pool thinness, not market stress, and must neither win the
// exemption nor veto the trade.
export function pairStressAtSize(
  divByVenueSize: ReadonlyMap<string, ReadonlyMap<bigint, bigint>>,
  divByVenue: ReadonlyMap<string, bigint>,
  pairIds: readonly [string, string],
  candSize: bigint,
): { exemptId: string; stressBps: bigint } {
  const divOf = (id: string) =>
    venueDivAtSize(divByVenueSize, divByVenue, id, candSize);
  const exemptId =
    divOf(pairIds[0]) >= divOf(pairIds[1]) ? pairIds[0] : pairIds[1];
  const atSize = new Map<string, bigint>();
  for (const id of divByVenue.keys()) {
    atSize.set(id, divOf(id));
  }
  return { exemptId, stressBps: pairExemptDivergence(atSize, [exemptId]) };
}

// Ranked sweep attempts: order candidate pairs by gross (usdcBack - size)
// descending so the attempt loop tries the biggest absolute spread first
// and falls through runner-ups when an earlier pair dies at a gate.
export interface SweepRanked {
  size: bigint;
  usdcBack: bigint;
}
export function rankSweepAttempts<T extends SweepRanked>(
  attempts: readonly T[],
): T[] {
  return [...attempts].sort((a, b) => {
    const ga = a.usdcBack - a.size;
    const gb = b.usdcBack - b.size;
    return ga > gb ? -1 : ga < gb ? 1 : 0;
  });
}

// Fair USD8 value of a base amount at the feed price.
export function fairValueUsd8(
  baseAmount: bigint,
  fair: bigint,
  scale: bigint,
): bigint {
  return (baseAmount * fair) / scale;
}

// Quote discounted by the slippage tolerance — the minOut a tx may accept
// while still landing near the quote. Mirrors applySlippage in the runner.
export function discountedUsdc(quoteUsdc: bigint, slippageBps: bigint): bigint {
  return (quoteUsdc * (BPS - slippageBps)) / BPS;
}

// Leg-2's min-out floor: the sell must return principal + both legs' modeled
// gas + the configured net floor, or the round trip provably loses — the same
// guarantee the atomic route's in-contract assert enforces, expressed as the
// EOA swap's amountOutMinimum. A pool that cannot pay it reverts leg-2 and the
// rescue path takes over; anything below it would realize a worse outcome
// than the bounded residual does.
export function leg2FloorUsdc(
  usdcIn: bigint,
  gasUsdc: bigint,
  minNetUsdc: bigint,
): bigint {
  return usdcIn + gasUsdc + minNetUsdc;
}

// Leg-1's minOut bound in base units: the buy fill below which even a
// quote-perfect leg-2 can no longer cover the round-trip floor. On thin
// spreads it sits just under the quote — a materially worse fill would only
// strand inventory leg-2's floor rejects anyway, so an early leg-1 revert
// (gas only) is strictly better. Ceil-rounded so the bound never sits under
// the true breakeven fill. floorUsd must already satisfy floorUsd <=
// usdcBack (the net gate), which keeps the result <= baseOut.
export function sweepBuyFloorBase(
  floorUsd: bigint,
  baseOut: bigint,
  usdcBack: bigint,
): bigint {
  if (floorUsd <= 0n || baseOut <= 0n || usdcBack <= 0n) return 0n;
  return (floorUsd * baseOut + usdcBack - 1n) / usdcBack;
}

// The fair floor as a USDC minOut: fairUsd8 * (1 + minBps/1e4) in 6dp units —
// the value-side of clearsFairFloor for building the tx's amountOutMinimum.
export function fairFloorUsdc(fairUsd8: bigint, minBps: bigint): bigint {
  return (fairUsd8 * (BPS + minBps)) / BPS / USD8_PER_USDC;
}

// Signed fair-floor gate for the residual unwind / rescue sell: the quote must
// cover fair * (1 + minBps/1e4). minBps may be negative (a tolerance below
// fair — exiting a little under mark beats holding a dislocated residual) or
// positive (require convergence before selling). The comparison is done in
// units, not bps, so it is exact at any size.
export function clearsFairFloor(
  quoteUsd8: bigint,
  fairUsd8: bigint,
  minBps: bigint,
): boolean {
  return quoteUsd8 * BPS >= fairUsd8 * (BPS + minBps);
}

// ---- leg-failure cooldown ---------------------------------------------------
// The sweep's analog of agent.ts's missStreak/muteUntil, kept pure: `recent`
// is the rolling window of leg-failure block numbers the mode's revert-rate
// signal reads; `streak` counts consecutive degraded round trips and mutes
// the market for muteBlocks once it reaches trip. A clean landing (leg-2 or a
// rescue) resets the streak but the revert still entered `recent` — a venue
// that keeps reverting leg-2 while the rescue always lands shows an elevated
// revert rate (mode pauses) without necessarily tripping the mute.
export interface SweepFailState {
  streak: number;
  muteUntil: bigint; // block until which entries on this market are muted
  recent: bigint[]; // recent leg-failure block numbers, ascending
}

export function sweepFailNew(): SweepFailState {
  return { streak: 0, muteUntil: 0n, recent: [] };
}

// Record one leg outcome. `failed` counts a leg-1 revert, a leg-2 revert (even
// when the rescue lands), a rescue failure and a residual acceptance — the
// events the revert-rate signal should see. Returns true when this record
// tripped the mute.
export function sweepFailRecord(
  s: SweepFailState,
  block: bigint,
  failed: boolean,
  trip: number,
  muteBlocks: bigint,
): boolean {
  if (!failed) {
    s.streak = 0;
    return false;
  }
  s.streak += 1;
  s.recent.push(block);
  if (s.streak >= trip) {
    s.muteUntil = block + muteBlocks;
    s.streak = 0;
    return true;
  }
  return false;
}

export function sweepMuted(s: SweepFailState, block: bigint): boolean {
  return block < s.muteUntil;
}

// Failures inside the trailing `windowBlocks` — the mode's revert-rate input.
// Trims as it counts: `recent` only grows on failures, so this stays small.
export function sweepRecentFailures(
  s: SweepFailState,
  block: bigint,
  windowBlocks: bigint,
): number {
  const cutoff = block - windowBlocks;
  while (s.recent.length > 0 && s.recent[0] <= cutoff) s.recent.shift();
  return s.recent.length;
}

// Outcome of a sweep send — mirrors sendPlan's return in sweep-runner.ts so
// the decrement rule is testable without the runner's chain access.
export type SweepSendOutcome =
  | "landed-executed"
  | "landed-noop"
  | "landed"
  | "dry-run"
  | "send-error";

// Whether the local USDC-grant tracker should count a send's pull as spent.
// Clean sends decrement unconditionally — matching the long-standing local
// estimate whose overshoot the periodic refresh corrects. Override sends
// decrement only on a confirmed Executed: a landed noop or a reverted
// receipt both prove the pull rolled back, and a sendPlan throw resyncs the
// real allowance instead of guessing (a phantom decrement would skip viable
// trades and buy an unnecessary top-up).
export function allowanceDecrements(
  noopOverride: boolean,
  outcome: SweepSendOutcome,
): boolean {
  if (!noopOverride) return true;
  return outcome === "landed-executed";
}

// Pick the block's single send: a clean sim always outranks a noop-override
// fallback regardless of net, so an override only fires when nothing
// executable was found. Within each class the highest net wins; ties keep
// the earlier candidate (stable eval order).
export function pickSweepPlan<T extends { net: bigint; noopOverride?: boolean }>(
  plans: T[],
): T | null {
  let best: T | null = null;
  let bestOverride: T | null = null;
  for (const p of plans) {
    if (p.noopOverride) {
      if (!bestOverride || p.net > bestOverride.net) bestOverride = p;
    } else if (!best || p.net > best.net) {
      best = p;
    }
  }
  return best ?? bestOverride;
}
