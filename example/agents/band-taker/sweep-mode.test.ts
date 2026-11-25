// Unit tests for sweep-mode.ts — the pure regime switch the sweep leg
// consults per block per market. Run:
//   node --import tsx --test example/agents/band-taker/sweep-mode.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  decideSweepMode,
  parseSweepModeEnv,
  type SweepModeThresholds,
  type SweepSignals,
} from "./sweep-mode.js";

const T: SweepModeThresholds = {
  maxDivergenceBps: 150n,
  maxSpreadBps: 40n,
  maxDrawdownBps: 150n,
  maxRecentFailures: 2,
};

// A calm market baseline: thin but real spread, persistence armed, no stress.
const CALM: SweepSignals = {
  spreadBps: 25n,
  atomicBreakevenBps: 60n,
  persistArmed: true,
  divergenceBps: 10n,
  drawdownBps: 5n,
  depegArmed: false,
  recentFailures: 0,
};

const auto = (s: Partial<SweepSignals> = {}) =>
  decideSweepMode("auto", { ...CALM, ...s }, T);

test("parseSweepModeEnv accepts the four modes and rejects the rest", () => {
  assert.equal(parseSweepModeEnv("auto"), "auto");
  assert.equal(parseSweepModeEnv("atomic-only"), "atomic-only");
  assert.equal(parseSweepModeEnv("sweep-only"), "sweep-only");
  assert.equal(parseSweepModeEnv("off"), "off");
  assert.throws(() => parseSweepModeEnv("on"), /SWEEP_MODE/);
  assert.throws(() => parseSweepModeEnv(""), /SWEEP_MODE/);
});

test("forced modes pin the choice but keep their reason", () => {
  assert.deepEqual(decideSweepMode("off", CALM, T), {
    mode: "neither",
    reasons: ["off"],
  });
  assert.deepEqual(decideSweepMode("atomic-only", CALM, T), {
    mode: "atomic",
    reasons: ["forced"],
  });
  // sweep-only overrides even a stressed market — the leg's own risk gates
  // (min edge, net floor, cooldown, residual) still bound what fires.
  assert.deepEqual(
    decideSweepMode("sweep-only", { ...CALM, depegArmed: true }, T),
    { mode: "sweep", reasons: ["forced"] },
  );
});

test("auto: calm persistent thin spread sweeps", () => {
  assert.deepEqual(auto(), { mode: "sweep", reasons: ["calm-persistent"] });
});

test("auto: spread at/above atomic breakeven prefers the atomic route", () => {
  assert.deepEqual(auto({ spreadBps: 60n }), {
    mode: "atomic",
    reasons: ["atomic-affordable"],
  });
  assert.deepEqual(auto({ spreadBps: 200n, depegArmed: true }), {
    mode: "atomic",
    reasons: ["atomic-affordable"],
  });
});

test("auto: wide sub-breakeven spreads do not leg in", () => {
  assert.deepEqual(auto({ spreadBps: 40n }), {
    mode: "neither",
    reasons: ["spread-too-wide"],
  });
  assert.deepEqual(auto({ spreadBps: 39n }), {
    mode: "sweep",
    reasons: ["calm-persistent"],
  });
});

test("auto: elevated leg failure rate pauses regardless of spread", () => {
  // Even a thick, atomic-worthy spread — the leg is misfiring, not the market.
  assert.deepEqual(auto({ recentFailures: 2, spreadBps: 500n }), {
    mode: "neither",
    reasons: ["leg-failure-rate"],
  });
});

test("auto: stress episodes pause a sub-breakeven sweep", () => {
  assert.deepEqual(auto({ depegArmed: true }), {
    mode: "neither",
    reasons: ["depeg-armed"],
  });
  assert.deepEqual(auto({ divergenceBps: 150n }), {
    mode: "neither",
    reasons: ["divergence"],
  });
  assert.deepEqual(auto({ drawdownBps: 200n }), {
    mode: "neither",
    reasons: ["drawdown"],
  });
  // Multiple stress reasons report together.
  const d = auto({ depegArmed: true, drawdownBps: 999n, divergenceBps: 500n });
  assert.equal(d.mode, "neither");
  assert.deepEqual(d.reasons, ["depeg-armed", "divergence", "drawdown"]);
});

test("auto: a missing drawdown signal is doubt, not calm", () => {
  assert.deepEqual(auto({ drawdownBps: null }), {
    mode: "neither",
    reasons: ["signal-doubt"],
  });
});

test("auto: an unarmed persistence detector means flicker, not a regime", () => {
  assert.deepEqual(auto({ persistArmed: false }), {
    mode: "neither",
    reasons: ["not-persistent"],
  });
});

test("auto: negative spread still routes on the same gates", () => {
  // A negative spread is below breakeven; with no stress and persistence armed
  // the mode still says sweep — the leg's own min-edge/net gates refuse it.
  assert.deepEqual(auto({ spreadBps: -40n }), {
    mode: "sweep",
    reasons: ["calm-persistent"],
  });
});
