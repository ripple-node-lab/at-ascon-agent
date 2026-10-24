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
  sampleGapBlocks,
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

test("isLiquidatable: deep crash and just-under-sentinel HF", () => {
  assert.equal(isLiquidatable(HF_FULL_CLOSE_BELOW - 1n), true); // 0.949…
  assert.equal(isLiquidatable(1n), true); // ~0 HF — flat broke
  // A huge but real HF is still not the sentinel — but isLiquidatable only
  // cares about <1.0, so both shapes answer false.
  assert.equal(isLiquidatable(HF_NO_DEBT - 1n), false);
});

test("maxCloseableDebt: boundary and dust edges", () => {
  const debt = 48_916_000_000n;
  // Deepest crash: HF ~0 still allows the full close.
  assert.equal(maxCloseableDebt(debt, 0n), debt);
  // One wei of debt in the 50% zone rounds to zero — the fire path then
  // skips it under the minCover floor, never sending a dust cover.
  assert.equal(maxCloseableDebt(1n, HF_ONE - 1n), 0n);
  assert.equal(maxCloseableDebt(3n, HF_ONE - 1n), 1n);
});

test("debtToCover: exact-boundary and balance-binds cases", () => {
  const debt = 48_916_000_000n;
  // Balance exactly at the cap -> cover = cap (not cap-1, not balance+).
  assert.equal(
    debtToCover(debt, HF_FULL_CLOSE_BELOW - 1n, debt),
    debt,
  );
  // One wei under the cap -> cover = balance.
  assert.equal(
    debtToCover(debt, HF_FULL_CLOSE_BELOW - 1n, debt - 1n),
    debt - 1n,
  );
  // 50% zone where the balance binds before the cap.
  assert.equal(
    debtToCover(debt, HF_ONE - 1n, 10_000_000_000n),
    10_000_000_000n,
  );
  // Dust debt in the 50% zone -> nothing worth sending.
  assert.equal(debtToCover(1n, HF_ONE - 1n, 10_000_000_000n), 0n);
});

test("pickCollateral: empty list, late hit, flag-without-balance", () => {
  assert.equal(pickCollateral([]), null);
  // Only the last of three candidates backs the position.
  const three = [
    reserve({ asset: ERLST }),
    reserve({ asset: USDC, usageAsCollateral: true, aTokenBalance: 0n }),
    reserve({ asset: WETH, usageAsCollateral: true, aTokenBalance: 7n }),
  ];
  assert.equal(pickCollateral(three), WETH);
  // Every candidate flagged but zero balance on all -> nothing to seize.
  assert.equal(
    pickCollateral([
      reserve({ asset: ERLST, usageAsCollateral: true, aTokenBalance: 0n }),
      reserve({ asset: WETH, usageAsCollateral: true, aTokenBalance: 0n }),
    ]),
    null,
  );
});

test("totalDebtUnits: variable-only, stable-only, empty", () => {
  assert.equal(
    totalDebtUnits(reserve({ variableDebt: 123n })),
    123n,
  );
  assert.equal(totalDebtUnits(reserve({ stableDebt: 45n })), 45n);
  assert.equal(totalDebtUnits(reserve({})), 0n);
});

test("hfToLog: clamp boundary, truncation, real observed value", () => {
  // One wei under the sentinel still clamps — the field stays narrow.
  assert.equal(hfToLog(HF_NO_DEBT - 1n), "-1");
  // The exact HF measured on the fork E2E (HF 0.9779…) pins the format.
  assert.equal(hfToLog(977_948_466_072_103_735n), "97794846");
  // Tiny HF truncates to "0" rather than emitting decimals.
  assert.equal(hfToLog(5_000_000_000n), "0");
  // A large-but-real HF is not clamped (only the sentinel region is).
  assert.equal(hfToLog(100n * HF_ONE), "10000000000");
});

test("hfInWarnBand: band edges and misconfigured warn threshold", () => {
  const warn = 11n * 10n ** 17n; // 1.1
  // hf == warnBelow is not in the band (strict upper bound).
  assert.equal(hfInWarnBand(warn, warn), false);
  // hf exactly 1.0 is the first value inside the band.
  assert.equal(hfInWarnBand(HF_ONE, warn), true);
  assert.equal(hfInWarnBand(0n, warn), false);
  // warn <= 1.0 misconfiguration makes the band empty, never misfires.
  assert.equal(hfInWarnBand(HF_ONE, HF_ONE), false);
  assert.equal(hfInWarnBand(2n * HF_ONE, HF_ONE), false);
});

test("sampleGapBlocks: calm widens, danger/failure/override stays every-block", () => {
  const slowMin = 13n * 10n ** 17n; // 1.3
  // Calm: minHf at/above the threshold widens the gap to slowEvery.
  assert.equal(sampleGapBlocks(slowMin, slowMin, 4n), 4n);
  assert.equal(sampleGapBlocks(2n * HF_ONE, slowMin, 4n), 4n);
  // No-debt sentinel is safely calm.
  assert.equal(sampleGapBlocks(HF_NO_DEBT, slowMin, 4n), 4n);
  // Under the threshold: back to every block — the race needs full cadence.
  assert.equal(sampleGapBlocks(slowMin - 1n, slowMin, 4n), 1n);
  assert.equal(sampleGapBlocks(99n * 10n ** 16n, slowMin, 4n), 1n); // 0.99
  // All reads failed: a liquidation could be hiding — stay fast.
  assert.equal(sampleGapBlocks(undefined, slowMin, 4n), 1n);
  // slowEvery <= 1 disables the throttle entirely.
  assert.equal(sampleGapBlocks(2n * HF_ONE, slowMin, 1n), 1n);
  assert.equal(sampleGapBlocks(2n * HF_ONE, slowMin, 0n), 1n);
});
