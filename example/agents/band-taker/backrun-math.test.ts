// Unit tests for backrun-math.ts — the pure detection/sampling math behind
// the informed-flow backrun lane in executor-runner.ts.
// Run: node --import tsx --test example/agents/band-taker/backrun-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  backrunArmed,
  backrunCompare,
  backrunDirection,
  backrunEstEdgeBps,
  backrunNext,
  bpsDelta,
  type BandRecord,
  type VenuePx,
} from "./backrun-math.js";

const rec = (
  buyPx: bigint,
  buyFair: bigint,
  sellPx: bigint,
  sellFair: bigint,
): BandRecord => ({
  buy: { px: buyPx, fair: buyFair },
  sell: { px: sellPx, fair: sellFair },
});

const px = (buy: bigint, sell: bigint): VenuePx => ({ buy, sell });

// ---- bpsDelta --------------------------------------------------------------

test("bpsDelta: symmetric absolute bps", () => {
  assert.equal(bpsDelta(10400n, 10000n), 400n);
  assert.equal(bpsDelta(9600n, 10000n), 400n);
  assert.equal(bpsDelta(10000n, 10000n), 0n);
});

test("bpsDelta: truncates toward zero", () => {
  assert.equal(bpsDelta(1_000_001n, 1_000_000n), 0n); // 0.01 bps
  assert.equal(bpsDelta(1_001_000n, 1_000_000n), 10n);
});

// ---- backrunCompare --------------------------------------------------------

test("backrunCompare: sell series preferred when both sides measured", () => {
  const prev = rec(900n, 3000n, 880n, 3100n);
  const cur = px(910n, 890n);
  assert.deepEqual(backrunCompare(prev, cur), {
    pxPrev: 880n,
    pxNow: 890n,
    fairPrev: 3100n,
  });
});

test("backrunCompare: falls back to buy when sell missing this block", () => {
  const prev = rec(900n, 3000n, 880n, 3100n);
  const cur = px(910n, 0n);
  assert.deepEqual(backrunCompare(prev, cur), {
    pxPrev: 900n,
    pxNow: 910n,
    fairPrev: 3000n,
  });
});

test("backrunCompare: null when the matching direction has no prior sample", () => {
  const prev = rec(0n, 0n, 0n, 0n);
  assert.equal(backrunCompare(prev, px(910n, 890n)), null);
});

test("backrunCompare: null when the matching direction has no current quote", () => {
  const prev = rec(900n, 3000n, 880n, 3100n);
  assert.equal(backrunCompare(prev, px(0n, 0n)), null);
});

test("backrunCompare: a direction with px but unstamped fair never compares", () => {
  // Degenerate record — px without its paired fair is unusable.
  const prev = rec(0n, 0n, 880n, 0n);
  assert.equal(backrunCompare(prev, px(0n, 890n)), null);
});

// ---- backrunArmed ----------------------------------------------------------

test("backrunArmed: exact trigger boundary arms when fair is flat", () => {
  // disloc = 40 bps == trigger; fairMove = 0 <= 20.
  const r = backrunArmed(10000n, 10040n, 3000n, 3000n, 40n);
  assert.equal(r.armed, true);
  assert.equal(r.dislocBps, 40n);
  assert.equal(r.fairMoveBps, 0n);
});

test("backrunArmed: one bps under the trigger does not arm", () => {
  const r = backrunArmed(10000n, 10039n, 3000n, 3000n, 40n);
  assert.equal(r.armed, false);
  assert.equal(r.dislocBps, 39n);
});

test("backrunArmed: downward dislocation arms (absolute move)", () => {
  const r = backrunArmed(10000n, 9900n, 3000n, 3000n, 40n);
  assert.equal(r.armed, true);
  assert.equal(r.dislocBps, 100n);
});

test("backrunArmed: fair at exactly half the dislocation still arms", () => {
  // disloc 100 bps, fairMove 50 bps -> 50*2 == 100 <= 100.
  const r = backrunArmed(10000n, 10100n, 3000n, 3015n, 40n);
  assert.equal(r.dislocBps, 100n);
  assert.equal(r.fairMoveBps, 50n);
  assert.equal(r.armed, true);
});

test("backrunArmed: fair above half the dislocation rejects (oracle drift)", () => {
  // disloc 100 bps, fairMove 60 bps -> 120 > 100: venue and fair moved
  // together, so this is the feed repricing, not informed flow.
  const r = backrunArmed(10000n, 10100n, 3000n, 3018n, 40n);
  assert.equal(r.dislocBps, 100n);
  assert.equal(r.fairMoveBps, 60n);
  assert.equal(r.armed, false);
});

test("backrunArmed: venue up WITH fair up rejects; venue up fair flat arms", () => {
  const drift = backrunArmed(10000n, 10500n, 3000n, 3300n, 40n);
  assert.equal(drift.armed, false); // both moved ~10%/500bps together
  const flow = backrunArmed(10000n, 10500n, 3000n, 3000n, 40n);
  assert.equal(flow.armed, true);
});

test("backrunArmed: degenerate inputs never arm", () => {
  assert.equal(backrunArmed(0n, 10000n, 3000n, 3000n, 40n).armed, false);
  assert.equal(backrunArmed(10000n, 0n, 3000n, 3000n, 40n).armed, false);
  assert.equal(backrunArmed(10000n, 10040n, 0n, 3000n, 40n).armed, false);
});

test("backrunArmed: trigger 0 arms on the smallest move", () => {
  const r = backrunArmed(10000n, 10001n, 3000n, 3000n, 0n);
  assert.equal(r.armed, true); // 1-wei move = 1 bps, fair flat
  assert.equal(r.dislocBps, 1n);
});

// ---- backrunDirection ------------------------------------------------------

test("backrunDirection: venue under fair -> buy toward fair", () => {
  assert.equal(backrunDirection(2900n, 3000n), "buy");
});

test("backrunDirection: venue above fair -> sell into it", () => {
  assert.equal(backrunDirection(3100n, 3000n), "sell");
});

test("backrunDirection: venue exactly at fair degenerates to sell", () => {
  assert.equal(backrunDirection(3000n, 3000n), "sell");
});

// ---- backrunEstEdgeBps -----------------------------------------------------

test("backrunEstEdgeBps: gap below fair reads positive bps", () => {
  assert.equal(backrunEstEdgeBps(2955n, 3000n), 150n);
});

test("backrunEstEdgeBps: at or above fair reads zero", () => {
  assert.equal(backrunEstEdgeBps(3000n, 3000n), 0n);
  assert.equal(backrunEstEdgeBps(3100n, 3000n), 0n);
});

// ---- backrunNext -----------------------------------------------------------

test("backrunNext: both directions measured re-stamp px and fair together", () => {
  const prev = rec(900n, 2900n, 880n, 2900n);
  const next = backrunNext(prev, px(910n, 890n), 3100n);
  assert.deepEqual(next, {
    buy: { px: 910n, fair: 3100n },
    sell: { px: 890n, fair: 3100n },
  });
});

test("backrunNext: a missing direction keeps its px AND its old fair", () => {
  const prev = rec(900n, 2900n, 880n, 2900n);
  // buy quote gated out this block; sell still measured.
  const next = backrunNext(prev, px(0n, 890n), 3100n);
  assert.deepEqual(next.buy, { px: 900n, fair: 2900n });
  assert.deepEqual(next.sell, { px: 890n, fair: 3100n });
});

test("backrunNext: fully unmeasured block preserves the whole record", () => {
  const prev = rec(900n, 2900n, 880n, 2900n);
  assert.deepEqual(backrunNext(prev, px(0n, 0n), 3100n), prev);
});

test("backrunNext: first-ever sample stamps current fair, gaps stay empty", () => {
  const next = backrunNext(undefined, px(0n, 890n), 3100n);
  assert.deepEqual(next, {
    buy: { px: 0n, fair: 3100n },
    sell: { px: 890n, fair: 3100n },
  });
});

test("backrunNext: a re-appearing quote compares over the true interval", () => {
  // Regression for the desync flag: buy px retained from 3 blocks ago must
  // compare against the fair stamped THEN, not the current fair.
  const prev = rec(10000n, 3000n, 0n, 0n); // buy px @ fair 3000, sell absent
  // Sell re-appears only via buy path? buy keeps series: cur.buy present.
  const cur = px(10050n, 0n);
  const cmp = backrunCompare(prev, cur);
  assert.notEqual(cmp, null);
  assert.equal(cmp?.fairPrev, 3000n); // stamped fair, not a newer one
  // Venue moved 50 bps while ITS fair stayed 3000 -> arms at trigger 40.
  const r = backrunArmed(
    cmp!.pxPrev,
    cmp!.pxNow,
    cmp!.fairPrev,
    3000n,
    40n,
  );
  assert.equal(r.armed, true);
});
