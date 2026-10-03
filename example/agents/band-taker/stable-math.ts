// stable-math.ts — pure unit conversion for the stable legs in executor-runner.ts:
// the eUSD redemption loop (AtomicRedeem flash loop) and the LST pool-discount leg.
// Same convention as edge-math.ts: scalar bigint math, USD carried as 8 decimals
// (USD8), no chain access — the runner feeds it quotes and it produces sizes and
// on-chain floors.
//
//   WAD        10^18 — the wad scale Liquity fees and the LST vault rate use.
//   usd8PerLst USD8 per whole LST at the vault rate: convertToAssets(1e18) is WETH
//              per LST (18dp); times the WETH fair feed (USD8/WETH) gives the LST
//              mark the scorer credits (the queue leg exits at the vault rate).

export const WAD = 10n ** 18n;

// Liquity's baseRate bump divisor: _updateBaseRateFromRedemption runs before the
// fee is charged inside the same tx, so the rate a redemption actually pays
// includes its own bump (verified in the vendored TroveManager, BETA=2).
export const REDEMPTION_BETA = 2n;

// ---- eUSD redemption leg ---------------------------------------------------

// This redemption's own contribution to the baseRate before the fee is taken.
export function redeemOwnBumpWad(eusdOut: bigint, supplyWei: bigint): bigint {
  if (supplyWei <= 0n) return 0n;
  return (eusdOut * WAD) / supplyWei / REDEMPTION_BETA;
}

// The fee rate (wad) the redemption is charged: the decayed base rate plus this
// redemption's own bump, capped at 1 — the same bound AtomicRedeem feeds
// maxFeePercentage.
export function redeemFeeWad(
  rateWad: bigint,
  eusdOut: bigint,
  supplyWei: bigint,
): bigint {
  const fee = rateWad + redeemOwnBumpWad(eusdOut, supplyWei);
  return fee > WAD ? WAD : fee;
}

// ETH the redemption pays out: eusdOut * (1 - feeWad) / priceWad, where priceWad
// is the Liquity oracle's USD-per-ETH (18dp).
export function redeemEthWei(
  eusdOut: bigint,
  feeWad: bigint,
  priceWad: bigint,
): bigint {
  if (priceWad <= 0n) return 0n;
  return (eusdOut * (WAD - feeWad)) / priceWad;
}

// USDC the flash loan must be repaid: principal plus premium. The headroom
// mirrors AtomicRedeem's own bound — a premium read that landed low must not let
// a fill through below real repayment.
export function redeemOwedUsdc(
  usdcIn: bigint,
  premiumBps: bigint,
  headroomBps: bigint,
): bigint {
  return usdcIn + (usdcIn * (premiumBps + headroomBps)) / 10_000n;
}

// Slippage bound (min_dy) for the USDC -> eUSD pool leg, in eUSD units.
export function eusdMinDy(eusdOut: bigint, slippageBps: bigint): bigint {
  return (eusdOut * (10_000n - slippageBps)) / 10_000n;
}

// ---- LST discount leg ------------------------------------------------------

// USD8 value of one whole LST at the vault rate: rateWad is WETH per LST (18dp,
// convertToAssets(1e18)) and wethFairUsd8 is USD8 per whole WETH.
export function lstUsd8PerLst(rateWad: bigint, wethFairUsd8: bigint): bigint {
  return (rateWad * wethFairUsd8) / WAD;
}

// LST units (18dp) the execute() minProfit floor must assert so a landed fill is
// worth at least (notionalUsd8 + floorUsd8) at the vault rate — the mark the
// scorer credits through the withdrawal queue. Rounds UP so a fill exactly at
// the floor still covers the required value.
export function lstFloorUnits(
  notionalUsd8: bigint,
  floorUsd8: bigint,
  usd8PerLst: bigint,
): bigint {
  if (usd8PerLst <= 0n) return 0n;
  return ((notionalUsd8 + floorUsd8) * WAD + usd8PerLst - 1n) / usd8PerLst;
}

// Gross mark-to-vault-rate edge of a quoted LST out for a leg whose notional is
// notionalUsd8. Positive = the pool sells LST below the vault rate.
export function lstEdgeUsd8(
  lstOut: bigint,
  usd8PerLst: bigint,
  notionalUsd8: bigint,
): bigint {
  return (lstOut * usd8PerLst) / WAD - notionalUsd8;
}

// WETH that buys lstUnits whole LST at the vault rate (used to size the leg and
// its bounded WETH pull allowance).
export function lstWethForUnits(lstUnits: bigint, rateWad: bigint): bigint {
  return (lstUnits * rateWad) / WAD;
}

// Whether the withdrawal queue can still pay at the vault rate: the scorer marks
// held LST at the pool's exit quote, not par, once blockNumber + queueDelay
// passes the run's horizon (and under congestion, when the vault's own estimate
// grows past the operator's bound). horizon <= 0 disables the horizon check;
// equality is reachable, matching the scorer's `<=`.
export function lstQueueOk(
  queueDelay: bigint,
  maxBlocks: bigint,
  block: bigint,
  horizon: bigint,
): boolean {
  if (queueDelay > maxBlocks) return false;
  if (horizon > 0n && block + queueDelay > horizon) return false;
  return true;
}
