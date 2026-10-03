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

// Slack on the helper's maxFeePercentage, matching AtomicRedeem's
// FEE_HEADROOM_WAD: the bound already tracks the in-tx rate plus this
// redemption's own bump, so this only absorbs integer rounding and sibling
// activity mined between the rate read and the redeem call.
export const REDEEM_FEE_HEADROOM_WAD = 10n ** 16n;

// Follow-up-tx gas budget for the eusd-redeem-slow entry forecast: the helper
// redeem call, the WETH wrap, and the twocrypto unwind, each sent as its own
// EOA transaction after the buy lands. Only the entry net-gate uses these —
// every landed tx still gets a live estimate*1.3 gas limit at send time.
// Measured on the anvil fork at 2k eUSD (redeem 292-311k, wrap 27.9k, unwind
// 143.5k) and padded ~25% for trove-walk and size variation; env
// EUSD_SLOW_FOLLOW_GAS overrides the sum when the operator wants a different
// bound.
export const SLOW_REDEEM_GAS = 400_000n;
export const SLOW_WRAP_GAS = 40_000n;
export const SLOW_UNWIND_GAS = 180_000n;
export const SLOW_FOLLOW_GAS =
  SLOW_REDEEM_GAS + SLOW_WRAP_GAS + SLOW_UNWIND_GAS;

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

// The maxFeePercentage bound a redeem() call carries: the charged fee (decayed
// base rate plus this redemption's own bump) plus FEE_HEADROOM_WAD, capped at 1
// — the same bound AtomicRedeem computes in-tx for the flash path, handed to
// the helper directly by the slow leg's EOA call.
export function redeemMaxFeeWad(
  rateWad: bigint,
  eusdOut: bigint,
  supplyWei: bigint,
): bigint {
  const fee = redeemFeeWad(rateWad, eusdOut, supplyWei) + REDEEM_FEE_HEADROOM_WAD;
  return fee > WAD ? WAD : fee;
}

// ---- eUSD slow (non-atomic) redemption leg ---------------------------------

// wei of gas spend -> USDC units (6dp) at an INTEGER-USD ETH price — the
// runner's `ARB_ETH_USD` convention (3000, not 8dp). The entry net-gate and
// the restart-resume gate share this so the two can never drift apart.
export function gasWeiToUsdc6(
  gasTotal: bigint,
  maxFeePerGas: bigint,
  ethUsdInt: bigint,
): bigint {
  return (gasTotal * maxFeePerGas * ethUsdInt * 1_000_000n) / WAD;
}

// USDC units (6dp) -> WETH wei at an integer-USD ETH price. Bounds the slow
// leg's WETH -> unwind-pool grant at roughly the max-size notional (3,000
// USDC -> ~1 ETH at $3,000); the runtime approve tops up to the actual
// wrapped balance when the position exceeds the bound.
export function usdc6ToWethWei(usdcUnits: bigint, ethUsdInt: bigint): bigint {
  if (ethUsdInt <= 0n) return 0n;
  return (usdcUnits * 10n ** 12n) / ethUsdInt;
}

// Pool-implied eUSD discount in bps of the USDC input: how much more eUSD the
// pool pays out than the USDC sent in (eUSD is 18dp, USDC 6dp -> 1e12 factor).
// Positive = eUSD trades below $1 on the pool. Notional-based so it is not
// inflated by rounding on small sizes.
export function eusdDiscountBps(eusdOut: bigint, usdcIn: bigint): bigint {
  if (usdcIn <= 0n) return 0n;
  const usdcAsEusd = usdcIn * 10n ** 12n;
  return ((eusdOut - usdcAsEusd) * 10_000n) / usdcAsEusd;
}

// Whether a slow entry must defer to an atomic fire that landed within the
// last `deferBlocks` blocks: both legs harvest the same pool discount, and the
// atomic one's buy already consumed it — the slow leg would chase a stale
// quote into a recovered pool.
export function slowDefersToAtomic(
  block: bigint,
  lastAtomicBlock: bigint,
  deferBlocks: bigint,
): boolean {
  return block - lastAtomicBlock <= deferBlocks;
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
