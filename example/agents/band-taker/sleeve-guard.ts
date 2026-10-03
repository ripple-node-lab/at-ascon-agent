// sleeve-guard.ts — pure trigger/state math for the sleeve-guard overlay in
// executor-runner.ts. Same convention as edge-math.ts/stable-math.ts: scalar
// bigint math, USD carried as 8 decimals (USD8), no chain access — the runner
// feeds it fair samples and balances and it produces the trigger verdict, the
// cooldown transition, and the per-block unwind chunk.
//
// The overlay is a trailing stop-loss on the base sleeve, not a directional
// bet: while a sustained fair downtrend is confirmed it sells the held
// WETH/WBTC inventory to USDC in capped chunks, and it never re-buys —
// re-sleeving is left to normal edge flow once fair has recovered.

export const GUARD_BPS = 10_000n;

// ---- fair window ------------------------------------------------------------

// Push one fair sample onto the rolling window (kept at `lookback` entries,
// newest last) and report its stats. Callers keep the returned array; a window
// shorter than the lookback simply has not filled yet.
export function observeFair(
  window: readonly bigint[],
  fair: bigint,
  lookback: number,
): { window: bigint[]; peak: bigint; low: bigint; cur: bigint } {
  const next = [...window, fair];
  const w = next.length > lookback ? next.slice(next.length - lookback) : next;
  let peak = w[0];
  let low = w[0];
  for (const s of w) {
    if (s > peak) peak = s;
    if (s < low) low = s;
  }
  return { window: w, peak, low, cur: fair };
}

// ---- trigger ------------------------------------------------------------

// Drawdown in bps of the window peak (0 when cur >= peak or peak <= 0).
export function drawdownBps(peak: bigint, cur: bigint): bigint {
  if (peak <= 0n) return 0n;
  const dd = ((peak - cur) * GUARD_BPS) / peak;
  return dd > 0n ? dd : 0n;
}

// Rebound in bps off the window low (0 when cur <= low or low <= 0). cur is a
// window member so low <= cur by construction; the <= branch is defensive.
export function reboundBps(low: bigint, cur: bigint): bigint {
  if (low <= 0n) return 0n;
  const rb = ((cur - low) * GUARD_BPS) / low;
  return rb > 0n ? rb : 0n;
}

// The confirmed-downtrend trigger: the current fair is at least
// `drawdownBpsTh` below the rolling peak AND the drop has not already
// mean-reverted — a fair that rebounded >= `resumeBpsTh` off the window low is
// a completed V-shape, and selling into it realizes the bottom for nothing.
export function guardTriggered(
  peak: bigint,
  low: bigint,
  cur: bigint,
  drawdownBpsTh: bigint,
  resumeBpsTh: bigint,
): boolean {
  return (
    drawdownBps(peak, cur) >= drawdownBpsTh &&
    reboundBps(low, cur) < resumeBpsTh
  );
}

// ---- cooldown -------------------------------------------------------------

// The guard's per-market mode. Once a trigger arms the cooldown it stays on
// until fair recovers `resumeBps` off the episode low (signalLow) or
// `idleBlocks` pass without a new trigger; while it is on, edge buys into the
// sleeve stay suppressed and unwind chunks keep going out per block.
export interface GuardCooldown {
  active: boolean;
  // Last block the trigger predicate held. Ages the cooldown out when the
  // signal decays without a rebound (e.g. the old peak rolls off the window
  // while fair sits at the low).
  lastTrigger: bigint;
  // Lowest fair seen since the cooldown armed (usd8) — the episode bottom the
  // resume rebound is measured off. Only ever moves down.
  signalLow: bigint;
}

export const GUARD_IDLE: GuardCooldown = {
  active: false,
  lastTrigger: 0n,
  signalLow: 0n,
};

// One block of cooldown bookkeeping. `hit` is the guardTriggered verdict on
// the fresh window; `windowLow` is the lookback low used to seed signalLow on
// arm. Returns the next state plus why a live cooldown ended, if it did.
export function guardCooldownNext(
  cd: GuardCooldown,
  block: bigint,
  fair: bigint,
  windowLow: bigint,
  hit: boolean,
  resumeBps: bigint,
  idleBlocks: bigint,
): { cd: GuardCooldown; resumed: "rebound" | "timeout" | null } {
  if (!cd.active) {
    if (!hit) return { cd, resumed: null };
    // Arm: the episode bottom starts at the window's low (windowLow <= fair —
    // both are members of the same window).
    return {
      cd: { active: true, lastTrigger: block, signalLow: windowLow },
      resumed: null,
    };
  }
  // The episode bottom is the running min of everything seen since the arm —
  // a fresh window low or a fair print below it pulls it down. windowLow <=
  // fair holds in practice; the extra min keeps it true even if the caller
  // passes a stale low.
  let signalLow = cd.signalLow;
  if (windowLow < signalLow) signalLow = windowLow;
  if (fair < signalLow) signalLow = fair;
  // Recovery off the episode floor wins over a re-trigger: once fair has
  // climbed back >= resumeBps above signalLow the downtrend is over even if
  // this window still shows a peak drawdown. Checking it before `hit` keeps a
  // recovering market from staying armed on every marginal dip.
  if (reboundBps(signalLow, fair) >= resumeBps) {
    return { cd: GUARD_IDLE, resumed: "rebound" };
  }
  if (hit) {
    return {
      cd: { active: true, lastTrigger: block, signalLow },
      resumed: null,
    };
  }
  if (block - cd.lastTrigger >= idleBlocks) {
    return { cd: GUARD_IDLE, resumed: "timeout" };
  }
  return { cd: { ...cd, signalLow }, resumed: null };
}

// ---- unwind sizing ----------------------------------------------------------

// The unwind venue's discount versus fair, in bps: how far the pool's USDC
// quote falls under the chunk's fair notional (0 when the pool pays at or
// above fair). The runner skips chunks whose discount passes
// SLEEVE_GUARD_MAX_DISCOUNT_BPS — a stop-loss is supposed to cap the bleed,
// not dump into a dislocated pool while it waits for convergence.
export function discountBps(notionalUsd8: bigint, outUsd8: bigint): bigint {
  if (notionalUsd8 <= 0n) return 0n;
  const d = ((notionalUsd8 - outUsd8) * GUARD_BPS) / notionalUsd8;
  return d > 0n ? d : 0n;
}

// The unwind's min_dy, in USDC6: max(quote slippage floor, fair-notional
// discount floor). The discount bound must hold on the fill, not just the
// quote — a quote sitting right at maxDiscountBps under fair would otherwise
// be allowed to slip another slipBps below the configured floor before the
// swap reverts. (USD8 -> USDC6 is /100; kept literal so the module stays
// dependency-free like the other *-math.ts units.)
export function unwindMinDy(
  outUsdc6: bigint,
  slipBps: bigint,
  notionalUsd8: bigint,
  maxDiscountBps: bigint,
): bigint {
  const slipFloor = (outUsdc6 * (GUARD_BPS - slipBps)) / GUARD_BPS;
  const fairFloorUsdc6 =
    maxDiscountBps < GUARD_BPS
      ? (notionalUsd8 * (GUARD_BPS - maxDiscountBps)) / GUARD_BPS / 100n
      : 0n;
  return slipFloor > fairFloorUsdc6 ? slipFloor : fairFloorUsdc6;
}

// Base units to unwind this block: the USD8-capped chunk against the measured
// sleeve — the owner's actual base balance minus base still owned by an
// in-flight leg (the slow leg's wrappedWei between wrap and unwind). Rounds
// down at wei precision so a residual dust sleeve never overshoots the cap.
export function unwindChunkBase(
  ownerBase: bigint,
  reserveBase: bigint,
  capUsd8: bigint,
  fair: bigint,
  scale: bigint,
): bigint {
  const held = ownerBase > reserveBase ? ownerBase - reserveBase : 0n;
  if (held <= 0n || fair <= 0n) return 0n;
  const capBase = (capUsd8 * scale) / fair;
  return held < capBase ? held : capBase;
}
