// Unit tests for sleeve-guard.ts — the trigger math, cooldown state machine and
// unwind sizing behind the sleeve-guard overlay in executor-runner.ts.
// Run: node --import tsx --test example/agents/band-taker/sleeve-guard.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  discountBps,
  drawdownBps,
  GUARD_IDLE,
  guardCooldownNext,
  guardTriggered,
  observeFair,
  reboundBps,
  unwindChunkBase,
  unwindMinDy,
} from "./sleeve-guard.js";

// Feed-shaped numbers: USD8 answers (8dp), e.g. WETH $3,000 -> 300_000_000_000.
const USD8 = 10n ** 8n;
const F = (usd: bigint) => usd * USD8;

test("observeFair: window caps at lookback and stats track the members", () => {
  // 5 samples into a lookback-4 window drops the oldest.
  let w: bigint[] = [];
  for (const f of [F(3000n), F(3010n), F(2990n), F(2980n), F(2970n)]) {
    const out = observeFair(w, f, 4);
    w = out.window;
    assert.equal(out.cur, f);
  }
  assert.deepEqual(w, [F(3010n), F(2990n), F(2980n), F(2970n)]);
  // Peak/low come from the trimmed window — the new sample pushes 3,010 out.
  const { peak, low, cur } = observeFair(w, F(2960n), 4);
  assert.equal(peak, F(2990n));
  assert.equal(low, F(2960n));
  assert.equal(cur, F(2960n));
});

test("observeFair: a single sample is its own peak and low", () => {
  const { window, peak, low, cur } = observeFair([], F(3000n), 30);
  assert.equal(window.length, 1);
  assert.equal(peak, low);
  assert.equal(low, cur);
});

test("observeFair: window length exactly at lookback keeps every member", () => {
  let w: bigint[] = [];
  for (const f of [F(3000n), F(3010n), F(2990n)]) {
    w = observeFair(w, f, 3).window;
  }
  assert.deepEqual(w, [F(3000n), F(3010n), F(2990n)]);
  const out = observeFair(w, F(2980n), 3);
  assert.deepEqual(out.window, [F(3010n), F(2990n), F(2980n)]);
});

test("observeFair: does not mutate the caller's window array", () => {
  const w = [F(3000n), F(2990n)];
  const snapshot = [...w];
  observeFair(w, F(2980n), 4);
  assert.deepEqual(w, snapshot);
});

test("observeFair: lookback 1 collapses to just the fresh sample", () => {
  let w: bigint[] = [];
  for (const f of [F(3000n), F(2900n), F(2950n)]) {
    const out = observeFair(w, f, 1);
    w = out.window;
    assert.equal(out.peak, f);
    assert.equal(out.low, f);
  }
  assert.deepEqual(w, [F(2950n)]);
});

test("observeFair: peak and low can sit anywhere in the window", () => {
  // Peak in the middle, low at the front.
  const { peak, low, cur } = observeFair(
    [F(2900n), F(3100n), F(2950n)],
    F(3000n),
    10,
  );
  assert.equal(peak, F(3100n));
  assert.equal(low, F(2900n));
  assert.equal(cur, F(3000n));
});

test("observeFair: FIFO order is preserved for later trimming", () => {
  const { window } = observeFair([F(1n), F(2n), F(3n)], F(4n), 10);
  assert.deepEqual(window, [F(1n), F(2n), F(3n), F(4n)]);
});

test("drawdownBps: peak-to-current in bps, floored at 0", () => {
  // 3,000 -> 2,955 is exactly 150bps.
  assert.equal(drawdownBps(F(3000n), F(2955n)), 150n);
  // 3,000 -> 2,700 is 10%.
  assert.equal(drawdownBps(F(3000n), F(2700n)), 1000n);
  // New highs and flat both read as no drawdown.
  assert.equal(drawdownBps(F(3000n), F(3100n)), 0n);
  assert.equal(drawdownBps(F(3000n), F(3000n)), 0n);
  // Non-positive peak is guarded.
  assert.equal(drawdownBps(0n, F(3000n)), 0n);
  // Rounds toward zero: one wei past the boundary still reads 149.
  assert.equal(drawdownBps(F(3000n), F(2955n) + 1n), 149n);
});

test("drawdownBps: degenerate inputs read as no drawdown", () => {
  // Negative/zero peaks are guarded (a feed answer can't be negative, but the
  // math treats anything <= 0 as absent).
  assert.equal(drawdownBps(-1n, F(3000n)), 0n);
  assert.equal(drawdownBps(0n, F(3000n)), 0n);
  // A fair at zero is a 100% drawdown.
  assert.equal(drawdownBps(F(3000n), 0n), 10_000n);
  // cur above peak -> 0, not negative.
  assert.equal(drawdownBps(F(3000n), F(3000n) + 1n), 0n);
});

test("reboundBps: low-to-current in bps, floored at 0", () => {
  // Off a 2,900 low, +75bps is 2,921.75.
  assert.equal(reboundBps(F(2900n), F(2921n) + USD8 * 3n / 4n), 75n);
  assert.equal(reboundBps(F(2900n), F(2900n)), 0n);
  assert.equal(reboundBps(0n, F(2900n)), 0n);
});

test("reboundBps: cur below the low and degenerate lows read as 0", () => {
  // A fresh low is 0 rebound — the slope check stays armed while falling.
  assert.equal(reboundBps(F(2900n), F(2800n)), 0n);
  assert.equal(reboundBps(-5n, F(2900n)), 0n);
  // +1% off 2,900 = 2,929.
  assert.equal(reboundBps(F(2900n), F(2929n)), 100n);
  // Rounds toward zero just under the boundary.
  assert.equal(reboundBps(F(2900n), F(2921n) + USD8 * 3n / 4n - 1n), 74n);
});

test("guardTriggered: needs the drawdown AND no completed rebound", () => {
  const D = 150n;
  const R = 75n;
  // Sustained fall at the low: peak 3,000, low=cur 2,940 -> 200bps, still down.
  assert.equal(guardTriggered(F(3000n), F(2940n), F(2940n), D, R), true);
  // Just under the drawdown floor.
  assert.equal(guardTriggered(F(3000n), F(2956n), F(2956n), D, R), false);
  // Drawdown confirmed but the V already completed: off a 2,900 low the price
  // sits at 2,925 (+86bps > 75) even though the peak gap is still 250bps.
  assert.equal(guardTriggered(F(3000n), F(2900n), F(2925n), D, R), false);
  // Partial bounce under RESUME_BPS keeps the signal live.
  assert.equal(guardTriggered(F(3000n), F(2900n), F(2920n), D, R), true);
  // Exactly at the resume bound is a completed rebound, not a trigger.
  assert.equal(guardTriggered(F(3000n), F(2900n), F(2921n) + USD8 * 3n / 4n, D, R), false);
  // A brand-new low while in drawdown always triggers (rebound = 0).
  assert.equal(guardTriggered(F(3000n), F(2800n), F(2800n), D, R), true);
});

test("guardTriggered: degenerate inputs and knobs", () => {
  const D = 150n;
  const R = 75n;
  // A missing/dead peak can never satisfy the drawdown floor.
  assert.equal(guardTriggered(0n, 0n, 0n, D, R), false);
  assert.equal(guardTriggered(0n, 0n, F(2900n), D, R), false);
  // drawdown threshold 0 -> the first conjunct is vacuous; only the rebound
  // check gates (a falling market triggers, a V-shaped one still skips).
  assert.equal(guardTriggered(F(3000n), F(2950n), F(2950n), 0n, R), true);
  assert.equal(guardTriggered(F(3000n), F(2900n), F(2950n), 0n, R), false);
  // resume threshold 0 -> rebound < 0 is impossible; the trigger can never
  // fire (a config that disables the guard without touching the gate env).
  assert.equal(guardTriggered(F(3000n), F(2800n), F(2800n), D, 0n), false);
  // Exact conjunct boundaries: drawdown == floor fires, rebound == resume skips.
  assert.equal(guardTriggered(F(3000n), F(2955n), F(2955n), D, R), true);
  assert.equal(
    guardTriggered(F(3000n), F(2900n), F(2921n) + USD8 * 3n / 4n, D, R),
    false,
  );
});

test("guardCooldownNext: trigger arms the cooldown and seeds the signal low", () => {
  // Arm off the window low, not the current price: the episode bottom is the
  // running min, and fair may sit a few bps above it on the trigger block.
  const { cd, resumed } = guardCooldownNext(
    GUARD_IDLE,
    100n,
    F(2940n),
    F(2900n),
    true,
    75n,
    30n,
  );
  assert.equal(resumed, null);
  assert.equal(cd.active, true);
  assert.equal(cd.lastTrigger, 100n);
  assert.equal(cd.signalLow, F(2900n));
});

test("guardCooldownNext: a deeper window low pulls the signal low down", () => {
  const armed = guardCooldownNext(GUARD_IDLE, 100n, F(2900n), F(2900n), true, 75n, 30n).cd;
  // Re-trigger two blocks later off a new window low.
  const { cd } = guardCooldownNext(armed, 102n, F(2850n), F(2850n), true, 75n, 30n);
  assert.equal(cd.signalLow, F(2850n));
  assert.equal(cd.lastTrigger, 102n);
});

test("guardCooldownNext: rebound off the signal low resumes accumulation", () => {
  const armed = guardCooldownNext(GUARD_IDLE, 100n, F(2900n), F(2900n), true, 75n, 30n).cd;
  // Fair climbs +75bps off 2,900 -> resume even without a trigger.
  const { cd, resumed } = guardCooldownNext(
    armed,
    105n,
    F(2921n) + USD8 * 3n / 4n,
    F(2900n),
    false,
    75n,
    30n,
  );
  assert.equal(resumed, "rebound");
  assert.equal(cd.active, false);
  // One dollar under the bound stays cooling.
  const still = guardCooldownNext(armed, 105n, F(2921n), F(2900n), false, 75n, 30n);
  assert.equal(still.resumed, null);
  assert.equal(still.cd.active, true);
});

test("guardCooldownNext: idle-block timeout ends a decayed cooldown", () => {
  const armed = guardCooldownNext(GUARD_IDLE, 100n, F(2900n), F(2900n), true, 75n, 30n).cd;
  // Flat at the low for 30 blocks without a fresh trigger: the signal is stale.
  const { cd, resumed } = guardCooldownNext(
    armed,
    130n,
    F(2900n),
    F(2900n),
    false,
    75n,
    30n,
  );
  assert.equal(resumed, "timeout");
  assert.equal(cd, GUARD_IDLE);
  // One block inside the window keeps cooling.
  const inside = guardCooldownNext(armed, 129n, F(2900n), F(2900n), false, 75n, 30n);
  assert.equal(inside.resumed, null);
  assert.equal(inside.cd.active, true);
});

test("guardCooldownNext: idle state is a pass-through without a trigger", () => {
  const { cd, resumed } = guardCooldownNext(
    GUARD_IDLE,
    100n,
    F(3000n),
    F(2990n),
    false,
    75n,
    30n,
  );
  assert.equal(cd, GUARD_IDLE);
  assert.equal(resumed, null);
});

test("guardCooldownNext: a new low on a quiet block still feeds signalLow", () => {
  const armed = guardCooldownNext(GUARD_IDLE, 100n, F(2900n), F(2900n), true, 75n, 30n).cd;
  // Suppose this block missed the drawdown (peak aged off) but fair printed a
  // fresh low — the episode bottom follows it for the resume check.
  const { cd } = guardCooldownNext(armed, 101n, F(2890n), F(2890n), false, 75n, 30n);
  assert.equal(cd.signalLow, F(2890n));
});

test("guardCooldownNext: recovery off the episode floor beats a re-trigger", () => {
  // Armed at a deep episode low (2,800); the lookback has since rolled past
  // it so the current window is [3000, 2950, 2940, 2919]: still a >=150bps
  // peak drawdown AND a fresh window low (hit = true), yet fair is +4.25%
  // above signalLow — the downtrend is over, so resume must win.
  const armed = guardCooldownNext(GUARD_IDLE, 100n, F(2800n), F(2800n), true, 75n, 30n).cd;
  const { cd, resumed } = guardCooldownNext(
    armed,
    105n,
    F(2919n),
    F(2919n), // windowLow == cur (cur is the window's low) -> hit = true
    true,
    75n,
    30n,
  );
  assert.equal(resumed, "rebound");
  assert.equal(cd, GUARD_IDLE);
});

test("guardCooldownNext: a hit while still below the resume bound stays armed", () => {
  const armed = guardCooldownNext(GUARD_IDLE, 100n, F(2800n), F(2800n), true, 75n, 30n).cd;
  // 2,820 vs signalLow 2,800 = +71bps < 75bps — the climb has not cleared the
  // resume bound, so the fresh trigger keeps the cooldown armed and refreshes
  // lastTrigger.
  const { cd, resumed } = guardCooldownNext(
    armed,
    105n,
    F(2820n),
    F(2820n),
    true,
    75n,
    30n,
  );
  assert.equal(resumed, null);
  assert.equal(cd.active, true);
  assert.equal(cd.lastTrigger, 105n);
});

test("guardCooldownNext: timeout counts from the refreshed trigger, not the arm", () => {
  const armed = guardCooldownNext(GUARD_IDLE, 100n, F(2900n), F(2900n), true, 75n, 30n).cd;
  // A re-trigger at 102 refreshes lastTrigger — block 131 is inside the new
  // 30-block window, block 132 is not.
  const refreshed = guardCooldownNext(armed, 102n, F(2850n), F(2850n), true, 75n, 30n).cd;
  const inside = guardCooldownNext(refreshed, 131n, F(2850n), F(2850n), false, 75n, 30n);
  assert.equal(inside.resumed, null);
  assert.equal(inside.cd.active, true);
  const out = guardCooldownNext(refreshed, 132n, F(2850n), F(2850n), false, 75n, 30n);
  assert.equal(out.resumed, "timeout");
});

test("guardCooldownNext: a stale windowLow cannot lift the episode floor", () => {
  const armed = guardCooldownNext(GUARD_IDLE, 100n, F(2900n), F(2900n), true, 75n, 30n).cd;
  // signalLow only ever moves down: a windowLow above it is ignored, and a
  // fair print below the floor pulls the floor down even on a quiet block.
  const { cd: deeper } = guardCooldownNext(armed, 101n, F(2880n), F(2950n), false, 75n, 30n);
  assert.equal(deeper.signalLow, F(2880n));
  const { cd: same } = guardCooldownNext(deeper, 102n, F(2885n), F(2950n), false, 75n, 30n);
  assert.equal(same.signalLow, F(2880n));
});

test("guardCooldownNext: a fresh trigger after a timeout re-arms clean", () => {
  const armed = guardCooldownNext(GUARD_IDLE, 100n, F(2900n), F(2900n), true, 75n, 30n).cd;
  const timed = guardCooldownNext(armed, 131n, F(2900n), F(2900n), false, 75n, 30n);
  assert.equal(timed.resumed, "timeout");
  // Re-arm on the next trigger with the new block and the new window low.
  const { cd, resumed } = guardCooldownNext(GUARD_IDLE, 140n, F(2850n), F(2840n), true, 75n, 30n);
  assert.equal(resumed, null);
  assert.deepEqual(cd, { active: true, lastTrigger: 140n, signalLow: F(2840n) });
});

test("guardCooldownNext: idleBlocks of 1 times out on the very next quiet block", () => {
  const armed = guardCooldownNext(GUARD_IDLE, 100n, F(2900n), F(2900n), true, 75n, 1n).cd;
  const { resumed } = guardCooldownNext(armed, 101n, F(2900n), F(2900n), false, 75n, 1n);
  assert.equal(resumed, "timeout");
});

test("discountBps: pool quote under fair notional, floored at 0", () => {
  // $4,000 notional, pool pays $3,940 -> 150bps under fair.
  assert.equal(discountBps(4_000n * USD8, 3_940n * USD8), 150n);
  // $3,900 out -> 250bps under.
  assert.equal(discountBps(4_000n * USD8, 3_900n * USD8), 250n);
  // A pool paying at or above fair carries no discount.
  assert.equal(discountBps(4_000n * USD8, 4_000n * USD8), 0n);
  assert.equal(discountBps(4_000n * USD8, 4_100n * USD8), 0n);
  // Degenerate notional is guarded.
  assert.equal(discountBps(0n, USD8), 0n);
  // Rounds toward zero.
  assert.equal(discountBps(4_000n * USD8, 3_940n * USD8 + 1n), 149n);
});

test("discountBps: extreme and dust-sized quotes", () => {
  // Pool pays nothing -> the whole notional is discount (10,000bps).
  assert.equal(discountBps(4_000n * USD8, 0n), 10_000n);
  // One wei of discount rounds down to 0.
  assert.equal(discountBps(4_000n * USD8, 4_000n * USD8 - 1n), 0n);
  // Dust notional still computes: $4 notional, $3.94 paid -> 150bps.
  assert.equal(discountBps(4n * USD8, 394_000_000n), 150n);
  // Negative notional is guarded the same as zero.
  assert.equal(discountBps(-1n, USD8), 0n);
});

test("unwindChunkBase: caps the chunk at MAX_UNWIND worth of base", () => {
  const scale = 10n ** 18n; // WETH
  const fair = F(3000n);
  const capUsd8 = 4_000n * USD8; // $4,000
  // $4,000 at $3,000/ETH = 1.333... WETH.
  const capWei = 4_000n * scale / 3_000n;
  // Sleeve well above the cap -> exactly the cap.
  assert.equal(unwindChunkBase(5n * scale, 0n, capUsd8, fair, scale), capWei);
  // Sleeve under the cap -> all of it.
  const dustWei = scale / 2n;
  assert.equal(unwindChunkBase(dustWei, 0n, capUsd8, fair, scale), dustWei);
});

test("unwindChunkBase: the in-flight reserve is never sold", () => {
  const scale = 10n ** 18n;
  const fair = F(3000n);
  const capUsd8 = 4_000n * USD8;
  // 2 WETH held, 1.2 WETH owned by an in-flight slow-leg unwind -> only 0.8 sold.
  assert.equal(
    unwindChunkBase(2n * scale, 12n * scale / 10n, capUsd8, fair, scale),
    8n * scale / 10n,
  );
  // Reserve covers the whole balance -> nothing.
  assert.equal(unwindChunkBase(2n * scale, 2n * scale, capUsd8, fair, scale), 0n);
  assert.equal(unwindChunkBase(scale, 2n * scale, capUsd8, fair, scale), 0n);
});

test("unwindChunkBase: cap boundary is exact at wei precision", () => {
  const scale = 10n ** 18n;
  const capUsd8 = 4_000n * USD8;
  // $4,000 at $3,000/ETH = 1.333... WETH -> floor at wei precision.
  const fair = F(3000n);
  const capWei = (capUsd8 * scale) / fair;
  // Sleeve exactly at the cap returns the cap.
  assert.equal(unwindChunkBase(capWei, 0n, capUsd8, fair, scale), capWei);
  // One wei of sleeve above the cap still returns the cap.
  assert.equal(unwindChunkBase(capWei + 1n, 0n, capUsd8, fair, scale), capWei);
  // One wei below the cap returns the sleeve.
  assert.equal(unwindChunkBase(capWei - 1n, 0n, capUsd8, fair, scale), capWei - 1n);
});

test("unwindChunkBase: cap division floors, never rounds up", () => {
  const scale = 10n ** 18n;
  // $1,000 cap at $3,000/ETH = exactly 1/3 WETH -> floor is the repeating
  // decimal truncated, never rounded to ...334.
  assert.equal(
    unwindChunkBase(10n * scale, 0n, 1_000n * USD8, F(3000n), scale),
    333_333_333_333_333_333n,
  );
});

test("unwindChunkBase: reserve applies before the cap", () => {
  const scale = 10n ** 18n;
  const capUsd8 = 4_000n * USD8; // $4k at $3k = 1.333... WETH
  const fair = F(3000n);
  // 5 WETH held, 4 in-flight -> only the 1 WETH remainder is sellable, under
  // the cap, so the whole remainder goes.
  assert.equal(
    unwindChunkBase(5n * scale, 4n * scale, capUsd8, fair, scale),
    scale,
  );
  // Reserve larger than the balance clamps to zero, never negative.
  assert.equal(unwindChunkBase(scale, 3n * scale, capUsd8, fair, scale), 0n);
});

test("unwindChunkBase: dead and negative fair give 0", () => {
  const scale = 10n ** 18n;
  assert.equal(unwindChunkBase(scale, 0n, 4_000n * USD8, 0n, scale), 0n);
  assert.equal(unwindChunkBase(scale, 0n, 4_000n * USD8, -1n, scale), 0n);
});

test("unwindChunkBase: empty sleeve, zero cap and dead fair all give 0", () => {
  const scale = 10n ** 18n;
  const fair = F(3000n);
  assert.equal(unwindChunkBase(0n, 0n, 4_000n * USD8, fair, scale), 0n);
  assert.equal(unwindChunkBase(scale, 0n, 0n, fair, scale), 0n);
  assert.equal(unwindChunkBase(scale, 0n, 4_000n * USD8, 0n, scale), 0n);
  // WBTC scale (8dp): 0.04 WBTC at $60k = $2,400 < $4,000 cap -> all of it.
  const wbtcScale = 10n ** 8n;
  assert.equal(
    unwindChunkBase(4_000_000n, 0n, 4_000n * USD8, F(60_000n), wbtcScale),
    4_000_000n,
  );
});

test("unwindMinDy: the discount bound holds on the fill, not just the quote", () => {
  // $4,000 chunk at fair; pool quotes 3,940 USDC (150bps under — right at the
  // discount bound). A quote-floored minDy (3,940 * 0.99 = 3,900.6) would let
  // the fill land ~2.5% under fair; the fair floor pins it at 3,940 instead.
  const notional = 4_000n * USD8;
  const quoteUsdc6 = 3_940_000_000n; // $3,940
  assert.equal(unwindMinDy(quoteUsdc6, 100n, notional, 150n), 3_940_000_000n);
  // A quote comfortably above the bound keeps the plain slippage floor:
  // 4,000 * 0.99 = 3,960 > 3,940 fair floor.
  assert.equal(unwindMinDy(4_000_000_000n, 100n, notional, 150n), 3_960_000_000n);
  // quote just above the fair floor -> minDy is the fair floor exactly.
  // fair floor = 4,000*0.985 = $3,940; quote 3,942 -> slip floor 3,902.58 < 3,940.
  assert.equal(unwindMinDy(3_942_000_000n, 100n, notional, 150n), 3_940_000_000n);
  // A degenerate maxDiscount (>= 10000) leaves only the slippage floor.
  assert.equal(unwindMinDy(quoteUsdc6, 100n, notional, 10_000n), 3_900_600_000n);
  // Zero notional collapses the fair floor to 0.
  assert.equal(unwindMinDy(quoteUsdc6, 100n, 0n, 150n), 3_900_600_000n);
});

test("unwindChunkBase: WBTC cap math at 8-decimal scale", () => {
  const wbtcScale = 10n ** 8n;
  // $4,000 cap at $60,000/BTC = 0.0666... WBTC = 6,666,666 sats floored.
  const capSats = (4_000n * USD8 * wbtcScale) / F(60_000n);
  assert.equal(capSats, 6_666_666n);
  // 0.1 WBTC sleeve -> capped to the 6,666,666-sat chunk.
  assert.equal(
    unwindChunkBase(10_000_000n, 0n, 4_000n * USD8, F(60_000n), wbtcScale),
    6_666_666n,
  );
  // 0.05 WBTC sleeve (under cap) -> all of it.
  assert.equal(
    unwindChunkBase(5_000_000n, 0n, 4_000n * USD8, F(60_000n), wbtcScale),
    5_000_000n,
  );
});
