// Unit tests for stable-math.ts — the sizing/floor formulas behind the eUSD
// redemption loop and the LST pool-discount leg in executor-runner.ts.
// Run: node --import tsx --test example/agents/band-taker/stable-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  eusdDiscountBps,
  eusdMinDy,
  lstEdgeUsd8,
  lstFloorUnits,
  lstQueueOk,
  lstUsd8PerLst,
  lstWethForUnits,
  redeemEthWei,
  redeemFeeWad,
  redeemMaxFeeWad,
  redeemOwedUsdc,
  redeemOwnBumpWad,
  REDEEM_FEE_HEADROOM_WAD,
  SLOW_FOLLOW_GAS,
  SLOW_REDEEM_GAS,
  SLOW_UNWIND_GAS,
  SLOW_WRAP_GAS,
  slowDefersToAtomic,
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
  assert.equal(lstWethForUnits(0n, RATE_LST), 0n);
  // Rounds down at the wei level — never overstates what the size needs.
  assert.equal(lstWethForUnits(1n, RATE_LST), 1n);
});

test("redeemOwnBumpWad: linear in size, zero on empty size", () => {
  // Doubling the redemption doubles the bump — successive loops get pricier.
  assert.equal(
    redeemOwnBumpWad(20_000n * WAD, SUPPLY),
    2n * redeemOwnBumpWad(10_000n * WAD, SUPPLY),
  );
  assert.equal(redeemOwnBumpWad(0n, SUPPLY), 0n);
});

test("redeemFeeWad: zero-size costs the base rate; fee grows in size", () => {
  assert.equal(redeemFeeWad(RATE, 0n, SUPPLY), RATE);
  // Strictly increasing — a second AtomicRedeem loop of the same size pays more.
  const f1 = redeemFeeWad(RATE, 10_000n * WAD, SUPPLY);
  const f2 = redeemFeeWad(RATE, 20_000n * WAD, SUPPLY);
  assert.ok(f2 > f1);
});

test("redeemEthWei: proportional to size, just under 100% fee stays positive", () => {
  const e1 = redeemEthWei(1_000n * WAD, 5n * 10n ** 15n, PRICE);
  const e2 = redeemEthWei(2_000n * WAD, 5n * 10n ** 15n, PRICE);
  assert.equal(e2, 2n * e1);
  // fee = WAD - 1 wei -> almost everything is eaten; at 1M eUSD the un-fee'd
  // fraction still survives wei truncation (at 1k eUSD it floors to 0).
  const dust = redeemEthWei(1_000_000n * WAD, WAD - 1n, PRICE);
  assert.ok(dust > 0n);
});

test("redeemOwedUsdc: larger premium scales the bound", () => {
  // 5,000 USDC at 0.5% + 0.02% headroom -> 5,026 USDC.
  assert.equal(
    redeemOwedUsdc(5_000n * 10n ** 6n, 50n, 2n),
    5_026n * 10n ** 6n,
  );
});

test("eusdMinDy: zero slippage is identity, full slippage is zero", () => {
  assert.equal(eusdMinDy(1_000n * WAD, 0n), 1_000n * WAD);
  assert.equal(eusdMinDy(1_000n * WAD, 10_000n), 0n);
});

test("lstUsd8PerLst: non-positive rate marks LST worthless", () => {
  assert.equal(lstUsd8PerLst(0n, WETH_FAIR), 0n);
});

test("lstFloorUnits: exact-boundary fill is not over-rounded", () => {
  // notional + floor exactly one LST's worth: the floor must be exactly 1 LST.
  const usd8PerLst = lstUsd8PerLst(RATE_LST, WETH_FAIR);
  const floor = lstFloorUnits(usd8PerLst - 500_000_000n, 500_000_000n, usd8PerLst);
  assert.equal(floor, WAD);
  // Consistency: a fill at the floor books edge >= the required floor.
  const edge = lstEdgeUsd8(
    floor,
    usd8PerLst,
    usd8PerLst - 500_000_000n,
  );
  assert.ok(edge >= 500_000_000n);
});

test("lstEdgeUsd8: zero notional and zero fill is zero edge", () => {
  assert.equal(lstEdgeUsd8(0n, 299_383_266_000n, 0n), 0n);
});

test("redeemMaxFeeWad: charged fee plus headroom, capped at 1", () => {
  // 1,000 eUSD: the helper bound is feeWad (rate+ownBump) + 1%.
  const charged = redeemFeeWad(RATE, 1_000n * WAD, SUPPLY);
  assert.equal(
    redeemMaxFeeWad(RATE, 1_000n * WAD, SUPPLY),
    charged + REDEEM_FEE_HEADROOM_WAD,
  );
  // The cap still binds: a 90% rate + 50% bump + headroom lands at exactly 1.
  assert.equal(redeemMaxFeeWad(9n * WAD / 10n, SUPPLY, SUPPLY), WAD);
  // Zero-size redemption: base rate + headroom only.
  assert.equal(
    redeemMaxFeeWad(RATE, 0n, SUPPLY),
    RATE + REDEEM_FEE_HEADROOM_WAD,
  );
});

test("eusdDiscountBps: pool overpay per USDC in, across the 1e12 scale gap", () => {
  // 1,000 USDC buys 1,015 eUSD -> 150 bps discount.
  assert.equal(eusdDiscountBps(1_015n * WAD, 1_000n * 10n ** 6n), 150n);
  // eUSD above par -> negative.
  assert.equal(eusdDiscountBps(990n * WAD, 1_000n * 10n ** 6n), -100n);
  // Par-ish quote (+0.5 eUSD on 1,000 USDC) rounds to +5bps, not zero.
  assert.equal(
    eusdDiscountBps(1_000n * WAD + WAD / 2n, 1_000n * 10n ** 6n),
    5n,
  );
  assert.equal(eusdDiscountBps(1_000n * WAD, 0n), 0n);
});

test("slowDefersToAtomic: entry defers inside the window only", () => {
  // Atomic fired at block 100, defer 12: blocks 101..112 defer, 113 is clear.
  assert.equal(slowDefersToAtomic(112n, 100n, 12n), true);
  assert.equal(slowDefersToAtomic(113n, 100n, 12n), false);
  // Same block the atomic sent still counts as inside the window.
  assert.equal(slowDefersToAtomic(100n, 100n, 12n), true);
});

test("slow gas constants: follow-up budget is the phase sum", () => {
  assert.equal(SLOW_FOLLOW_GAS, SLOW_REDEEM_GAS + SLOW_WRAP_GAS + SLOW_UNWIND_GAS);
});

test("lstQueueOk: congestion bound and horizon both gate the buy", () => {
  const BLOCK = 200_000n;
  const MAX = 288n;
  // Uncongested, no horizon set.
  assert.equal(lstQueueOk(24n, MAX, BLOCK, 0n), true);
  assert.equal(lstQueueOk(288n, MAX, BLOCK, 0n), true);
  // Congested past the bound.
  assert.equal(lstQueueOk(289n, MAX, BLOCK, 0n), false);
  // Horizon set: block + delay must reach the horizon (scorer uses <=).
  assert.equal(lstQueueOk(24n, MAX, BLOCK, BLOCK + 24n), true);
  assert.equal(lstQueueOk(25n, MAX, BLOCK, BLOCK + 24n), false);
  // Horizon 1 block past -> anything beyond delay 1 fails even below max.
  assert.equal(lstQueueOk(2n, MAX, BLOCK, BLOCK + 1n), false);
});
