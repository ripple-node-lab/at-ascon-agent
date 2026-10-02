// Unit tests for edge-math.ts — the scalar sizing/floor formulas behind the
// single-leg fair-edge strategy. Run: node --import tsx --test example/agents/band-taker/edge-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  approveTargetBase,
  buyAllowedAtFair,
  buyEdgeUsd8,
  buyFloorBase,
  edgeBpsOf,
  feedIsStale,
  legNeedBase,
  sellEdgeUsd8,
  sellFloorUsdc,
  sellLegSize,
  USD8_PER_USDC,
} from "./edge-math.js";

// Reference values: fair WETH $2,930 (18dp base), WBTC $60,500 (8dp base),
// leg $2,000 USDC, floor $6 (gas $2 + alpha $4).
const WETH_FAIR = 2930n * 10n ** 8n;
const WBTC_FAIR = 60_500n * 10n ** 8n;
const WETH_SCALE = 10n ** 18n;
const WBTC_SCALE = 10n ** 8n;
const LEG_USDC = 2000n * 10n ** 6n;
const LEG_USD8 = LEG_USDC * USD8_PER_USDC; // 200_000_000_000
const FLOOR_USD8 = 6n * 10n ** 8n;

test("buyEdgeUsd8: positive when venue prices below fair, negative above", () => {
  // 0.685 WETH out for $2,000: 0.685 * 2930 = $2,007.05 -> +$7.05 edge.
  const baseOut = 685n * 10n ** 15n;
  assert.equal(buyEdgeUsd8(baseOut, WETH_FAIR, WETH_SCALE, LEG_USD8), 705_000_000n);
  // Same output for $2,100 notional -> negative edge.
  assert.ok(buyEdgeUsd8(baseOut, WETH_FAIR, WETH_SCALE, 2100n * 10n ** 8n) < 0n);
});

test("sellEdgeUsd8: positive when venue prices above fair", () => {
  const notionalUsd8 = (685n * 10n ** 15n * WETH_FAIR) / WETH_SCALE; // $2,007.05
  // Venue returns $2,020 -> +$12.95 edge.
  assert.equal(sellEdgeUsd8(2020n * 10n ** 6n, notionalUsd8), 1_295_000_000n);
  assert.ok(sellEdgeUsd8(2000n * 10n ** 6n, notionalUsd8) < 0n);
});

test("buyFloorBase: floor covers notional+floorUsd8 at fair", () => {
  const floor = buyFloorBase(LEG_USD8, FLOOR_USD8, WETH_SCALE, WETH_FAIR);
  // (2000 + 6) * 1e18 / 2930 ≈ 0.68498 WETH; floored value covers $2,006 at fair.
  const coveredUsd8 = (floor * WETH_FAIR) / WETH_SCALE;
  assert.ok(coveredUsd8 <= LEG_USD8 + FLOOR_USD8); // floor rounding, never over-asserts
  assert.ok(LEG_USD8 + FLOOR_USD8 - coveredUsd8 < 10n ** 4n); // within a cent
  // Zero floor = breakeven at fair: a +alpha quote still clears it.
  const breakeven = buyFloorBase(LEG_USD8, 0n, WETH_SCALE, WETH_FAIR);
  const baseOut = 685n * 10n ** 15n; // +$7.05 edge quote
  assert.ok(baseOut >= breakeven);
});

test("sellFloorUsdc: floor covers base at fair plus floorUsd8", () => {
  const amountIn = 685n * 10n ** 15n; // 0.685 WETH
  const floor = sellFloorUsdc(amountIn, WETH_FAIR, FLOOR_USD8, WETH_SCALE);
  // 0.685 * 2930 + 6 = 2007.05 + 6 = 2013.05 USDC -> 2_013_050_000 units.
  assert.equal(floor, 2_013_050_000n);
  const coveredUsd8 = floor * USD8_PER_USDC;
  const baseUsd8 = (amountIn * WETH_FAIR) / WETH_SCALE;
  assert.ok(coveredUsd8 <= baseUsd8 + FLOOR_USD8);
  assert.ok(baseUsd8 + FLOOR_USD8 - coveredUsd8 < 10n ** 4n);
});

test("floors work on 8-decimal bases (WBTC)", () => {
  // $2,000 leg at $60,500 -> ~0.033057 WBTC; floor covers $2,006.
  const floor = sellFloorUsdc(3_305_785n, WBTC_FAIR, FLOOR_USD8, WBTC_SCALE);
  const coveredUsd8 = floor * USD8_PER_USDC;
  assert.ok(coveredUsd8 <= LEG_USD8 + FLOOR_USD8 + 10n ** 6n);
  assert.ok(coveredUsd8 > LEG_USD8 + FLOOR_USD8 - 10n ** 4n);
});

test("legNeedBase: leg sized in base units at fair", () => {
  // $2,000 at $2,930 -> 0.68259 WETH; at $60,500 -> 0.03305 WBTC.
  assert.equal(legNeedBase(LEG_USD8, WETH_FAIR, WETH_SCALE), 682_593_856_655_290_102n);
  assert.equal(legNeedBase(LEG_USD8, WBTC_FAIR, WBTC_SCALE), 3_305_785n);
});

test("sellLegSize: full leg when balance covers, capped otherwise", () => {
  const need = sellLegSize(10n ** 18n, LEG_USD8, WETH_FAIR, WETH_SCALE);
  // 2000 * 1e18 / 2930 ≈ 0.68259 WETH < 1 WETH balance -> full leg.
  assert.equal(need, (LEG_USD8 * WETH_SCALE) / WETH_FAIR);
  const dust = 10n ** 16n; // 0.01 WETH << need
  assert.equal(sellLegSize(dust, LEG_USD8, WETH_FAIR, WETH_SCALE), dust);
  assert.equal(sellLegSize(0n, LEG_USD8, WETH_FAIR, WETH_SCALE), 0n);
});

test("buyAllowedAtFair: boundary is inclusive at the cap", () => {
  const cap = 15_000n * 10n ** 8n;
  // WETH balance worth exactly $15,000 at fair -> allowed.
  const exact = (15_000n * 10n ** 8n * WETH_SCALE) / WETH_FAIR;
  assert.equal(buyAllowedAtFair(exact, WETH_FAIR, WETH_SCALE, cap), true);
  assert.equal(buyAllowedAtFair(exact + 1n, WETH_FAIR, WETH_SCALE, cap), true); // rounds down
  // Clearly over: 6 WETH * 2930 = $17,580.
  assert.equal(buyAllowedAtFair(6n * 10n ** 18n, WETH_FAIR, WETH_SCALE, cap), false);
});

test("feedIsStale: nonpositive answer or old updatedAt is stale", () => {
  const ts = 1_000_000n;
  assert.equal(feedIsStale(0n, ts, ts, 30n), true);
  assert.equal(feedIsStale(-1n, ts, ts, 30n), true);
  assert.equal(feedIsStale(1n, ts, ts, 30n), false);
  assert.equal(feedIsStale(1n, ts - 30n, ts, 30n), false); // exactly at the bound is fresh
  assert.equal(feedIsStale(1n, ts - 31n, ts, 30n), true);
  assert.equal(feedIsStale(1n, ts + 5n, ts, 30n), false); // future updatedAt is fresh
});

test("approveTargetBase: bounded allowance = leg * rounds worth of base", () => {
  // $2,000 * 10 rounds = $20,000 of WETH at $2,930 ≈ 6.826 WETH.
  const target = approveTargetBase(LEG_USD8, 10n, WETH_FAIR, WETH_SCALE);
  assert.equal(target, (LEG_USD8 * 10n * WETH_SCALE) / WETH_FAIR);
  const usd8 = (target * WETH_FAIR) / WETH_SCALE;
  assert.ok(usd8 <= 20_000n * 10n ** 8n && usd8 > 19_000n * 10n ** 8n);
});

test("edgeBpsOf: bps of notional, truncates toward zero, guards zero notional", () => {
  assert.equal(edgeBpsOf(10n ** 8n, 100n * 10n ** 8n), 100n); // $1 on $100 = 100bps
  assert.equal(edgeBpsOf(-(10n ** 8n), 100n * 10n ** 8n), -100n);
  assert.equal(edgeBpsOf(1n, 0n), 0n);
});
