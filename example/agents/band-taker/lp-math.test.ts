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
  lpCollectFloorUsd8,
  lpDivergenceBps,
  lpMintGate,
  lpRange,
  lpRebalanceDue,
  lpSize,
  lpStartResizeGate,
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
  // Exact multiples stay put.
  assert.equal(alignTickDown(120, SPACING), 120);
  assert.equal(alignTickDown(-120, SPACING), -120);
  // Just inside a multiple on each side.
  assert.equal(alignTickDown(119, SPACING), 60);
  assert.equal(alignTickDown(-119, SPACING), -120);
  assert.equal(alignTickDown(-1, SPACING), -60);
  // Other spacings (fee=500 pools use 10, fee=100 pools use 1).
  assert.equal(alignTickDown(-201234, 10), -201240);
  assert.equal(alignTickDown(-201234, 1), -201234);
});

test("tickToUsdcPerWeth direction: higher tick = LOWER price (USDC is token0)", () => {
  // Regression guard on the direction the range-shift logic depends on.
  assert.ok(tickToUsdcPerWeth(-200000) > tickToUsdcPerWeth(-199000));
  // +1 tick ≈ +1bp in the INVERSE price, so ~1bp lower.
  const t = tickForUsdcPerWeth(3000);
  assert.ok(Math.abs(tickToUsdcPerWeth(t + 1) / 3000 - 1 / 1.0001) < 1e-9);
});

test("tickForUsdcPerWeth degenerate inputs return 0, not NaN", () => {
  assert.equal(tickForUsdcPerWeth(0), 0);
  assert.equal(tickForUsdcPerWeth(-1), 0);
  assert.equal(tickForUsdcPerWeth(Number.NaN), 0);
  assert.equal(tickForUsdcPerWeth(Number.POSITIVE_INFINITY), 0);
});

test("tick<->price extreme prices stay finite and monotone", () => {
  // Deep-crash and moon prices: conversion must not produce NaN/Infinity
  // (a fair feed printing 0 or huge is a real devnet possibility).
  for (const p of [0.01, 1, 100_000, 1_000_000]) {
    const t = tickForUsdcPerWeth(p);
    assert.ok(Number.isFinite(t));
    const back = tickToUsdcPerWeth(t);
    assert.ok(Number.isFinite(back) && back > 0);
    assert.ok(Math.abs(back / p - 1) < 0.001);
  }
  // Monotone decreasing in tick.
  assert.ok(tickForUsdcPerWeth(100) > tickForUsdcPerWeth(100_000));
});

test("tickToUsdcPerWeth at protocol tick bounds does not blow up", () => {
  // ±887272 is far outside Number's exact range but pow() still returns
  // finite floats here; guard against a regression to Infinity/0.
  assert.ok(Number.isFinite(tickToUsdcPerWeth(-887272)));
  assert.ok(tickToUsdcPerWeth(887272) >= 0);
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

test("lpRange shifts DOWN in price (up in tick) when fair < pool", () => {
  // Fair below pool: range should move toward HIGHER ticks (lower price).
  const pool = tickForUsdcPerWeth(3000);
  const r = lpRange({
    poolTick: pool,
    tickSpacing: SPACING,
    halfWidthSpacing: 60,
    fairUsdcPerWeth: 2700, // fair 10% below pool
    poolUsdcPerWeth: 3000,
  });
  const center = (r.tickLower + r.tickUpper) / 2;
  assert.ok(center > pool, `center ${center} should exceed pool tick ${pool}`);
  const cap = 0.5 * 60 * SPACING;
  assert.ok(center - pool <= cap + SPACING);
});

test("lpRange shift is symmetric around the cap for up and down moves", () => {
  const pool = tickForUsdcPerWeth(3000);
  const up = lpRange({
    poolTick: pool, tickSpacing: SPACING, halfWidthSpacing: 60,
    fairUsdcPerWeth: 4000, poolUsdcPerWeth: 3000,
  });
  const down = lpRange({
    poolTick: pool, tickSpacing: SPACING, halfWidthSpacing: 60,
    fairUsdcPerWeth: 2250, poolUsdcPerWeth: 3000, // 4000/3000 = 3000/2250 in log space
  });
  const upShift = (up.tickLower + up.tickUpper) / 2 - pool;
  const downShift = (down.tickLower + down.tickUpper) / 2 - pool;
  // Both saturate the cap (ratio > cap's reach) — equal magnitude, opposite sign.
  const cap = 0.5 * 60 * SPACING;
  assert.ok(upShift <= 0 && upShift >= -cap - SPACING);
  assert.ok(downShift >= 0 && downShift <= cap + SPACING);
});

test("lpRange zero/invalid fair and pool fall back to poolTick center", () => {
  const base = {
    poolTick: -201234, tickSpacing: SPACING, halfWidthSpacing: 60,
  };
  for (const [fair, poolPx] of [[0, 3000], [-1, 3000], [3000, 0], [NaN, 3000]]) {
    const r = lpRange({
      ...base,
      fairUsdcPerWeth: fair as number,
      poolUsdcPerWeth: poolPx as number,
    });
    const center = alignTickDown(-201234, SPACING);
    assert.equal(r.tickLower, center - 3600);
    assert.equal(r.tickUpper, center + 3600);
  }
});

test("lpRange maxShiftFrac=0 never shifts off the pool tick", () => {
  const r = lpRange({
    poolTick: tickForUsdcPerWeth(3000),
    tickSpacing: SPACING, halfWidthSpacing: 60,
    fairUsdcPerWeth: 6000, poolUsdcPerWeth: 3000,
    maxShiftFrac: 0,
  });
  const center = alignTickDown(tickForUsdcPerWeth(3000), SPACING);
  assert.equal(r.tickLower, center - 3600);
  assert.equal(r.tickUpper, center + 3600);
});

test("lpRange clamps degenerate spacing/halfWidth to minimums", () => {
  // spacing 0/negative and halfWidth 0 must not produce inverted or NaN ranges.
  const r = lpRange({
    poolTick: -201234, tickSpacing: 0, halfWidthSpacing: 0,
  });
  assert.ok(Number.isInteger(r.tickLower) && Number.isInteger(r.tickUpper));
  assert.ok(r.tickLower < r.tickUpper);
});

test("lpRange fullRange with other spacings stays in bounds", () => {
  for (const spacing of [1, 10, 60, 200]) {
    const r = lpRange({
      poolTick: 0, tickSpacing: spacing, halfWidthSpacing: 1, fullRange: true,
    });
    assert.ok(r.tickLower >= -887272 && r.tickLower % spacing === 0, `spacing=${spacing} lower=${r.tickLower}`);
    assert.ok(r.tickUpper <= 887272 && r.tickUpper % spacing === 0, `spacing=${spacing} upper=${r.tickUpper}`);
    assert.equal(r.tickUpper, -r.tickLower);
  }
});

test("lpRange outputs are always spacing-aligned around arbitrary pool ticks", () => {
  for (const poolTick of [-887272, -300000, -1, 0, 1, 300000, 887271]) {
    const r = lpRange({ poolTick, tickSpacing: SPACING, halfWidthSpacing: 60 });
    assert.ok(Number.isInteger(r.tickLower / SPACING));
    assert.ok(Number.isInteger(r.tickUpper / SPACING));
    assert.ok(r.tickUpper - r.tickLower === 2 * 60 * SPACING);
  }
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

test("lpRebalanceDue upper edge fires symmetric to the lower edge", () => {
  const pos = { tickLower: -204000, tickUpper: -196800 };
  const upper = lpRebalanceDue({
    poolTick: pos.tickUpper - 8 * SPACING, tickLower: pos.tickLower, tickUpper: pos.tickUpper,
    edgeBufferSpacing: 8, tickSpacing: SPACING, heldBlocks: 5n, maxHoldBlocks: 0n,
  });
  assert.equal(upper.due, true);
  assert.equal(upper.reason, "out-of-range");
  // One tick INSIDE the buffer stays quiet.
  const justInside = lpRebalanceDue({
    poolTick: pos.tickUpper - 8 * SPACING - 1, tickLower: pos.tickLower, tickUpper: pos.tickUpper,
    edgeBufferSpacing: 8, tickSpacing: SPACING, heldBlocks: 5n, maxHoldBlocks: 0n,
  });
  assert.equal(justInside.due, false);
});

test("lpRebalanceDue deep out-of-range ticks still trigger", () => {
  const pos = { tickLower: -204000, tickUpper: -196800 };
  for (const tick of [-887272, -250000, -150000, 887272]) {
    const r = lpRebalanceDue({
      poolTick: tick, tickLower: pos.tickLower, tickUpper: pos.tickUpper,
      edgeBufferSpacing: 8, tickSpacing: SPACING, heldBlocks: 0n, maxHoldBlocks: 0n,
    });
    assert.equal(r.due, true, `tick=${tick}`);
    assert.equal(r.reason, "out-of-range");
  }
});

test("lpRebalanceDue zero buffer fires only at the range boundary", () => {
  const pos = { tickLower: -204000, tickUpper: -196800 };
  const at = lpRebalanceDue({
    poolTick: pos.tickLower, tickLower: pos.tickLower, tickUpper: pos.tickUpper,
    edgeBufferSpacing: 0, tickSpacing: SPACING, heldBlocks: 0n, maxHoldBlocks: 0n,
  });
  assert.equal(at.due, true); // tick <= tickLower is out of range
  const inside = lpRebalanceDue({
    poolTick: pos.tickLower + 1, tickLower: pos.tickLower, tickUpper: pos.tickUpper,
    edgeBufferSpacing: 0, tickSpacing: SPACING, heldBlocks: 0n, maxHoldBlocks: 0n,
  });
  assert.equal(inside.due, false);
});

test("lpRebalanceDue out-of-range takes priority over aged", () => {
  const r = lpRebalanceDue({
    poolTick: -205000, tickLower: -204000, tickUpper: -196800,
    edgeBufferSpacing: 8, tickSpacing: SPACING, heldBlocks: 999n, maxHoldBlocks: 100n,
  });
  assert.deepEqual(r, { due: true, reason: "out-of-range" });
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

test("lpSize zero balances produce zero desired, not negative", () => {
  const s = lpSize({
    wethWei: 0n, usdcUnits: 0n,
    budgetBps: 3_500n, maxWethWei: 10n ** 18n, maxUsdcUnits: 1n,
  });
  assert.equal(s.wethWei, 0n);
  assert.equal(s.usdcUnits, 0n);
});

test("lpSize budgetBps=0 zeroes both legs; bps=10000 takes the whole balance", () => {
  const base = { wethWei: 10n ** 18n, usdcUnits: 30_000_000n, maxWethWei: 0n, maxUsdcUnits: 0n };
  const zero = lpSize({ ...base, budgetBps: 0n });
  assert.equal(zero.wethWei, 0n);
  assert.equal(zero.usdcUnits, 0n);
  const all = lpSize({ ...base, budgetBps: 10_000n });
  assert.equal(all.wethWei, base.wethWei);
  assert.equal(all.usdcUnits, base.usdcUnits);
});

test("lpSize asymmetric caps bind only their own side", () => {
  // Cap WETH only: USDC leg still takes its full fraction.
  const s = lpSize({
    wethWei: 10n ** 18n, usdcUnits: 30_000_000n,
    budgetBps: 3_500n, maxWethWei: 10n ** 17n, maxUsdcUnits: 0n,
  });
  assert.equal(s.wethWei, 10n ** 17n);
  assert.equal(s.usdcUnits, 10_500_000n);
  // Cap above the fraction is a no-op.
  const noOp = lpSize({
    wethWei: 10n ** 18n, usdcUnits: 30_000_000n,
    budgetBps: 3_500n, maxWethWei: 10n ** 18n, maxUsdcUnits: 30_000_000n,
  });
  assert.equal(noOp.wethWei, 35n * 10n ** 16n);
  assert.equal(noOp.usdcUnits, 10_500_000n);
});

test("lpSize tiny balances round down to zero without underflow", () => {
  const s = lpSize({
    wethWei: 10n, usdcUnits: 3n,
    budgetBps: 1n, maxWethWei: 0n, maxUsdcUnits: 0n,
  });
  assert.equal(s.wethWei, 0n);
  assert.equal(s.usdcUnits, 0n);
});

// ---- gates -----------------------------------------------------------------------------

test("lpDivergenceBps measures |pool-fair| gap", () => {
  assert.equal(lpDivergenceBps(3030, 3000), 100n); // 1%
  assert.equal(lpDivergenceBps(3000, 3000), 0n);
  assert.equal(lpDivergenceBps(0, 3000), 0n); // degenerate read -> not divergent
  // Symmetric: pool below fair is the same magnitude as above.
  assert.equal(lpDivergenceBps(2970, 3000), 100n);
  // Sub-bp gaps round to 0 (integer bigint output).
  assert.equal(lpDivergenceBps(3000.01, 3000), 0n);
  // Large gaps: 2x is 10,000 bps.
  assert.equal(lpDivergenceBps(6000, 3000), 10_000n);
  assert.equal(lpDivergenceBps(1500, 3000), 5_000n);
  // Degenerate inputs never produce negative or NaN.
  assert.equal(lpDivergenceBps(-1, 3000), 0n);
  assert.equal(lpDivergenceBps(3000, -1), 0n);
  assert.equal(lpDivergenceBps(Number.NaN, 3000), 0n);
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

test("lpMintGate stale feed beats a simultaneous divergence", () => {
  // When both gates would fire, the reason reported is the feed — it's the
  // upstream failure (a stale fair makes the div number meaningless anyway).
  assert.deepEqual(
    lpMintGate({ feedStale: true, divBps: 9000n, maxDivBps: 500n }),
    { blocked: true, reason: "feed-stale" },
  );
  // Stale feed also blocks when maxDivBps is disabled.
  assert.deepEqual(
    lpMintGate({ feedStale: true, divBps: 0n, maxDivBps: 0n }),
    { blocked: true, reason: "feed-stale" },
  );
});

test("lpStartResizeGate holds a stale in-range resize until the feed recovers", () => {
  const base = {
    startRebalancePending: true,
    breakerAllows: true,
    fullRange: false,
    divBps: 0n,
    maxDivBps: 500n,
  };
  assert.deepEqual(
    lpStartResizeGate({ ...base, feedStale: true }),
    { due: false, reason: "feed-stale" },
  );
  assert.deepEqual(
    lpStartResizeGate({ ...base, feedStale: false }),
    { due: true },
  );
});

test("lpStartResizeGate allows the full-range stale fallback only", () => {
  const base = {
    startRebalancePending: true,
    breakerAllows: true,
    feedStale: true,
    divBps: 0n,
    maxDivBps: 500n,
  };
  assert.deepEqual(lpStartResizeGate({ ...base, fullRange: true }), { due: true });
  assert.deepEqual(
    lpStartResizeGate({ ...base, fullRange: false, feedStale: false, divBps: 500n }),
    { due: false, reason: "divergence" },
  );
  assert.deepEqual(
    lpStartResizeGate({ ...base, fullRange: false, breakerAllows: false, feedStale: false }),
    { due: false, reason: "breaker" },
  );
  assert.deepEqual(
    lpStartResizeGate({ ...base, fullRange: false, startRebalancePending: false, feedStale: false }),
    { due: false },
  );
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
  // Wrong types fall back to "0", missing fields are tolerated.
  assert.equal(lpBreakerParse('{"shortfallUsd8":42}').shortfallUsd8, "0");
  assert.equal(lpBreakerParse("{}").haltedUntil, "0");
  assert.equal(lpBreakerParse('{"savedAtBlock":"9"}').savedAtBlock, "9");
  assert.equal(lpBreakerParse("[]").haltedUntil, "0");
});

test("lpBreaker: losses below the halt bound accumulate without halting", () => {
  let st = lpBreakerInit();
  st = lpBreakerAddLoss(st, 100n * 10n ** 8n, 10n, 250n * 10n ** 8n, 150n);
  assert.equal(st.haltedUntil, "0");
  assert.deepEqual(lpBreakerAllows(st, 20n, 0n), { allow: true, halted: false });
  // A second loss crossing the bound halts at that later block.
  st = lpBreakerAddLoss(st, 200n * 10n ** 8n, 50n, 250n * 10n ** 8n, 150n);
  assert.equal(st.haltedUntil, "200");
  assert.deepEqual(lpBreakerAllows(st, 199n, 0n), { allow: false, halted: true });
});

test("lpBreaker: haltUsd8=0 disables the halt entirely", () => {
  let st = lpBreakerInit();
  st = lpBreakerAddLoss(st, 10n ** 12n, 10n, 0n, 150n);
  assert.equal(st.haltedUntil, "0");
  assert.deepEqual(lpBreakerAllows(st, 11n, 0n), { allow: true, halted: false });
});

test("lpBreaker: last halted block still blocks; horizon+1 resumes when cool", () => {
  let st = lpBreakerInit();
  st = lpBreakerAddLoss(st, 300n * 10n ** 8n, 100n, 250n * 10n ** 8n, 150n);
  // haltedUntil = 250; cooling the ledger to resume re-arms at 250.
  st = lpBreakerAddGain(st, 300n * 10n ** 8n, 120n);
  assert.equal(st.shortfallUsd8, "0");
  assert.deepEqual(lpBreakerAllows(st, 249n, 0n), { allow: false, halted: true });
  assert.deepEqual(lpBreakerAllows(st, 250n, 0n), { allow: true, halted: false });
});

test("lpBreaker: gains floor the ledger at zero, never negative", () => {
  let st = lpBreakerInit();
  st = lpBreakerAddGain(st, 999n * 10n ** 8n, 5n);
  assert.equal(st.shortfallUsd8, "0");
});

test("lpBreaker: zero/negative loss entries are inert", () => {
  let st = lpBreakerInit();
  st = lpBreakerAddLoss(st, 0n, 10n, 250n, 150n);
  st = lpBreakerAddLoss(st, -50n, 11n, 250n, 150n);
  assert.equal(st.shortfallUsd8, "0");
  assert.equal(st.haltedUntil, "0");
});

test("lpBreaker: resumeUsd8 > 0 tolerates a residual shortfall", () => {
  let st = lpBreakerInit();
  st = lpBreakerAddLoss(st, 300n * 10n ** 8n, 100n, 250n * 10n ** 8n, 150n);
  // Partially cooled: 50 left. resume=60 accepts it at the horizon.
  st = lpBreakerAddGain(st, 250n * 10n ** 8n, 120n);
  assert.equal(st.shortfallUsd8, (50n * 10n ** 8n).toString());
  assert.deepEqual(lpBreakerAllows(st, 250n, 60n * 10n ** 8n), { allow: true, halted: false });
  // But not before the horizon.
  assert.deepEqual(lpBreakerAllows(st, 249n, 60n * 10n ** 8n), { allow: false, halted: true });
});

test("lpBreaker: savedAtBlock stamps the mutating block", () => {
  let st = lpBreakerInit();
  st = lpBreakerAddLoss(st, 10n, 42n, 250n, 150n);
  assert.equal(st.savedAtBlock, "42");
  st = lpBreakerAddGain(st, 5n, 77n);
  assert.equal(st.savedAtBlock, "77");
});

test("lpCollectFloorUsd8: halted floor lowers but never raises normal floor", () => {
  assert.equal(lpCollectFloorUsd8(1000n, 5n, false), 1000n);
  assert.equal(lpCollectFloorUsd8(1000n, 5n, true), 5n);
  assert.equal(lpCollectFloorUsd8(1n, 5n, true), 1n);
});
