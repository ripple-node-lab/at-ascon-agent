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
): bigint {
  if (driftBpsPerKusd <= 0n || size <= 0n) return minEdgeBps;
  return minEdgeBps + (driftBpsPerKusd * size) / USD_PER_KUSD;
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
    scaledRungMinEdgeBps(o.minEdgeBps, o.driftBpsPerKusd ?? 0n, o.size)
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
