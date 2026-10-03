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

test("reboundBps: low-to-current in bps, floored at 0", () => {
  // Off a 2,900 low, +75bps is 2,921.75.
  assert.equal(reboundBps(F(2900n), F(2921n) + USD8 * 3n / 4n), 75n);
  assert.equal(reboundBps(F(2900n), F(2900n)), 0n);
  assert.equal(reboundBps(0n, F(2900n)), 0n);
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
