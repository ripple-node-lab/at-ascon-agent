// Unit tests for sweep-size-math.ts — the opt-in scaled-rung selection behind
// SWEEP_SCALE_*. Run: node --import tsx --test example/agents/band-taker/sweep-size-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  armedSweepSizes,
  scaledRungQualifies,
  sweepEntryCapUsdc,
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

test("sweepEntryCapUsdc: default config equals the legacy cap", () => {
  assert.equal(sweepEntryCapUsdc(800n * U, 800n * U), 800n * U);
  assert.equal(sweepEntryCapUsdc(800n * U, 6400n * U), 6400n * U);
  // A smaller scale ceiling never lowers the legacy cap.
  assert.equal(sweepEntryCapUsdc(800n * U, 400n * U), 800n * U);
  // Zero-valued ceilings degenerate to the legacy cap unchanged.
  assert.equal(sweepEntryCapUsdc(0n, 6400n * U), 6400n * U);
  assert.equal(sweepEntryCapUsdc(800n * U, 0n), 800n * U);
});
