// eusd-mint-math.ts — pure sizing/decision logic for the EUSD_MINT lane in
// executor-runner.ts. Same convention as sweep-math.ts / stable-math.ts:
// bigint only, no chain access — the runner feeds it quotes and it produces
// the mint size, the required WETH collateral, and the fire verdict.
// Run tests: node --import tsx --test example/agents/band-taker/eusd-mint-math.test.ts
//
// The lane is the inverse of eusd-redeem: when eUSD trades ABOVE $1 on the
// eUSD/USDC stableswap pool by more than fees + margin, drawing eUSD at par
// through Liquity's openTrove and selling it into the pool pockets the
// premium. The cost is the one-time borrowing fee (charged on the draw as
// part of the booked debt) plus the WETH collateral locked in the trove.
//
// Booked debt vs draw: BorrowerOperations books debt + borrowingFee +
// LUSD_GAS_COMPENSATION (200 eUSD on the current devnet) as the Trove's debt,
// and that composite is what ICR sorts on and what MIN_NET_DEBT (1,800 eUSD)
// checks. Only `debt` is minted to the owner — the fee and gas compensation
// are bookkeeping inside the Trove.

export const WAD = 10n ** 18n;
export const BPS = 10_000n;
// Liquity v1's MIN_NET_DEBT — openTrove reverts below it, so a size that
// cannot clear it is a wasted estimate, not a candidate.
export const MIN_NET_DEBT_WEI = 1_800n * WAD;
// NICR precision used by sortedTroves.findInsertPosition (coll * 1e20 / debt).
export const NICR_ONE = 10n ** 20n;

// eUSD is 18dp, USDC 6dp: par in pool terms is eusdWei / 1e12 USDC units.
export const EUSD_PER_USDC = 10n ** 12n;

// Signed premium of a sell quote in bps of par: (usdcOut*1e12 - eusdIn)/eusdIn.
// Positive means eUSD trades above $1 on the pool for this size (get_dy is
// already net of the pool's swap fee — the caller's threshold is on top).
export function mintPremiumBps(usdcOut: bigint, eusdInWei: bigint): bigint {
  if (eusdInWei <= 0n) return 0n;
  return ((usdcOut * EUSD_PER_USDC - eusdInWei) * BPS) / eusdInWei;
}

// What the Trove books for a draw of `debtEusdWei`: + borrowing fee + the
// gas-compensation reserve (returned on close, but a debt until then).
export function compositeDebtWei(
  debtEusdWei: bigint,
  borrowFeeWei: bigint,
  gasCompWei: bigint,
): bigint {
  return debtEusdWei + borrowFeeWei + gasCompWei;
}

// Collateral a composite debt needs at ethPriceWad (USD/ETH, 18dp) to sit at
// mcrWad scaled up by safetyBps (e.g. MCR 1.1e18 x 15000 bps → ~165% ICR).
// Rounds up — a floor here would under-collateralize by a wei.
export function collForCompositeWei(
  compositeWei: bigint,
  ethPriceWad: bigint,
  mcrWad: bigint,
  safetyBps: bigint,
): bigint {
  if (compositeWei <= 0n || ethPriceWad <= 0n) return 0n;
  const num = compositeWei * mcrWad * safetyBps;
  const den = ethPriceWad * BPS;
  return (num + den - 1n) / den;
}

// Largest draw `wethWei` of collateral supports at the target ratio, given
// the fee rate (fee/draw, WAD — borrowing fees are linear in the draw) and the
// flat gas compensation. 0 when the collateral cannot cover even the reserve
// plus a minimum draw.
export function maxDebtForCollWei(
  wethWei: bigint,
  ethPriceWad: bigint,
  mcrWad: bigint,
  safetyBps: bigint,
  gasCompWei: bigint,
  feeRateWad: bigint,
): bigint {
  if (wethWei <= 0n || ethPriceWad <= 0n) return 0n;
  // collBudget in debt terms: wethWei*price = composite*mcr*safety/BPS
  const maxCompositeWei = (wethWei * ethPriceWad * BPS) / (mcrWad * safetyBps);
  if (maxCompositeWei <= gasCompWei) return 0n;
  return ((maxCompositeWei - gasCompWei) * WAD) / (WAD + feeRateWad);
}

// The Trove's NICR for sortedTroves.findInsertPosition: coll * 1e20 / debt on
// the COMPOSITE debt (the number the list sorts on — hinting off the draw
// alone puts the insert in the wrong place and the tx pays to walk).
export function nicrWei(collWei: bigint, compositeWei: bigint): bigint {
  if (compositeWei <= 0n) return 0n;
  return (collWei * NICR_ONE) / compositeWei;
}

// openTrove reverts unless the composite debt clears MIN_NET_DEBT — a
// collateral-poor wallet can have its size capped under the floor, which is a
// skip, not a revert.
export function clearsMinNetDebt(compositeWei: bigint): boolean {
  return compositeWei >= MIN_NET_DEBT_WEI;
}

export type MintVerdict =
  | { fire: true; debtEusdWei: bigint; compositeWei: bigint; collWei: bigint }
  | { fire: false; reason: "no-weth" | "below-min-debt" | "under-threshold" };

// Size and gate a mint: draw is capped by EUSD_MINT_MAX_USD (as eUSD wei —
// eUSD is minted at par, so the USD cap maps 1:1) and by the collateral the
// owner's WETH can post at the target ratio. The pool quote must clear
// minBps over par after the swap fee already inside get_dy.
export function mintSizeVerdict(input: {
  wethWei: bigint;
  ethPriceWad: bigint;
  mcrWad: bigint;
  safetyBps: bigint;
  gasCompWei: bigint;
  feeRateWad: bigint;
  maxUsdWei: bigint;
  usdcOut: bigint;
  minBps: bigint;
}): MintVerdict {
  const capByColl = maxDebtForCollWei(
    input.wethWei,
    input.ethPriceWad,
    input.mcrWad,
    input.safetyBps,
    input.gasCompWei,
    input.feeRateWad,
  );
  const debtEusdWei =
    input.maxUsdWei < capByColl ? input.maxUsdWei : capByColl;
  if (debtEusdWei <= 0n) return { fire: false, reason: "no-weth" };
  const borrowFeeWei = (debtEusdWei * input.feeRateWad) / WAD;
  const compositeWei = compositeDebtWei(debtEusdWei, borrowFeeWei, input.gasCompWei);
  if (!clearsMinNetDebt(compositeWei)) {
    return { fire: false, reason: "below-min-debt" };
  }
  if (mintPremiumBps(input.usdcOut, debtEusdWei) <= input.minBps) {
    return { fire: false, reason: "under-threshold" };
  }
  const collWei = collForCompositeWei(
    compositeWei,
    input.ethPriceWad,
    input.mcrWad,
    input.safetyBps,
  );
  return { fire: true, debtEusdWei, compositeWei, collWei };
}
