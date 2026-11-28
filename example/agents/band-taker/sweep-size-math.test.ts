// Unit tests for sweep-size-math.ts — the opt-in scaled-rung selection behind
// SWEEP_SCALE_*. Run: node --import tsx --test example/agents/band-taker/sweep-size-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  adaptiveDriftBpsPerKusd,
  armedSweepSizes,
  driftToBpsPerKusd,
  pushDriftSample,
  scaledRungMinEdgeBps,
  scaledRungQualifies,
  sweepAttemptMinEdgeBps,
  sweepEntryCapUsdc,
  sweepPersistenceBypassed,
  sweepScaleConfigured,
} from "./sweep-size-math.js";
import { atomicBreakevenBps } from "./sweep-math.js";

const U = 1_000_000n; // 1 USDC
const baseSizes = [200n * U, 400n * U, 800n * U];
const extra = [1600n * U, 3200n * U, 6400n * U];

test("armedSweepSizes: gate off returns nothing", () => {
  // armBps = 0 disables regardless of configured sizes or measured spread.
  assert.deepEqual(
    armedSweepSizes({
      baseSpreadBps: 500n,
      armBps: 0n,
      extraSizes: extra,
      maxUsd: 6400n * U,
      capUsd: 10000n * U,
      baseSizes,
    }),
    [],
  );
  // A negative arm threshold is also "off" — never silently arm-everything.
  assert.deepEqual(
    armedSweepSizes({
      baseSpreadBps: 500n,
      armBps: -30n,
      extraSizes: extra,
      maxUsd: 6400n * U,
      capUsd: 10000n * U,
      baseSizes,
    }),
    [],
  );
  // No configured extra sizes -> nothing to probe, even armed + thick band.
  assert.deepEqual(
    armedSweepSizes({
      baseSpreadBps: 500n,
      armBps: 30n,
      extraSizes: [],
      maxUsd: 6400n * U,
      capUsd: 10000n * U,
      baseSizes,
    }),
    [],
  );
});

test("armedSweepSizes: arm boundary is inclusive", () => {
  const at = armedSweepSizes({
    baseSpreadBps: 30n,
    armBps: 30n,
    extraSizes: extra,
    maxUsd: 6400n * U,
    capUsd: 10000n * U,
    baseSizes,
  });
  assert.deepEqual(at, extra);
  const under = armedSweepSizes({
    baseSpreadBps: 29n,
    armBps: 30n,
    extraSizes: extra,
    maxUsd: 6400n * U,
    capUsd: 10000n * U,
    baseSizes,
  });
  assert.deepEqual(under, []);
  // A non-positive spread never arms a positive threshold.
  assert.deepEqual(
    armedSweepSizes({
      baseSpreadBps: 0n,
      armBps: 1n,
      extraSizes: extra,
      maxUsd: 6400n * U,
      capUsd: 10000n * U,
      baseSizes,
    }),
    [],
  );
});

test("armedSweepSizes: thin measured band arms nothing", () => {
  assert.deepEqual(
    armedSweepSizes({
      baseSpreadBps: 25n,
      armBps: 30n,
      extraSizes: extra,
      maxUsd: 6400n * U,
      capUsd: 10000n * U,
      baseSizes,
    }),
    [],
  );
  // Negative spread never arms.
  assert.deepEqual(
    armedSweepSizes({
      baseSpreadBps: -40n,
      armBps: 30n,
      extraSizes: extra,
      maxUsd: 6400n * U,
      capUsd: 10000n * U,
      baseSizes,
    }),
    [],
  );
});

test("armedSweepSizes: armed returns extra rungs inside both caps", () => {
  assert.deepEqual(
    armedSweepSizes({
      baseSpreadBps: 30n,
      armBps: 30n,
      extraSizes: extra,
      maxUsd: 6400n * U,
      capUsd: 10000n * U,
      baseSizes,
    }),
    extra,
  );
  // Block's shared USDC cap clips harder than the scale ceiling.
  assert.deepEqual(
    armedSweepSizes({
      baseSpreadBps: 40n,
      armBps: 30n,
      extraSizes: extra,
      maxUsd: 6400n * U,
      capUsd: 3200n * U,
      baseSizes,
    }),
    [1600n * U, 3200n * U],
  );
  // Scale ceiling clips.
  assert.deepEqual(
    armedSweepSizes({
      baseSpreadBps: 40n,
      armBps: 30n,
      extraSizes: extra,
      maxUsd: 3200n * U,
      capUsd: 10000n * U,
      baseSizes,
    }),
    [1600n * U, 3200n * U],
  );
});

test("armedSweepSizes: rungs colliding with base sizes are dropped", () => {
  assert.deepEqual(
    armedSweepSizes({
      baseSpreadBps: 40n,
      armBps: 30n,
      extraSizes: [800n * U, 1600n * U, 1600n * U, 3200n * U],
      maxUsd: 6400n * U,
      capUsd: 10000n * U,
      baseSizes,
    }),
    [1600n * U, 3200n * U],
  );
});

test("armedSweepSizes: degenerate caps and dirty rungs", () => {
  const armed = {
    baseSpreadBps: 40n,
    armBps: 30n,
    baseSizes,
  };
  // Zero ceilings — either cap at zero probes nothing.
  assert.deepEqual(
    armedSweepSizes({ ...armed, extraSizes: extra, maxUsd: 0n, capUsd: 10n * U }),
    [],
  );
  assert.deepEqual(
    armedSweepSizes({ ...armed, extraSizes: extra, maxUsd: 10n * U, capUsd: 0n }),
    [],
  );
  // Non-positive rungs are dropped even if the parser upstream already would.
  assert.deepEqual(
    armedSweepSizes({
      ...armed,
      extraSizes: [0n, -100n * U, 1600n * U],
      maxUsd: 6400n * U,
      capUsd: 10_000n * U,
    }),
    [1600n * U],
  );
  // A rung exactly at the cap is included — the ceiling is inclusive.
  assert.deepEqual(
    armedSweepSizes({
      ...armed,
      extraSizes: [3200n * U],
      maxUsd: 3200n * U,
      capUsd: 10_000n * U,
    }),
    [3200n * U],
  );
  // Input order is preserved (callers own ladder ordering — no re-sort).
  assert.deepEqual(
    armedSweepSizes({
      ...armed,
      extraSizes: [3200n * U, 1600n * U],
      maxUsd: 6400n * U,
      capUsd: 10_000n * U,
    }),
    [3200n * U, 1600n * U],
  );
});

test("sweepScaleConfigured: arm + sizes are both required", () => {
  assert.equal(sweepScaleConfigured(0n, extra), false);
  assert.equal(sweepScaleConfigured(-1n, extra), false);
  assert.equal(sweepScaleConfigured(30n, []), false);
  assert.equal(sweepScaleConfigured(30n, extra), true);
  // The envelope reads this BEFORE runtime spread checks — a configured-but-
  // unarmed block still needs the grants in place for when it does arm.
  assert.equal(sweepScaleConfigured(1n, [1n]), true);
});

test("scaledRungQualifies: needs min-edge and strictly-better gross", () => {
  const ok = {
    spreadBps: 15n,
    grossUsdc: 4n * U,
    incumbentGrossUsdc: 2n * U,
    minEdgeBps: 10n,
    atomicCostUsdc: 650n * 10_000n, // ~$6.50 modeled atomic cost (6dp)
    size: 3200n * U,
    respectAtomicLane: true,
  };
  assert.equal(scaledRungQualifies(ok), true);
  // Fails min-edge even though gross wins.
  assert.equal(
    scaledRungQualifies({ ...ok, spreadBps: 9n, grossUsdc: 30n * U }),
    false,
  );
  // Better bps but not better gross -> never swaps the incumbent.
  assert.equal(
    scaledRungQualifies({ ...ok, grossUsdc: 2n * U }),
    false,
  );
  // Non-positive gross never wins.
  assert.equal(scaledRungQualifies({ ...ok, grossUsdc: 0n }), false);
  assert.equal(scaledRungQualifies({ ...ok, grossUsdc: -3n * U }), false);
});

test("scaledRungQualifies: edge/better-gross boundaries are tight", () => {
  const ok = {
    spreadBps: 15n,
    grossUsdc: 4n * U,
    incumbentGrossUsdc: 2n * U,
    minEdgeBps: 10n,
    atomicCostUsdc: 650n * 10_000n,
    size: 3200n * U,
    respectAtomicLane: true,
  };
  // Min-edge is inclusive: exactly at the floor still clears it.
  assert.equal(scaledRungQualifies({ ...ok, spreadBps: 10n }), true);
  // Strictly-better means strictly better — one wei above wins, equal loses.
  assert.equal(
    scaledRungQualifies({ ...ok, grossUsdc: 2n * U + 1n }),
    true,
  );
});

test("scaledRungQualifies: atomic-lane boundary under auto mode", () => {
  // atomicCost $6.50 at size 3200 -> breakeven ~20.3bps; a 22bps rung belongs
  // to the pair scan, not this lane.
  const cost = 650n * 10_000n;
  assert.equal(atomicBreakevenBps(cost, 3200n * U), 20n);
  const rung = {
    spreadBps: 22n,
    grossUsdc: 6n * U,
    incumbentGrossUsdc: 2n * U,
    minEdgeBps: 10n,
    atomicCostUsdc: cost,
    size: 3200n * U,
    respectAtomicLane: true,
  };
  assert.equal(scaledRungQualifies(rung), false);
  // Just under the breakeven qualifies.
  assert.equal(scaledRungQualifies({ ...rung, spreadBps: 19n }), true);
  // Exactly at the integer breakeven diverts — the comparison is >=.
  assert.equal(scaledRungQualifies({ ...rung, spreadBps: 20n }), false);
  // Pinned sweep-only mode has no atomic lane to defer to -> breakeven ignored.
  assert.equal(
    scaledRungQualifies({ ...rung, respectAtomicLane: false }),
    true,
  );
  // Zero modeled atomic cost -> breakeven 0 -> every spread diverts under auto.
  assert.equal(
    scaledRungQualifies({ ...rung, spreadBps: 12n, atomicCostUsdc: 0n }),
    false,
  );
  // A degenerate size can't reach the division — breakeven 0 diverts it too.
  assert.equal(scaledRungQualifies({ ...rung, size: 0n }), false);
});

test("scaledRungMinEdgeBps: flat floor when the drift knob is off", () => {
  // Default config (0) and negative values are the legacy flat floor.
  assert.equal(scaledRungMinEdgeBps(10n, 0n, 3200n * U), 10n);
  assert.equal(scaledRungMinEdgeBps(10n, -5n, 3200n * U), 10n);
  // Any rung size leaves the floor untouched when the knob is off.
  assert.equal(scaledRungMinEdgeBps(10n, 0n, 0n), 10n);
});

test("scaledRungMinEdgeBps: grows linearly with rung size", () => {
  // 5 bps per $1,000: $1,600 -> +8bps, $3,200 -> +16bps, $6,400 -> +32bps.
  assert.equal(scaledRungMinEdgeBps(10n, 5n, 1600n * U), 18n);
  assert.equal(scaledRungMinEdgeBps(10n, 5n, 3200n * U), 26n);
  assert.equal(scaledRungMinEdgeBps(10n, 5n, 6400n * U), 42n);
  // Below the arm floor the base ladder's flat floor still applies — the
  // allowance only rides on sizes the scaled path actually quotes.
  assert.equal(scaledRungMinEdgeBps(10n, 5n, 800n * U), 14n);
  // Degenerate size never reaches the division.
  assert.equal(scaledRungMinEdgeBps(10n, 5n, 0n), 10n);
  assert.equal(scaledRungMinEdgeBps(10n, 5n, -100n * U), 10n);
  // Truncating arithmetic: fractional bps don't round up the floor.
  assert.equal(scaledRungMinEdgeBps(10n, 5n, 999n * U), 14n); // 4.995 -> 4
  assert.equal(scaledRungMinEdgeBps(10n, 5n, 1000n * U), 15n);
});

test("scaledRungMinEdgeBps: absolute scaled floor applies without blocking adaptation", () => {
  // The measured 20-40bps band starts at the same 18bps floor for both the
  // 1,600 and 3,200 rungs when the static drift coefficient is disabled.
  assert.equal(scaledRungMinEdgeBps(10n, 0n, 1600n * U, 18n), 18n);
  assert.equal(scaledRungMinEdgeBps(10n, 0n, 3200n * U, 18n), 18n);
  // A measured/adaptive drift term can still tighten above the absolute floor.
  assert.equal(scaledRungMinEdgeBps(10n, 5n, 3200n * U, 18n), 26n);
  // The absolute floor is a floor, never a relaxation of the dynamic term.
  assert.equal(scaledRungMinEdgeBps(10n, 5n, 1600n * U, 12n), 18n);
});

test("scaledRungQualifies: measured-band floor keeps 3,200 inside the sweep lane", () => {
  // Regression for the second-stage rollout: a static 5bps/kUSD coefficient
  // requires 26bps at 3,200, exactly where auto mode hands the trade to the
  // atomic lane. The absolute 18bps floor lets the measured 20-25bps band
  // execute while remaining below the atomic breakeven.
  const cost = 900n * 10_000n; // $9 modeled atomic cost -> breakeven 28bps
  const rung = {
    spreadBps: 20n,
    grossUsdc: (3200n * U * 20n) / 10_000n,
    incumbentGrossUsdc: 2n * U,
    minEdgeBps: 10n,
    driftBpsPerKusd: 0n,
    absoluteMinEdgeBps: 18n,
    atomicCostUsdc: cost,
    size: 3200n * U,
    respectAtomicLane: true,
  };
  assert.equal(atomicBreakevenBps(cost, 3200n * U), 28n);
  assert.equal(scaledRungQualifies(rung), true);
  assert.equal(scaledRungQualifies({ ...rung, spreadBps: 17n }), false);
  assert.equal(scaledRungQualifies({ ...rung, spreadBps: 28n }), false);
});

test("scaledRungQualifies: 2,800 is the largest viable measured step at drift 6", () => {
  // With the deployed 6bps/kUSD coefficient, 2,800 needs 26bps while the
  // current ~$8.40 atomic cost breaks even at 30bps — leaving a narrow
  // 26-29bps measurement band. At 3,200 the floor reaches 29bps but the
  // atomic breakeven falls to 26bps, so that rung cannot ever qualify in
  // auto mode.
  const cost = 840n * 10_000n; // $8.40 modeled atomic cost
  const rung = {
    spreadBps: 27n,
    grossUsdc: (2800n * U * 27n) / 10_000n,
    incumbentGrossUsdc: 2n * U,
    minEdgeBps: 10n,
    driftBpsPerKusd: 6n,
    absoluteMinEdgeBps: 18n,
    atomicCostUsdc: cost,
    size: 2800n * U,
    respectAtomicLane: true,
  };
  assert.equal(scaledRungMinEdgeBps(10n, 6n, 2800n * U, 18n), 26n);
  assert.equal(atomicBreakevenBps(cost, 2800n * U), 30n);
  assert.equal(scaledRungQualifies(rung), true);
  assert.equal(scaledRungQualifies({ ...rung, spreadBps: 30n }), false);
  assert.equal(scaledRungMinEdgeBps(10n, 6n, 3200n * U, 18n), 29n);
  assert.equal(atomicBreakevenBps(cost, 3200n * U), 26n);
});

test("scaledRungMinEdgeBps: truncation, granularity, and monotonicity", () => {
  // Sub-$1,000 sizes get no allowance at drift=5: $1 -> 0.005bps -> 0.
  assert.equal(scaledRungMinEdgeBps(10n, 5n, 1n * U), 10n);
  assert.equal(scaledRungMinEdgeBps(10n, 5n, 199n * U), 10n); // 0.995 -> 0
  assert.equal(scaledRungMinEdgeBps(10n, 5n, 200n * U), 11n); // 1.000 -> 1
  // drift=1 resolution: bps tick lands on exact $1,000 multiples only.
  assert.equal(scaledRungMinEdgeBps(10n, 1n, 1999n * U), 11n); // 1.999 -> 1
  assert.equal(scaledRungMinEdgeBps(10n, 1n, 2000n * U), 12n);
  // Zero base floor: the drift term becomes the whole requirement.
  assert.equal(scaledRungMinEdgeBps(0n, 7n, 3000n * U), 21n);
  // Large knobs and sizes stay linear, no saturation surprises: a $1M rung
  // at 50bps/kUSD needs 50,000bps on top — intentionally unreachable.
  assert.equal(scaledRungMinEdgeBps(10n, 50n, 1_000_000n * U), 50_010n);
  // Monotone non-decreasing over a dense size sweep.
  let prev = 0n;
  for (let s = 0; s <= 10000; s += 25) {
    const f = scaledRungMinEdgeBps(10n, 9n, BigInt(s) * U);
    assert.ok(f >= prev, `floor fell at size ${s}: ${f} < ${prev}`);
    prev = f;
  }
});

test("scaledRungQualifies: drift floor tightens min-edge per rung", () => {
  const rung = {
    spreadBps: 20n,
    grossUsdc: 8n * U,
    incumbentGrossUsdc: 2n * U,
    minEdgeBps: 10n,
    driftBpsPerKusd: 5n,
    // $9 modeled atomic cost -> breakeven ~28bps at 3200, so spreads below
    // 28 stay inside this lane and the drift floor is the binding gate.
    atomicCostUsdc: 900n * 10_000n,
    size: 3200n * U,
    respectAtomicLane: true,
  };
  // 20bps clears the flat floor (10) but not 10 + 5*3.2 = 26 -> rejected.
  assert.equal(scaledRungQualifies(rung), false);
  // At the drift-adjusted floor the same rung qualifies (boundary inclusive).
  assert.equal(scaledRungQualifies({ ...rung, spreadBps: 26n }), true);
  // A smaller rung with the same spread keeps a lower floor: 800 -> 14bps.
  assert.equal(
    scaledRungQualifies({ ...rung, size: 800n * U, spreadBps: 14n }),
    true,
  );
  // Omitting the knob (pre-existing call sites) is byte-identical to 0.
  const { driftBpsPerKusd: _d, ...legacy } = rung;
  assert.equal(scaledRungQualifies(legacy), true);
  // The floor still only gates the scaled path — gross/atomic checks intact.
  assert.equal(
    scaledRungQualifies({ ...rung, spreadBps: 27n, grossUsdc: 0n }),
    false,
  );
});

test("scaledRungQualifies: drift floor composes with the other gates", () => {
  const rung = {
    grossUsdc: 8n * U,
    incumbentGrossUsdc: 2n * U,
    minEdgeBps: 10n,
    driftBpsPerKusd: 5n,
    atomicCostUsdc: 900n * 10_000n, // breakeven ~28bps at 3200
    size: 3200n * U,
    respectAtomicLane: true,
  };
  // Drift floor (26) sits BELOW the atomic breakeven (28): a 27bps rung
  // clears the drift floor and still qualifies — the band [floor, breakeven)
  // is the lane's usable window.
  assert.equal(scaledRungQualifies({ ...rung, spreadBps: 27n }), true);
  // Above the breakeven the rung diverts to the pair scan regardless of the
  // drift floor having been cleared.
  assert.equal(scaledRungQualifies({ ...rung, spreadBps: 29n }), false);
  // Pinned sweep-only mode: the drift floor still binds (only the atomic
  // check is skipped).
  assert.equal(
    scaledRungQualifies({
      ...rung,
      spreadBps: 20n,
      respectAtomicLane: false,
    }),
    false,
  );
  assert.equal(
    scaledRungQualifies({
      ...rung,
      spreadBps: 26n,
      respectAtomicLane: false,
    }),
    true,
  );
  // A heavy knob is a soft off-switch: 50bps/kUSD at 3200 -> floor 170, which
  // a sub-breakeven rung can never reach in this lane.
  assert.equal(
    scaledRungQualifies({ ...rung, driftBpsPerKusd: 50n, spreadBps: 27n }),
    false,
  );
  // Clearing the drift floor never substitutes for beating the incumbent on
  // gross — the two gates stay independent.
  assert.equal(
    scaledRungQualifies({ ...rung, spreadBps: 27n, grossUsdc: 2n * U }),
    false,
  );
});

test("scaledRungQualifies: same spread qualifies small rung, fails large", () => {
  const rung = {
    spreadBps: 18n,
    grossUsdc: 8n * U,
    incumbentGrossUsdc: 2n * U,
    minEdgeBps: 10n,
    driftBpsPerKusd: 5n,
    atomicCostUsdc: 9_000n * 10_000n, // breakeven far above all spreads here
    respectAtomicLane: true,
  };
  // $1,600 rung: floor 18 -> inclusive pass. $3,200 rung: floor 26 -> fail.
  assert.equal(scaledRungQualifies({ ...rung, size: 1600n * U }), true);
  assert.equal(scaledRungQualifies({ ...rung, size: 3200n * U }), false);
});

test("sweepEntryCapUsdc: default config equals the legacy cap", () => {
  assert.equal(sweepEntryCapUsdc(800n * U, 800n * U), 800n * U);
  assert.equal(sweepEntryCapUsdc(800n * U, 6400n * U), 6400n * U);
  // A smaller scale ceiling never lowers the legacy cap.
  assert.equal(sweepEntryCapUsdc(800n * U, 400n * U), 800n * U);
  // Zero-valued ceilings degenerate to the legacy cap unchanged.
  assert.equal(sweepEntryCapUsdc(0n, 6400n * U), 6400n * U);
  assert.equal(sweepEntryCapUsdc(800n * U, 0n), 800n * U);
});

const USD8 = 100_000_000n; // $1 in 8dp units

test("driftToBpsPerKusd: normalises measured drift per $1,000 of notional", () => {
  // Fork-drill datum: ~$3.2 adverse drift on a $3,200 round trip => 10bps of
  // size => 10/3.2 = 3.125 -> truncated 3 bps/kUSD.
  assert.equal(driftToBpsPerKusd(32n * USD8 / 10n, 3200n * U), 3n);
  // A competitive-regime bleed (~$32 at $3,200 = 100bps) -> 31 bps/kUSD.
  assert.equal(driftToBpsPerKusd(32n * USD8, 3200n * U), 31n);
  // Base-rung quiet drift: ~0.2bps at $800 ($0.016) -> sub-unit coefficient.
  assert.equal(driftToBpsPerKusd(16n * USD8 / 1000n, 800n * U), 0n);
  // Favorable fills carry a signed sample — the quantile can relax.
  assert.equal(driftToBpsPerKusd(-32n * USD8 / 10n, 3200n * U), -3n);
  // Same dollar drift at double the notional is a quarter of the coefficient.
  assert.equal(driftToBpsPerKusd(32n * USD8 / 10n, 6400n * U), 0n);
  // Degenerate sizes yield 0 rather than exploding or dividing by zero.
  assert.equal(driftToBpsPerKusd(50n * USD8, 0n), 0n);
  assert.equal(driftToBpsPerKusd(50n * USD8, -100n * U), 0n);
  // Zero drift is exactly 0.
  assert.equal(driftToBpsPerKusd(0n, 3200n * U), 0n);
});

test("pushDriftSample: appends and trims to the window", () => {
  const w: bigint[] = [];
  pushDriftSample(w, 3n, 4);
  pushDriftSample(w, 5n, 4);
  assert.deepEqual(w, [3n, 5n]);
  // Past the window the oldest samples drop first.
  pushDriftSample(w, 7n, 4);
  pushDriftSample(w, 9n, 4);
  pushDriftSample(w, 11n, 4);
  assert.deepEqual(w, [5n, 7n, 9n, 11n]);
  pushDriftSample(w, 13n, 4);
  assert.deepEqual(w, [7n, 9n, 11n, 13n]);
  // A non-positive window records nothing — the adapt path stays inert and
  // the history never grows unboundedly.
  const all: bigint[] = [];
  for (let i = 0; i < 10; i++) pushDriftSample(all, BigInt(i), 0);
  assert.equal(all.length, 0);
  const neg: bigint[] = [];
  pushDriftSample(neg, 5n, -3);
  assert.equal(neg.length, 0);
});

test("adaptiveDriftBpsPerKusd: thin window falls back to the static knob", () => {
  const huge = [200n, 180n, 220n, 190n, 210n];
  // minSamples=6, only 5 samples — even extreme drift cannot engage.
  assert.equal(adaptiveDriftBpsPerKusd(huge, 5n, 50n, 6), 5n);
  // Empty window is always static, even with minSamples=0.
  assert.equal(adaptiveDriftBpsPerKusd([], 5n, 50n, 6), 5n);
  assert.equal(adaptiveDriftBpsPerKusd([], 5n, 50n, 0), 5n);
  // Exactly minSamples engages.
  assert.equal(
    adaptiveDriftBpsPerKusd([...huge, 200n], 5n, 50n, 6),
    50n, // p75 = 210 -> capped at 50
  );
});

test("adaptiveDriftBpsPerKusd: p75 tracks the adverse tail, bounded", () => {
  // Quiet-regime window (per-kUSD drift ~3): static 5 stays the floor —
  // adaptation only tightens, never relaxes below the operator's knob.
  assert.equal(
    adaptiveDriftBpsPerKusd([3n, 3n, 4n, 3n, 3n, 3n], 5n, 50n, 6),
    5n,
  );
  // Competitive window: sorted [35,38,40,42,45,50], p75 idx 4 -> 45.
  assert.equal(
    adaptiveDriftBpsPerKusd([40n, 38n, 45n, 50n, 35n, 42n], 5n, 50n, 6),
    45n,
  );
  // Mixed regime: a few bad trips pull the tail up; p75 lands mid-pack.
  assert.equal(
    adaptiveDriftBpsPerKusd([3n, 40n, 38n, 45n, 50n, 35n, 42n, 10n], 5n, 50n, 6),
    42n,
  );
  // All-favorable (negative) samples -> static floor.
  assert.equal(
    adaptiveDriftBpsPerKusd([-3n, -5n, -1n, -4n, -2n, -3n], 5n, 50n, 6),
    5n,
  );
  // Extreme bleed clamps at the cap.
  assert.equal(
    adaptiveDriftBpsPerKusd([200n, 190n, 210n, 220n, 180n, 205n], 5n, 50n, 6),
    50n,
  );
  // Degenerate max below static degenerates to the static floor.
  assert.equal(
    adaptiveDriftBpsPerKusd([40n, 38n, 45n, 50n, 35n, 42n], 50n, 40n, 6),
    50n,
  );
  // minSamples=0 adapts on the first sample.
  assert.equal(adaptiveDriftBpsPerKusd([9n], 5n, 50n, 0), 9n);
});

test("adaptiveDriftBpsPerKusd: adapted coefficient feeds the rung floor", () => {
  // End-to-end shape: measured competitive drift -> coefficient 45 -> a
  // $3,200 rung's floor rises to 10 + 45*3.2 = 154bps — effectively muting
  // scaled rungs in that regime while the static floor would have let 26bps
  // entries keep trading through the bleed.
  const eff = adaptiveDriftBpsPerKusd(
    [40n, 38n, 45n, 50n, 35n, 42n],
    5n,
    50n,
    6,
  );
  assert.equal(eff, 45n);
  assert.equal(scaledRungMinEdgeBps(10n, eff, 3200n * U), 154n);
  // And the quiet window leaves the static floor untouched.
  const quiet = adaptiveDriftBpsPerKusd([3n, 3n, 4n, 3n, 3n, 3n], 5n, 50n, 6);
  assert.equal(scaledRungMinEdgeBps(10n, quiet, 3200n * U), 26n);
});

test("driftToBpsPerKusd: truncation, granularity, and sign symmetry", () => {
  // At a $1,000 rung the coefficient ticks once per $0.10 of drift
  // (drift8*1e11/size² = drift8/1e7): $1 -> exactly 10bps/kUSD.
  assert.equal(driftToBpsPerKusd(10n * USD8 / 10n, 1000n * U), 10n);
  // One wei of drift under the boundary truncates down.
  assert.equal(driftToBpsPerKusd(10n * USD8 / 10n - 1n, 1000n * U), 9n);
  // $1,000 rung + $10 drift = 100bps/kUSD exactly.
  assert.equal(driftToBpsPerKusd(10n * USD8, 1000n * U), 100n);
  // Sign symmetry: the same magnitude measures as ±k.
  assert.equal(
    driftToBpsPerKusd(10n * USD8 / 10n, 1000n * U),
    -driftToBpsPerKusd(-10n * USD8 / 10n, 1000n * U),
  );
  // Sub-$0.10 drift at $1,000 truncates to 0, not to ±1.
  assert.equal(driftToBpsPerKusd(9n * USD8 / 100n, 1000n * U), 0n);
  assert.equal(driftToBpsPerKusd(-9n * USD8 / 100n, 1000n * U), 0n);
  // Huge notionals compress any ordinary bleed toward 0 per-kUSD.
  assert.equal(driftToBpsPerKusd(50n * USD8, 1_000_000n * U), 0n);
  // Monotone in the drift magnitude at fixed size.
  let prev = -(10n ** 30n);
  for (let d = -50; d <= 50; d += 5) {
    const c = driftToBpsPerKusd(BigInt(d) * USD8, 3200n * U);
    assert.ok(c >= prev, `non-monotone at drift $${d}`);
    prev = c;
  }
});

test("pushDriftSample: FIFO order, exact-window boundary, window=1", () => {
  // Window 1 keeps exactly the newest sample.
  const one: bigint[] = [];
  for (const v of [3n, 40n, -5n, 12n]) pushDriftSample(one, v, 1);
  assert.deepEqual(one, [12n]);
  // Length pins at `window` — the tail is the freshest samples in arrival
  // order (FIFO eviction, not sorted).
  const w: bigint[] = [];
  for (const v of [10n, -3n, 7n, 25n, 40n, 2n]) pushDriftSample(w, v, 3);
  assert.deepEqual(w, [25n, 40n, 2n]);
  // Signed and zero samples survive the window verbatim.
  const s: bigint[] = [];
  pushDriftSample(s, -7n, 2);
  pushDriftSample(s, 0n, 2);
  assert.deepEqual(s, [-7n, 0n]);
});

test("adaptiveDriftBpsPerKusd: p75 index across window sizes", () => {
  // Nearest-rank p75: sorted index ceil(n*75/100)-1. Exhaust the reachable
  // shapes n=1..9 with a marker at the quantile position.
  // samples are 0 except a single 100 at the p75 position in sorted order.
  const probe = (n: number): bigint => {
    const s = Array.from({ length: n }, (_, i) => BigInt(i));
    // sorted == input already; p75 element = s[ceil(n*.75)-1]. Scale each
    // element by 10 so the return value identifies the picked index.
    return adaptiveDriftBpsPerKusd(s.map((v) => v * 10n), 0n, 1000n, 0);
  };
  assert.equal(probe(1), 0n); // idx 0
  assert.equal(probe(2), 10n); // ceil(1.5)-1=1
  assert.equal(probe(3), 20n); // ceil(2.25)-1=2
  assert.equal(probe(4), 20n); // ceil(3)-1=2
  assert.equal(probe(5), 30n); // ceil(3.75)-1=3
  assert.equal(probe(6), 40n); // ceil(4.5)-1=4
  assert.equal(probe(7), 50n); // ceil(5.25)-1=5
  assert.equal(probe(8), 50n); // ceil(6)-1=5
  assert.equal(probe(9), 60n); // ceil(6.75)-1=6
  assert.equal(probe(12), 80n); // ceil(9)-1=8
  // Order of arrival does not matter — the quantile reads the multiset.
  const m = [3n, 40n, 38n, 45n, 50n, 35n, 42n];
  assert.equal(
    adaptiveDriftBpsPerKusd(m, 5n, 50n, 6),
    adaptiveDriftBpsPerKusd([...m].reverse(), 5n, 50n, 6),
  );
  // A p75 landing exactly on the cap or the floor reports the bound itself.
  assert.equal(adaptiveDriftBpsPerKusd([50n, 50n, 50n], 5n, 50n, 0), 50n);
  assert.equal(adaptiveDriftBpsPerKusd([5n, 5n, 5n], 5n, 50n, 0), 5n);
  // static=0 with a positive tail still adapts upward — the floor is the
  // static knob, not a hardcoded zero.
  assert.equal(adaptiveDriftBpsPerKusd([9n, 7n, 12n, 4n, 8n, 11n], 0n, 50n, 6), 11n);
});

test("adaptiveDriftBpsPerKusd: regime shift needs the adverse quarter", () => {
  // Window 24, minSamples 6: feed 17 quiet samples then bad ones. The
  // coefficient rises only once the adverse tail crosses the nearest-rank
  // p75 position — a lone bad trip never moves it, and recovery is just
  // as inertial.
  const w: bigint[] = [];
  for (let i = 0; i < 17; i++) pushDriftSample(w, 3n, 24);
  assert.equal(adaptiveDriftBpsPerKusd(w, 5n, 50n, 6), 5n);
  // 5 bad of 22 samples: the p75 rank is ceil(22*.75)-1=16 and still lands
  // on a quiet 3.
  for (let i = 0; i < 5; i++) pushDriftSample(w, 40n, 24);
  assert.equal(adaptiveDriftBpsPerKusd(w, 5n, 50n, 6), 5n);
  // 6th bad of 23: the rank moves to 17, which lands on the first 40.
  pushDriftSample(w, 40n, 24);
  assert.equal(adaptiveDriftBpsPerKusd(w, 5n, 50n, 6), 40n);
  pushDriftSample(w, 40n, 24); // fills the window: 17 quiet + 7 bad.
  assert.equal(adaptiveDriftBpsPerKusd(w, 5n, 50n, 6), 40n);
  // Recovery is equally inertial: quiet pushes only reorder the multiset
  // until the bad samples actually age out. 17 pushes move the 7 bad ones
  // to the front without changing the sorted view; the 18th evicts one.
  for (let i = 0; i < 17; i++) pushDriftSample(w, 3n, 24);
  assert.equal(adaptiveDriftBpsPerKusd(w, 5n, 50n, 6), 40n);
  pushDriftSample(w, 3n, 24); // evicts a bad sample -> [6×40, 18×3], idx 17 = 3
  assert.equal(adaptiveDriftBpsPerKusd(w, 5n, 50n, 6), 5n);
});

test("adaptiveDriftBpsPerKusd: adapted coefficient changes rung eligibility", () => {
  // Full chain: measured bleed -> coefficient 45 -> the same 30bps quote that
  // clears the static floor (30 >= 10+5*3.2=26) fails the adapted one
  // (30 < 10+45*3.2=154) — the rung stays queued as fallback instead.
  const eff = adaptiveDriftBpsPerKusd(
    [40n, 38n, 45n, 50n, 35n, 42n],
    5n,
    50n,
    6,
  );
  const rung = {
    spreadBps: 30n,
    grossUsdc: 12n * U,
    incumbentGrossUsdc: 4n * U,
    minEdgeBps: 10n,
    atomicCostUsdc: 90_000n * 10_000n, // breakeven far above the spread
    size: 3200n * U,
    respectAtomicLane: true,
  };
  assert.equal(
    scaledRungQualifies({ ...rung, driftBpsPerKusd: 5n }),
    true,
  );
  assert.equal(
    scaledRungQualifies({ ...rung, driftBpsPerKusd: eff }),
    false,
  );
  // A quote above the adapted floor still qualifies — the guard bounds the
  // bleed, it does not mute the lane.
  assert.equal(
    scaledRungQualifies({ ...rung, driftBpsPerKusd: eff, spreadBps: 155n }),
    true,
  );
});

test("sweepAttemptMinEdgeBps: base floor gates 19bps but not scaled rungs", () => {
  const baseFloor = sweepAttemptMinEdgeBps(false, 10n, 20n);
  assert.equal(baseFloor, 20n);
  assert.ok(19n < baseFloor);
  assert.ok(20n >= baseFloor);

  // Scaled rungs keep the shared ladder floor here; their tighter drift and
  // absolute floors are applied by scaledRungQualifies before this gate.
  assert.equal(sweepAttemptMinEdgeBps(true, 10n, 20n), 10n);
});

test("sweepPersistenceBypassed is small-unscaled-only and off by default", () => {
  const size = 800_000_000n;
  assert.equal(sweepPersistenceBypassed(size, 0n, false), false);
  assert.equal(sweepPersistenceBypassed(size, 1_000_000_000n, false), true);
  assert.equal(sweepPersistenceBypassed(size, 1_000_000_000n, true), false);
  assert.equal(sweepPersistenceBypassed(1_600_000_000n, 1_000_000_000n, false), false);
});
