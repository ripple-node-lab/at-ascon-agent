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

// ---- anchorPx edge cases ---------------------------------------------------

test('anchorPx "start" returns the oldest in-window tick (signed drift, not the low)', () => {
  // 3000 -> 2700 -> 2720: down over the window, but +74bps off the low — a
  // "min" anchor arms on the bounce, "start" keeps the gate shut.
  const hist = [
    { ts: 0n, px: px(3000) },
    { ts: 100n, px: px(2700) },
    { ts: 200n, px: px(2720) },
  ];
  assert.equal(anchorPx(hist, 200n, 300, "start"), px(3000));
  assert.equal(anchorPx(hist, 200n, 300), px(2700)); // min mode unchanged
  assert.equal(anchorPx([], 200n, 300, "start"), 0n);
});

test('anchorPx "start" uses the newest tick at-or-before the window edge', () => {
  // Stale leading tick (2700 @ -10h) must not be returned as the start: the
  // window is only 6h, so the anchor is the 2800 tick nearest the edge and
  // the drift signs down (2800 -> 2750), not up (2700 -> 2750).
  const hist = [
    { ts: -36000n, px: px(2700) },
    { ts: -21600n, px: px(2800) },
    { ts: -100n, px: px(2740) },
    { ts: 0n, px: px(2750) },
  ];
  assert.equal(anchorPx(hist, 0n, 21600, "start"), px(2800));
  // No tick at-or-before the edge -> oldest in-window tick.
  assert.equal(
    anchorPx(hist.slice(2), 0n, 21600, "start"),
    px(2740),
  );
});

test("anchorPx: single tick is its own anchor; empty hist returns 0", () => {
  assert.equal(anchorPx([{ ts: 10n, px: px(2500) }], 10n, 300), px(2500));
  assert.equal(anchorPx([], 10n, 300), 0n);
});

test("anchorPx: tick exactly at the window boundary still counts", () => {
  // nowTs - h.ts == anchorSecs is inside (window is inclusive); one unit
  // older is out.
  const hist = [
    { ts: 0n, px: px(2900) },
    { ts: 100n, px: px(3000) },
  ];
  assert.equal(anchorPx(hist, 300n, 300), px(2900)); // diff==window is in
  assert.equal(anchorPx(hist, 301n, 300), px(3000)); // diff>window aged out
});

test("anchorPx: all ticks out of window falls back to the last tick", () => {
  const hist = [
    { ts: 0n, px: px(2000) },
    { ts: 100n, px: px(2100) },
  ];
  // Window covers none of them; lo initialises to the last px.
  assert.equal(anchorPx(hist, 10_000n, 300), px(2100));
});

test("anchorPx: rising-then-falling series tracks the true window low", () => {
  const hist = [
    { ts: 100n, px: px(3100) },
    { ts: 200n, px: px(3200) },
    { ts: 300n, px: px(3150) },
    { ts: 400n, px: px(3110) },
  ];
  assert.equal(anchorPx(hist, 450n, 300), px(3110)); // t=100 ages out, low is 3110
});

// ---- gapMoveBps ------------------------------------------------------------

test("gapMoveBps: sub-bps moves round toward zero, exact 1bp registers", () => {
  // (px-anchor)/anchor in bps — a 0.5bp move truncates to 0.
  const anchor = px(3000);
  assert.equal(gapMoveBps(anchor + anchor / 20_000n, anchor), 0n); // +0.5bp
  assert.equal(gapMoveBps(anchor + anchor / 10_000n, anchor), 1n); // +1bp
  assert.equal(gapMoveBps(anchor - anchor / 10_000n, anchor), -1n);
});

test("gapMoveBps: large gaps and zero anchor are both safe", () => {
  assert.equal(gapMoveBps(px(9000), px(3000)), 20_000n); // +200%
  assert.equal(gapMoveBps(px(1), px(3000)) < 0n, true); // collapse is negative
  assert.equal(gapMoveBps(0n, px(3000)), -10_000n); // px->0 is -100%
});

// ---- nextArmed -------------------------------------------------------------

test("nextArmed: exactly at the threshold arms; long streaks keep counting", () => {
  assert.equal(nextArmed(0, 150n, 150n), 1); // >=, not >
  let a = 0;
  for (let i = 0; i < 10; i++) a = nextArmed(a, 150n, 150n);
  assert.equal(a, 10); // no cap — the lane resets after entry
});

test("nextArmed: one eval below threshold discards a long streak", () => {
  let a = 0;
  for (let i = 0; i < 3; i++) a = nextArmed(a, 300n, 150n);
  assert.equal(a, 3);
  assert.equal(nextArmed(a, 149n, 150n), 0); // 149 < 150 resets
  assert.equal(nextArmed(a, 150n, 150n), 4); // 150 still counts
});

// ---- stopPx ----------------------------------------------------------------

test("stopPx: exact arithmetic and zero/whole-stop edges", () => {
  assert.equal(stopPx(px(10_000), 75n), px(9_925));
  assert.equal(stopPx(px(100), 10_000n), 0n); // 100% stop -> everything exits
  // sub-cent rounding truncates down (conservative: slightly tighter stop)
  assert.equal(stopPx(px(3.33333333), 100n), 329_999_999n); // 333333333*0.99 floors
});

// ---- exitReason ------------------------------------------------------------

test("exitReason: px exactly at the stop fires (<=, not <)", () => {
  const stop = stopPx(px(3000), 100n);
  assert.equal(exitReason(stop, px(3000), 100n, 200n, 100n, 0n), "trailing-stop");
  assert.equal(exitReason(stop + 1n, px(3000), 100n, 200n, 100n, 0n), null);
});

test("exitReason: holdBlocks=0 disables the timeout entirely", () => {
  assert.equal(exitReason(px(4000), px(3000), 75n, 10_000_000n, 100n, 0n), null);
});

test("exitReason: timeout fires at entryBlock+holdBlocks, not before", () => {
  assert.equal(exitReason(px(4000), px(3000), 75n, 249n, 100n, 150n), null);
  assert.equal(exitReason(px(4000), px(3000), 75n, 250n, 100n, 150n), "timeout");
});

test("exitReason: trailing stop fires on the entry tick when px already below", () => {
  // Peak is >= px by construction in the lane, but a stale peak from before a
  // restart still protects: px below stop exits immediately.
  assert.equal(exitReason(px(2900), px(3200), 75n, 100n, 100n, 0n), "trailing-stop");
});

// ---- entrySpend ------------------------------------------------------------

test("entrySpend: budget=0 and negative balance both yield 0", () => {
  assert.equal(entrySpend(1_000n, 0n, 1_000_000n), 0n);
  assert.equal(entrySpend(-5n, 1500n, 1_000_000n), 0n);
});

test("entrySpend: exact ties pick the cap; full budget spends the wallet", () => {
  // byBudget == maxUnits -> spend is maxUnits (the ties don't matter, both equal)
  assert.equal(entrySpend(1_000n, 10_000n, 1_000n), 1_000n);
  assert.equal(entrySpend(1_000n, 10_000n, 1_000_000n), 1_000n); // 100% budget
  // byBudget truncates fractions of a unit
  assert.equal(entrySpend(7n, 1500n, 1_000_000n), 1n); // 7*0.15 = 1.05 -> 1
});

test("entrySpend: the smaller of the two caps always wins", () => {
  for (const [bal, bps, max, want] of [
    [10_000n, 1_000n, 500n, 500n],   // max binds (budget would give 1000)
    [10_000n, 1_000n, 2_000n, 1_000n], // budget binds
    [10n, 500n, 1_000n, 0n],         // budget truncates to 0 -> skip entry
  ] as const) {
    assert.equal(entrySpend(bal, bps, max), want);
  }
});

// ---- state-machine scenarios -----------------------------------------------

test("down-gap never arms the long side", () => {
  // §3.2 down-gap: -3% step persists — the lane must stay flat.
  const gapBps = 150n;
  let armed = 0;
  for (let i = 0; i < 20; i++) {
    armed = nextArmed(armed, gapMoveBps(px(2910), px(3000)), gapBps);
  }
  assert.equal(armed, 0);
});

test("dip-then-bounce arms once the recovery sustains (documented intent)", () => {
  // Review-flagged behaviour kept deliberately: anchor = window MIN, so a
  // recovery 1.5%+ off the low is a genuine §3.2 up-move. Drop to 2850 then
  // recover to 2900: moveBps vs the min is +175bps and arms.
  const gapBps = 150n;
  const anchor = px(2850); // the dip low
  let armed = 0;
  for (let i = 0; i < 4; i++) {
    armed = nextArmed(armed, gapMoveBps(px(2900), anchor), gapBps);
  }
  assert.equal(armed, 4);
});

test("trailing-stop lifecycle: rise -> new peak -> pullback exits at new stop", () => {
  const stopBps = 75n;
  let peak = px(3000);
  // px runs up to 3300; peak follows.
  for (const p of [3100, 3200, 3300]) {
    const cur = px(p);
    if (cur > peak) peak = cur;
    assert.equal(exitReason(cur, peak, stopBps, 200n, 100n, 0n), null);
  }
  // Pullback to the stop under the new peak (3300 * 0.9925 = 3275.25).
  assert.equal(exitReason(px(3275.25), peak, stopBps, 210n, 100n, 0n), "trailing-stop");
  // Without the peak update the OLD stop (2977.5) would not have fired at
  // e.g. 3280 — the trailing property is what locks in gap gains.
  assert.equal(exitReason(px(3280), px(3000), stopBps, 210n, 100n, 0n), null);
});

test("whipsaw: alternating above/below threshold never reaches confirm", () => {
  const gapBps = 150n;
  let armed = 0;
  for (let i = 0; i < 8; i++) {
    const move = i % 2 === 0 ? 200n : 100n; // above, below, above, below
    armed = nextArmed(armed, move, gapBps);
  }
  assert.equal(armed, 0); // whipsaw stays flat — only sustained moves enter
});
