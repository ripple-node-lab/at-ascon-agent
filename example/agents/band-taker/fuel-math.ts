// fuel-math.ts — pure predicates for the low-ETH fuel guard in
// executor-runner.ts. Same convention as edge-math.ts / stable-math.ts:
// scalar bigint math only, no chain access — the runner feeds it the owner
// EOA's balance and it decides whether sends may proceed and how much WETH a
// 0-gwei self-rescue should unwrap.
//
// The guard exists because every send in this runner signs a nonzero fee
// (min(5 gwei cap, baseFee + bid)), so once the tank runs dry every tx is
// rejected "gas cost exceeds balance" — including the sleeve-guard unwind
// that protects the inventory in a crash. Below the floor the runner pauses
// discretionary sends, keeps the guard's unwind live, and unwraps WETH at
// 0 gwei (free on a baseFee=0 chain) to cover the gap until the external
// watchdog's refuel lands.

// Whether the fuel floor is satisfied. A non-positive floor means the guard
// is disabled and always reports ok; otherwise a real zero balance correctly
// reads as low — it IS the empty tank this guard exists for.
export function fuelOkAt(ethWei: bigint, minWei: bigint): boolean {
  return minWei <= 0n || ethWei >= minWei;
}

// ETH shortfall to the refuel target: 0 once the balance already covers it.
export function deficitToTargetWei(ethWei: bigint, targetWei: bigint): bigint {
  return targetWei > ethWei ? targetWei - ethWei : 0n;
}

// WETH the self-rescue should unwrap: the smaller of the inventory and the
// deficit, so the rescue takes only the gas it needs and leaves the rest of
// the sleeve tradable. 0 means there is nothing to send.
export function refuelAmountWei(wethWei: bigint, deficitWei: bigint): bigint {
  return wethWei < deficitWei ? wethWei : deficitWei;
}

// Segment lookup kept pure so the runner's WETH resolution is unit-testable.
// The fuel refuel resolves the WETH market against the UNFILTERED segment —
// ARB_BASES scoping (e.g. a WBTC-only lane) removes WETH from `segment`, and
// resolving there would silently disable the in-runner unwrap even though the
// EOA still holds WETH it could burn for gas.
export function findMarket<T extends { base: string }>(
  markets: readonly T[],
  base: string,
): T | undefined {
  return markets.find((m) => m.base === base);
}

// Whether an interval-gated action fires this block: true once `interval`
// blocks have passed since `last` (seed `last` to a negative sentinel so the
// first block fires immediately, matching the gmx-watch-error convention).
export function intervalDue(
  block: bigint,
  last: bigint,
  interval: bigint,
): boolean {
  return block - last >= interval;
}
