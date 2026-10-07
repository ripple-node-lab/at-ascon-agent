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

export interface ScaledRungUpgradeOpts {
  // Round-trip spread the scaled rung quoted (signed bps of size).
  spreadBps: bigint;
  // The scaled rung's gross edge: usdcBack - size (6dp units, can be negative).
  grossUsdc: bigint;
  // The incumbent base-ladder winner's gross edge (6dp units).
  incumbentGrossUsdc: bigint;
  // SWEEP_MIN_EDGE_BPS — the same floor the lane applies before pricing.
  minEdgeBps: bigint;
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
  if (o.spreadBps < o.minEdgeBps) return false;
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
