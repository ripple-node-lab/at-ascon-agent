// Same-band revert brake + observed-margin floor — the pure decision helpers
// behind ARB_BAND_REVERT_COOLDOWN_BLOCKS and SEND_MIN_NET_USD.
//
// A reverted band entry cools its exact market x venue(-pair) x direction band
// for N blocks and ratchets the net that band must beat before it is re-quoted;
// a landed send re-opens the band and resets the floor. Keyed narrowly so
// other bands and lanes keep trading. A multi bundle carries every
// constituent's key, so one revert cools all of them and a bundle must beat
// every constituent's floor.
//
// Send neutrality: exit sends close state the revert left behind (they are not
// a fresh contest loss) and a sweep leg-1 buy success is mid-trip, not a band
// result — its leg-2 can still revert, so it neither records nor clears.
// Non-band kinds (stable/LST legs, sweeps' lifecycle phases) carry no key and
// keep their own gates.
//
// Memory-only state, lives for the process lifetime.
import { isExitSend } from "./defense-math.js";

export interface BandGateState {
  cooldownUntil: Map<string, bigint>;
  minNetUsd8: Map<string, bigint>;
}

export const bandGateInit = (): BandGateState => ({
  cooldownUntil: new Map(),
  minNetUsd8: new Map(),
});

// Same-band key for the revert brake and observed-margin floor. Only the band
// entry kinds carry one; anything else returns undefined so the caller skips
// the gate entirely.
export const bandKeyOf = (
  kind: string,
  d: Record<string, unknown> | undefined,
): string | undefined => {
  if (!d) return undefined;
  const base = typeof d.base === "string" ? d.base : undefined;
  if (base === undefined) return undefined;
  if (
    (kind === "pair" || kind === "sweep") &&
    typeof d.buy === "string" &&
    typeof d.sell === "string"
  ) {
    return `${kind}:${base}:${d.buy}>${d.sell}`;
  }
  if (
    kind === "edge" &&
    typeof d.venue === "string" &&
    typeof d.direction === "string"
  ) {
    return `${kind}:${base}:${d.venue}:${d.direction}`;
  }
  return undefined;
};

// Keys a send's reconcile detail carries: a multi bundle lists every
// constituent in detail.bands, single sends derive one key.
export const bandKeysOf = (
  kind: string,
  detail: Record<string, unknown> | undefined,
): string[] => {
  const bands = detail?.bands as string[] | undefined;
  if (bands !== undefined) return bands;
  const k = bandKeyOf(kind, detail);
  return k === undefined ? [] : [k];
};

// A send whose outcome must not touch the band maps: exits close leftover
// state, and a sweep leg-1's success is mid-trip (leg-2 can still revert).
export const bandNeutralSend = (
  kind: string,
  detail: Record<string, unknown> | undefined,
  success: boolean,
): boolean =>
  isExitSend(kind, detail?.phase) ||
  (kind === "sweep" && detail?.phase === "buy" && success);

// Record one reconciled band send. Returns the keys whose cooldown was set or
// extended on this revert (for logging); on success the band re-opens.
export const bandGateRecord = (
  st: BandGateState,
  keys: string[],
  args: {
    success: boolean;
    block: bigint;
    cooldownBlocks: bigint;
    expectedUsd8: bigint;
  },
): string[] => {
  if (args.success) {
    for (const k of keys) {
      st.cooldownUntil.delete(k);
      st.minNetUsd8.delete(k);
    }
    return [];
  }
  const cooled: string[] = [];
  if (args.cooldownBlocks > 0n) {
    const until = args.block + args.cooldownBlocks;
    for (const k of keys) {
      if (until > (st.cooldownUntil.get(k) ?? 0n)) {
        st.cooldownUntil.set(k, until);
        cooled.push(k);
      }
    }
  }
  // The observed floor ratchets only on single-band sends: a bundle's
  // combined net cannot be attributed to any one constituent, and charging
  // it to all of them would block profitable individual trades the bundle's
  // revert says nothing about.
  if (keys.length === 1) {
    const k = keys[0];
    if (args.expectedUsd8 > (st.minNetUsd8.get(k) ?? 0n)) {
      st.minNetUsd8.set(k, args.expectedUsd8);
    }
  }
  return cooled;
};

// True while any of the keys is inside its cooldown window. The window is
// half-open: the band re-opens at block == until.
export const bandCooled = (
  st: BandGateState,
  keys: string[],
  block: bigint,
): boolean =>
  keys.some((k) => {
    const until = st.cooldownUntil.get(k);
    return until !== undefined && block < until;
  });

// The net-of-gas margin (usd8) a band must beat to be quoted: the static floor
// vs the highest reverted margin observed on any of the keys, strictly greater
// than the observation (a quote equal to what already reverted is skipped).
export const bandFloorUsd8 = (
  st: BandGateState,
  keys: string[],
  staticFloorUsd8: bigint,
): bigint => {
  let observed = 0n;
  let hasObserved = false;
  for (const k of keys) {
    const v = st.minNetUsd8.get(k);
    if (v !== undefined) {
      hasObserved = true;
      if (v > observed) observed = v;
    }
  }
  return hasObserved && observed + 1n > staticFloorUsd8
    ? observed + 1n
    : staticFloorUsd8;
};

export interface BandGateResult<T> {
  kept: T[];
  cooled: number;
  thin: number;
}

// Filter a ranked plan list through the gate: cooled bands drop, then bands
// whose simulated net is below the floor drop as "thin". Plans with no band
// key keep their own floors.
export const gateBandPlans = <T>(
  plans: T[],
  keysOf: (p: T) => string[],
  netUsd8Of: (p: T) => bigint,
  st: BandGateState,
  staticFloorUsd8: bigint,
  block: bigint,
): BandGateResult<T> => {
  let cooled = 0;
  let thin = 0;
  const kept = plans.filter((p) => {
    const keys = keysOf(p);
    if (keys.length === 0) return true;
    if (bandCooled(st, keys, block)) {
      cooled += 1;
      return false;
    }
    if (netUsd8Of(p) < bandFloorUsd8(st, keys, staticFloorUsd8)) {
      thin += 1;
      return false;
    }
    return true;
  });
  return { kept, cooled, thin };
};
