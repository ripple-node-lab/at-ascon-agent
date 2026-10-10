// Unit tests for adaptive.ts — the in-agent adaptive tuner fed by the
// runner's skip-net decisions, reconcile outcomes and receipt statuses.
// Run:
//   node --import tsx --test example/agents/band-taker/adaptive.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  ADAPT_BPS,
  AdaptiveTuner,
  DEFAULT_ADAPTIVE_CONFIG,
  decideAlphaUsd8,
  decideSweepCapUsdc,
  laneMarginBps,
  laneRevertBps,
  pruneWindow,
  type AdaptiveConfig,
} from "./adaptive.js";

const USD8 = (usd: number) => BigInt(usd) * 10n ** 8n;
const USD6 = (usd: number) => BigInt(usd) * 10n ** 6n;

const CFG: AdaptiveConfig = {
  ...DEFAULT_ADAPTIVE_CONFIG,
  alphaHighUsd8: USD8(4),
  sweepCapHighUsdc: USD6(6400),
};

// ---- pure decisions --------------------------------------------------------

test("decideAlphaUsd8: loss trip dominates, then skip tiers, else high", () => {
  // Bleeding window pins the high tier even with skip-nets present.
  assert.equal(
    decideAlphaUsd8(CFG, -USD8(25), 100, 100),
    USD8(4),
  );
  // >=40 skip-nets >=$2 relaxes to low.
  assert.equal(decideAlphaUsd8(CFG, USD8(0), 40, 0), USD8(2));
  // >=20 skip-nets >=$3 (but <40 >=$2) lands mid.
  assert.equal(decideAlphaUsd8(CFG, USD8(0), 30, 20), USD8(3));
  // Quiet window holds the high tier.
  assert.equal(decideAlphaUsd8(CFG, USD8(50), 5, 1), USD8(4));
  // Loss exactly at the threshold does NOT trip (strict exceed).
  assert.equal(decideAlphaUsd8(CFG, -USD8(20), 0, 0), USD8(4));
  assert.equal(decideAlphaUsd8(CFG, -USD8(21), 0, 0), USD8(4));
  // Profit windows can never relax the floor.
  assert.equal(decideAlphaUsd8(CFG, USD8(500), 0, 0), USD8(4));
});

test("decideSweepCapUsdc: loss > $30 drops to low cap, else high", () => {
  assert.equal(decideSweepCapUsdc(CFG, -USD8(31)), USD6(3200));
  assert.equal(decideSweepCapUsdc(CFG, -USD8(30)), USD6(6400));
  assert.equal(decideSweepCapUsdc(CFG, USD8(0)), USD6(6400));
  // A LOW tier above the configured ceiling clamps DOWN — losses can never
  // enlarge the cap (e.g. SWEEP_SCALE_MAX_USD=1600 with the default LOW).
  const smallCap = { ...CFG, sweepCapHighUsdc: USD6(1600) };
  assert.equal(decideSweepCapUsdc(smallCap, -USD8(31)), USD6(1600));
});

test("decideAlphaUsd8: tiers above HIGH clamp down to HIGH", () => {
  const hiCfg = { ...CFG, alphaHighUsd8: USD8(1) };
  assert.equal(decideAlphaUsd8(hiCfg, USD8(0), 40, 0), USD8(1));
  assert.equal(decideAlphaUsd8(hiCfg, USD8(0), 30, 20), USD8(1));
});

test("laneRevertBps / laneMarginBps", () => {
  assert.equal(laneRevertBps(0, 0), 0n);
  assert.equal(laneRevertBps(10, 6), 6000n);
  // Below min samples: no damping.
  assert.equal(laneMarginBps(CFG, CFG.laneMinSamples - 1, 5), ADAPT_BPS);
  // At threshold (50%): strictly-greater, so no damping.
  assert.equal(laneMarginBps(CFG, 10, 5), ADAPT_BPS);
  // Above threshold: margin applies.
  assert.equal(laneMarginBps(CFG, 10, 6), CFG.laneMarginBps);
});

test("pruneWindow drops only entries older than minBlock", () => {
  const rows = [1n, 2n, 3n, 4n].map((block) => ({ block }));
  pruneWindow(rows, 3n);
  assert.deepEqual(rows.map((r) => r.block), [3n, 4n]);
  pruneWindow(rows, 100n);
  assert.deepEqual(rows, []);
});

// ---- stateful tuner --------------------------------------------------------

test("tuner: skip-net counts relax alpha at the documented counts", () => {
  const t = new AdaptiveTuner(CFG);
  for (let i = 0; i < 40; i++) t.recordSkipNet(100n, USD8(2));
  let r = t.tick(100n);
  assert.equal(r.alphaUsd8, USD8(2));
  assert.ok(r.changed);
  // Same counts again — idempotent.
  r = t.tick(101n);
  assert.equal(r.alphaUsd8, USD8(2));
  assert.ok(!r.changed);
});

test("tuner: mid tier needs 20 >=$3 when <40 >=$2", () => {
  const t = new AdaptiveTuner(CFG);
  for (let i = 0; i < 20; i++) t.recordSkipNet(100n, USD8(3));
  for (let i = 0; i < 10; i++) t.recordSkipNet(100n, USD8(1));
  const r = t.tick(100n);
  assert.equal(r.alphaUsd8, USD8(3));
});

test("tuner: rolling window expires old skip-nets", () => {
  const t = new AdaptiveTuner(CFG);
  for (let i = 0; i < 40; i++) t.recordSkipNet(10n, USD8(2));
  assert.equal(t.tick(10n).alphaUsd8, USD8(2));
  // Jump past the window — recorded rows at block 10 age out.
  assert.equal(t.tick(10n + CFG.windowBlocks + 1n).alphaUsd8, USD8(4));
});

test("tuner: edge loss trip beats skip-net relaxation", () => {
  const t = new AdaptiveTuner(CFG);
  for (let i = 0; i < 40; i++) t.recordSkipNet(50n, USD8(2));
  t.recordPnl(50n, "edge", -USD8(25));
  assert.equal(t.tick(50n).alphaUsd8, USD8(4));
});

test("tuner: sweep cap drops on realized losses and recovers", () => {
  const t = new AdaptiveTuner(CFG);
  t.recordPnl(50n, "sweep", -USD8(35));
  assert.equal(t.tick(50n).sweepCapUsdc, USD6(3200));
  // Loss ages out of the window.
  assert.equal(
    t.tick(50n + CFG.windowBlocks + 1n).sweepCapUsdc,
    USD6(6400),
  );
});

test("tuner: non-edge/sweep kinds feed lanes but not loss sums", () => {
  const t = new AdaptiveTuner(CFG);
  t.recordPnl(50n, "pair", -USD8(500));
  const r = t.tick(50n);
  assert.equal(r.alphaUsd8, USD8(4));
  assert.equal(r.sweepCapUsdc, USD6(6400));
});

test("tuner: lane damping engages above revert threshold and recovers", () => {
  const t = new AdaptiveTuner(CFG);
  const lane = "edge:uni-a";
  // 6 samples needed; 4 reverts = 66% > 50%.
  for (let i = 0; i < 6; i++)
    t.recordReceipt(50n, lane, i < 4);
  assert.equal(t.marginBpsFor(lane), CFG.laneMarginBps);
  assert.deepEqual(t.tick(50n).dampedLanes, [lane]);
  // Other lanes unaffected.
  assert.equal(t.marginBpsFor("edge:uni-b"), ADAPT_BPS);
  assert.equal(t.marginBpsFor("sweep:uni-a"), ADAPT_BPS);
  // Reverts age out of the lane window.
  for (let i = 0; i < 6; i++)
    t.recordReceipt(50n + CFG.laneWindowBlocks, lane, false);
  assert.equal(
    t.marginBpsFor(lane),
    ADAPT_BPS,
  );
});

test("tuner: lane stats expose send/revert counts", () => {
  const t = new AdaptiveTuner(CFG);
  t.recordReceipt(10n, "edge:uni-a", true);
  t.recordReceipt(10n, "edge:uni-a", false);
  const s = t.laneStats();
  assert.deepEqual(s["edge:uni-a"], {
    sends: 2,
    reverts: 1,
    revertBps: "5000",
  });
});

test("tuner: disabled records nothing and stays at configured tiers", () => {
  const t = new AdaptiveTuner({ ...CFG, enabled: false });
  t.recordSkipNet(1n, USD8(9));
  t.recordReceipt(1n, "edge:x", true);
  t.recordPnl(1n, "edge", -USD8(100));
  t.recordRaceOutcome(1n, false);
  const r = t.tick(1n);
  assert.equal(r.alphaUsd8, USD8(4));
  assert.equal(r.sweepCapUsdc, USD6(6400));
  assert.equal(t.marginBpsFor("edge:x"), ADAPT_BPS);
  assert.deepEqual(t.laneStats(), {});
});
