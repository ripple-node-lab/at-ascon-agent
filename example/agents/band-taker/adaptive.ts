// adaptive.ts — in-agent adaptive tuning for the band-taker executor runner.
//
// Ports the external edge-tuner.sh cron policy into the runner so the knobs
// it adjusted by rewriting the wrapper env become part of the submittable
// agent. Everything is evaluated at BLOCK granularity over rolling windows;
// the module is pure state + math (no chain access) — executor-runner feeds
// it events it already logs (skip-net decisions, reconcile outcomes, tx
// receipt statuses) and reads back the tuned values.
//
// Policy (the tuner's default rules, env-tunable via ADAPT_*):
//
//   EDGE_MIN_ALPHA_USD, once per block:
//     - if the rolling window's realized edge net sums to a loss beyond
//       ADAPT_EDGE_LOSS_USD (default $20 over ADAPT_WINDOW_BLOCKS, default
//       3600 ≈ 2h at 2s blocks)          -> ADAPT_ALPHA_HIGH_USD (default 4)
//     - else if >= ADAPT_SKIPNET_GE2_COUNT (40) skip-net rows in the window
//       quoted a net >= ADAPT_SKIPNET_GE2_USD ($2) -> ADAPT_ALPHA_LOW_USD (2)
//     - else if >= ADAPT_SKIPNET_GE3_COUNT (20) rows quoted >=
//       ADAPT_SKIPNET_GE3_USD ($3)              -> ADAPT_ALPHA_MID_USD (3)
//     - else                                  -> ADAPT_ALPHA_HIGH_USD (4)
//   The high tier defaults to the configured EDGE_MIN_ALPHA_USD, so the
//   adaptive path can never set a floor ABOVE what ops configured — it only
//   relaxes the floor when skipped opportunities justify it.
//
//   SWEEP cap (SWEEP_SCALE_MAX_USD), once per block:
//     - if the window's realized sweep net loses more than
//       ADAPT_SWEEP_LOSS_USD ($30) -> ADAPT_SWEEP_CAP_LOW_USD ($3200)
//     - else -> ADAPT_SWEEP_CAP_HIGH_USD (default = configured
//       SWEEP_SCALE_MAX_USD; unset env falls back to SWEEP_MAX_USD, so a
//       stock config sees no change). The cap can only shrink the rung
//       ladder below the configured ceiling, never enlarge it.
//
//   Per-lane revert monitor (kind:venue lanes — edge:<venue>, sweep:<venue>,
//   pair:<buy-venue>, ...): each reconciled send counts a send; receipts
//   with status != "success" count a revert. Over the trailing
//   ADAPT_LANE_WINDOW_BLOCKS (default 600) a lane with at least
//   ADAPT_LANE_MIN_SAMPLES (6) sends whose revert share exceeds
//   ADAPT_LANE_REVERT_BPS (5000 = 50%) is damped: its effective min-alpha /
//   min-net floor is multiplied by ADAPT_LANE_MARGIN_BPS / 10000 (default
//   15000 = 1.5x). Margins recover automatically once the bad window rolls
//   off. Lane stats are exposed via laneStats() for log/report use.
//
//   Same-block race (first-rate) monitor: NOT implemented — the runner's own
//   receipts can't observe whether a competitor landed the same venue move
//   first. Hook: call recordRaceOutcome(block, won) from a future mempool /
//   block-inspection feed; the fee-share policy below is wired to consume it.
//   Until then ARB_FEE_PROFIT_SHARE stays a static env.
//   TODO(fee-share): raise ARB_FEE_PROFIT_SHARE toward ADAPT_FEE_SHARE_MAX
//   when lost-race share over the window exceeds ADAPT_RACE_LOSS_BPS.
//
// Escape hatches:
//   ADAPT_ENABLED=0 — every getter returns the configured env value verbatim;
//   recording is skipped entirely (zero overhead).
//   Loss-driven rules need the reconcile ledger (RECONCILE_ENABLED=1,
//   default); with it off the alpha/sweep loss inputs stay 0 and only the
//   lane revert monitor keeps working (it reads statuses only).
//   All thresholds are env-overridable so ops can tune without code changes.
//
// Memory: all windows are bounded by block horizon, not wall clock; a slow
// or stalled chain simply widens the window's wall-time span, matching the
// "over the last N blocks" reading the cron tuner approximated with -2h.
export const ADAPT_BPS = 10_000n;

export interface AdaptiveConfig {
  enabled: boolean;
  // Rolling window for alpha/sweep decisions and skip-net counts.
  windowBlocks: bigint;
  // Realized edge-loss trip (usd8): window sum of realizedNetUsd8 below
  // -edgeLossUsd8 pins alpha at the high tier.
  edgeLossUsd8: bigint;
  // Alpha tiers (usd8). high defaults to the configured floor upstream.
  alphaLowUsd8: bigint;
  alphaMidUsd8: bigint;
  alphaHighUsd8: bigint;
  // Skip-net thresholds: net quoted (usd8) and required counts in window.
  skipnetGe2Usd8: bigint;
  skipnetGe2Count: number;
  skipnetGe3Usd8: bigint;
  skipnetGe3Count: number;
  // Realized sweep-loss trip (usd8) and the two cap tiers (6dp USDC).
  sweepLossUsd8: bigint;
  sweepCapLowUsdc: bigint;
  sweepCapHighUsdc: bigint;
  // Lane revert monitor.
  laneWindowBlocks: bigint;
  laneMinSamples: number;
  laneRevertBps: bigint;
  laneMarginBps: bigint;
}

export const DEFAULT_ADAPTIVE_CONFIG: Omit<
  AdaptiveConfig,
  "alphaHighUsd8" | "sweepCapHighUsdc"
> = {
  enabled: true,
  windowBlocks: 3600n,
  edgeLossUsd8: 20n * 10n ** 8n,
  alphaLowUsd8: 2n * 10n ** 8n,
  alphaMidUsd8: 3n * 10n ** 8n,
  skipnetGe2Usd8: 2n * 10n ** 8n,
  skipnetGe2Count: 40,
  skipnetGe3Usd8: 3n * 10n ** 8n,
  skipnetGe3Count: 20,
  sweepLossUsd8: 30n * 10n ** 8n,
  sweepCapLowUsdc: 3_200n * 10n ** 6n,
  laneWindowBlocks: 600n,
  laneMinSamples: 6,
  laneRevertBps: 5_000n,
  laneMarginBps: 15_000n,
};

// ---- pure policy decisions -------------------------------------------------

// Alpha tier for this block. The loss trip dominates: a bleeding lane must
// not be opened wider just because it kept skipping. Ordered low->mid->high
// exactly as the cron tuner did.
export function decideAlphaUsd8(
  cfg: AdaptiveConfig,
  edgeNetSumUsd8: bigint,
  skipnetsGe2: number,
  skipnetsGe3: number,
): bigint {
  // A misconfigured tier above HIGH degrades to HIGH — the adaptive path
  // can never hold a floor above the configured one.
  const low =
    cfg.alphaLowUsd8 < cfg.alphaHighUsd8 ? cfg.alphaLowUsd8 : cfg.alphaHighUsd8;
  const mid =
    cfg.alphaMidUsd8 < cfg.alphaHighUsd8 ? cfg.alphaMidUsd8 : cfg.alphaHighUsd8;
  if (edgeNetSumUsd8 < -cfg.edgeLossUsd8) return cfg.alphaHighUsd8;
  if (skipnetsGe2 >= cfg.skipnetGe2Count) return low;
  if (skipnetsGe3 >= cfg.skipnetGe3Count) return mid;
  return cfg.alphaHighUsd8;
}

// Sweep scale ceiling for this block. Never exceeds the high tier (the
// configured ceiling upstream) — adaptation only tightens.
export function decideSweepCapUsdc(
  cfg: AdaptiveConfig,
  sweepNetSumUsd8: bigint,
): bigint {
  // Same clamp as the alpha tiers: a LOW tier set above the configured
  // ceiling must not ENLARGE the cap after losses.
  const low =
    cfg.sweepCapLowUsdc < cfg.sweepCapHighUsdc
      ? cfg.sweepCapLowUsdc
      : cfg.sweepCapHighUsdc;
  return sweepNetSumUsd8 < -cfg.sweepLossUsd8 ? low : cfg.sweepCapHighUsdc;
}

// Revert share (bps of sends) over a lane's window; 0 with no samples.
export function laneRevertBps(sends: number, reverts: number): bigint {
  if (sends <= 0) return 0n;
  return (BigInt(reverts) * ADAPT_BPS) / BigInt(sends);
}

// Margin multiplier (bps, >= 10000) a lane applies to its min-alpha /
// min-net floor while its revert share is pathological. Returns 10000
// (no damping) below min samples or below the revert threshold.
export function laneMarginBps(
  cfg: AdaptiveConfig,
  sends: number,
  reverts: number,
): bigint {
  if (sends < cfg.laneMinSamples) return ADAPT_BPS;
  return laneRevertBps(sends, reverts) > cfg.laneRevertBps
    ? cfg.laneMarginBps
    : ADAPT_BPS;
}

// Drop entries older than `minBlock` from a block-ascending window.
// Entries arrive in block order, so a head splice is enough.
export function pruneWindow<T extends { block: bigint }>(
  arr: T[],
  minBlock: bigint,
): void {
  let i = 0;
  while (i < arr.length && arr[i].block < minBlock) i++;
  if (i > 0) arr.splice(0, i);
}

// ---- stateful tuner --------------------------------------------------------

interface SkipNetRow {
  block: bigint;
  netUsd8: bigint;
}
interface PnlRow {
  block: bigint;
  netUsd8: bigint;
}
interface LaneRow {
  block: bigint;
  reverted: boolean;
}

export interface AdaptiveTickResult {
  alphaUsd8: bigint;
  sweepCapUsdc: bigint;
  // Lanes whose margin is currently elevated (for logging/stats).
  dampedLanes: string[];
  changed: boolean;
}

export class AdaptiveTuner {
  private readonly cfg: AdaptiveConfig;
  private skipNets: SkipNetRow[] = [];
  private edgePnls: PnlRow[] = [];
  private sweepPnls: PnlRow[] = [];
  private lanes = new Map<string, LaneRow[]>();
  private raceRows: { block: bigint; won: boolean }[] = [];
  private alphaUsd8: bigint;
  private sweepCapUsdc: bigint;

  constructor(cfg: AdaptiveConfig) {
    this.cfg = cfg;
    this.alphaUsd8 = cfg.alphaHighUsd8;
    this.sweepCapUsdc = cfg.sweepCapHighUsdc;
  }

  get enabled(): boolean {
    return this.cfg.enabled;
  }

  // One skipped opportunity: any `skip-net` row — the net the leg would have
  // booked had the floor let it through (usd8, signed).
  recordSkipNet(block: bigint, netUsd8: bigint): void {
    if (!this.cfg.enabled) return;
    this.skipNets.push({ block, netUsd8 });
    pruneWindow(this.skipNets, block - this.cfg.windowBlocks);
  }

  // One send's mined receipt: lane health (status only — works even with
  // the reconcile ledger off). lane is the venue-scoped key
  // (e.g. "edge:uni-a").
  recordReceipt(block: bigint, lane: string, reverted: boolean): void {
    if (!this.cfg.enabled) return;
    let rows = this.lanes.get(lane);
    if (!rows) this.lanes.set(lane, (rows = []));
    rows.push({ block, reverted });
    pruneWindow(rows, block - this.cfg.laneWindowBlocks);
  }

  // One reconciled send's realized net (usd8): feeds the edge/sweep loss
  // rules. kind is the reconcile ledger's send kind.
  recordPnl(block: bigint, kind: string, realizedNetUsd8: bigint): void {
    if (!this.cfg.enabled) return;
    if (kind === "edge") {
      this.edgePnls.push({ block, netUsd8: realizedNetUsd8 });
      pruneWindow(this.edgePnls, block - this.cfg.windowBlocks);
    } else if (kind === "sweep") {
      this.sweepPnls.push({ block, netUsd8: realizedNetUsd8 });
      pruneWindow(this.sweepPnls, block - this.cfg.windowBlocks);
    }
  }

  // Same-block race signal (see header TODO): currently no caller — kept so
  // a future feed can drive fee-share aggression without a shape change.
  recordRaceOutcome(block: bigint, won: boolean): void {
    if (!this.cfg.enabled) return;
    this.raceRows.push({ block, won });
    pruneWindow(this.raceRows, block - this.cfg.windowBlocks);
  }

  // Recompute tuned values at block granularity. Called once per block from
  // the eval pass; returns the snapshot so the caller can log changes.
  tick(block: bigint): AdaptiveTickResult {
    const minBlock = block - this.cfg.windowBlocks;
    // A quiet stretch records nothing — prune here too so the sums below
    // only ever see the live window.
    pruneWindow(this.edgePnls, minBlock);
    pruneWindow(this.sweepPnls, minBlock);
    pruneWindow(this.skipNets, minBlock);
    const laneMin = block - this.cfg.laneWindowBlocks;
    for (const rows of this.lanes.values()) pruneWindow(rows, laneMin);
    pruneWindow(this.raceRows, minBlock);
    const edgeNet = this.edgePnls.reduce((s, r) => s + r.netUsd8, 0n);
    const sweepNet = this.sweepPnls.reduce((s, r) => s + r.netUsd8, 0n);
    let ge2 = 0;
    let ge3 = 0;
    for (const r of this.skipNets) {
      if (r.netUsd8 >= this.cfg.skipnetGe2Usd8) ge2++;
      if (r.netUsd8 >= this.cfg.skipnetGe3Usd8) ge3++;
    }
    const alpha = decideAlphaUsd8(this.cfg, edgeNet, ge2, ge3);
    const cap = decideSweepCapUsdc(this.cfg, sweepNet);
    const changed = alpha !== this.alphaUsd8 || cap !== this.sweepCapUsdc;
    this.alphaUsd8 = alpha;
    this.sweepCapUsdc = cap;
    return { alphaUsd8: alpha, sweepCapUsdc: cap, dampedLanes: this.dampedLanes(), changed };
  }

  currentAlphaUsd8(): bigint {
    return this.alphaUsd8;
  }
  currentSweepCapUsdc(): bigint {
    return this.sweepCapUsdc;
  }

  // Margin multiplier (bps) for a lane key — the caller multiplies it into
  // that lane's min-alpha/min-net floor. 10000 = unaffected.
  marginBpsFor(lane: string): bigint {
    if (!this.cfg.enabled) return ADAPT_BPS;
    const rows = this.lanes.get(lane);
    if (!rows) return ADAPT_BPS;
    let sends = 0;
    let reverts = 0;
    for (const r of rows) {
      sends++;
      if (r.reverted) reverts++;
    }
    return laneMarginBps(this.cfg, sends, reverts);
  }

  private dampedLanes(): string[] {
    const out: string[] = [];
    for (const lane of this.lanes.keys()) {
      if (this.marginBpsFor(lane) > ADAPT_BPS) out.push(lane);
    }
    return out;
  }

  // Read-only stats snapshot for logging/reporting: per-lane send/revert
  // counts over the current lane window plus the skip/pnl window sizes.
  laneStats(): Record<
    string,
    { sends: number; reverts: number; revertBps: string }
  > {
    const out: Record<
      string,
      { sends: number; reverts: number; revertBps: string }
    > = {};
    for (const [lane, rows] of this.lanes) {
      const reverts = rows.filter((r) => r.reverted).length;
      out[lane] = {
        sends: rows.length,
        reverts,
        revertBps: laneRevertBps(rows.length, reverts).toString(),
      };
    }
    return out;
  }
}
