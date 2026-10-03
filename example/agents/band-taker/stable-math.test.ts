// Unit tests for stable-math.ts — the sizing/floor formulas behind the eUSD
// redemption loop and the LST pool-discount leg in executor-runner.ts.
// Run: node --import tsx --test example/agents/band-taker/stable-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  eusdDiscountBps,
  eusdMinDy,
  gasWeiToUsdc6,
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
  usdc6ToWethWei,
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

// ---- eusd-redeem-slow helpers: edge/rounding/guard patterns ------------------

test("eusdDiscountBps: exact par and sub-bps truncation toward zero", () => {
  // Exact par -> 0.
  assert.equal(eusdDiscountBps(1_000n * WAD, 1_000n * 10n ** 6n), 0n);
  // One wei either side of par cannot reach 1bp — truncates to 0 both ways.
  assert.equal(eusdDiscountBps(1_000n * WAD + 1n, 1_000n * 10n ** 6n), 0n);
  assert.equal(eusdDiscountBps(1_000n * WAD - 1n, 1_000n * 10n ** 6n), 0n);
});

test("eusdDiscountBps: gate boundary, scale-invariance, crater", () => {
  // Exactly the default 30bps entry gate — the >= comparison includes it.
  assert.equal(eusdDiscountBps(1_003n * WAD, 1_000n * 10n ** 6n), 30n);
  // Scale-free: the same price at a 1-USDC input reports the same bps.
  assert.equal(eusdDiscountBps(1_015n * 10n ** 15n, 1_000n * 10n ** 3n), 150n);
  // Pool crater: a 4x payout on the dollar -> +30,000 bps.
  assert.equal(eusdDiscountBps(4_000n * WAD, 1_000n * 10n ** 6n), 30_000n);
  // Strictly increasing in the payout for a fixed input.
  const lo = eusdDiscountBps(1_010n * WAD, 1_000n * 10n ** 6n);
  const hi = eusdDiscountBps(1_020n * WAD, 1_000n * 10n ** 6n);
  assert.ok(hi > lo);
});

test("eusdDiscountBps: non-positive input is guarded to 0", () => {
  assert.equal(eusdDiscountBps(2_000n * WAD, 0n), 0n);
  assert.equal(eusdDiscountBps(2_000n * WAD, -1n), 0n);
});

test("slowDefersToAtomic: zero window still covers the send block itself", () => {
  assert.equal(slowDefersToAtomic(100n, 100n, 0n), true);
  assert.equal(slowDefersToAtomic(101n, 100n, 0n), false);
});

test("slowDefersToAtomic: rewound block stays deferred, long window expires", () => {
  // lastAtomicBlock ahead of the current block (restart/rewind weirdness):
  // negative distance still counts as inside the window — conservative.
  assert.equal(slowDefersToAtomic(50n, 100n, 12n), true);
  // Past even a long window the entry is free again.
  assert.equal(slowDefersToAtomic(1_000n, 100n, 100n), false);
  // A 1-block window: only the next block defers.
  assert.equal(slowDefersToAtomic(101n, 100n, 1n), true);
  assert.equal(slowDefersToAtomic(102n, 100n, 1n), false);
});

test("redeemMaxFeeWad: bound is charged fee + headroom, cap saturates at 1", () => {
  // rate 0: the bound is just this redemption's own bump + headroom.
  const bumpOnly = redeemFeeWad(0n, 1_000n * WAD, SUPPLY);
  assert.equal(
    redeemMaxFeeWad(0n, 1_000n * WAD, SUPPLY),
    bumpOnly + REDEEM_FEE_HEADROOM_WAD,
  );
  // supply 0: no bump — bound is exactly the rate + headroom.
  assert.equal(
    redeemMaxFeeWad(RATE, 5_000n * WAD, 0n),
    RATE + REDEEM_FEE_HEADROOM_WAD,
  );
  // One wei under the cap stays uncapped; at the cap it saturates.
  const justUnder = WAD - REDEEM_FEE_HEADROOM_WAD - 1n;
  assert.equal(
    redeemMaxFeeWad(justUnder, 0n, SUPPLY),
    justUnder + REDEEM_FEE_HEADROOM_WAD,
  );
  assert.equal(redeemMaxFeeWad(WAD - 1n, 0n, SUPPLY), WAD);
});

test("redeemMaxFeeWad: charged <= bound <= WAD across a size sweep", () => {
  for (const eusd of [
    0n,
    100n * WAD,
    1_000n * WAD,
    10_000n * WAD,
    100_000n * WAD,
    SUPPLY,
  ]) {
    const charged = redeemFeeWad(RATE, eusd, SUPPLY);
    const bound = redeemMaxFeeWad(RATE, eusd, SUPPLY);
    assert.ok(bound >= charged, `bound below charged at ${eusd}`);
    assert.ok(bound <= WAD, `bound over WAD at ${eusd}`);
  }
});

test("gasWeiToUsdc6: pins the integer-USD gas-cost convention", () => {
  // Fork-measured cycle: buy 155,770 + forecast follow 620,000 gas at the
  // 5-gwei cap on a $3,000 ETH -> $11.63655 of gas in USDC units.
  const gasUsdc = gasWeiToUsdc6(155_770n + SLOW_FOLLOW_GAS, 5_000_000_000n, 3_000n);
  assert.equal(gasUsdc, 11_636_550n);
  // Zero spend or a zero fee costs nothing.
  assert.equal(gasWeiToUsdc6(0n, 5_000_000_000n, 3_000n), 0n);
  assert.equal(gasWeiToUsdc6(500_000n, 0n, 3_000n), 0n);
  // Doubling the gas doubles the cost (linear in all three factors).
  const oneX = gasWeiToUsdc6(600_000n, 5_000_000_000n, 3_000n);
  assert.equal(gasWeiToUsdc6(1_200_000n, 5_000_000_000n, 3_000n), 2n * oneX);
  assert.equal(gasWeiToUsdc6(600_000n, 10_000_000_000n, 3_000n), 2n * oneX);
  assert.equal(gasWeiToUsdc6(600_000n, 5_000_000_000n, 6_000n), 2n * oneX);
});

test("usdc6ToWethWei: notional -> wei at integer-USD ETH price", () => {
  // 3,000 USDC at $3,000/ETH -> exactly 1 WETH.
  assert.equal(usdc6ToWethWei(3_000n * 10n ** 6n, 3_000n), WAD);
  // $1.50 worth -> half a milli-ETH.
  assert.equal(usdc6ToWethWei(1_500_000n, 3_000n), WAD / 2_000n);
  // Zero/negative price is guarded to 0 (a broken price config must not
  // divide-by-zero or mint an unbounded grant).
  assert.equal(usdc6ToWethWei(3_000n * 10n ** 6n, 0n), 0n);
  assert.equal(usdc6ToWethWei(3_000n * 10n ** 6n, -1n), 0n);
  // Floors at wei precision, never rounds up: 2 micro-USD / $3,000 =
  // 666,666,666.67 wei -> the floor.
  assert.equal(usdc6ToWethWei(2n, 3_000n), 666_666_666n);
  // Zero notional is zero wei.
  assert.equal(usdc6ToWethWei(0n, 3_000n), 0n);
});

test("slow gas constants: each phase budget is in a sane range", () => {
  // Sanity bounds so a fat-fingered constant can't silently 10x the gate:
  // fork measurements were redeem ~292-312k, wrap ~28-45k, unwind ~143-159k.
  assert.ok(SLOW_REDEEM_GAS >= 250_000n && SLOW_REDEEM_GAS <= 1_000_000n);
  assert.ok(SLOW_WRAP_GAS >= 20_000n && SLOW_WRAP_GAS <= 200_000n);
  assert.ok(SLOW_UNWIND_GAS >= 100_000n && SLOW_UNWIND_GAS <= 500_000n);
  assert.ok(SLOW_FOLLOW_GAS <= 2_000_000n);
});

test("slow entry net: composition of discount, fee, unwind, and gas", () => {
  // Reproduce the entry gate end-to-end on fork-shaped numbers: 2,000 USDC in,
  // 2,051.83 eUSD out at a ~259bps discount, fee 79bps, unwind back to USDC.
  const size = 2_000n * 10n ** 6n;
  const eusdOut = 2_051_832_160_791_920_707_856n;
  const discBps = eusdDiscountBps(eusdOut, size);
  assert.ok(discBps >= 259n);
  const feeWad = redeemFeeWad(RATE, eusdOut, SUPPLY);
  const ethWei = redeemEthWei(eusdOut, feeWad, PRICE);
  // The helper bound must exceed the charged fee but stay under 100%.
  const bound = redeemMaxFeeWad(RATE, eusdOut, SUPPLY);
  assert.ok(bound > feeWad && bound <= WAD);
  // ETH out is sanity-scale: ~2,050 eUSD at $2,964/ETH less a ~0.79% fee.
  assert.ok(ethWei > 680_000_000_000_000_000n && ethWei < 700_000_000_000_000_000n);
  // Gas on the measured cycle: gross ~$30.5 clears the ~$11.6 forecast.
  const gasUsdc = gasWeiToUsdc6(155_770n + SLOW_FOLLOW_GAS, 5_000_000_000n, 3_000n);
  const gross = 30_471_298n; // unwindOut - size, measured on the fork
  assert.ok(gross - gasUsdc > 0n);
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
