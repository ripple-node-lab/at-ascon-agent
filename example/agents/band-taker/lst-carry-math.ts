// lst-carry-math.ts — pure unit math for the LST carry-entry leg in
// executor-runner.ts: shares headroom under the hold cap, the WETH input
// bound that keeps a fill inside that cap, and the net-of-gas spread gate
// every candidate entry must clear. Same convention as stable-math.ts:
// scalar bigint math, USD carried as 8 decimals (USD8), no chain access —
// the runner feeds it quotes and it produces bounds and gate decisions.
//
//   WAD        10^18 — the wad scale the LST vault rate and share units use.
//   notionalUsd8  USD8 cost basis of the entry's pull (USDC at $1, WETH at
//              the fair feed).
//   edgeUsd8   gross mark-to-vault-rate edge of the quoted shares over the
//              notional (lstEdgeUsd8 in stable-math.ts).
//   netUsd8    edgeUsd8 minus the leg's gas in USD8 — the number the ranked
//              slot and the on-chain minProfit floor both consume.

import { WAD } from "./stable-math.js";

// Shares headroom under the hold cap; 0 when the owner is at or over it.
export function lstCarryHeadroom(heldUnits: bigint, capUnits: bigint): bigint {
  return capUnits > heldUnits ? capUnits - heldUnits : 0n;
}

// WETH input bound so the bought shares stay inside the remaining hold cap:
// the headroom's value in WETH at the vault rate, capped at the leg's own
// per-entry WETH bound. A discounted fill mints slightly more shares than
// headroom at this bound (the cap is a pacing bound, not an on-chain assert).
export function lstCarryWethBound(
  headroomUnits: bigint,
  rateWad: bigint,
  maxWethWei: bigint,
): bigint {
  const atPar = (headroomUnits * rateWad) / WAD;
  return atPar < maxWethWei ? atPar : maxWethWei;
}

// Net-of-gas spread in bps of the entry's notional: how far the fill's vault-
// rate value beats its cost basis once the send's gas is paid. Negative when
// gas alone exceeds the gross edge; 0 on a degenerate notional.
export function lstCarryNetSpreadBps(
  edgeUsd8: bigint,
  gasUsd8: bigint,
  notionalUsd8: bigint,
): bigint {
  if (notionalUsd8 <= 0n) return 0n;
  return ((edgeUsd8 - gasUsd8) * 10_000n) / notionalUsd8;
}

// The full entry gate: the net-of-gas spread clears minSpreadBps AND the
// absolute net clears minNetUsd8. Both must hold — a spread gate alone would
// pass a dust entry whose net is a rounding error.
export function lstCarryEntryOk(opts: {
  edgeUsd8: bigint;
  gasUsd8: bigint;
  notionalUsd8: bigint;
  minSpreadBps: bigint;
  minNetUsd8: bigint;
}): boolean {
  const netUsd8 = opts.edgeUsd8 - opts.gasUsd8;
  if (netUsd8 < opts.minNetUsd8) return false;
  return (
    lstCarryNetSpreadBps(opts.edgeUsd8, opts.gasUsd8, opts.notionalUsd8) >=
    opts.minSpreadBps
  );
}
