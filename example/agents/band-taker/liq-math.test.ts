// Unit tests for liq-math.ts — the pure decision logic behind the Aave
// liquidation watcher. Run: node --import tsx --test example/agents/band-taker/liq-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  HF_FULL_CLOSE_BELOW,
  HF_NO_DEBT,
  HF_ONE,
  debtToCover,
  hfInWarnBand,
  hfToLog,
  isLiquidatable,
  maxCloseableDebt,
  pickCollateral,
  totalDebtUnits,
  type ReserveSnapshot,
} from "./liq-math.js";

const WETH = "0x4806ddDB48da9285EED230C907075861a50A75f4" as const;
const ERLST = "0x1917f4727A7Cc440B0AB2ac55A87c0Bd4A0C265c" as const;
const USDC = "0x04370d7F67549867eB93427B453FF5F6ceb0A27A" as const;

function reserve(partial: Partial<ReserveSnapshot>): ReserveSnapshot {
  return {
    asset: WETH,
    aTokenBalance: 0n,
    variableDebt: 0n,
    stableDebt: 0n,
    usageAsCollateral: false,
    ...partial,
  };
}

test("isLiquidatable: only HF in (0, 1e18)", () => {
  assert.equal(isLiquidatable(HF_ONE - 1n), true);
  assert.equal(isLiquidatable(1n), true);
  assert.equal(isLiquidatable(HF_ONE), false);
  assert.equal(isLiquidatable(HF_ONE + 1n), false);
  assert.equal(isLiquidatable(0n), false);
  assert.equal(isLiquidatable(HF_NO_DEBT), false);
});

test("maxCloseableDebt: 100% below 0.95, 50% at/above", () => {
  const debt = 48_916_000_000n; // 48,916 USDC
  assert.equal(maxCloseableDebt(debt, HF_FULL_CLOSE_BELOW - 1n), debt);
  assert.equal(maxCloseableDebt(debt, HF_FULL_CLOSE_BELOW), debt / 2n);
  assert.equal(maxCloseableDebt(debt, HF_ONE - 1n), debt / 2n);
  assert.equal(maxCloseableDebt(0n, 0n), 0n);
  // Odd debt rounds down, never up.
  assert.equal(maxCloseableDebt(101n, HF_ONE - 1n), 50n);
});

test("debtToCover: min of Aave cap and our balance", () => {
  const debt = 48_916_000_000n;
  // Deep crash: full debt closeable, balance larger than debt.
  assert.equal(debtToCover(debt, HF_FULL_CLOSE_BELOW - 1n, 60_000_000_000n), debt);
  // Balance smaller than the closeable amount -> cover what we hold.
  assert.equal(
    debtToCover(debt, HF_FULL_CLOSE_BELOW - 1n, 25_000_000_000n),
    25_000_000_000n,
  );
  // Shallow zone: 50% cap binds before balance here.
  assert.equal(
    debtToCover(debt, HF_ONE - 1n, 60_000_000_000n),
    24_458_000_000n,
  );
  // Zero balance -> nothing to send.
  assert.equal(debtToCover(debt, 0n, 0n), 0n);
});

test("pickCollateral: first preferred reserve that backs the position", () => {
  const candidates = [
    reserve({ asset: ERLST, aTokenBalance: 0n, usageAsCollateral: true }),
    reserve({ asset: WETH, aTokenBalance: 31n * 10n ** 18n, usageAsCollateral: true }),
  ];
  assert.equal(pickCollateral(candidates), WETH);
  // Preference order wins when both are held.
  candidates[0]!.aTokenBalance = 5n * 10n ** 18n;
  assert.equal(pickCollateral(candidates), ERLST);
  // aToken held but not flagged as collateral does not count.
  candidates[0]!.usageAsCollateral = false;
  assert.equal(pickCollateral(candidates), WETH);
  // Nothing usable.
  assert.equal(
    pickCollateral([reserve({ asset: ERLST, aTokenBalance: 0n })]),
    null,
  );
});

test("totalDebtUnits: variable + stable", () => {
  const r = reserve({ asset: USDC, variableDebt: 400n, stableDebt: 7n });
  assert.equal(totalDebtUnits(r), 407n);
});

test("hfToLog: compact HF, -1 sentinel for no-debt", () => {
  assert.equal(hfToLog(HF_NO_DEBT), "-1");
  assert.equal(hfToLog(1581000000000000000n), "158100000"); // 1.581 * 1e8
  assert.equal(hfToLog(HF_ONE), "100000000");
  assert.equal(hfToLog(0n), "0");
});

test("hfInWarnBand: approaching liquidation but not yet liquidatable", () => {
  const warn = 11n * 10n ** 17n; // warn below HF 1.1
  assert.equal(hfInWarnBand(105n * 10n ** 16n, warn), true); // 1.05
  assert.equal(hfInWarnBand(HF_ONE - 1n, warn), false); // already liquidatable
  assert.equal(hfInWarnBand(2n * HF_ONE, warn), false); // healthy
  assert.equal(hfInWarnBand(HF_NO_DEBT, warn), false);
});
