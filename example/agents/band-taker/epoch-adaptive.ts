// Epoch-adaptive posture (issue #148). The rules give each agent a 64 MiB
// state directory that persists across epochs (ERIS_AGENT_STATE_DIR), and
// report the epoch ordinal in obs.epoch — weight w_s = 1 + 0.5(s-1)/(k-1),
// so late epochs count up to 1.5x. Two cheap levers follow:
//
//   1. w_s ramp — loosen the band edge and raise clip size as the weight
//      grows: conservative early, aggressive late.
//   2. per-regime memory — persist realized band stats per vol regime so a
//      regime that historically never paid at the threshold tightens the
//      edge, and one that paid often loosens it.
//
// Regimes are i.i.d. drawn and withheld (§3.3), so the key is an observable
// proxy — realized vol of the fair WETH price over obs.history — never the
// regime identity or a count of regimes seen. Everything here is disabled
// by BAND_ADAPT=0; without obs.epoch (single runs, the practice period) the
// posture is exactly neutral. The w_s ramp needs only the ordinal — a
// missing ERIS_AGENT_STATE_DIR skips persistence and leaves the regime
// nudge neutral, it does not gate the ramp.
//
// The state file is tiny (< 2 KB) and rewritten at most every
// ADAPT_WRITE_EVERY samples — the cap cost that matters is the agent's own
// first-decision budget, so reads happen once at module load.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export type VolClass = "calm" | "normal" | "volatile";

const intEnv = (n: string, d: number): number => {
  const v = Number(process.env[n]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : d;
};
const numEnv = (n: string, d: number): number => {
  const v = Number(process.env[n]);
  return Number.isFinite(v) ? v : d;
};

const ENABLED = process.env.BAND_ADAPT !== "0";
const STATE_FILE = "epoch-adaptive.json";
const SCHEMA = 1;
// Realized vol of fairPriceUsdcPerWeth, std of per-round log returns in bps.
// history is ~20 rounds; thresholds are deliberately wide so classes stick.
const CALM_STD_BPS = numEnv("ADAPT_VOL_CALM_BPS", 4);
const VOLATILE_STD_BPS = numEnv("ADAPT_VOL_VOLATILE_BPS", 25);
// Regime stats need this many samples before they nudge the posture.
const MIN_REGIME_SAMPLES = intEnv("ADAPT_MIN_SAMPLES", 20);
const WRITE_EVERY = intEnv("ADAPT_WRITE_EVERY", 20);
const SAMPLE_EVERY = intEnv("ADAPT_SAMPLE_EVERY", 15);

// Posture multipliers applied per decide. Ramp endpoints:
//   early (w=1.0):  edge ×1.15, size ×0.8  — bank sure-thing epochs
//   late  (w=1.5):  edge ×0.85, size ×1.2  — the epochs that decide it
const EDGE_EARLY = numEnv("ADAPT_EDGE_EARLY", 1.15);
const EDGE_LATE = numEnv("ADAPT_EDGE_LATE", 0.85);
const SIZE_EARLY = numEnv("ADAPT_SIZE_EARLY", 0.8);
const SIZE_LATE = numEnv("ADAPT_SIZE_LATE", 1.2);
// Regime tweak: a regime that historically cleared the band in >50% of
// samples loosens the edge 10%; <10% tightens it 10%.
const REGIME_LOOSE = numEnv("ADAPT_REGIME_LOOSE", 0.9);
const REGIME_TIGHT = numEnv("ADAPT_REGIME_TIGHT", 1.1);

interface RegimeStats {
  samples: number;
  traded: number;
  peakBpsSum: number;
}
interface AdaptiveState {
  schema: number;
  epochsSeen: number[];
  regimes: Record<VolClass, RegimeStats>;
}

const emptyState = (): AdaptiveState => ({
  schema: SCHEMA,
  epochsSeen: [],
  regimes: {
    calm: { samples: 0, traded: 0, peakBpsSum: 0 },
    normal: { samples: 0, traded: 0, peakBpsSum: 0 },
    volatile: { samples: 0, traded: 0, peakBpsSum: 0 },
  },
});

const stateDir = (): string | undefined => process.env.ERIS_AGENT_STATE_DIR;

function loadState(): AdaptiveState {
  const dir = stateDir();
  if (!dir) return emptyState();
  try {
    const raw = readFileSync(join(dir, STATE_FILE), "utf8");
    const s = JSON.parse(raw) as AdaptiveState;
    if (s?.schema !== SCHEMA || !s.regimes) return emptyState();
    for (const k of ["calm", "normal", "volatile"] as const)
      s.regimes[k] ??= { samples: 0, traded: 0, peakBpsSum: 0 };
    s.epochsSeen = Array.isArray(s.epochsSeen) ? s.epochsSeen.slice(-64) : [];
    return s;
  } catch {
    return emptyState();
  }
}

let state = ENABLED ? loadState() : emptyState();
let dirtyRounds = 0;
let lastSampleRound = -1;

function persist(): void {
  const dir = stateDir();
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.${STATE_FILE}.tmp`);
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, join(dir, STATE_FILE));
  } catch {
    /* a read-only or absent mount degrades to neutral — never fatal */
  }
}

/// Realized vol class from the observation's fair WETH price history.
/// obs.history is required by the SDK type but absent from hand-built
/// observations (probes) — and any harness that drops it must degrade the
/// sample to "normal", not throw out of decide() (a throw surfaces as an
/// `error:` noop and discards the whole block's decision at the
/// SAMPLE_EVERY stride).
export function volClass(
  history: ReadonlyArray<{ fairPriceUsdcPerWeth: number }> | undefined,
): VolClass {
  if (!Array.isArray(history) || history.length < 3) return "normal";
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let i = 1; i < history.length; i++) {
    const a = history[i - 1].fairPriceUsdcPerWeth;
    const b = history[i].fairPriceUsdcPerWeth;
    if (!(a > 0) || !(b > 0)) continue;
    const r = Math.log(b / a) * 10_000;
    sum += r;
    sumSq += r * r;
    n++;
  }
  if (n < 2) return "normal";
  // Stddev around the mean — a steady drift is directional, not volatile.
  const mean = sum / n;
  const std = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
  return std < CALM_STD_BPS ? "calm" : std < VOLATILE_STD_BPS ? "normal" : "volatile";
}

/// w_s ramp factor: 0 on epoch 1, 1 on the last. No ordinal = neutral 0.5? No —
/// no ordinal means no competition weighting: identity posture.
export function ramp(epoch?: { index: number; count: number }): number | null {
  if (!epoch) return null;
  if (epoch.count <= 1) return 1;
  const w = 1 + (0.5 * (epoch.index - 1)) / (epoch.count - 1);
  return (w - 1) / 0.5;
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/// Multipliers for this decide. Identity when disabled or ordinal-less.
export function posture(obs: {
  epoch?: { index: number; count: number };
  history?: ReadonlyArray<{ fairPriceUsdcPerWeth: number }>;
}): { minBpsMul: number; sizeMul: number } {
  const t = ENABLED ? ramp(obs.epoch) : null;
  if (t === null) return { minBpsMul: 1, sizeMul: 1 };
  let minBpsMul = lerp(EDGE_EARLY, EDGE_LATE, t);
  const sizeMul = lerp(SIZE_EARLY, SIZE_LATE, t);
  const r = state.regimes[volClass(obs.history)];
  if (r.samples >= MIN_REGIME_SAMPLES) {
    const hitRate = r.traded / r.samples;
    if (hitRate > 0.5) minBpsMul *= REGIME_LOOSE;
    else if (hitRate < 0.1) minBpsMul *= REGIME_TIGHT;
  }
  return { minBpsMul, sizeMul };
}

/// One call per decide: records the epoch, samples the regime's pay rate at
/// a fixed stride, and persists lazily. Cheap on the hot path — the only IO
/// is a ~1 KB rewrite every WRITE_EVERY samples.
export function noteObservation(
  round: number,
  epoch: { index: number; count: number } | undefined,
  history: ReadonlyArray<{ fairPriceUsdcPerWeth: number }> | undefined,
  peakBps: number,
  bandMinBps: number,
): void {
  if (!ENABLED) return;
  if (epoch && state.epochsSeen[state.epochsSeen.length - 1] !== epoch.index) {
    if (!state.epochsSeen.includes(epoch.index)) state.epochsSeen.push(epoch.index);
    dirtyRounds = WRITE_EVERY; // persist a new epoch immediately
  }
  if (round === lastSampleRound || round % SAMPLE_EVERY !== 0) {
    if (dirtyRounds > 0 && --dirtyRounds === 0) persist();
    return;
  }
  lastSampleRound = round;
  const r = state.regimes[volClass(history)];
  r.samples++;
  r.peakBpsSum += peakBps;
  if (peakBps >= bandMinBps) r.traded++;
  if (--dirtyRounds <= 0) {
    persist();
    dirtyRounds = WRITE_EVERY;
  }
}

/// Test hook: reset the cached state.
export function _resetForTest(): void {
  state = ENABLED ? loadState() : emptyState();
  dirtyRounds = 0;
  lastSampleRound = -1;
}
