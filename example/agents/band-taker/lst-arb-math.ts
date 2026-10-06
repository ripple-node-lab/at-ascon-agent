// lst-arb-math.ts — pure math for the LST mint -> pool-sell micro-arb leg in
// executor-runner.ts. Same convention as stable-math.ts / edge-math.ts:
// scalar bigint math, USD carried as 8 decimals (USD8), no chain access — the
// runner feeds it quotes and it produces sizes and on-chain floors.
//
// The leg runs the LST_ENABLED buy backwards. The same vault + stableswap pair
// prices LST two ways: the vault mints shares at convertToAssets (an ERC4626
// deposit — instant, feeless, rate ~1.0042 WETH/LST) while the pool's implied
// price drifts with flow. When the pool pays more WETH per LST than the vault
// rate plus gas, deposit WETH into the vault and sell the minted shares into
// the pool inside one ArbExecutor.execute — atomic, so a window that closes
// between quote and send reverts to gas cost only.
import { WAD } from "./stable-math.js";

// Parts-per-million scale for the mint-drift buffer below.
export const LST_ARB_DRIFT_SCALE = 1_000_000n;

// Shares the vault mints for wethIn at rateWad (= convertToAssets(1e18), WETH
// per share): shares = wethIn / rate. The eval reads convertToShares on-chain
// for the exact quote; this models the same floor-division for tests and the
// startup funding target.
export function lstArbMintOut(wethIn: bigint, rateWad: bigint): bigint {
  if (wethIn <= 0n || rateWad <= 0n) return 0n;
  return (wethIn * WAD) / rateWad;
}

// Sell size for the pool exchange: the quoted mint discounted by driftPpm so a
// vault-rate accrual landing between quote and send trims the fill instead of
// reverting it. One rate tick is ~1e-6 of the mint (convertToAssets moved
// 1.004280 -> 1.004281 over ~200 blocks), so the default 10 ppm covers ~10
// ticks at a cost far below the edge. Shares not sold sweep back to the owner
// inside the same execute — the buffer costs the edge on the dust only.
// A negative buffer is meaningless (it would sell shares the executor does
// not hold) — treated as no buffer.
export function lstArbSellDx(minted: bigint, driftPpm: bigint): bigint {
  if (minted <= 0n) return 0n;
  if (driftPpm <= 0n) return minted;
  if (driftPpm >= LST_ARB_DRIFT_SCALE) return 0n;
  return (minted * (LST_ARB_DRIFT_SCALE - driftPpm)) / LST_ARB_DRIFT_SCALE;
}

// Gross edge of a sell quote over the leg's USD8 cost basis (USDC pulled at
// $1, or WETH pulled valued at the fair feed). Signed — a negative return
// means the pool pays under the mint cost and the leg must not fire.
export function lstArbEdgeUsd8(
  sellOut: bigint,
  wethFair: bigint,
  notionalUsd8: bigint,
): bigint {
  return (sellOut * wethFair) / WAD - notionalUsd8;
}

// Ceil(floorUsd8 -> WETH at the fair feed). Used for the exchange's minOut
// addend and, over the pull's cost basis, the execute() minProfit — it rounds
// up like lstFloorUnits so integer dust cannot pull the fill under the floor.
export function lstArbWethFloor(
  floorUsd8: bigint,
  wethFair: bigint,
): bigint {
  if (floorUsd8 <= 0n || wethFair <= 0n) return 0n;
  return (floorUsd8 * WAD + wethFair - 1n) / wethFair;
}
