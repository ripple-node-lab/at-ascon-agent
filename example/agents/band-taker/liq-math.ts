// liq-math.ts — pure sizing/decision logic for the Aave liquidation watcher.
// No RPC access; every input is a decoded bigint so the unit tests can pin the
// exact behaviour the live loop relies on.
// Run tests: node --import tsx --test example/agents/band-taker/liq-math.test.ts

// Aave v3 constants (WAD = 1e18 fixed point for health factor).
export const HF_ONE = 10n ** 18n;
// CLOSE_FACTOR_HF_THRESHOLD: below this the whole debt may be covered in one
// call; at or above it only half the outstanding debt is closeable.
export const HF_FULL_CLOSE_BELOW = 95n * 10n ** 16n; // 0.95e18
// Aave encodes "no borrows" as type(uint256).max, not 0.
export const HF_NO_DEBT = (1n << 256n) - 1n;

export interface AccountData {
  totalCollateralUsd8: bigint;
  totalDebtUsd8: bigint;
  availableBorrowsUsd8: bigint;
  liquidationThresholdBps: bigint;
  ltvBps: bigint;
  healthFactor: bigint;
}

export interface TargetConfig {
  user: `0x${string}`;
  label: string;
  // Optional per-target overrides; fall back to process defaults when absent.
  debtAsset?: `0x${string}`;
  collaterals?: `0x${string}`[];
}

export interface ReserveSnapshot {
  asset: `0x${string}`;
  aTokenBalance: bigint;
  variableDebt: bigint;
  stableDebt: bigint;
  usageAsCollateral: boolean;
}

// healthFactor is in WAD. A position is liquidatable below 1.0; the
// type(uint256).max sentinel (no debt) and anything >= HF_ONE are safe.
export function isLiquidatable(hf: bigint): boolean {
  return hf > 0n && hf < HF_ONE;
}

// Below HF_FULL_CLOSE_BELOW Aave allows covering 100% of the debt in one call;
// in [0.95, 1.0) only the default 50% close factor applies.
export function maxCloseableDebt(debtUnits: bigint, hf: bigint): bigint {
  if (debtUnits <= 0n) return 0n;
  if (hf < HF_FULL_CLOSE_BELOW) return debtUnits;
  // Round the 50% close DOWN so debtToCover never overshoots the cap when the
  // debt accrues a little interest between our read and the mined tx.
  return debtUnits / 2n;
}

// What we actually send as debtToCover: the Aave cap, bounded by our debt-token
// balance. Pool pulls exactly debtToCover via transferFrom, so covering more
// than `balanceUnits` reverts.
export function debtToCover(
  debtUnits: bigint,
  hf: bigint,
  balanceUnits: bigint,
): bigint {
  const cap = maxCloseableDebt(debtUnits, hf);
  return cap < balanceUnits ? cap : balanceUnits;
}

// Pick the collateral reserve to seize: first candidate (caller's preference
// order — highest liquidation bonus first) that actually backs the position.
export function pickCollateral(
  candidates: ReserveSnapshot[],
): `0x${string}` | null {
  for (const r of candidates) {
    if (r.usageAsCollateral && r.aTokenBalance > 0n) return r.asset;
  }
  return null;
}

// Total debt the target owes in the debt reserve (variable + stable borrow).
export function totalDebtUnits(debtReserve: ReserveSnapshot): bigint {
  return debtReserve.variableDebt + debtReserve.stableDebt;
}

// HF in USD8-style compact form for the JSONL log: hf * 1e8, clamped so the
// no-debt sentinel does not produce a 77-digit field. -1 means "no debt".
export function hfToLog(hf: bigint): string {
  if (hf >= HF_NO_DEBT - 1n) return "-1";
  // hf * 1e8 with truncation; 6 decimals of precision is plenty for telemetry.
  return (hf / 10n ** 10n).toString();
}

// True when the watcher should warn (approaching liquidation) — used for the
// edge-triggered liq-warn event.
export function hfInWarnBand(hf: bigint, warnBelow: bigint): boolean {
  return hf > 0n && hf >= HF_ONE && hf < warnBelow;
}

// How many blocks to wait before the next health-factor sample. While every
// tracked HF sits comfortably above `slowMinHf` the watcher only needs to
// catch a move INTO the danger band, not the race itself — HF only drops when
// an oracle reprices or debt accrues, both bounded per block — so it can
// sample every `slowEvery` blocks and skip the per-target reads that were
// the last large source of gateway rate-limit errors. At or below the slow
// threshold (or on a failed read, when a liquidation could be hiding) it
// returns to every-block sampling so the first-come race is never slept
// through. slowEvery <= 1 disables the throttle (always 1).
export function sampleGapBlocks(
  minHf: bigint | undefined,
  slowMinHf: bigint,
  slowEvery: bigint,
): bigint {
  if (slowEvery <= 1n) return 1n;
  if (minHf === undefined || minHf < slowMinHf) return 1n;
  return slowEvery;
}
