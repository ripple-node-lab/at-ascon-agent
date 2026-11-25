// edge-fallback-math.ts — pure math for the EDGE_PLAIN_FALLBACK plain-swap
// fallback in executor-runner.ts. Same convention as sweep-math.ts /
// edge-math.ts: bigint only, USDC in 6dp units, spreads in bps. No chain
// access — the runner feeds it quotes and it produces sizes and verdicts.
const BPS = 10_000n;

// clean-arb's sizing rule, ported unchanged: USDC-in = balance *
// clamp(netEdge * SPREAD_GAIN, MIN_SIZE_BPS, MAX_SIZE_BPS) / 10_000, where
// netEdge is the measured spread minus the safety margin (its
// SAFETY_MARGIN_BPS). At the smallest edge 2.5% of the stack, at the largest
// 25% — the fraction IS the risk statement.
export const FALLBACK_MIN_SIZE_BPS = 250n;
export const FALLBACK_MAX_SIZE_BPS = 2500n;
// clean-arb's SPREAD_GAIN = 200_000 applies to the edge as a fraction; in bps
// terms that is a gain of 20 size-bps per edge-bps.
const SPREAD_GAIN_PER_EDGE_BPS = 20n;

// Balance fraction in bps for a measured net edge (spread - safety margin,
// already fee-net since it comes from venue quotes). Edges at or below zero
// still clamp to the minimum — the callers gate on profitability separately;
// this function only maps edge to aggression.
export function fallbackSizeBps(netEdgeBps: bigint): bigint {
  const raw = netEdgeBps * SPREAD_GAIN_PER_EDGE_BPS;
  if (raw < FALLBACK_MIN_SIZE_BPS) return FALLBACK_MIN_SIZE_BPS;
  if (raw > FALLBACK_MAX_SIZE_BPS) return FALLBACK_MAX_SIZE_BPS;
  return raw;
}

// The USDC-in the rule prescribes for this edge, capped by the env knob.
export function fallbackTargetUsdc(
  availableUsdc: bigint,
  netEdgeBps: bigint,
  capUsdc: bigint,
): bigint {
  const sized = (availableUsdc * fallbackSizeBps(netEdgeBps)) / BPS;
  return sized > capUsdc ? capUsdc : sized;
}

// Quotes only exist at the probed ladder rungs, so the fallback can only take
// a rung whose measured edge's own size prescription covers it — a rung the
// rule would not pay for is not the conservative entry. Among the eligible
// rungs the biggest absolute gross wins (same argmax the lane uses).
export interface FallbackRung {
  size: bigint; // USDC in (6dp)
  spreadBps: bigint; // quoted round-trip spread, bps
  usdcBack: bigint; // quoted USDC back at size (6dp)
}

export function pickFallbackCandidates<T extends FallbackRung>(
  rungs: readonly T[],
  availableUsdc: bigint,
  safetyBps: bigint,
  capUsdc: bigint,
): T[] {
  const eligible: T[] = [];
  for (const r of rungs) {
    const target = fallbackTargetUsdc(
      availableUsdc,
      r.spreadBps - safetyBps,
      capUsdc,
    );
    if (r.size <= target) eligible.push(r);
  }
  return eligible.sort((a, b) => {
    const ag = a.usdcBack - a.size;
    const bg = b.usdcBack - b.size;
    return ag > bg ? -1 : ag < bg ? 1 : 0;
  });
}

export function pickFallbackCandidate<T extends FallbackRung>(
  rungs: readonly T[],
  availableUsdc: bigint,
  safetyBps: bigint,
  capUsdc: bigint,
): T | null {
  return pickFallbackCandidates(rungs, availableUsdc, safetyBps, capUsdc)[0] ?? null;
}

// The fallback's own gate set, applied after every ranked executor/sweep
// attempt died. Deliberately NOT the sweep-mode routing decision — the whole
// point is to take spreads the executor path vetoes — but every safety gate
// the mode consults still applies: persistence (no single-tick phantoms),
// pair-exempt market-stress divergence, the shared drawdown, and the leg's
// own recent-failure window. Reasons are the greppable plain-fallback-*
// strings live monitoring counts.
export type FallbackGateInput = {
  persistArmed: boolean;
  depegArmed: boolean; // eUSD depeg detector — an armed depeg is stress
  spreadBps: bigint;
  minEdgeBps: bigint;
  maxSpreadBps: bigint;
  divergenceBps: bigint; // pair-exempt stress (pairStressAtSize)
  maxDivergenceBps: bigint;
  drawdownBps: bigint | null; // null = unmeasured (the mode's "signal-doubt")
  maxDrawdownBps: bigint;
  recentFailures: number;
  maxRecentFailures: number;
};

export function fallbackGate(g: FallbackGateInput):
  | { ok: true }
  | { ok: false; reason: string } {
  if (!g.persistArmed) return { ok: false, reason: "plain-fallback-persist" };
  if (g.spreadBps < g.minEdgeBps)
    return { ok: false, reason: "plain-fallback-min-edge" };
  if (g.spreadBps >= g.maxSpreadBps)
    return { ok: false, reason: "plain-fallback-spread-wide" };
  // The stress vetoes the mode applies: an armed depeg, pair-exempt
  // divergence, a measured drawdown over the threshold, and unmeasured
  // drawdown (the mode's signal-doubt — an unmeasured sleeve is not calm).
  if (g.depegArmed) return { ok: false, reason: "plain-fallback-depeg-armed" };
  if (g.divergenceBps >= g.maxDivergenceBps)
    return { ok: false, reason: "plain-fallback-divergence" };
  if (g.drawdownBps === null)
    return { ok: false, reason: "plain-fallback-drawdown-null" };
  if (g.drawdownBps >= g.maxDrawdownBps)
    return { ok: false, reason: "plain-fallback-drawdown" };
  if (g.recentFailures >= g.maxRecentFailures)
    return { ok: false, reason: "plain-fallback-failures" };
  return { ok: true };
}
