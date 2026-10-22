// Unit tests for fuel-math.ts — the low-ETH fuel guard predicates behind the
// runner's starvation circuit breaker. Run: node --import tsx --test example/agents/band-taker/fuel-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  deficitToTargetWei,
  findMarket,
  fuelOkAt,
  intervalDue,
  refuelAmountWei,
} from "./fuel-math.js";

const FLOOR = 10n ** 16n; // 0.01 ETH
const TARGET = 2n * 10n ** 16n; // 0.02 ETH

test("fuelOkAt: ok at and above the floor, low strictly below", () => {
  assert.equal(fuelOkAt(FLOOR, FLOOR), true);
  assert.equal(fuelOkAt(FLOOR + 1n, FLOOR), true);
  assert.equal(fuelOkAt(FLOOR - 1n, FLOOR), false);
  assert.equal(fuelOkAt(0n, FLOOR), false);
});

test("fuelOkAt: a zero floor disables the guard entirely", () => {
  assert.equal(fuelOkAt(0n, 0n), true);
  assert.equal(fuelOkAt(1n, 0n), true);
});

test("deficitToTargetWei: shortfall to the target, 0 once covered", () => {
  assert.equal(deficitToTargetWei(0n, TARGET), TARGET);
  assert.equal(deficitToTargetWei(TARGET / 2n, TARGET), TARGET / 2n);
  assert.equal(deficitToTargetWei(TARGET, TARGET), 0n);
  assert.equal(deficitToTargetWei(TARGET + 1n, TARGET), 0n);
});

test("refuelAmountWei: min of inventory and deficit; 0 = nothing to send", () => {
  const weth = 5n * 10n ** 16n;
  // Inventory above the deficit unwraps only the deficit — the sleeve stays
  // tradable instead of being drained into gas.
  assert.equal(refuelAmountWei(weth, TARGET), TARGET);
  // Inventory below the deficit unwraps all of it.
  assert.equal(refuelAmountWei(TARGET / 2n, TARGET), TARGET / 2n);
  // No deficit -> no send even with WETH on hand.
  assert.equal(refuelAmountWei(weth, 0n), 0n);
  // No WETH -> no send.
  assert.equal(refuelAmountWei(0n, TARGET), 0n);
});

test("findMarket: matches by base; undefined when the base is absent", () => {
  const markets = [
    { base: "WETH", baseToken: "0x1" },
    { base: "WBTC", baseToken: "0x2" },
  ];
  assert.equal(findMarket(markets, "WETH")?.baseToken, "0x1");
  assert.equal(findMarket(markets, "WBTC")?.baseToken, "0x2");
  assert.equal(findMarket(markets, "USDC"), undefined);
  assert.equal(findMarket([], "WETH"), undefined);
});

test("findMarket: ARB_BASES scoping drops WETH from the filtered segment only", () => {
  // Regression: executor-runner resolves the refuel WETH token from the
  // UNFILTERED segment. On a WBTC-scoped lane the filtered `segment` has no
  // WETH market — resolving there made `wethToken` undefined and silently
  // disabled the in-runner fuel refuel.
  const segmentRaw = {
    markets: [
      { base: "WETH", baseToken: "0x1" },
      { base: "WBTC", baseToken: "0x2" },
    ],
  };
  const arbBaseFilter = new Set(["WBTC"]);
  const segment = {
    ...segmentRaw,
    markets: segmentRaw.markets.filter((m) => arbBaseFilter.has(m.base)),
  };
  assert.equal(findMarket(segment.markets, "WETH"), undefined);
  assert.equal(findMarket(segmentRaw.markets, "WETH")?.baseToken, "0x1");
});

test("intervalDue: fires after `interval` blocks; negative seed fires at once", () => {
  assert.equal(intervalDue(100n, 90n, 10n), true);
  assert.equal(intervalDue(100n, 91n, 10n), false);
  assert.equal(intervalDue(100n, 100n, 10n), false);
  // The caller seeds last = -interval so block 0 already counts as due — the
  // first low-fuel block logs/refuels instead of waiting out a full window.
  assert.equal(intervalDue(0n, -10n, 10n), true);
});
