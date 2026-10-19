// Multi-pair bundle helpers (ARB_MULTI_PAIR): env parsing and the
// pick-or-skip decision for merging several cleared pair plans into one
// execute(). The runner keeps the estimate/simulate leg work; this module
// only decides WHICH plans may share a tx and whether the wallet can pull
// the summed principal.
//
// Stealth note: the bundle only forms from candidates that already cleared
// their own net gate, so enabling the flag never creates a new tx shape on
// quiet blocks — it only merges sends that would have happened anyway.

export interface MultiPairEnv {
  enabled: boolean;
  maxPairs: number;
}

export function parseMultiPairEnv(env: {
  ARB_MULTI_PAIR?: string;
  ARB_MULTI_PAIR_MAX?: string;
}): MultiPairEnv {
  const enabled = env.ARB_MULTI_PAIR === "1";
  const raw = Number(env.ARB_MULTI_PAIR_MAX ?? "2");
  // 2..8 inclusive; malformed or out-of-range falls back to the default
  // pair cap. A bundle of 1 is meaningless and 9+ risks the 10M gas budget.
  const maxPairs =
    enabled && Number.isFinite(raw) ? Math.max(2, Math.min(8, Math.floor(raw))) : 2;
  return { enabled, maxPairs };
}

export type MultiPairSelection<T> =
  | { ok: false; reason: "not-enough-pairs" | "owner-usdc-below-pull" }
  | { ok: true; picked: T[]; pull: bigint };

// Decide which plans form the bundle. plans are pre-sorted best-first by
// the caller. `pull` = usdcIn * picked.length must fit ownerUsdc.
export function selectBundle<T>(
  plans: readonly T[],
  usdcIn: bigint,
  ownerUsdc: bigint,
  cfg: MultiPairEnv,
): MultiPairSelection<T> {
  if (!cfg.enabled || plans.length < 2) {
    return { ok: false, reason: "not-enough-pairs" };
  }
  // Cap by what the wallet can actually fund: a cap wider than the
  // affordable count must shrink the bundle, not reject it outright.
  // usdcIn is never 0 from the caller, but guard the division anyway.
  const affordable = usdcIn === 0n ? BigInt(cfg.maxPairs) : ownerUsdc / usdcIn;
  const n = BigInt(plans.length) < BigInt(cfg.maxPairs)
    ? BigInt(plans.length)
    : BigInt(cfg.maxPairs);
  const count = n < affordable ? n : affordable;
  if (count < 2n) {
    return { ok: false, reason: "owner-usdc-below-pull" };
  }
  const picked = plans.slice(0, Number(count));
  return { ok: true, picked, pull: usdcIn * count };
}
