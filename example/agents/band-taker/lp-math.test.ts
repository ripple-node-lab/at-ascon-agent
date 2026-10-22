// lp-math.test.ts — node:test coverage for the LP lane's pure math: tick<->price
// conversion, range centering, the rebalance trigger, sizing, the mint gates,
// and the drawdown breaker. Run: npx tsx --test example/agents/band-taker/lp-math.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  alignTickDown,
  lpBreakerAddGain,
  lpBreakerAddLoss,
  lpBreakerAllows,
  lpBreakerInit,
  lpBreakerParse,
  lpDivergenceBps,
  lpMintGate,
  lpRange,
  lpRebalanceDue,
  lpSize,
  tickForUsdcPerWeth,
  tickToUsdcPerWeth,
} from "./lp-math.js";

const SPACING = 60;

// ---- tick <-> price ----------------------------------------------------------

test("tick<->price round-trips near the expected pool region", () => {
  // WETH ~$3,000: tick should be negative (USDC is token0).
  const tick = tickForUsdcPerWeth(3000);
  assert.equal(tickToUsdcPerWeth(tick) > 2900 && tickToUsdcPerWeth(tick) < 3100, true);
  // Inverse of tickToUsdcPerWeth for a range of prices.
  for (const p of [500, 1500, 3000, 8000]) {
    const t = tickForUsdcPerWeth(p);
    const back = tickToUsdcPerWeth(t);
    assert.ok(Math.abs(back / p - 1) < 0.001, `p=${p} back=${back}`);
  }
});

test("alignTickDown floors to spacing, including negatives", () => {
  assert.equal(alignTickDown(61, SPACING), 60);
  assert.equal(alignTickDown(-61, SPACING), -120);
  assert.equal(alignTickDown(0, SPACING), 0);
});

// ---- lpRange -------------------------------------------------------------------

test("lpRange centers on the aligned pool tick when no fair given", () => {
  const r = lpRange({
    poolTick: -201234,
    tickSpacing: SPACING,
    halfWidthSpacing: 60,
  });
  const center = alignTickDown(-201234, SPACING);
  assert.equal(r.tickLower, center - 60 * SPACING);
  assert.equal(r.tickUpper, center + 60 * SPACING);
  assert.equal(Number.isInteger(r.tickLower / SPACING), true);
  assert.equal(Number.isInteger(r.tickUpper / SPACING), true);
});

test("lpRange shifts toward fair, bounded by maxShiftFrac of the half-width", () => {
  const pool = tickForUsdcPerWeth(3000);
  const fairHigh = tickForUsdcPerWeth(3600); // fair 20% above pool
  const opts = {
    poolTick: pool,
    tickSpacing: SPACING,
    halfWidthSpacing: 60,
    fairUsdcPerWeth: 3600,
    poolUsdcPerWeth: 3000,
    maxShiftFrac: 0.5,
  };
  const r = lpRange(opts);
  const center = (r.tickLower + r.tickUpper) / 2;
  const maxShift = 0.5 * 60 * SPACING;
  const rawShift = fairHigh - pool;
  // Tick moves DOWN as the price rises (USDC is token0): the raw gap exceeds
  // the cap in magnitude, so the shift clamps at -cap.
  assert.ok(Math.abs(rawShift) > maxShift);
  assert.ok(center - pool < 0 && center - pool >= -maxShift - SPACING);
});

test("lpRange small fair gap shifts less than the cap", () => {
  const pool = tickForUsdcPerWeth(3000);
  const r = lpRange({
    poolTick: pool,
    tickSpacing: SPACING,
    halfWidthSpacing: 60,
    fairUsdcPerWeth: 3006, // 20bps gap
    poolUsdcPerWeth: 3000,
  });
  const center = (r.tickLower + r.tickUpper) / 2;
  assert.ok(Math.abs(center - alignTickDown(tickForUsdcPerWeth(3006), SPACING)) <= SPACING);
});

test("lpRange fullRange spans the aligned protocol bounds", () => {
  const r = lpRange({
    poolTick: -201234,
    tickSpacing: SPACING,
    halfWidthSpacing: 60,
    fullRange: true,
  });
  // Widest VALID aligned range: bounds inside ±887272.
  assert.equal(r.tickLower, Math.ceil(-887272 / SPACING) * SPACING);
  assert.equal(r.tickUpper, -r.tickLower);
  assert.ok(r.tickLower >= -887272 && r.tickUpper <= 887272);
  assert.ok(r.tickLower < -880000 && r.tickUpper > 880000);
  assert.equal(Number.isInteger(r.tickLower / SPACING), true);
  assert.equal(Number.isInteger(r.tickUpper / SPACING), true);
});

// ---- lpRebalanceDue ---------------------------------------------------------------

test("lpRebalanceDue fires out-of-range at the buffered edge", () => {
  const pos = { tickLower: -204000, tickUpper: -196800 };
  const inRange = lpRebalanceDue({
    poolTick: -200400, tickLower: pos.tickLower, tickUpper: pos.tickUpper,
    edgeBufferSpacing: 8, tickSpacing: SPACING, heldBlocks: 5n, maxHoldBlocks: 0n,
  });
  assert.equal(inRange.due, false);
  const near = lpRebalanceDue({
    poolTick: pos.tickLower + 8 * SPACING, tickLower: pos.tickLower, tickUpper: pos.tickUpper,
    edgeBufferSpacing: 8, tickSpacing: SPACING, heldBlocks: 5n, maxHoldBlocks: 0n,
  });
  assert.deepEqual({ due: near.due, reason: near.reason }, { due: true, reason: "out-of-range" });
});

test("lpRebalanceDue aged fires only when maxHoldBlocks > 0", () => {
  const base = {
    poolTick: -200400, tickLower: -204000, tickUpper: -196800,
    edgeBufferSpacing: 8, tickSpacing: SPACING, heldBlocks: 150n,
  };
  assert.equal(lpRebalanceDue({ ...base, maxHoldBlocks: 0n }).due, false);
  assert.equal(lpRebalanceDue({ ...base, maxHoldBlocks: 300n }).due, false);
  assert.deepEqual(lpRebalanceDue({ ...base, maxHoldBlocks: 150n }),
    { due: true, reason: "aged" });
});

// ---- lpSize -------------------------------------------------------------------------

test("lpSize applies the budget fraction and the per-side caps", () => {
  const s = lpSize({
    wethWei: 10n ** 18n, usdcUnits: 30_000_000n,
    budgetBps: 3_500n, maxWethWei: 0n, maxUsdcUnits: 0n,
  });
  assert.equal(s.wethWei, 35n * 10n ** 16n);           // 0.35 WETH
  assert.equal(s.usdcUnits, 10_500_000n);            // 10.5 USDC of 30
  const capped = lpSize({
    wethWei: 10n ** 18n, usdcUnits: 30_000_000n,
    budgetBps: 3_500n, maxWethWei: 10n ** 17n, maxUsdcUnits: 500_000n,
  });
  assert.equal(capped.wethWei, 10n ** 17n);
  assert.equal(capped.usdcUnits, 500_000n);
});

// ---- gates -----------------------------------------------------------------------------

test("lpDivergenceBps measures |pool-fair| gap", () => {
  assert.equal(lpDivergenceBps(3030, 3000), 100n); // 1%
  assert.equal(lpDivergenceBps(3000, 3000), 0n);
  assert.equal(lpDivergenceBps(0, 3000), 0n); // degenerate read -> not divergent
});

test("lpMintGate blocks on stale feed and on divergence over the cap", () => {
  assert.deepEqual(lpMintGate({ feedStale: true, divBps: 0n, maxDivBps: 500n }),
    { blocked: true, reason: "feed-stale" });
  assert.deepEqual(lpMintGate({ feedStale: false, divBps: 500n, maxDivBps: 500n }),
    { blocked: true, reason: "divergence" });
  assert.deepEqual(lpMintGate({ feedStale: false, divBps: 499n, maxDivBps: 500n }),
    { blocked: false });
  // maxDivBps 0 disables the divergence leg.
  assert.deepEqual(lpMintGate({ feedStale: false, divBps: 9999n, maxDivBps: 0n }),
    { blocked: false });
});

// ---- breaker ---------------------------------------------------------------------------

test("lpBreaker: loss opens the halt, resume clears it, gains cool it", () => {
  let st = lpBreakerInit();
  assert.deepEqual(lpBreakerAllows(st, 100n, 0n), { allow: true, halted: false });
  st = lpBreakerAddLoss(st, 300n * 10n ** 8n, 100n, 250n * 10n ** 8n, 150n);
  assert.deepEqual(lpBreakerAllows(st, 101n, 0n), { allow: false, halted: true });
  // Past the horizon with the ledger still hot -> still halted until cooled.
  assert.deepEqual(lpBreakerAllows(st, 250n, 0n), { allow: false, halted: true });
  // A booked gain brings the shortfall to resume -> re-arms.
  st = lpBreakerAddGain(st, 300n * 10n ** 8n, 260n);
  assert.deepEqual(lpBreakerAllows(st, 260n, 0n), { allow: true, halted: false });
});

test("lpBreakerParse tolerates corrupt state", () => {
  assert.deepEqual(lpBreakerParse("not json"), lpBreakerInit());
  assert.equal(lpBreakerParse('{"shortfallUsd8":"42","haltedUntil":"7"}').shortfallUsd8, "42");
});
