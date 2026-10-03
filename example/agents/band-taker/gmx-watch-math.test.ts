// Unit tests for gmx-watch-math.ts — the unit conversions, reserve-cap math and
// edge-triggered reason logic behind the GMX venue watcher.
// Run: node --import tsx --test example/agents/band-taker/gmx-watch-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  amountToUsd8,
  deviationBps,
  fundingPerHourBpsE6,
  gmxPriceToUsd8,
  reserveCapUsd8,
  usd1e30ToUsd8,
  watchReasons,
  watchThresholds,
  type WatchReason,
  type WatchState,
  type WatchThresholds,
} from "./gmx-watch-math.js";

// Reference: fair WETH $3,000 (1e8), USDC $1.00. Pool = 1,500 WETH + 4.5M USDC,
// reserve factor 0.5 — the live devnet segment's saturated book.
const WETH_FAIR = 3000n * 10n ** 8n;
const USDC_USD8 = 10n ** 8n;
const FACTOR_HALF = 5n * 10n ** 29n;
const POOL_WETH = 1500n * 10n ** 18n; // 1500 WETH
const POOL_USDC = 4_500_000n * 10n ** 6n; // 4.5M USDC

const side = (oiUsd8: bigint, capUsd8: bigint) => ({
  oiUsd8,
  capUsd8,
  freeUsd8: capUsd8 - oiUsd8,
});
const state = (parts: Partial<WatchState>): WatchState => ({
  long: side(0n, 0n),
  short: side(0n, 0n),
  markDevBps: 0n,
  flowLongTokens: 0n,
  flowShortUsd8: 0n,
  ...parts,
});
const TH: WatchThresholds = {
  minFreeUsd8: 50_000n * 10n ** 8n,
  deviationBps: 25n,
  flowDropLongTokens: 10n ** 17n, // 0.1 WETH
  flowDropShortUsd8: 1000n * 10n ** 8n,
};

test("gmxPriceToUsd8: WETH 18dp shifts /1e4, USDC 6dp shifts /1e16", () => {
  // WETH stored price = usd * 1e12 -> $3,000.
  assert.equal(gmxPriceToUsd8(3000n * 10n ** 12n, 18), 3000n * 10n ** 8n);
  // USDC stored price = usd * 1e24 -> $1.
  assert.equal(gmxPriceToUsd8(10n ** 24n, 6), 10n ** 8n);
});

test("amountToUsd8 and usd1e30ToUsd8 unit conversions", () => {
  // 1,500 WETH @ $3,000 -> $4.5M.
  assert.equal(amountToUsd8(POOL_WETH, 18, WETH_FAIR), 4_500_000n * 10n ** 8n);
  // 4.5M USDC @ $1 -> $4.5M.
  assert.equal(amountToUsd8(POOL_USDC, 6, USDC_USD8), 4_500_000n * 10n ** 8n);
  // $2.25M of USD*1e30 open interest -> usd8.
  assert.equal(usd1e30ToUsd8(2_250_000n * 10n ** 30n), 2_250_000n * 10n ** 8n);
});

test("reserveCapUsd8: live segment caps the book at ~$2.25M per side", () => {
  const poolLongUsd8 = amountToUsd8(POOL_WETH, 18, WETH_FAIR);
  const poolShortUsd8 = amountToUsd8(POOL_USDC, 6, USDC_USD8);
  assert.equal(reserveCapUsd8(poolLongUsd8, FACTOR_HALF), 2_250_000n * 10n ** 8n);
  assert.equal(
    reserveCapUsd8(poolShortUsd8, FACTOR_HALF),
    2_250_000n * 10n ** 8n,
  );
});

test("deviationBps: signed mark-vs-fair, dead feed reads 0", () => {
  assert.equal(deviationBps(3015n * 10n ** 8n, WETH_FAIR), 50n); // +0.5%
  assert.equal(deviationBps(2970n * 10n ** 8n, WETH_FAIR), -100n);
  assert.equal(deviationBps(WETH_FAIR, 0n), 0n);
});

test("fundingPerHourBpsE6: live balanced book reads ~0.0044 bps/hr", () => {
  // savedFundingFactorPerSecond observed on-chain.
  const saved = 122_664_707_390_608_508_637n;
  const bpsE6 = fundingPerHourBpsE6(saved);
  assert.equal(bpsE6, 4415n); // ~0.0044159 bps/hr, scaled 1e6
  // The key is read via getInt — a negative rate must keep its sign.
  assert.equal(fundingPerHourBpsE6(-saved), -4415n);
});

test("watchReasons: first sample always emits init", () => {
  const reasons = watchReasons(null, state({}), TH);
  assert.deepEqual(reasons, ["init"]);
});

test("watchReasons: headroom fires on upward crossing only", () => {
  const closed = state({
    long: side(2_200_000n * 10n ** 8n, 2_250_000n * 10n ** 8n), // free = +$50k, at threshold
  });
  const open = state({
    long: side(2_100_000n * 10n ** 8n, 2_250_000n * 10n ** 8n), // free = +$150k, over
  });
  // Boundary value (free == threshold) does not fire — strictly greater.
  assert.equal(
    watchReasons(closed, state(closed), TH).includes("headroom-long"),
    false,
  );
  const r1 = watchReasons(closed, open, TH);
  assert.ok(r1.includes("headroom-long"));
  assert.ok(!r1.includes("headroom-short"));
  // Still open next block -> no repeat.
  assert.equal(watchReasons(open, state(open), TH).length, 0);
  // Closes, then reopens -> fires again.
  assert.equal(watchReasons(closed, closed, TH).length, 0);
  assert.ok(watchReasons(closed, open, TH).includes("headroom-long"));
});

test("watchReasons: flow-decrease needs a drop >= epsilon", () => {
  const whale = state({
    flowLongTokens: 750n * 10n ** 18n,
    flowShortUsd8: 2_250_000n * 10n ** 8n,
  });
  // +0.05 WETH wobble (increase noise) -> no fire.
  const wobble = state({ ...whale, flowLongTokens: whale.flowLongTokens - 5n * 10n ** 16n });
  assert.equal(watchReasons(whale, wobble, TH).includes("flow-decrease"), false);
  // -50 WETH decrease -> fires.
  const drop = state({ ...whale, flowLongTokens: whale.flowLongTokens - 50n * 10n ** 18n });
  assert.ok(watchReasons(whale, drop, TH).includes("flow-decrease"));
  // Short side works the same in USD.
  const sDrop = state({
    ...whale,
    flowShortUsd8: whale.flowShortUsd8 - 300_000n * 10n ** 8n,
  });
  assert.ok(watchReasons(whale, sDrop, TH).includes("flow-decrease"));
});

test("watchReasons: mark-deviation is a |dev| upward crossing", () => {
  const calm = state({ markDevBps: 10n });
  const hot = state({ markDevBps: -40n }); // -40bps also trips a 25bps bound
  assert.ok(watchReasons(calm, hot, TH).includes("mark-deviation"));
  // Staying hot does not re-fire; cooling and re-heating does.
  assert.equal(watchReasons(hot, state({ markDevBps: 60n }), TH).length, 0);
  assert.ok(
    watchReasons(calm, state({ markDevBps: 60n }), TH).includes("mark-deviation"),
  );
});

test("gmxPriceToUsd8: decimals >= 22 take the multiply branch", () => {
  // 22-decimal token: stored = usd * 1e8 already -> identity.
  assert.equal(gmxPriceToUsd8(42n * 10n ** 8n, 22), 42n * 10n ** 8n);
  // 24-decimal token: stored = usd * 1e6 -> usd8 is stored * 1e2.
  assert.equal(gmxPriceToUsd8(7n * 10n ** 6n, 24), 7n * 10n ** 8n);
});

test("amountToUsd8 / usd1e30ToUsd8 edge cases", () => {
  assert.equal(amountToUsd8(0n, 18, WETH_FAIR), 0n);
  assert.equal(amountToUsd8(POOL_WETH, 18, 0n), 0n);
  // Sub-usd8 dust truncates to zero instead of rounding up.
  assert.equal(usd1e30ToUsd8(10n ** 21n), 0n);
});

test("reserveCapUsd8: empty pool or zero factor caps at 0", () => {
  assert.equal(reserveCapUsd8(0n, FACTOR_HALF), 0n);
  assert.equal(reserveCapUsd8(4_500_000n * 10n ** 8n, 0n), 0n);
});

test("deviationBps: negative fair reads 0, tiny deltas truncate", () => {
  assert.equal(deviationBps(WETH_FAIR, -1n), 0n);
  // +1 unit of usd8 on $3,000 is far under 1 bps -> 0, not rounded up.
  assert.equal(deviationBps(WETH_FAIR + 1n, WETH_FAIR), 0n);
});

test("watchReasons: init carries the other live triggers", () => {
  const hot = state({
    long: side(0n, 2_250_000n * 10n ** 8n), // whole cap free
    markDevBps: 40n,
  });
  const reasons = watchReasons(null, hot, TH);
  assert.deepEqual(reasons, ["init", "headroom-long", "mark-deviation"]);
});

test("watchReasons: flow-decrease boundaries and direction", () => {
  const whale = state({
    flowLongTokens: 750n * 10n ** 18n,
    flowShortUsd8: 2_250_000n * 10n ** 8n,
  });
  // An INCREASE never fires — only drops.
  const grew = state({
    ...whale,
    flowLongTokens: whale.flowLongTokens + 5n * 10n ** 18n,
    flowShortUsd8: whale.flowShortUsd8 + 10n ** 8n,
  });
  assert.equal(watchReasons(whale, grew, TH).includes("flow-decrease"), false);
  // Drop of exactly epsilon fires (>=), epsilon minus one does not.
  const atEps = state({
    ...whale,
    flowLongTokens: whale.flowLongTokens - TH.flowDropLongTokens,
  });
  assert.ok(watchReasons(whale, atEps, TH).includes("flow-decrease"));
  const belowEps = state({
    ...whale,
    flowLongTokens: whale.flowLongTokens - TH.flowDropLongTokens + 1n,
  });
  assert.equal(
    watchReasons(whale, belowEps, TH).includes("flow-decrease"),
    false,
  );
  // Both sides dropping in one sample is one reason, not two.
  const bothDrop = state({
    ...whale,
    flowLongTokens: whale.flowLongTokens - 50n * 10n ** 18n,
    flowShortUsd8: whale.flowShortUsd8 - 300_000n * 10n ** 8n,
  });
  const reasons = watchReasons(whale, bothDrop, TH);
  assert.equal(reasons.filter((r) => r === "flow-decrease").length, 1);
  // A full close (to zero) is a drop like any other.
  const closed = state({ ...whale, flowLongTokens: 0n });
  assert.ok(watchReasons(whale, closed, TH).includes("flow-decrease"));
  // A zero epsilon reports every real drop but must not flag an unchanged
  // position as a decrease (drop > 0 still required).
  const zeroEps: WatchThresholds = {
    ...TH,
    flowDropLongTokens: 0n,
    flowDropShortUsd8: 0n,
  };
  assert.equal(
    watchReasons(whale, state(whale), zeroEps).includes("flow-decrease"),
    false,
  );
  const dust = state({
    ...whale,
    flowLongTokens: whale.flowLongTokens - 1n,
  });
  assert.ok(watchReasons(whale, dust, zeroEps).includes("flow-decrease"));
});

test("watchReasons: over-cap free never fires; deviation threshold is strict", () => {
  // OI above cap -> freeUsd8 negative -> not open regardless of magnitude.
  const over = state({
    long: side(3_000_000n * 10n ** 8n, 2_250_000n * 10n ** 8n),
  });
  assert.equal(
    watchReasons(state({}), over, TH).includes("headroom-long"),
    false,
  );
  // dev == threshold is not a crossing; threshold+1 is.
  const atTh = state({ markDevBps: TH.deviationBps });
  const overTh = state({ markDevBps: TH.deviationBps + 1n });
  assert.equal(
    watchReasons(state({}), atTh, TH).includes("mark-deviation"),
    false,
  );
  assert.ok(
    watchReasons(state({}), overTh, TH).includes("mark-deviation"),
  );
});

test("watchReasons: a multi-block run emits each edge once", () => {
  const cap = 2_250_000n * 10n ** 8n;
  const closedBook = side(2_200_000n * 10n ** 8n, cap);
  const openBook = side(2_100_000n * 10n ** 8n, cap);
  const flowBefore = { flowLongTokens: 750n * 10n ** 18n, flowShortUsd8: 0n };
  const flowAfter = { flowLongTokens: 700n * 10n ** 18n, flowShortUsd8: 0n };
  const steps: WatchState[] = [
    state({ long: closedBook }), // init only
    state({ long: openBook }), // headroom opens
    state({ long: openBook }), // stays open
    state({ long: openBook, ...flowBefore }), // flow grows — silent
    state({ long: openBook, ...flowAfter }), // long leg drops 50 WETH
    state({ long: openBook, ...flowAfter, markDevBps: 60n }), // deviation trips
    state({ long: openBook, ...flowAfter, markDevBps: -55n }), // hot, sign flips — silent
    state({ long: openBook, ...flowAfter, markDevBps: 5n }), // cools — silent
    state({ long: openBook, ...flowAfter, markDevBps: 70n }), // re-heats — fires again
    state({ long: closedBook, ...flowAfter }), // headroom closes — silent
    state({ long: openBook, ...flowAfter }), // reopens — fires again
  ];
  const expected: WatchReason[][] = [
    ["init"],
    ["headroom-long"],
    [],
    [],
    ["flow-decrease"],
    ["mark-deviation"],
    [],
    [],
    ["mark-deviation"],
    [],
    ["headroom-long"],
  ];
  let prev: WatchState | null = null;
  steps.forEach((cur, i) => {
    assert.deepEqual(watchReasons(prev, cur, TH), expected[i], `step ${i}`);
    prev = cur;
  });
});

test("watchThresholds: converts the USD epsilon to index tokens at the mark", () => {
  const th = watchThresholds({
    minFreeUsd8: 50_000n * 10n ** 8n,
    deviationBps: 25n,
    flowDropUsd8: 3000n * 10n ** 8n,
    indexDecimals: 18,
    indexUsd8: 3000n * 10n ** 8n,
  });
  // $3,000 at $3,000/WETH -> 1 WETH.
  assert.equal(th.flowDropLongTokens, 10n ** 18n);
  assert.equal(th.flowDropShortUsd8, 3000n * 10n ** 8n);
  // Dead price -> token epsilon 0 (any drop fires).
  const dead = watchThresholds({
    minFreeUsd8: 0n,
    deviationBps: 0n,
    flowDropUsd8: 1000n,
    indexDecimals: 18,
    indexUsd8: 0n,
  });
  assert.equal(dead.flowDropLongTokens, 0n);
  // An 8-decimal index token ($60,000): $1,000 -> 0.0166… units, truncated.
  const btc = watchThresholds({
    minFreeUsd8: 0n,
    deviationBps: 0n,
    flowDropUsd8: 1000n * 10n ** 8n,
    indexDecimals: 8,
    indexUsd8: 60_000n * 10n ** 8n,
  });
  assert.equal(btc.flowDropLongTokens, 1_666_666n);
});
