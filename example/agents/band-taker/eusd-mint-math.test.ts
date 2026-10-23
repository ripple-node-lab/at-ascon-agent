// Unit tests for eusd-mint-math.ts — the sizing/trigger helpers behind the
// EUSD_MINT mint->sell arb leg in executor-runner.ts. Run:
//   node --import tsx --test example/agents/band-taker/eusd-mint-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  BPS,
  EUSD_PER_USDC,
  MIN_NET_DEBT_WEI,
  WAD,
  clearsMinNetDebt,
  collForCompositeWei,
  compositeDebtWei,
  maxDebtForCollWei,
  mintPremiumBps,
  mintSizeVerdict,
  nicrWei,
} from "./eusd-mint-math.js";

const ETH_PRICE = 2000n * WAD; // $2,000 / WETH
const MCR = (WAD * 11n) / 10n; // 110%
const GAS_COMP = 200n * WAD; // 200 eUSD gas compensation
const SAFETY_BPS = 15000n; // 150% target ICR
// USDC (6dp) value of `eusdWei` at par.
const parUsdc = (eusdWei: bigint) => eusdWei / EUSD_PER_USDC;

test("mintPremiumBps: par quote is 0 bps, premium and discount signed", () => {
  const eusdIn = 1000n * WAD;
  const par = parUsdc(eusdIn);
  assert.equal(mintPremiumBps(par, eusdIn), 0n);
  assert.equal(mintPremiumBps(par + par / 100n, eusdIn), 100n); // +1%
  assert.equal(mintPremiumBps(par - par / 200n, eusdIn), -50n); // -0.5%
  assert.equal(mintPremiumBps(par, 0n), 0n);
  assert.equal(mintPremiumBps(par, -1n), 0n);
});

test("compositeDebtWei: draw + borrowing fee + gas compensation", () => {
  assert.equal(
    compositeDebtWei(1000n * WAD, 5n * WAD, GAS_COMP),
    1205n * WAD,
  );
});

test("collForCompositeWei: ceiling collateral at target ICR", () => {
  const composite = 1205n * WAD;
  const coll = collForCompositeWei(composite, ETH_PRICE, MCR, SAFETY_BPS);
  const exact = (composite * MCR * SAFETY_BPS) / (ETH_PRICE * BPS);
  assert.ok(coll === exact || coll === exact + 1n); // ceil rounds up at most 1 wei
  assert.ok(coll * ETH_PRICE * BPS >= composite * MCR * SAFETY_BPS);
  assert.equal(collForCompositeWei(composite, 0n, MCR, SAFETY_BPS), 0n);
  assert.equal(collForCompositeWei(0n, ETH_PRICE, MCR, SAFETY_BPS), 0n);
});

test("nicrWei: coll * 1e20 / composite, zero-safe", () => {
  assert.equal(nicrWei(0n, 100n), 0n);
  assert.equal(nicrWei(100n, 0n), 0n);
  // 1 ETH collateral backing 2000 eUSD composite → NICR = 1/2000 * 1e20
  assert.equal(nicrWei(WAD, 2000n * WAD), 5n * 10n ** 16n);
});

test("clearsMinNetDebt: at-or-above MIN_NET_DEBT", () => {
  assert.equal(clearsMinNetDebt(MIN_NET_DEBT_WEI + 1n), true);
  assert.equal(clearsMinNetDebt(MIN_NET_DEBT_WEI), true);
  assert.equal(clearsMinNetDebt(MIN_NET_DEBT_WEI - 1n), false);
});

test("maxDebtForCollWei: solves the draw a WETH budget can back", () => {
  // 1 WETH at $2000, 150% target ICR → composite budget 2000/1.65 eUSD;
  // 0.5% fee + 200 eUSD gas comp → debt = (budget - 200) / 1.005
  const debt = maxDebtForCollWei(
    WAD,
    ETH_PRICE,
    MCR,
    SAFETY_BPS,
    GAS_COMP,
    WAD / 200n,
  );
  const budget = (WAD * ETH_PRICE * BPS) / (MCR * SAFETY_BPS);
  const composite = compositeDebtWei(debt, (debt * (WAD / 200n)) / WAD, GAS_COMP);
  assert.ok(composite <= budget);
  // +2 wei of draw overshoots the budget (floor slack < 1 wei of composite)
  const over = debt + 2n;
  assert.ok(
    compositeDebtWei(over, (over * (WAD / 200n)) / WAD, GAS_COMP) > budget,
  );
});

test("maxDebtForCollWei: zero feeRate keeps the closed form", () => {
  const debt = maxDebtForCollWei(WAD, ETH_PRICE, MCR, SAFETY_BPS, GAS_COMP, 0n);
  const budget = (WAD * ETH_PRICE * BPS) / (MCR * SAFETY_BPS);
  assert.equal(compositeDebtWei(debt, 0n, GAS_COMP), budget);
});

test("maxDebtForCollWei: gas compensation alone eats the whole budget", () => {
  // composite budget 210 eUSD → only 10 eUSD of draw headroom
  const coll = collForCompositeWei(210n * WAD, ETH_PRICE, MCR, SAFETY_BPS);
  const debt = maxDebtForCollWei(coll, ETH_PRICE, MCR, SAFETY_BPS, GAS_COMP, 0n);
  assert.equal(debt, 10n * WAD);
  // budget below gas comp → 0
  const tiny = collForCompositeWei(150n * WAD, ETH_PRICE, MCR, SAFETY_BPS);
  assert.equal(
    maxDebtForCollWei(tiny, ETH_PRICE, MCR, SAFETY_BPS, GAS_COMP, 0n),
    0n,
  );
});

test("mintSizeVerdict: fires when premium clears minBps", () => {
  // 5 WETH backs the full 5000 eUSD cap; pool pays +80 bps over par
  const usdcOut = parUsdc(5000n * WAD) + parUsdc(5000n * WAD) / 100n;
  const v = mintSizeVerdict({
    usdcOut,
    wethWei: 5n * WAD,
    ethPriceWad: ETH_PRICE,
    mcrWad: MCR,
    safetyBps: SAFETY_BPS,
    gasCompWei: GAS_COMP,
    feeRateWad: WAD / 200n, // 0.5%
    maxUsdWei: 5000n * WAD,
    minBps: 50n,
  });
  assert.equal(v.fire, true);
  if (v.fire) {
    assert.ok(v.debtEusdWei <= 5000n * WAD);
    const need = collForCompositeWei(
      v.compositeWei,
      ETH_PRICE,
      MCR,
      SAFETY_BPS,
    );
    assert.ok(v.collWei >= need);
  }
});

test("mintSizeVerdict: under-threshold when premium < minBps (strict)", () => {
  // exactly +50 bps over par → premium == minBps → not strictly above
  const par = parUsdc(5000n * WAD);
  const usdcOut = par + (par * 50n) / 10000n;
  const v = mintSizeVerdict({
    usdcOut,
    wethWei: 5n * WAD,
    ethPriceWad: ETH_PRICE,
    mcrWad: MCR,
    safetyBps: SAFETY_BPS,
    gasCompWei: GAS_COMP,
    feeRateWad: 0n,
    maxUsdWei: 5000n * WAD,
    minBps: 50n,
  });
  assert.deepEqual(v, { fire: false, reason: "under-threshold" });
});

test("mintSizeVerdict: below-min-debt when collateral caps the draw under MIN_NET_DEBT", () => {
  // 0.8 WETH → composite budget ~970 eUSD < 1800 eUSD floor (but > gas comp)
  const par = parUsdc(5000n * WAD);
  const v = mintSizeVerdict({
    usdcOut: par + par / 10n,
    wethWei: (WAD * 8n) / 10n,
    ethPriceWad: ETH_PRICE,
    mcrWad: MCR,
    safetyBps: SAFETY_BPS,
    gasCompWei: GAS_COMP,
    feeRateWad: 0n,
    maxUsdWei: 5000n * WAD,
    minBps: 50n,
  });
  assert.deepEqual(v, { fire: false, reason: "below-min-debt" });
});

test("mintSizeVerdict: no-weth gates before sizing", () => {
  assert.deepEqual(
    mintSizeVerdict({
      usdcOut: parUsdc(5000n * WAD) * 2n,
      wethWei: 0n,
      ethPriceWad: ETH_PRICE,
      mcrWad: MCR,
      safetyBps: SAFETY_BPS,
      gasCompWei: GAS_COMP,
      feeRateWad: 0n,
      maxUsdWei: 5000n * WAD,
      minBps: 50n,
    }),
    { fire: false, reason: "no-weth" },
  );
});

test("mintSizeVerdict: collateral caps the draw below maxUsdWei", () => {
  // 2 WETH → composite budget ~2424 eUSD → draw under the 5000 cap
  const par = parUsdc(5000n * WAD);
  const v = mintSizeVerdict({
    usdcOut: par + par / 10n,
    wethWei: 2n * WAD,
    ethPriceWad: ETH_PRICE,
    mcrWad: MCR,
    safetyBps: SAFETY_BPS,
    gasCompWei: GAS_COMP,
    feeRateWad: 0n,
    maxUsdWei: 5000n * WAD,
    minBps: 50n,
  });
  assert.equal(v.fire, true);
  if (v.fire) {
    const cap = maxDebtForCollWei(2n * WAD, ETH_PRICE, MCR, SAFETY_BPS, GAS_COMP, 0n);
    assert.equal(v.debtEusdWei, cap);
    assert.ok(v.debtEusdWei < 5000n * WAD);
  }
});
