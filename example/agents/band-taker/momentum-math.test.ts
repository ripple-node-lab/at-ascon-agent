// Unit tests for momentum-math.ts — the pure decisions behind the
// gap-following momentum sleeve. Run:
//   node --import tsx --test example/agents/band-taker/momentum-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  anchorPx,
  entrySpend,
  exitReason,
  gapMoveBps,
  nextArmed,
  stopPx,
} from "./momentum-math.js";

const px = (usd: number) => BigInt(Math.round(usd * 1e8));

test("anchorPx is the window low, ignoring ticks outside the lookback", () => {
  // older than the window: a 3000 tick at t=0; inside: 3100/3050/3080.
  const hist = [
    { ts: 0n, px: px(3000) },
    { ts: 100n, px: px(3100) },
    { ts: 200n, px: px(3050) },
    { ts: 290n, px: px(3080) },
  ];
  assert.equal(anchorPx(hist, 300n, 250), px(3050)); // t=100 tick aged out
  assert.equal(anchorPx(hist, 300n, 300), px(3000)); // whole window counts
  assert.equal(anchorPx(hist, 300n, 10), px(3080)); // only the last tick
});

test("gapMoveBps is signed bps vs anchor", () => {
  assert.equal(gapMoveBps(px(3150), px(3000)), 500n); // +5%
  assert.equal(gapMoveBps(px(2850), px(3000)), -500n); // -5%
  assert.equal(gapMoveBps(px(3000), 0n), 0n); // empty anchor is safe
  assert.equal(gapMoveBps(px(3000), px(3000)), 0n);
});

test("nextArmed counts consecutive evals above the gap, resets on collapse", () => {
  assert.equal(nextArmed(0, 200n, 150n), 1);
  assert.equal(nextArmed(3, 200n, 150n), 4);
  assert.equal(nextArmed(2, 149n, 150n), 0); // below threshold resets
  assert.equal(nextArmed(2, -50n, 150n), 0); // adverse move resets
});

test("stopPx trails the peak by stopBps", () => {
  assert.equal(stopPx(px(3200), 75n), px(3176)); // 0.75% below peak
  assert.equal(stopPx(px(2000), 0n), px(2000));
});

test("exitReason: trailing stop fires below peak, timeout forces exit", () => {
  // holding since block 100, peak 3200, stop 75bps -> stop at 3176
  assert.equal(exitReason(px(3176), px(3200), 75n, 200n, 100n, 0n), "trailing-stop");
  assert.equal(exitReason(px(3177), px(3200), 75n, 200n, 100n, 0n), null);
  assert.equal(exitReason(px(3300), px(3200), 75n, 200n, 100n, 150n), null);
  assert.equal(exitReason(px(3300), px(3200), 75n, 250n, 100n, 150n), "timeout");
  // timeout takes precedence even below the stop
  assert.equal(exitReason(px(3000), px(3200), 75n, 250n, 100n, 150n), "timeout");
});

test("entrySpend caps at notional and budget share, zero on empty wallet", () => {
  const u = (n: number) => BigInt(n); // raw units
  assert.equal(entrySpend(u(1_000_000_000), 1500n, u(5_000_000_000)), u(150_000_000)); // 15% budget binds
  assert.equal(entrySpend(u(1_000_000_000), 9000n, u(5_000_000)), u(5_000_000)); // maxUsdc binds
  assert.equal(entrySpend(0n, 1500n, u(5_000_000)), 0n);
});

test("gap scenario: permanent step arms after confirm evals, spike does not", () => {
  // §3.2 gap: +2.5% step that persists.
  const hist = [{ ts: 0n, px: px(3000) }];
  const gap = px(3075);
  const gapBps = 150n;
  assert.ok(gapMoveBps(gap, px(3000)) >= gapBps);
  let armed = 0;
  for (let i = 0; i < 4; i++) armed = nextArmed(armed, gapMoveBps(gap, px(3000)), gapBps);
  assert.equal(armed, 4); // confirmed -> entry path
  // spike: same high for one tick, then collapse -> never confirms.
  armed = nextArmed(0, gapMoveBps(gap, px(3000)), gapBps);
  armed = nextArmed(armed, gapMoveBps(px(2990), px(3000)), gapBps);
  assert.equal(armed, 0);
  void hist;
});
