// Unit tests for stable-math.ts — the sizing/floor formulas behind the eUSD
// redemption loop and the LST pool-discount leg in executor-runner.ts.
// Run: node --import tsx --test example/agents/band-taker/stable-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  eusdMinDy,
  lstEdgeUsd8,
  lstFloorUnits,
  lstUsd8PerLst,
  lstWethForUnits,
  redeemEthWei,
  redeemFeeWad,
  redeemOwedUsdc,
  redeemOwnBumpWad,
  WAD,
} from "./stable-math.js";

// Reference values from the live devnet (block ~205378):
//   eUSD supply 349,002e18, redemption rate 0.5034%, oracle price 2964.47 USD/ETH,
//   LST vault rate 1.010065 WETH/LST, WETH fair $2,964.
const SUPPLY = 349_002n * WAD;
const RATE = 5_034_069_911_826_161n; // ~0.5034%
const PRICE = 296_447n * 10n ** 16n; // 2964.47e18
const RATE_LST = 1_010_065_000_000_000_000n; // 1.010065e18
const WETH_FAIR = 2_964n * 10n ** 8n;

test("redeemOwnBumpWad: eusdOut/supply/BETA, zero on empty supply", () => {
  // 10,000 eUSD against a 349,002 supply: bump = 10000/349002/2 ≈ 1.433%.
  assert.equal(
    redeemOwnBumpWad(10_000n * WAD, SUPPLY),
    14_326_565_463_808_230n,
  );
  assert.equal(redeemOwnBumpWad(100n * WAD, 0n), 0n);
});

test("redeemFeeWad: base rate plus own bump, capped at 1", () => {
  // 100 eUSD: bump adds its own 100/349002/2 ≈ 0.0143%, fee ≈ 0.5177%.
  assert.equal(
    redeemFeeWad(RATE, 100n * WAD, SUPPLY),
    5_177_335_566_464_243n,
  );
  // A redemption equal to the whole supply bumps by 1/BETA = 50%.
  assert.equal(redeemFeeWad(RATE, SUPPLY, SUPPLY), RATE + WAD / 2n);
  // Cap: base rate 90% + bump 50% would exceed 100%.
  assert.equal(redeemFeeWad(9n * WAD / 10n, SUPPLY, SUPPLY), WAD);
});

test("redeemEthWei: eUSD out net of fee priced in ETH", () => {
  // 1,000 eUSD, fee 0.5%, price $2,964.47 -> ~0.3356 ETH.
  const eth = redeemEthWei(1_000n * WAD, 5n * 10n ** 15n, PRICE);
  assert.ok(eth > 335_000_000_000_000_000n && eth < 336_000_000_000_000_000n);
  assert.equal(redeemEthWei(1_000n * WAD, 5n * 10n ** 15n, 0n), 0n);
  // fee of 1 => nothing comes back.
  assert.equal(redeemEthWei(1_000n * WAD, WAD, PRICE), 0n);
});

test("redeemOwedUsdc: principal plus premium and headroom", () => {
  // 20,000 USDC at 0.05% premium + 0.02% headroom -> 20,014 USDC.
  assert.equal(
    redeemOwedUsdc(20_000n * 10n ** 6n, 5n, 2n),
    20_014n * 10n ** 6n,
  );
  assert.equal(redeemOwedUsdc(1_000n * 10n ** 6n, 0n, 0n), 1_000n * 10n ** 6n);
});

test("eusdMinDy: slippage bound on the pool buy", () => {
  assert.equal(eusdMinDy(1_000n * WAD, 50n), 995n * WAD);
});

test("lstUsd8PerLst: vault rate times WETH fair", () => {
  // 1.010065 WETH/LST * $2,964/WETH = $2,993.83 per LST.
  assert.equal(lstUsd8PerLst(RATE_LST, WETH_FAIR), 299_383_266_000n);
});

test("lstFloorUnits: covers notional + floor at the vault rate, rounds up", () => {
  const usd8PerLst = lstUsd8PerLst(RATE_LST, WETH_FAIR); // ~$2,993.83 per LST
  // $2,000 notional + $5 floor -> 0.6697... LST, rounded up.
  const floor = lstFloorUnits(200_000_000_000n, 500_000_000n, usd8PerLst);
  assert.equal(floor, 669_710_109_983_234_668n);
  // The floored units are worth >= notional + floor at the vault rate.
  assert.ok((floor * usd8PerLst) / WAD >= 200_500_000_000n);
  // And one wei less of LST would not cover it.
  assert.ok(((floor - 1n) * usd8PerLst) / WAD < 200_500_000_000n);
  assert.equal(lstFloorUnits(1n, 1n, 0n), 0n);
});

test("lstEdgeUsd8: positive when pool prices LST below the vault rate", () => {
  const usd8PerLst = lstUsd8PerLst(RATE_LST, WETH_FAIR);
  // $1,000 of WETH buys 0.336 LST -> at $2,993.83/LST the mark is $1,005.93.
  const edge = lstEdgeUsd8(336n * 10n ** 15n, usd8PerLst, 100_000_000_000n);
  assert.equal(edge, 592_777_376n);
  // Below the rate -> negative.
  assert.ok(lstEdgeUsd8(330n * 10n ** 15n, usd8PerLst, 100_000_000_000n) < 0n);
});

test("lstWethForUnits: LST units priced at the vault rate", () => {
  // 2 LST at 1.010065 -> 2.02013 WETH.
  assert.equal(lstWethForUnits(2n * WAD, RATE_LST), 2_020_130_000_000_000_000n);
});
