// fee-cap-math.ts — the global fee-ceiling knob (BAND_FEE_CAP_GWEI) behind
// agent.ts's bundle bids. Same convention as the other *-math.ts helpers:
// scalar bigint math only, no chain access, so the cap layering is
// unit-testable without an observation.
//
// Why a knob at all: blocks order by maxFeePerGas but the chain CHARGES THE
// WHOLE BID — fee x gas is fully collected, not market-clearing — so every wei
// the cap allows is paid on every send even when rival bundles clear at
// ~0.1-0.2 gwei. The knob lowers the ceiling the bid can reach; the profit-share
// bid formula, the thin-regime cap, and bandFeeWei's affordability clamp are
// untouched. agent.ts applies it twice per emit: once over the thin/fat cap
// the bid is clamped to, and once on the final emitted feeWei — the second
// pass is what makes it a hard ceiling when the knob sits below
// defaultPriorityFeePerGasWei (validation has no lower bound, so a lower bid
// simply orders later on this baseFee~0 chain).

// Knob parse: gwei float -> wei ceiling. Non-positive or non-finite is the
// disabled state (0n), so an unset/0 env reproduces current behavior
// byte-for-byte.
export function feeCapKnobWei(gwei: number): bigint {
  return Number.isFinite(gwei) && gwei > 0
    ? BigInt(Math.round(gwei * 1e9))
    : 0n;
}

// Layered ceiling: the knob only ever tightens the value it wraps (the
// thin/fat cap, or the emitted fee after bandFeeWei) — a knob at or above it
// changes nothing, and 0n disables the knob entirely.
export function feeCapWei(existingCapWei: bigint, knobWei: bigint): bigint {
  return knobWei > 0n && knobWei < existingCapWei ? knobWei : existingCapWei;
}
