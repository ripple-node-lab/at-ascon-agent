// sweep-size-math.ts — opt-in scaled-rung selection for the 2-tx sweeper leg.
// Same convention as sweep-math.ts: bigint only, USDC in 6dp units, no chain
// access — the runner feeds it the base ladder's measured winner and it
// produces the extra sizes to probe. Every default path is byte-identical to
// the pre-scale behavior: with the gate off this module contributes nothing.
import { atomicBreakevenBps } from "./sweep-math.js";

export interface ArmedSweepSizesOpts {
  // Measured round-trip spread (bps) of the base ladder's winning candidate —
  // the "spread at size" the arm gate reads.
  baseSpreadBps: bigint;
  // Spread at/above which the extra rungs are probed. 0 = disabled.
  armBps: bigint;
  // Parsed ladder of additional sizes (6dp USDC units), already clamped to
  // SWEEP_SCALE_MAX_USD by parseUsdcLadder.
  extraSizes: readonly bigint[];
  // Hard ceiling for scaled rungs (6dp). Default = SWEEP_MAX_USD.
  maxUsd: bigint;
  // This block's shared USDC cap (min owner balance, BAND_MAX_USDC) — the same
  // inventory discipline the base ladder already obeys.
  capUsd: bigint;
  // The base rungs already probed this block — duplicates are dropped so an
  // armed block never re-quotes a size it already priced.
  baseSizes: readonly bigint[];
}

// Whether the scaled-rung feature can ever arm this run — arm threshold and
// extra rungs both configured. The grant envelope reads this so a bare
// SWEEP_SCALE_MAX_USD cannot enlarge approvals for trades that can't fire;
// armedSweepSizes encodes the same off-condition at quote time.
export function sweepScaleConfigured(
  armBps: bigint,
  extraSizes: readonly bigint[],
): boolean {
  return armBps > 0n && extraSizes.length > 0;
}

// Additional sweep rungs to quote on an armed block. Returns [] unless the
// whole gate is configured AND the measured base spread clears it — callers
// then skip the extra quote wave entirely, so thin blocks cost exactly the
// reads they cost today.
export function armedSweepSizes(o: ArmedSweepSizesOpts): bigint[] {
  if (o.armBps <= 0n || o.extraSizes.length === 0) return [];
  if (o.baseSpreadBps < o.armBps) return [];
  const cap = o.maxUsd < o.capUsd ? o.maxUsd : o.capUsd;
  const out: bigint[] = [];
  for (const s of o.extraSizes) {
    if (s <= 0n || s > cap) continue;
    if (o.baseSizes.includes(s)) continue;
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

// Whether one ranked attempt may bypass only the persistence regime gate in a
// bounded small-size probe. Scaled rungs are never eligible: their residual is
// large enough that one-block flicker risk must remain persistence-gated.
export function sweepPersistenceBypassed(
  sizeUsdc: bigint,
  bypassMaxUsdc: bigint,
  scaled: boolean,
): boolean {
  return !scaled && bypassMaxUsdc > 0n && sizeUsdc <= bypassMaxUsdc;
}

// Effective min-edge floor for a scaled rung: the lane's flat floor plus a
// size-proportional fill-drift allowance (bps per $1,000 of rung notional,
// size in 6dp USDC units). A bigger rung's two legs pay more quote-vs-fill
// slippage than the base ladder — own-impact on leg 1 reverts before leg 2
// fills, and the background flow that re-aligns a visible imbalance scales
// with the trade's size — so the flat floor that suffices at $800 is
// structurally thin at $3,200. Measured: adverse drift ~0bps at 800 vs a
// consistent ~10bps at 3,200 (fork drill, quiet pools; live runs report
// −5..−25 USD roundtrips at 3,200 on +7..55bps entries). 0 = the legacy
// flat floor; every default path stays byte-identical.
const USD_PER_KUSD = 1_000_000_000n; // $1,000 in 6dp USDC units
export function scaledRungMinEdgeBps(
  minEdgeBps: bigint,
  driftBpsPerKusd: bigint,
  size: bigint,
  absoluteMinEdgeBps = 0n,
): bigint {
  const dynamic =
    driftBpsPerKusd <= 0n || size <= 0n
      ? minEdgeBps
      : minEdgeBps + (driftBpsPerKusd * size) / USD_PER_KUSD;
  return absoluteMinEdgeBps > dynamic ? absoluteMinEdgeBps : dynamic;
}


// The entry floor applied to one ranked sweep attempt. Scaled rungs keep the
// shared floor because their own drift/absolute floors are already layered on
// top during qualification; unscaled attempts use the independently tuned
// base-ladder floor.
export function sweepAttemptMinEdgeBps(
  scaled: boolean,
  minEdgeBps: bigint,
  baseMinEdgeBps: bigint,
): bigint {
  return scaled ? minEdgeBps : baseMinEdgeBps;
}

export interface ScaledRungUpgradeOpts {
  // Round-trip spread the scaled rung quoted (signed bps of size).
  spreadBps: bigint;
  // The scaled rung's gross edge: usdcBack - size (6dp units, can be negative).
  grossUsdc: bigint;
  // The incumbent base-ladder winner's gross edge (6dp units).
  incumbentGrossUsdc: bigint;
  // SWEEP_MIN_EDGE_BPS — the same floor the lane applies before pricing.
  minEdgeBps: bigint;
  // SWEEP_SCALE_DRIFT_BPS_PER_KUSD — optional size-proportional addition to
  // that floor (see scaledRungMinEdgeBps). Undefined/0 = legacy flat floor.
  driftBpsPerKusd?: bigint;
  // SWEEP_SCALE_MIN_EDGE_BPS — optional absolute floor for scaled rungs. This
  // is the measured-band floor; the adaptive drift term can still tighten
  // above it, but a conservative static coefficient need not block the first
  // measurement at a larger size.
  absoluteMinEdgeBps?: bigint;
  // atomicCostUsdc for this block (6dp units) — the atomic route's modeled
  // all-in cost. The sweep lane exists strictly below that route's breakeven;
  // a rung whose spread clears the breakeven belongs to the pair scan.
  atomicCostUsdc: bigint;
  // The rung's size (6dp units) — the breakeven is size-relative.
  size: bigint;
  // True only when the lane regime is left to the mode decision (SWEEP_MODE
  // auto). Pinned modes (sweep-only) have no atomic lane to defer to, so the
  // breakeven check is skipped there.
  respectAtomicLane: boolean;
}

// Whether a quoted scaled rung earns the preferred attempt ahead of the
// incumbent. A rung must (a) clear the min-edge floor itself and (b) beat
// the incumbent on absolute gross — never on bps alone. While the auto mode
// owns routing, (c) it must stay inside this lane's band: below the atomic
// route's breakeven at its own size, so the attempt can never promote a
// regime the mode would hand to the pair scan instead. The incumbent stays
// queued regardless — a failed downstream gate forfeits only this attempt.
export function scaledRungQualifies(o: ScaledRungUpgradeOpts): boolean {
  if (
    o.spreadBps <
    scaledRungMinEdgeBps(
      o.minEdgeBps,
      o.driftBpsPerKusd ?? 0n,
      o.size,
      o.absoluteMinEdgeBps ?? 0n,
    )
  )
    return false;
  if (o.grossUsdc <= o.incumbentGrossUsdc) return false;
  if (o.grossUsdc <= 0n) return false;
  if (o.respectAtomicLane) {
    if (o.spreadBps >= atomicBreakevenBps(o.atomicCostUsdc, o.size)) {
      return false;
    }
  }
  return true;
}

// Effective entry notional the sweep lane can put at risk per round trip —
// the larger of the legacy cap and the configured scaled ceiling. Feeds the
// approve-grant targets and documents the residual bound: entries pause while
// a residual is open, so total sweep inventory risk stays <= this at fair.
// With the default config (SWEEP_SCALE_MAX_USD unset) this is exactly
// SWEEP_MAX_USD — identical grants to before. Callers apply the result only
// when sweepScaleConfigured says the ladder can arm.
export function sweepEntryCapUsdc(
  sweepMaxUsdc: bigint,
  sweepScaleMaxUsdc: bigint,
): bigint {
  return sweepScaleMaxUsdc > sweepMaxUsdc ? sweepScaleMaxUsdc : sweepMaxUsdc;
}

// ---- adaptive drift coefficient (SWEEP_SCALE_DRIFT_ADAPT) ----
// The static knob above is an operator's guess at the size-proportional
// allowance; the adapt gate derives it instead from the lane's own reconcile
// data. Each completed scaled round trip yields one sample — the per-$1,000
// drift coefficient that would have priced that trip's quote-vs-fill slippage
// — and the effective coefficient tracks a bounded quantile of the trailing
// window. Adaptation can only TIGHTEN the floor (never below the static
// knob), matching the idiom of the lane's other governors.

// One completed scaled round trip's measured fill drift as a bps-per-$1,000
// coefficient: drift_bps = driftUsd8*100/size (driftUsd8 = expected minus
// realized round-trip net, 8dp USD — positive means the fills underdelivered)
// and per-kUSD normalisation multiplies by 1e9/size, so the coefficient is
// driftUsd8*1e11/size² for 6dp sizes. Signed — a round trip that beats its
// quote yields a negative sample so the trailing quantile can fall, not only
// rise. Degenerate sizes yield 0 (ignored) rather than exploding.
export function driftToBpsPerKusd(
  driftUsd8: bigint,
  sizeUsdc: bigint,
): bigint {
  if (sizeUsdc <= 0n) return 0n;
  return (driftUsd8 * 100_000_000_000n) / (sizeUsdc * sizeUsdc);
}

// Append one sample to the trailing window, dropping the oldest past
// `window` entries. Mutates `samples`. window <= 0 records nothing — a
// no-memory window keeps the quantile from ever engaging (and never grows
// an unbounded history in a long-running process).
export function pushDriftSample(
  samples: bigint[],
  coeff: bigint,
  window: number,
): void {
  if (window <= 0) return;
  samples.push(coeff);
  if (samples.length > window) samples.splice(0, samples.length - window);
}

// Effective drift coefficient under SWEEP_SCALE_DRIFT_ADAPT: the nearest-rank
// p75 of the trailing window, clamped to [staticBpsPerKusd, maxBpsPerKusd].
// The static knob is the floor — a measured-loss signal may raise the bar but
// never lowers the operator's floor. The quantile supplies the asymmetry:
// the coefficient tightens as soon as the adverse tail of recent round trips
// demands it and only relaxes after a full window of better fills — no decay
// timer needed. Below minSamples the window is too thin to trust and the
// static knob applies verbatim (a restarted process behaves exactly like the
// un-adapted lane until its first MIN_SAMPLES scaled round trips).
export function adaptiveDriftBpsPerKusd(
  samples: readonly bigint[],
  staticBpsPerKusd: bigint,
  maxBpsPerKusd: bigint,
  minSamples: number,
): bigint {
  if (minSamples > 0 && samples.length < minSamples) return staticBpsPerKusd;
  if (samples.length === 0) return staticBpsPerKusd;
  const sorted = [...samples].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const p75 = sorted[Math.ceil((sorted.length * 75) / 100) - 1];
  const bound =
    maxBpsPerKusd > staticBpsPerKusd ? maxBpsPerKusd : staticBpsPerKusd;
  if (p75 > bound) return bound;
  return p75 > staticBpsPerKusd ? p75 : staticBpsPerKusd;
}
