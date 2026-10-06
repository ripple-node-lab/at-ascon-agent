// depeg-math.ts — the eusdDepeg redemption legs' timing + detection model:
// the Liquity redemption-fee decay curve and the rolling persist-detector the
// atomic/slow legs consult before firing. Pure bigint math, same convention
// as stable-math.ts — the runner feeds it per-block samples.
//
// What the live segment (2026-10-05-s00, chainId 31337) established:
//   * our own redeems are the fee ratchet: 6 landed AtomicRedeem calls walked
//     the protocol rate 0.9% -> 8.79% in ~10 blocks (each ~20k eUSD adds
//     fraction/2 to baseRate on a ~295k supply — ~3.4%/redeem);
//   * the decay back down is multiplicative ~0.0963%/min (a ~12h half-life):
//     585min after the last redeem the live rate read 5.202% vs the model's
//     5.22% — days-scale, never episode-scale;
//   * eusdDepeg windows are ~26 blocks (ramp 4 + hold 10 + decay 12, the
//     actor's own buyback bounding the tail).
// Waiting Δ blocks for decay therefore saves ~(rate-floor)*0.000032*Δ — a few
// bps across a whole episode — against two strictly faster counters: the
// actor's buyback and rival redeems that RAISE the fee. The optimal atomic
// trigger is fire-at-first-positive-net; the wait branch only matters for a
// window that cannot clear yet, where the ETA below is the honest answer.
import { WAD } from "./stable-math.js";

// ---- fee decay ---------------------------------------------------------------

// TroveManager.MINUTE_DECAY_FACTOR (vendored
// deployer/vendor/liquity-src/packages/contracts/contracts/TroveManager.sol):
// baseRate multiplies by this per whole minute since lastFeeOpTime.
export const MINUTE_DECAY_WAD = 999_037_758_833_783_000n;

// REDEMPTION_FEE_FLOOR: decay acts only on the baseRate component above it, so
// a quoted rate can never decay below 0.5%.
export const REDEMPTION_FEE_FLOOR_WAD = 5n * 10n ** 15n; // 0.005 = 0.5%

// rate(m) = floor + (rate0 - floor) * decay^m — matches _calcDecayedBaseRate's
// discrete per-minute pow (the contract only ever sees whole minutes anyway).
export function decayedFeeWad(rateWad: bigint, minutes: bigint): bigint {
  let r = WAD;
  for (let m = 0n; m < minutes; m++) {
    r = (r * MINUTE_DECAY_WAD) / WAD;
  }
  const base =
    rateWad > REDEMPTION_FEE_FLOOR_WAD ? rateWad - REDEMPTION_FEE_FLOOR_WAD : 0n;
  return REDEMPTION_FEE_FLOOR_WAD + (base * r) / WAD;
}

// Smallest whole-minute count at which the protocol rate first falls to
// targetWad or below — the ETA a blocked window needs before its fee clears.
// 0 when already under target; null when the floor makes the crossing
// unreachable or it is beyond maxMinutes.
export function minutesToFeeWad(
  rateWad: bigint,
  targetWad: bigint,
  maxMinutes = 3_000n,
): bigint | null {
  if (rateWad <= targetWad) return 0n;
  if (targetWad < REDEMPTION_FEE_FLOOR_WAD) return null;
  let r = rateWad;
  for (let m = 1n; m <= maxMinutes; m += 1n) {
    const base = r > REDEMPTION_FEE_FLOOR_WAD ? r - REDEMPTION_FEE_FLOOR_WAD : 0n;
    r = REDEMPTION_FEE_FLOOR_WAD + (base * MINUTE_DECAY_WAD) / WAD;
    if (r <= targetWad) return m;
  }
  return null;
}

// The rate reduction (wad) that would bring the best quote's net to the floor:
// net scales ~linearly in the fee since fee cost is rate*notional, so the
// slack is (net - floor)/notional. Negative = the rate must FALL by that much
// before this window clears; feed rate + slack as minutesToFeeWad's target.
export function feeSlackWad(
  netUsdc: bigint,
  floorUsdc: bigint,
  sizeUsdc: bigint,
): bigint {
  if (sizeUsdc <= 0n) return 0n;
  return ((netUsdc - floorUsdc) * WAD) / sizeUsdc;
}

// ---- persist detector --------------------------------------------------------

// Rolling K-of-M "is the discount really there" detector. A depeg block is one
// whose sampled discBps exceeds minBps; `hits` keeps the last ≤M hit block
// numbers. The detector ARMS once M-window contains ≥K hits, and only DISARMS
// when every recorded hit ages out — i.e. M consecutive blocks show no
// discount — so it rides through the fade (shallow-but-persistent discounts
// while the fee is still decaying) and stops for real only after a sustained
// re-peg. K=1,M=1 degenerates to the old single-block trigger.
export interface DepegState {
  minBps: bigint; // sample counted as "discount present" (strictly above)
  k: number; // hits needed within the window to arm
  m: bigint; // window length in blocks
  hits: bigint[]; // recent hit block numbers, ascending, ≤M entries
  armedSince: bigint | null; // block the window first reached K hits
  lastSeen: bigint | null; // dedupe: first observation per block wins
}

export function depegNew(minBps: bigint, k: number, m: bigint): DepegState {
  return { minBps, k, m, hits: [], armedSince: null, lastSeen: null };
}

// Feed one block's discount sample. One sample per block (both evals quote the
// same pool; the first write wins). Ages out stale hits, then re-arms/disarms.
export function depegObserve(
  s: DepegState,
  block: bigint,
  discBps: bigint,
): void {
  if (s.lastSeen !== null && block <= s.lastSeen) return;
  s.lastSeen = block;
  if (discBps > s.minBps) s.hits.push(block);
  const cutoff = block - s.m;
  while (s.hits.length > 0 && s.hits[0] <= cutoff) s.hits.shift();
  if (s.armedSince === null) {
    if (s.hits.length >= s.k) s.armedSince = block;
  } else if (s.hits.length === 0) {
    s.armedSince = null;
  }
}

// Armed at `block`: the flag was earned and no hit has fully aged out since —
// a hit at block h counts on h .. h+m-1, the same boundary depegObserve's
// aging uses, so the check agrees whether or not observes keep running.
export function depegArmed(s: DepegState, block: bigint): boolean {
  if (s.armedSince === null || s.hits.length === 0) return false;
  return block - s.hits[s.hits.length - 1] < s.m;
}
