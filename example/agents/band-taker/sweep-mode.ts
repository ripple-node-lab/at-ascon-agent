// sweep-mode.ts — the regime switch behind the sweep leg in executor-runner.ts:
// per block, per market, it maps chain-derived signals onto which route may act
// on the venue spread — "atomic" (the ArbExecutor pair path), "sweep" (the
// direct-EOA two-tx path) or "neither". Pure function, same convention as the
// other *-math.ts files: the runner feeds it sampled signals and it returns a
// decision with machine-readable reasons. Leg internals never see this — a
// future strategy layer (an env pin, a learned router) can override the choice
// by substituting its own decision before the sweep lane emits a plan; the leg
// only requires the decision's shape.
//
// The signals are deliberately narrow and all chain-derived — no LLM, no
// heuristics that cannot be recomputed from the block's own reads:
//   spreadBps          best quoted USDC->base->USDC round-trip spread this
//                      block (signed bps of the USDC in)
//   atomicBreakevenBps the atomic route's modeled cost — its gas estimate plus
//                      BAND_MIN_PROFIT_USD — in bps of the same notional; the
//                      spread must clear it before the atomic path can net
//   persistArmed       the K-of-M persistence detector (depeg-math.ts) armed on
//                      this market's spread samples — calm persistent thin
//                      spreads, not a single-block flicker
//   divergenceBps      max |venue-implied price - fair feed| on the market's
//                      quotes this block — the oracle-vs-pool dislocation that
//                      makes a thin spread dangerous to leg into
//   drawdownBps        the shared rolling fair drawdown (the sleeve guard /
//                      edge-buy throttle's window), null when no tracker runs
//   depegArmed         the runner's eUSD depeg detector — a stress episode
//   recentFailures     sweep leg failures inside SWEEP_MODE_FAIL_WINDOW — the
//                      leg's own measured revert rate
//
// Auto policy (first match wins — conservative on any doubt):
//   elevated revert rate          -> neither (the leg is misfiring, not the market)
//   spread >= atomic breakeven    -> atomic  (safety wins when it is affordable)
//   stress (depeg/divergence/dd)  -> neither (a thin spread under stress is the
//                                    dangerous regime — and atomic cannot net
//                                    below its breakeven anyway, so pausing
//                                    costs nothing)
//   missing drawdown signal       -> neither (tracker absent = cannot read stress)
//   persistence not armed         -> neither (flicker, not a regime)
//   otherwise                     -> sweep   (calm persistent thin spread)
export type SweepModeEnv = "auto" | "atomic-only" | "sweep-only" | "off";
export type SweepChoice = "atomic" | "sweep" | "neither";

export interface SweepSignals {
  spreadBps: bigint;
  atomicBreakevenBps: bigint;
  persistArmed: boolean;
  divergenceBps: bigint;
  drawdownBps: bigint | null;
  depegArmed: boolean;
  recentFailures: number;
}

export interface SweepModeThresholds {
  // Venue-vs-fair dislocation at/above which the market is stressed — a sweep
  // there is directional inventory risk, not spread capture.
  maxDivergenceBps: bigint;
  // Maximum sub-breakeven spread auto mode may leg into. Wider-but-still-
  // sub-atomic spreads have behaved as informed-flow volatility on devnet,
  // not thin spread capture. Spreads at/above atomic breakeven still route
  // atomic before this cap is consulted.
  maxSpreadBps: bigint;
  // Rolling fair drawdown at/above which volatility counts as stress. The
  // runner aligns it with EDGE_BUY_DRAWDOWN_BPS's default so the mode reads
  // the same regime boundary the buy throttle already defends.
  maxDrawdownBps: bigint;
  // Sweep leg failures inside the trailing window at/above which the leg
  // pauses itself — an elevated revert rate means the quotes the leg trusts
  // are going stale between quote and land, which is exactly the failure a
  // non-atomic route cannot undo.
  maxRecentFailures: number;
}

export interface SweepModeDecision {
  mode: SweepChoice;
  reasons: string[];
}

export function parseSweepModeEnv(raw: string): SweepModeEnv {
  const v = raw.trim();
  if (
    v === "auto" ||
    v === "atomic-only" ||
    v === "sweep-only" ||
    v === "off"
  ) {
    return v;
  }
  throw new Error(
    `SWEEP_MODE: expected auto|atomic-only|sweep-only|off, got "${raw}"`,
  );
}

export function decideSweepMode(
  mode: SweepModeEnv,
  s: SweepSignals,
  t: SweepModeThresholds,
): SweepModeDecision {
  if (mode === "off") return { mode: "neither", reasons: ["off"] };
  // Forced modes are operator pins: the lane still applies every economic and
  // risk gate (min edge, net floor, allowances, cooldown, residual), only the
  // regime read is overridden.
  if (mode === "atomic-only") return { mode: "atomic", reasons: ["forced"] };
  if (mode === "sweep-only") return { mode: "sweep", reasons: ["forced"] };
  if (s.recentFailures >= t.maxRecentFailures) {
    return { mode: "neither", reasons: ["leg-failure-rate"] };
  }
  if (s.spreadBps >= s.atomicBreakevenBps) {
    return { mode: "atomic", reasons: ["atomic-affordable"] };
  }
  if (s.spreadBps >= t.maxSpreadBps) {
    return { mode: "neither", reasons: ["spread-too-wide"] };
  }
  const reasons: string[] = [];
  if (s.depegArmed) reasons.push("depeg-armed");
  if (s.divergenceBps >= t.maxDivergenceBps) reasons.push("divergence");
  if (s.drawdownBps !== null && s.drawdownBps >= t.maxDrawdownBps) {
    reasons.push("drawdown");
  }
  if (reasons.length > 0) return { mode: "neither", reasons };
  if (s.drawdownBps === null) {
    return { mode: "neither", reasons: ["signal-doubt"] };
  }
  if (!s.persistArmed) {
    return { mode: "neither", reasons: ["not-persistent"] };
  }
  return { mode: "sweep", reasons: ["calm-persistent"] };
}
