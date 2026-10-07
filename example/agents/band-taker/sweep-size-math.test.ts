// Unit tests for sweep-size-math.ts — the opt-in scaled-rung selection behind
// SWEEP_SCALE_*. Run: node --import tsx --test example/agents/band-taker/sweep-size-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  armedSweepSizes,
  scaledRungQualifies,
  sweepEntryCapUsdc,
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
  // Pinned sweep-only mode has no atomic lane to defer to -> breakeven ignored.
  assert.equal(
    scaledRungQualifies({ ...rung, respectAtomicLane: false }),
    true,
  );
});

test("sweepEntryCapUsdc: default config equals the legacy cap", () => {
  assert.equal(sweepEntryCapUsdc(800n * U, 800n * U), 800n * U);
  assert.equal(sweepEntryCapUsdc(800n * U, 6400n * U), 6400n * U);
  // A smaller scale ceiling never lowers the legacy cap.
  assert.equal(sweepEntryCapUsdc(800n * U, 400n * U), 800n * U);
});
