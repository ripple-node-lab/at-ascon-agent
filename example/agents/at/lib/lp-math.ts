// lp-math.ts — pure math for the LP/maker lane (lp-lane.ts): range centering
// around the fair price, the rebalance trigger, conservative sizing, and the
// drawdown guard. Same convention as edge-math.ts / lst-exit-math.ts: scalar
// bigint math, USD carried as 8 decimals (USD8), no chain access — the lane
// feeds it slot0/feed/balance reads and it produces ticks and amounts.
//
// Tick/price facts (devnet WETH/USDC pool, fee=3000, tickSpacing=60):
//   - USDC (0x0437…) sorts below WETH (0x4806…), so token0=USDC, token1=WETH
//     and the pool's raw ratio token1/token0 is WETH-per-USDC, i.e. the tick
//     DECREASES as the USDC-per-WETH price rises.
//   - usdcPerWeth raw = 10^(wethDec-usdcDec) / 1.0001^tick = 1e12 / 1.0001^tick.
//
// The lane never depends on the observation payload — every input below is a
// plain value the lane can read on-chain or compute locally.

// 1e4, kept as a named constant because every threshold here is bps.
const BPS = 10_000n;

// ---- tick / price conversion ------------------------------------------------

// Number: tick -> USDC per WETH (whole-token price) for the WETH/USDC pair's
// decimal gap (18-6=12). Float math is fine here — the result feeds a bps
// comparison and a range shift, never an on-chain amount.
export function tickToUsdcPerWeth(tick: number): number {
  return 1e12 / Math.pow(1.0001, tick);
}

// Inverse of tickToUsdcPerWeth: the (unrounded) tick a fair USDC-per-WETH
// price maps to. Used to center a range on the oracle fair rather than the
// pool tick — when the venue is cheap vs fair the fair-centered range still
// captures volume on the way to fair.
export function tickForUsdcPerWeth(usdcPerWeth: number): number {
  if (!(usdcPerWeth > 0) || !Number.isFinite(usdcPerWeth)) return 0;
  return Math.log(1e12 / usdcPerWeth) / Math.log(1.0001);
}

// Nearest multiple of spacing at or below tick (Uniswap's floor semantics —
// negative ticks floor away from zero).
export function alignTickDown(tick: number, spacing: number): number {
  return Math.floor(tick / spacing) * spacing;
}

// ---- range choice -------------------------------------------------------------

export interface LpRangeOpts {
  // Pool's current tick (slot0.tick). Center when the feed is unusable.
  poolTick: number;
  tickSpacing: number;
  // Half-width of the range in multiples of spacing (lp-provider's 60 is the
  // wide default; tighter concentrates fees but churns rebalances).
  halfWidthSpacing: number;
  // Fair USDC/WETH when the feed is fresh; undefined falls back to poolTick.
  fairUsdcPerWeth?: number;
  // Pool USDC/WETH from slot0 — needed with the fair to bound the fair shift.
  poolUsdcPerWeth?: number;
  // Cap the fair-vs-pool shift at this fraction of the half-width on each
  // side (lp-provider clamps at half). Default 0.5.
  maxShiftFrac?: number;
  // When true, return the widest aligned range the tick window allows — the
  // documented fallback when the price data is too thin to center on.
  fullRange?: boolean;
}

// Choose [tickLower, tickUpper]. Center = pool tick + a bounded shift toward
// fair (the shift is bounded to a fraction of the half-width so a detached
// feed can pull the range, never plant it somewhere the pool isn't heading).
// fullRange returns the maximal aligned range instead — the "can't center
// intelligently" fallback.
export function lpRange(opts: LpRangeOpts): {
  tickLower: number;
  tickUpper: number;
} {
  const spacing = Math.max(1, Math.trunc(opts.tickSpacing));
  const half = spacing * Math.max(1, Math.trunc(opts.halfWidthSpacing));
  if (opts.fullRange) {
    // Widest VALID aligned range: the lower bound must round UP inside
    // MIN_TICK and the upper DOWN inside MAX_TICK — alignTickDown(-887272)
    // lands at -887280 for spacing 60, out of bounds, and every mint reverts.
    const lower = Math.ceil(-887272 / spacing) * spacing;
    const upper = -lower;
    return { tickLower: lower, tickUpper: upper };
  }

  let shift = 0;
  if (
    opts.fairUsdcPerWeth !== undefined &&
    opts.poolUsdcPerWeth !== undefined &&
    opts.fairUsdcPerWeth > 0 &&
    opts.poolUsdcPerWeth > 0
  ) {
    const t = opts.poolTick;
    const p = opts.poolUsdcPerWeth;
    const wethToken0 =
      Math.abs(Math.log(Math.pow(1.0001, t) * 1e12 / p)) <
      Math.abs(Math.log(1e12 / Math.pow(1.0001, t) / p));
    const dir = wethToken0 ? 1 : -1;
    const cap = Math.trunc(half * (opts.maxShiftFrac ?? 0.5));
    const raw = Math.trunc(
      (dir * Math.log(opts.fairUsdcPerWeth / p)) / Math.log(1.0001),
    );
    shift = Math.max(-cap, Math.min(cap, raw));
  }
  const center = alignTickDown(opts.poolTick + shift, spacing);
  return { tickLower: center - half, tickUpper: center + half };
}

// ---- rebalance trigger ---------------------------------------------------------

// Whether the position should be pulled and re-minted this block: the pool
// tick left the position's range (minus the edge buffer), or the position
// aged past maxHoldBlocks (0 = never rebalance on age alone — drift is the
// only churn trigger).
export function lpRebalanceDue(opts: {
  poolTick: number;
  tickLower: number;
  tickUpper: number;
  edgeBufferSpacing: number;
  tickSpacing: number;
  heldBlocks: bigint;
  maxHoldBlocks: bigint;
}): { due: boolean; reason: "out-of-range" | "aged" | "in-range" } {
  const buffer = Math.trunc(opts.tickSpacing) * Math.trunc(opts.edgeBufferSpacing);
  if (
    opts.poolTick <= opts.tickLower + buffer ||
    opts.poolTick >= opts.tickUpper - buffer
  ) {
    return { due: true, reason: "out-of-range" };
  }
  if (opts.maxHoldBlocks > 0n && opts.heldBlocks >= opts.maxHoldBlocks) {
    return { due: true, reason: "aged" };
  }
  return { due: false, reason: "in-range" };
}

// ---- ladder helpers -------------------------------------------------------------

// A rung's aligned half-width in ticks: the configured width floored to a
// tickSpacing multiple, at least one spacing wide so the mint's aligned
// bounds never collapse onto the same tick. LP_LADDER_WIDTHS_TICKS entries
// are per-rung half-widths in ticks (60,120,240,480 with spacing 60 ==
// half-widths of 1,2,4,8 spacings).
export function lpLadderHalfTicks(
  widthTicks: number,
  tickSpacing: number,
): number {
  const spacing = Math.max(1, Math.trunc(tickSpacing));
  const w = Math.max(0, Math.trunc(widthTicks));
  return Math.max(spacing, Math.floor(w / spacing) * spacing);
}

// Ladder re-center trigger: pull and re-mint a rung only once the pool tick
// drifts into the outer rebalBandBps fraction of its range (measured against
// the rung's half-width, so the band scales per rung — a fixed spacing
// buffer would churn narrow rungs and never trigger wide ones). A tick
// fully outside the range always triggers. maxHoldBlocks aging is the same
// drift-independent backstop as the single-position path.
export function lpLadderRebalDue(opts: {
  poolTick: number;
  tickLower: number;
  tickUpper: number;
  rebalBandBps: number;
  heldBlocks: bigint;
  maxHoldBlocks: bigint;
}): { due: boolean; reason: "out-of-range" | "aged" | "in-range" } {
  const half = (opts.tickUpper - opts.tickLower) / 2;
  const band = Math.max(
    1,
    Math.floor((half * Math.max(0, opts.rebalBandBps)) / 10_000),
  );
  if (
    opts.poolTick <= opts.tickLower + band ||
    opts.poolTick >= opts.tickUpper - band
  ) {
    return { due: true, reason: "out-of-range" };
  }
  if (opts.maxHoldBlocks > 0n && opts.heldBlocks >= opts.maxHoldBlocks) {
    return { due: true, reason: "aged" };
  }
  return { due: false, reason: "in-range" };
}

// ---- sizing ---------------------------------------------------------------------

// Conservative mint size: a fraction (budgetBps) of each wallet balance, each
// side independently capped at its max-notional. BigInt all the way — these
// are the action's amountDesired values verbatim.
export function lpSize(opts: {
  wethWei: bigint;
  usdcUnits: bigint;
  budgetBps: bigint;
  maxWethWei: bigint;
  maxUsdcUnits: bigint;
}): { wethWei: bigint; usdcUnits: bigint } {
  const frac = (v: bigint) => (v * opts.budgetBps) / BPS;
  const weth = frac(opts.wethWei);
  const usdc = frac(opts.usdcUnits);
  return {
    wethWei: opts.maxWethWei > 0n && weth > opts.maxWethWei ? opts.maxWethWei : weth,
    usdcUnits:
      opts.maxUsdcUnits > 0n && usdc > opts.maxUsdcUnits ? opts.maxUsdcUnits : usdc,
  };
}

// ---- divergence / degraded-feed gates -------------------------------------------

// Venue-vs-fair divergence in bps (absolute, |pool-fair|/fair). The mint gate
// trips at LP_MAX_DIV_BPS — minting into a detached pool buys the wrong leg
// with the wrong range at exactly the moment fills mean least.
export function lpDivergenceBps(
  poolUsdcPerWeth: number,
  fairUsdcPerWeth: number,
): bigint {
  if (!(poolUsdcPerWeth > 0) || !(fairUsdcPerWeth > 0)) return 0n;
  const bps = (Math.abs(poolUsdcPerWeth / fairUsdcPerWeth - 1) * 10_000);
  return BigInt(Math.round(bps));
}

// Mint gate: refuse a fresh range while the feed is stale (can't know where
// "around fair" is) or the pool has diverged past maxDivBps. Removal and
// collect are NOT gated — exiting a bad position is always allowed.
export function lpMintGate(opts: {
  feedStale: boolean;
  divBps: bigint;
  maxDivBps: bigint;
}): { blocked: boolean; reason?: "feed-stale" | "divergence" } {
  if (opts.feedStale) return { blocked: true, reason: "feed-stale" };
  if (opts.maxDivBps > 0n && opts.divBps >= opts.maxDivBps) {
    return { blocked: true, reason: "divergence" };
  }
  return { blocked: false };
}

// One-shot startup resize gate. Unlike an ordinary drift removal, the forced
// resize must not strand the lane outside the pool when a same-block fresh
// mint would be blocked. The full-range fallback is the one exception: a
// stale feed still permits that documented mint shape.
export function lpStartResizeGate(opts: {
  startRebalancePending: boolean;
  breakerAllows: boolean;
  feedStale: boolean;
  fullRange: boolean;
  divBps: bigint;
  maxDivBps: bigint;
}): { due: boolean; reason?: "feed-stale" | "divergence" | "breaker" } {
  if (!opts.startRebalancePending) return { due: false };
  if (!opts.breakerAllows) return { due: false, reason: "breaker" };
  const mintGate = lpMintGate({
    feedStale: opts.feedStale,
    divBps: opts.divBps,
    maxDivBps: opts.maxDivBps,
  });
  const mintBlocked =
    mintGate.blocked &&
    !(mintGate.reason === "feed-stale" && opts.fullRange);
  if (mintBlocked) return { due: false, reason: mintGate.reason };
  return { due: true };
}

// ---- circuit breaker --------------------------------------------------------------

// Cumulative-loss ledger in the EDGE_DIV_* style: every realized loss event
// (mint that had to be removed deeper than its mint mark, gas burned on a
// reverted send) adds to shortfallUsd8; crossing haltUsd8 halts the lane for
// haltBlocks, and it re-arms once the ledger cools to resumeUsd8. Persisted
// by the lane to LP_STATE_PATH so a restart doesn't lose the count.
export interface LpBreakerState {
  shortfallUsd8: string;
  haltedUntil: string; // block number, "0" = not halted
  savedAtBlock?: string;
}

export function lpBreakerInit(): LpBreakerState {
  return { shortfallUsd8: "0", haltedUntil: "0" };
}

export function lpBreakerParse(raw: string): LpBreakerState {
  try {
    const o = JSON.parse(raw) as Partial<LpBreakerState>;
    return {
      shortfallUsd8: typeof o.shortfallUsd8 === "string" ? o.shortfallUsd8 : "0",
      haltedUntil: typeof o.haltedUntil === "string" ? o.haltedUntil : "0",
      savedAtBlock:
        typeof o.savedAtBlock === "string" ? o.savedAtBlock : undefined,
    };
  } catch {
    return lpBreakerInit();
  }
}

// Whether a fresh action may send: halted blocks are still cooling; a ledger
// at/below resumeUsd8 clears the halt entirely.
export function lpBreakerAllows(
  st: LpBreakerState,
  block: bigint,
  resumeUsd8: bigint,
): { allow: boolean; halted: boolean } {
  const haltedUntil = BigInt(st.haltedUntil || "0");
  const shortfall = BigInt(st.shortfallUsd8 || "0");
  if (haltedUntil > 0n) {
    if (block < haltedUntil) return { allow: false, halted: true };
    if (shortfall <= resumeUsd8) return { allow: true, halted: false };
    // Past the horizon but the ledger is still hot — stay halted until a
    // cooling entry (fees collected) brings the shortfall back under resume.
    return { allow: false, halted: true };
  }
  return { allow: true, halted: false };
}

// Effective standalone-collect floor. The halted floor is a recovery
// override, so it may lower but never raise the normal dust bound.
export function lpCollectFloorUsd8(
  normalMinUsd8: bigint,
  haltedMinUsd8: bigint,
  halted: boolean,
): bigint {
  if (!halted) return normalMinUsd8;
  return haltedMinUsd8 < normalMinUsd8 ? haltedMinUsd8 : normalMinUsd8;
}

// Add a loss to the ledger and, at/over the halt bound, open a halt window.
export function lpBreakerAddLoss(
  st: LpBreakerState,
  lossUsd8: bigint,
  block: bigint,
  haltUsd8: bigint,
  haltBlocks: bigint,
): LpBreakerState {
  const shortfall = BigInt(st.shortfallUsd8 || "0") + (lossUsd8 > 0n ? lossUsd8 : 0n);
  const halted =
    haltUsd8 > 0n && shortfall >= haltUsd8
      ? block + haltBlocks
      : BigInt(st.haltedUntil || "0");
  return {
    ...st,
    shortfallUsd8: shortfall.toString(),
    haltedUntil: halted.toString(),
    savedAtBlock: block.toString(),
  };
}

// Cool the ledger with booked gains (collected fees) — the mirror of
// addLoss, letting real fee capture lift a halt that a bad patch imposed.
export function lpBreakerAddGain(
  st: LpBreakerState,
  gainUsd8: bigint,
  block: bigint,
): LpBreakerState {
  const shortfall = BigInt(st.shortfallUsd8 || "0") - (gainUsd8 > 0n ? gainUsd8 : 0n);
  return {
    ...st,
    shortfallUsd8: (shortfall > 0n ? shortfall : 0n).toString(),
    savedAtBlock: block.toString(),
  };
}
