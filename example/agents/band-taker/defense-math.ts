// Pure decision helpers for the defensive knobs (ARB_PREFLIGHT_CHECK,
// ARB_REVERT_TRIP / ARB_REVERT_MUTE_BLOCKS). Extracted into *-math.ts form so
// the gating matrix is unit-testable without booting the runner —
// executor-runner.ts runs main() at import, so anything worth testing must
// live in a module that doesn't (same convention as fee-cap-math.ts et al).

import type { Address } from "viem";

// ---- preflight gating -------------------------------------------------------

// Which stable-leg feature flags are on for this run. The probe set an
// enabled leg needs is disjoint from the others': a lst-arb-only run must not
// be blocked by a missing Liquity address it will never touch.
export interface StableLegFlags {
  redeemEnabled: boolean;
  slowEnabled: boolean;
  lstEnabled: boolean;
  lstArbEnabled: boolean;
}

export interface StableProbePlan {
  // eusd / eusdPool / troveManager / priceFeed / redemptionHelper probes.
  redeemOrSlow: boolean;
  // lstVault / lstPool probes.
  lstOn: boolean;
  // aavePool code probe + the AtomicRedeem constructor-map pin.
  atomicOn: boolean;
}

export function stableProbeGroups(legs: StableLegFlags): StableProbePlan {
  return {
    redeemOrSlow: legs.redeemEnabled || legs.slowEnabled,
    lstOn: legs.lstEnabled || legs.lstArbEnabled,
    atomicOn: legs.redeemEnabled,
  };
}

// The AtomicRedeem constructor map the preflight pins. Addresses compare
// case-insensitively at the call site; indices are the pool coin indices on
// eusdPool. `weth` is only pinned when the run has a WETH token configured
// (no WETH venue means the redeem leg never runs anyway).
export type AtomicAddrPinFn =
  | "usdc"
  | "eusd"
  | "aavePool"
  | "eusdPool"
  | "helper"
  | "weth";
export type AtomicIndexPinFn = "usdcIndex" | "eusdIndex";

export interface AtomicPinPlan {
  addrPins: readonly { fn: AtomicAddrPinFn; want: Address }[];
  indexPins: readonly { fn: AtomicIndexPinFn; want: number }[];
}

export function atomicPinPlan(
  cfg: {
    eusd: Address;
    aavePool: Address;
    eusdPool: Address;
    redemptionHelper: Address;
    usdcIndex: number;
    eusdIndex: number;
  },
  usdc: Address,
  wethToken?: Address,
): AtomicPinPlan {
  const addrPins = [
    { fn: "usdc" as const, want: usdc },
    { fn: "eusd" as const, want: cfg.eusd },
    { fn: "aavePool" as const, want: cfg.aavePool },
    { fn: "eusdPool" as const, want: cfg.eusdPool },
    { fn: "helper" as const, want: cfg.redemptionHelper },
    ...(wethToken ? [{ fn: "weth" as const, want: wethToken }] : []),
  ];
  return {
    addrPins,
    indexPins: [
      { fn: "usdcIndex", want: cfg.usdcIndex },
      { fn: "eusdIndex", want: cfg.eusdIndex },
    ],
  };
}

// ---- revert-storm breaker ---------------------------------------------------

// Only entry sends count toward the streak. Slow-phase exits (every slow
// phase after the buy) are streak-neutral: they keep firing during a mute
// anyway, so counting their reverts could only mute unrelated entries — it
// cannot stop the bleed it would be reacting to. The held-LST lifecycle sends
// (pool sell / requestWithdraw / claim) are the same kind of close-out, so
// they never advance the streak either.
export function isExitSend(kind: string, phase: unknown): boolean {
  return (
    kind === "lst-exit" ||
    (kind === "slow" && phase !== undefined && phase !== "buy")
  );
}

export interface RevertStreakStep {
  // Streak after this send. Resets to 0 on a successful entry send or when
  // the trip fires.
  streak: bigint;
  // Set only when this send trips the breaker: mute new entries until this
  // block. Caller stores it and emits the revert-mute event.
  muteUntilBlock?: bigint;
}

export function revertStreakStep(opts: {
  status: string;
  exit: boolean;
  streak: bigint;
  trip: bigint;
  muteBlocks: bigint;
  blockNumber: bigint;
}): RevertStreakStep {
  if (opts.trip <= 0n || opts.exit) return { streak: opts.streak };
  if (opts.status === "success") return { streak: 0n };
  const streak = opts.streak + 1n;
  if (streak >= opts.trip) {
    return { streak: 0n, muteUntilBlock: opts.blockNumber + opts.muteBlocks };
  }
  return { streak };
}

// The ranked-entry gate: muted while strictly below the trip's expiry block.
export function muteActive(
  trip: bigint,
  blockNumber: bigint,
  muteUntilBlock: bigint,
): boolean {
  return trip > 0n && blockNumber < muteUntilBlock;
}

// Aave V3 ReserveConfiguration bits that revert a flashLoanSimple: V3's
// validateFlashloan requires active + not-paused + flashLoanEnabled —
// frozen reserves still flash (only supply/borrow are gated). The lane
// reads the same getReserveData tuple it resolves its aToken from, so
// the check is free.
export function flashReserveOk(cfg: bigint): boolean {
  const bit = (n: bigint) => ((cfg >> n) & 1n) === 1n;
  return bit(56n) && !bit(60n) && bit(63n);
}
