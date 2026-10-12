// Thin-band atomic lane math for executor-runner.ts.
//
// The pair scan quotes every market x buyVenue x sellVenue triple each block
// and drops every candidate whose gross is under BAND_MIN_PROFIT_USD. That
// floor exists to cover the atomic route's execute+assert+sweep gas — but it
// also makes the runner blind to the 30-100bps bands the bot.ts micro-arb
// tier chases with direct swaps (MICRO_ARB_MIN_BPS=30, BAND_MIN_BPS=60-100).
// Direct swaps lose those bands to the operator's GMX keeper, which executes
// at top-of-block and moves the price before a second-leg tx can land.
//
// The thin lane takes those same quotes and, when the main tier has no
// contender, re-scores the candidates whose round-trip spread sits inside a
// configurable bps window against its own lower net floor, then sends through
// the SAME ArbExecutor.execute atomic path — land-or-revert with the
// minProfit assert — so the fill lands in the same block the band exists.
//
// This module is the pure half: env parsing and the gate arithmetic. The
// runner keeps the RPC/estimate/simulate/send side. Same convention as
// sweep-mode.ts / band-math.ts: no viem, no I/O.
import { spreadBps } from "./sweep-math.js";

const USDC_DECIMALS = 6;

export interface ThinBandConfig {
  // ARB_THIN_BAND=1 enables the lane. Default OFF — with the gate unset the
  // runner is byte-identical to before.
  enabled: boolean;
  // THIN_BAND_MIN_BPS — executable round-trip spread floor, default 30: the
  // same floor the agent's micro-arb tier uses (MICRO_ARB_MIN_BPS).
  minBps: bigint;
  // THIN_BAND_MAX_BPS — exclusive top of the window, default 100. Spreads at
  // or above it belong to the main pair tier (and to the bot's band tier),
  // never to this lane.
  maxBps: bigint;
  // THIN_BAND_MIN_NET_USD — net-of-gas profit floor in USDC, default 1. Lower
  // than BAND_MIN_PROFIT_USD on purpose: the point of the lane is taking
  // margins the main tier's floor refuses. The executor's minProfit assert
  // still floors the round trip at principal + gas + this, so a fill that
  // cannot cover its fee reverts atomically.
  minNetUnits: bigint; // USDC 6dp
}

// Decimal-USD string -> 6dp units, no viem dependency. Accepts the same
// integer-or-decimal forms the runner's other *_USD envs take.
function parseUsdUnits(raw: string): bigint {
  const [whole, frac = ""] = raw.trim().split(".");
  const fracPadded = (frac + "000000").slice(0, USDC_DECIMALS);
  return BigInt(whole || "0") * 10n ** BigInt(USDC_DECIMALS) + BigInt(fracPadded);
}

function envBig(env: NodeJS.ProcessEnv, name: string, def: string): bigint {
  const v = env[name];
  return v !== undefined && v !== "" ? BigInt(v) : BigInt(def);
}

export function parseThinBandEnv(env: NodeJS.ProcessEnv): ThinBandConfig {
  const enabled = env.ARB_THIN_BAND === "1";
  // A disabled lane ignores even malformed knobs — the gate must not change
  // anything (including startup success) for runs that never asked for it.
  if (!enabled) {
    return { enabled, minBps: 30n, maxBps: 100n, minNetUnits: 1_000_000n };
  }
  const minBps = envBig(env, "THIN_BAND_MIN_BPS", "30");
  const maxBps = envBig(env, "THIN_BAND_MAX_BPS", "100");
  if (maxBps <= minBps) {
    throw new Error(
      `THIN_BAND_MAX_BPS (${maxBps}) must exceed THIN_BAND_MIN_BPS (${minBps})`,
    );
  }
  const minNetUnits = env.THIN_BAND_MIN_NET_USD
    ? parseUsdUnits(env.THIN_BAND_MIN_NET_USD)
    : 1_000_000n; // $1
  // A negative floor would send trades already modeled as losing — that is
  // misconfiguration, not a strategy knob.
  if (minNetUnits < 0n) {
    throw new Error(
      `THIN_BAND_MIN_NET_USD must be >= 0, got ${env.THIN_BAND_MIN_NET_USD}`,
    );
  }
  return { enabled, minBps, maxBps, minNetUnits };
}

// True only inside [minBps, maxBps) — at/above maxBps the spread is the main
// pair tier's trade, below minBps the gross cannot cover even a cheap fill.
export function inThinWindow(
  spread: bigint,
  cfg: Pick<ThinBandConfig, "minBps" | "maxBps">,
): boolean {
  return spread >= cfg.minBps && spread < cfg.maxBps;
}

// The per-block gate the pair scan calls after building its candidates.
// Returns the candidates this lane may evaluate, or [] when:
//   - the lane is disabled (default),
//   - the main pair tier produced an executable plan this block (main band
//     wins — the thin lane never competes with a fat band for the send
//     slot), or
//   - no candidate's spread lands in the window.
// Spread is sweep-math.ts's spreadBps(usdcBack, usdcIn): the same quoted
// round-trip spread the sweep lane reads off the same candidates.
export function selectThinCandidates<T extends { usdcBack: bigint }>(
  candidates: T[],
  usdcIn: bigint,
  cfg: ThinBandConfig,
  mainPlanExists: boolean,
): T[] {
  if (!cfg.enabled || mainPlanExists || usdcIn <= 0n) return [];
  return candidates.filter((c) =>
    inThinWindow(spreadBps(c.usdcBack, usdcIn), cfg),
  );
}
