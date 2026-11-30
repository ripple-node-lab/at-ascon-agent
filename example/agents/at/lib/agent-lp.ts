// agent-lp.ts — pure LP/maker decision layer for band-taker's decide().
//
// Ports the lp-lane.ts standalone runner's strategy into the submittable
// decide() form: a WETH/USDC Uniswap V3 position centered on the oracle fair,
// rebalanced when the pool tick drifts out of range, collected when pending
// fees clear a dust bound, and mint-gated on feed/venue health. All chain
// inputs arrive as plain values (the observation already carries pool tick,
// tickSpacing, priceUsdcPerWeth and the agent's LP positions including
// uncollected fees), so the layer needs zero ctx.publicClient reads and adds
// nothing to the decide latency budget.
//
// Gating (same posture as lp-lane):
//   - fresh mints are blocked by a stale/unusable fair feed, by pool-vs-fair
//     divergence >= maxDivBps, and by the drawdown breaker's halt window;
//   - inventory fences bound fresh mints too: the owner's base holding at
//     fair past LP_MAX_BASE_USD, an active sleeve-stop cooldown on the
//     market, the rolling fair window's peak drawdown past
//     LP_BUY_DRAWDOWN_BPS (EDGE_BUY_* trigger/resume semantics), and a
//     per-market LP exposure cap LP_MAX_USD that shrinks a mint to the
//     remaining headroom;
//   - removal and collect are NEVER gated — exiting a bad position and
//     banking fees is always allowed, and collects are what cool the ledger;
//   - a halted lane throttles drain retries to one per haltBlocks window
//     (drainRetryAt), so a deterministically reverting drain does not burn
//     gas every block while still letting collects through.
//
// Feed staleness without a feed read: lp-lane polled the feed's updatedAt on
// chain. decide() has no feed address in the observation (and must stay
// deployment-agnostic), so the layer uses two obs-native proxies:
//   fair <= 0                          -> no usable mark at all;
//   fair unchanged across consecutive  -> a live fair mark moves every block;
//   decides >= feedFreezeRounds          a frozen mark means the feed stopped
//                                         updating. The streak is caller-side
//                                         module state (obs.history only
//                                         retains ~20 rounds, far too short
//                                         for the ~10-20min stale bound).
// When the feed is unusable the layer either mints the protocol-wide range
// (config.fullRange) or skips the mint, never a centered one.
//
// Send bookkeeping: decide() cannot see send outcomes, so an emitted plan is
// judged once its landing window (pendingBlocks) expires on a later
// observation — a mint that produced a managed position,
// a rebalance that zeroed the position's liquidity, a collect that reduced
// its projected fees are "landed"; anything else at window expiry is a
// "miss" and books sendLossUsd8 into the breaker ledger (the same judgment
// agent.ts's pendingSends make for swap legs). Booked fee gains cool the
// ledger back open.
//
// State persistence: the breaker ledger is serialized (lp-math already
// stores all fields as strings). The caller persists it under the current
// runId in $ERIS_AGENT_STATE_DIR/lp-breaker.json when the runtime mounts a
// state directory; absent the dir it stays a module-level ledger — per-process,
// which matches every other ledger in this agent (pendingSends, sleeveState)
// and is correct for a worker that may be respawned mid-run. The runId scope
// matters because token ids, fair windows and exposure are chain-local while
// the state directory carries across epoch resets.
import {
  lpBreakerAddGain,
  lpBreakerAddLoss,
  lpCollectFloorUsd8,
  lpBreakerAllows,
  lpBreakerInit,
  lpBreakerParse,
  lpDivergenceBps,
  lpLadderHalfTicks,
  lpLadderRebalDue,
  lpMintGate,
  lpRange,
  lpRebalanceDue,
  lpSize,
  type LpBreakerState,
} from "./lp-math.js";
import { drawdownBps, observeFair } from "./sleeve-guard.js";
import { edgeBuyThrottleNext } from "./edge-math.js";

// ---- config ----------------------------------------------------------------

export interface LpAgentConfig {
  enabled: boolean;
  // Fraction of each wallet balance committed per mint (lp-lane 3500).
  budgetBps: bigint;
  // Per-mint notional caps; 0 = uncapped on that side.
  maxWethWei: bigint;
  maxUsdcUnits: bigint;
  // Range half-width in multiples of tickSpacing (production default 10).
  halfWidthSpacing: number;
  // Drift buffer inside the range edges that triggers a rebalance.
  edgeBufferSpacing: number;
  // Force a rebalance every N blocks; 0 = drift only.
  maxHoldBlocks: bigint;
  // collectFees fires only at/above this pending-fee estimate (usd8).
  collectMinUsd8: bigint;
  // While the breaker is halted, use this lower dust bound so fee collects
  // can cool the ledger instead of waiting for the normal threshold.
  haltedCollectMinUsd8: bigint;
  // Mint the protocol-wide range instead of a centered one; also the
  // documented fallback when the fair feed is unusable.
  fullRange: boolean;
  // pool-vs-fair divergence mint gate (bps); 0 disables.
  maxDivBps: bigint;
  // Consecutive decides with an identical fair mark that read as a stopped
  // feed; 0 disables the proxy (fair<=0 still counts as unusable).
  feedFreezeRounds: number;
  // Dust floors per leg.
  minWethWei: bigint;
  minUsdcUnits: bigint;
  // Blocks an emitted LP send stays "in flight" — no second LP emit and no
  // landed/missed judgment until expiry.
  pendingBlocks: number;
  // Drawdown breaker.
  haltUsd8: bigint;
  haltBlocks: bigint;
  resumeUsd8: bigint;
  // Flat loss booked per send judged missed (gas burned on a revert).
  sendLossUsd8: bigint;
  // slippageBps carried on the mintLiquidity action (mins from simulated
  // outcome, same convention as sdk buildLpActionData / lp-mint's 100).
  slippageBps: number;
  // Inventory fences (all gate fresh mints only; drains never see them).
  // Base-inventory cap in the EDGE_MAX_BASE_USD style: skip mints while the
  // spendable WETH holding marked at fair exceeds this (usd8); 0 disables.
  maxBaseUsd8: bigint;
  // Per-market LP exposure cap: a mint's combined two-leg notional is
  // shrunk to the headroom under this bound; 0 = uncapped.
  maxLpUsd8: bigint;
  // Drawdown-regime gate on the rolling fair window: mints are suppressed
  // while the window's peak drawdown sits at/above ddDrawdownBps, released
  // only below ddResumeBps (the runner's EDGE_BUY_* Schmitt trigger).
  // ddDrawdownBps = 0 disables the gate (and the window).
  ddDrawdownBps: bigint;
  ddResumeBps: bigint;
  ddLookbackBlocks: number;
  // Sleeve-stop cooldown gate: skip mints while the taker's WETH sleeve
  // sits stopped — its crash exit is still unwinding or re-entry is
  // pending, and minting into the same regime is the wrong trade.
  sleeveGate: boolean;
  // LP ladder (nyx-maker-style concentrated fee farming). rungs <= 1
  // keeps the single-position behavior byte-for-byte; >1 manages one
  // position per rung, matched to rungs by aligned half-width.
  ladderRungs: number;
  // Per-rung half-widths in ticks (aligned down to tickSpacing at eval).
  // Fewer entries than rungs repeats the last; empty derives every rung
  // from halfWidthSpacing x tickSpacing.
  ladderWidthsTicks: number[];
  // Per-rung share of the LP budget in bps summing to 10000; empty means
  // an equal split (the last rung takes the rounding remainder).
  ladderWeightsBps: number[];
  // Re-center band: pull a rung once the tick enters the outer
  // ladderRebalBandBps of its range (fraction of the rung's half-width).
  ladderRebalBandBps: number;
}

// Env parsing is kept in this module so the knob surface is testable without
// spawning a process. Names follow the lane's LP_* vocabulary; the master
// switch is LP_ENABLED (production default off; set LP_ENABLED=1 to opt in).
export function lpConfigFromEnv(
  env: Record<string, string | undefined>,
): LpAgentConfig {
  const num = (name: string, fallback: number): number => {
    const v = Number(env[name]);
    return Number.isFinite(v) && v > 0 ? v : fallback;
  };
  const int = (name: string, fallback: number): number => {
    const v = Number(env[name]);
    return Number.isInteger(v) && v >= 0 ? v : fallback;
  };
  // Comma-separated positive-integer env list; non-numeric/empty entries
  // are skipped so a malformed value degrades to "use defaults".
  const intList = (name: string): number[] => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return [];
    return raw
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((v) => Number.isInteger(v) && v > 0);
  };
  const units = (name: string, fallback: string, decimals: number): bigint => {
    const raw = env[name];
    const s = raw === undefined || raw.trim() === "" ? fallback : raw.trim();
    const [whole, frac = ""] = s.split(".");
    const fracPadded = (frac + "0".repeat(decimals)).slice(0, decimals);
    const w = whole === "" ? "0" : whole;
    if (!/^[0-9]+$/.test(w) || !/^[0-9]*$/.test(frac)) return 0n;
    return BigInt(w) * 10n ** BigInt(decimals) + BigInt(fracPadded || "0");
  };
  return {
    enabled: env.LP_ENABLED === "1",
    budgetBps: BigInt(int("LP_BUDGET_BPS", 2500)),
    maxWethWei: units("LP_MAX_NOTIONAL_WETH", "0", 18),
    maxUsdcUnits: units("LP_MAX_NOTIONAL_USDC", "0", 6),
    halfWidthSpacing: int("LP_HALF_WIDTH_SPACING", 10),
    edgeBufferSpacing: int("LP_EDGE_BUFFER_SPACING", 3),
    maxHoldBlocks: BigInt(int("LP_MAX_HOLD_BLOCKS", 0)),
    collectMinUsd8: units("LP_COLLECT_MIN_USD", "25", 8),
    haltedCollectMinUsd8: units("LP_HALTED_COLLECT_MIN_USD", "10", 8),
    fullRange: env.LP_FULL_RANGE === "1",
    maxDivBps: BigInt(int("LP_MAX_DIV_BPS", 500)),
    feedFreezeRounds: int("LP_FEED_FREEZE_ROUNDS", 600),
    minWethWei: units("LP_MIN_WETH", "0.005", 18),
    minUsdcUnits: units("LP_MIN_USDC", "10", 6),
    pendingBlocks: int("LP_PENDING_BLOCKS", 20),
    haltUsd8: units("LP_HALT_USD", "250", 8),
    haltBlocks: BigInt(int("LP_HALT_BLOCKS", 150)),
    resumeUsd8: units("LP_RESUME_USD", "0", 8),
    sendLossUsd8: units("LP_SEND_LOSS_USD", "5", 8),
    slippageBps: int("LP_SLIPPAGE_BPS", 100),
    maxBaseUsd8: units("LP_MAX_BASE_USD", "0", 8),
    maxLpUsd8: units("LP_MAX_USD", "0", 8),
    ddDrawdownBps: BigInt(int("LP_BUY_DRAWDOWN_BPS", 150)),
    // Hysteresis needs RESUME < DRAWDOWN — a resume at/above the trigger
    // clamps down to it (plain threshold, same as EDGE_BUY_RESUME_BPS).
    ddResumeBps: (() => {
      const d = BigInt(int("LP_BUY_DRAWDOWN_BPS", 150));
      const r = BigInt(int("LP_BUY_RESUME_BPS", 60));
      return r < d ? r : d;
    })(),
    ddLookbackBlocks: int("LP_DD_LOOKBACK_BLOCKS", 30),
    sleeveGate: env.LP_SLEEVE_GUARD !== "0",
    ladderRungs: Math.max(1, int("LP_LADDER_RUNGS", 1)),
    ladderWidthsTicks: intList("LP_LADDER_WIDTHS_TICKS"),
    ladderWeightsBps: intList("LP_LADDER_WEIGHTS_BPS"),
    ladderRebalBandBps: int("LP_LADDER_REBAL_BAND_BPS", 2500),
  };
}

// ---- input projection ---------------------------------------------------------

// One obs position, already projected to the fields the layer reads. Only
// WETH/USDC positions reach it — the caller filters out any `market` != the
// default pair so a foreign position can never be drained by this layer.
export interface LpPositionView {
  tokenId: string;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  // Owed + uncollected fees marked to the fair price, usd8. Computed by
  // lpPositionFeesUsd8 at projection time so the layer stays numeric-free.
  feesUsd8: bigint;
}

// A position's claimable value (tokensOwed* + uncollectedFees*, marked at
// fair) in usd8. fairUsd8 = round(fair * 1e8); 0 marks WETH-side fees at 0.
export function lpPositionFeesUsd8(
  p: {
    tokensOwedWethWei: string;
    tokensOwedUsdcUnits: string;
    uncollectedFeesWethWei: string;
    uncollectedFeesUsdcUnits: string;
  },
  fairUsd8: bigint,
): bigint {
  const weth = BigInt(p.tokensOwedWethWei || "0") +
    BigInt(p.uncollectedFeesWethWei || "0");
  const usdc = BigInt(p.tokensOwedUsdcUnits || "0") +
    BigInt(p.uncollectedFeesUsdcUnits || "0");
  // usd8 = usdc(6dp) x 100 + weth(18dp) x fair(usd8)/1e18.
  return (weth * fairUsd8) / 10n ** 18n + usdc * 100n;
}

// Stale-feed proxy: a live fair mark moves every block, so a mark unchanged
// for `unchangedRounds` consecutive decides reads as a stopped feed. The
// streak lives in caller-side module state (a respawned worker re-seeds it);
// obs.history is deliberately not the source — it retains only ~20 rounds,
// far under any sane stale bound. threshold <= 0 disables the check.
export function lpFairFrozen(
  unchangedRounds: number,
  thresholdRounds: number,
): boolean {
  return thresholdRounds > 0 && unchangedRounds >= thresholdRounds;
}

// ---- pending-send judgment -----------------------------------------------------

export type LpPendingKind = "mint" | "rebalance" | "collect";

// An LP action emitted but not yet observable on chain. One at a time: the
// layer emits nothing while a send is inside its landing window.
export interface LpPending {
  kind: LpPendingKind;
  // rebalance/collect only — the position the send targeted.
  tokenId?: string;
  block: bigint;
  // Fees the send was expected to bank (usd8); credited to the ledger on a
  // landed drain, matching lp-lane's collect-cools-the-halt accounting.
  feesUsd8: bigint;
  // mint only (ladder mode): the notional the mint committed, attributed
  // to the position it produced when the send is judged landed.
  exposureUsd8?: bigint;
  // mint only (ladder mode): the rung's aligned half-width in ticks —
  // used to pick which new live position the mint landed as.
  rungHalfTicks?: number;
}

// Mutable lane state the caller owns (and persists) between decides.
export interface LpLaneState {
  breaker: LpBreakerState;
  // Throttle for drain sends while halted: one retry per haltBlocks window.
  drainRetryAt: bigint;
  // USD8 mark of the exposure the last emitted mint committed. Tracked
  // (not re-derived) because the observation's position view carries no
  // token amounts; cleared whenever no live position is managed.
  exposureUsd8: string;
  // Rolling fair samples (usd8) for the drawdown-regime gate. bigints in
  // memory; serialized as strings like the rest of the ledger.
  fairWindow: bigint[];
  // Schmitt state: true while the rolling drawdown suppression is armed.
  ddSuppressed: boolean;
  // Ladder mode: per-position committed notional (usd8) keyed by tokenId.
  // LP_MAX_USD caps the SUM across entries; a drained rung's share is
  // released when its rebalance lands. Empty in single-position mode,
  // where exposureUsd8 alone carries the mark.
  exposureByTokenId: Record<string, string>;
}

// Aggregate LP exposure (usd8): single mode keeps the flat exposureUsd8;
// ladder mode sums the per-position map. Kept in sync so serialized state
// stays readable by older code.
export function lpExposureSum(
  state: LpLaneState,
): bigint {
  const map = state.exposureByTokenId;
  let sum = 0n;
  for (const k of Object.keys(map)) sum += BigInt(map[k] || "0");
  return sum;
}

function lpSyncExposure(state: LpLaneState): LpLaneState {
  return { ...state, exposureUsd8: lpExposureSum(state).toString() };
}

// Judge an emitted send against the position set it produced (or failed to
// produce). Called once the pending window closes. Pure: returns the updated
// lane state, no I/O.
export function lpJudgePending(opts: {
  pending: LpPending;
  positions: LpPositionView[];
  block: bigint;
  config: LpAgentConfig;
  state: LpLaneState;
}): { state: LpLaneState; outcome: "landed" | "missed" } {
  const { pending, positions, block, config } = opts;
  let state: LpLaneState = { ...opts.state };
  const managed = positions.find((p) => p.liquidity > 0n);
  const target = positions.find((p) => p.tokenId === pending.tokenId);
  let landed: boolean;
  switch (pending.kind) {
    case "mint": {
      if (pending.exposureUsd8 !== undefined) {
        // Ladder mint: landed only when the send produced an attributable
        // position — an unkeyed live NFT whose half-width matches the
        // rung the mint targeted (a re-centered rung mint lands on its
        // own width; a full-range fallback has no width to match). Any
        // other unkeyed live NFT is pre-existing and must NOT absorb the
        // mint's notional: booking it there would burn LP_MAX_USD
        // headroom on a send that never opened anything and let the
        // failure escape the breaker's sendLoss accounting.
        const map = { ...state.exposureByTokenId };
        const unkeyed = positions.filter(
          (p) => p.liquidity > 0n && map[p.tokenId] === undefined,
        );
        const match =
          pending.rungHalfTicks !== undefined
            ? unkeyed.find(
                (p) =>
                  (p.tickUpper - p.tickLower) / 2 === pending.rungHalfTicks,
              )
            : unkeyed[0];
        landed = match !== undefined;
        if (match !== undefined) {
          map[match.tokenId] = pending.exposureUsd8.toString();
          state = lpSyncExposure({ ...state, exposureByTokenId: map });
        }
      } else {
        // Single-position mode: a landed mint leaves a managed position.
        landed = managed !== undefined;
      }
      break;
    }
    case "rebalance":
      // decreaseLiquidity+collect landed => the position's liquidity is gone
      // (or the NFT itself is, if it was burned). The collect leg is a
      // separate send: credit only the fees that actually left the position
      // — a landed removal with a failed collect must not cool the ledger
      // with fees nobody banked (the zero-liq shell gets collected by the
      // collectOnly path on a later eval).
      landed = target === undefined || target.liquidity === 0n;
      if (landed) {
        const feesLeft = target?.feesUsd8 ?? 0n;
        const banked = pending.feesUsd8 - feesLeft;
        if (banked > 0n) {
          state.breaker = lpBreakerAddGain(state.breaker, banked, block);
        }
        // A drained rung releases its committed notional — the headroom
        // under LP_MAX_USD is what the re-mint will size into.
        if (
          pending.tokenId !== undefined &&
          state.exposureByTokenId[pending.tokenId] !== undefined
        ) {
          const map = { ...state.exposureByTokenId };
          delete map[pending.tokenId];
          state = lpSyncExposure({ ...state, exposureByTokenId: map });
        }
        return { state, outcome: "landed" };
      }
      break;
    case "collect":
      // collect landed => the position's projected fees dropped below what
      // the send set out to claim.
      landed = target === undefined || target.feesUsd8 < pending.feesUsd8;
      break;
  }
  if (landed) {
    if (pending.feesUsd8 > 0n) {
      state.breaker = lpBreakerAddGain(
        state.breaker,
        pending.feesUsd8,
        block,
      );
    }
    return { state, outcome: "landed" };
  }
  state.breaker = lpBreakerAddLoss(
    state.breaker,
    config.sendLossUsd8,
    block,
    config.haltUsd8,
    config.haltBlocks,
  );
  // A missed drain while halted waits a whole halt window before retrying —
  // every-block retries burn gas on a deterministic failure, but a hard
  // suppression would block the collects that cool the ledger and strand
  // the lane (lp-lane's breaker-drain fix).
  if (
    (pending.kind === "rebalance" || pending.kind === "collect") &&
    !lpBreakerAllows(state.breaker, block, config.resumeUsd8).allow
  ) {
    state.drainRetryAt = block + config.haltBlocks;
  }
  return { state, outcome: "missed" };
}

// ---- the decision --------------------------------------------------------------

export type LpPlan =
  | { kind: "noop"; reason: string }
  | {
      kind: "mint";
      tickLower: number;
      tickUpper: number;
      amountWethDesired: bigint;
      amountUsdcDesired: bigint;
      fullRange: boolean;
    }
  // Rebalance = removeLiquidity(liquidity) + collectFees in one bundle; the
  // re-mint happens on a later block once the proceeds are observable.
  | {
      kind: "rebalance";
      tokenId: string;
      liquidity: bigint;
      reason: "out-of-range" | "aged";
      feesUsd8: bigint;
    }
  | { kind: "collect"; tokenId: string; feesUsd8: bigint };

export interface LpEvalInput {
  block: bigint;
  poolTick: number;
  tickSpacing: number;
  poolUsdcPerWeth: number;
  // Oracle fair; <= 0 reads as an unusable feed.
  fairUsdcPerWeth: number;
  // Caller-computed lpFairFrozen result.
  fairFrozen: boolean;
  // Spendable balances (already net of in-flight reservations).
  wethWei: bigint;
  usdcUnits: bigint;
  positions: LpPositionView[];
  // First-seen block per tokenId (lp-lane's mintBlocks map) — the caller
  // updates it before calling; used for maxHoldBlocks aging.
  seenAtBlock: ReadonlyMap<string, bigint>;
  pending: LpPending | null;
  // Caller-side sleeve signal: the taker's WETH sleeve is stopped (its
  // crash exit is unwinding or re-entry is pending). Gates mints when
  // config.sleeveGate is on; drains are unaffected.
  sleeveStopped: boolean;
  // Internal: set by the pending-judgment continuation so the recursive
  // eval does not push a second fair sample for the same decide.
  fairSampled?: boolean;
}

export function lpEvaluate(
  input: LpEvalInput,
  config: LpAgentConfig,
  state: LpLaneState,
): {
  plan: LpPlan;
  state: LpLaneState;
  // What to record as the new pending send when plan emits; undefined on noop.
  pending?: LpPending;
  resolved?: { pending: LpPending; outcome: "landed" | "missed" };
} {
  const noop = (reason: string): ReturnType<typeof lpEvaluate> => ({
    plan: { kind: "noop", reason },
    state,
  });
  const block = input.block;

  // Drawdown-regime gate: the same rolling fair window + Schmitt trigger
  // the runner's EDGE_BUY_DRAWDOWN_BPS uses (observeFair + drawdownBps +
  // edgeBuyThrottleNext). It samples every eval so the window stays warm
  // even while other gates are skipping mints.
  const fairUsd8 =
    input.fairUsdcPerWeth > 0
      ? BigInt(Math.round(input.fairUsdcPerWeth * 1e8))
      : 0n;
  // A zero lookback is no window at all — treat it like a disabled gate
  // rather than feeding observeFair an empty window to stat over.
  if (
    input.fairSampled !== true &&
    config.ddDrawdownBps > 0n &&
    config.ddLookbackBlocks > 0 &&
    fairUsd8 > 0n
  ) {
    const w = observeFair(
      state.fairWindow,
      fairUsd8,
      config.ddLookbackBlocks,
    );
    const sup = edgeBuyThrottleNext(
      state.ddSuppressed,
      drawdownBps(w.peak, w.cur),
      config.ddDrawdownBps,
      config.ddResumeBps,
    );
    if (w.window !== state.fairWindow || sup !== state.ddSuppressed) {
      state = { ...state, fairWindow: w.window, ddSuppressed: sup };
    }
  }

  // Judge the previous send once its landing window closed; inside the
  // window the position set cannot reflect it yet, so eval skips rather
  // than double-emitting (a second mint would open a duplicate NFT).
  if (input.pending !== null) {
    if (block - input.pending.block < BigInt(config.pendingBlocks)) {
      return noop(`lp send in flight (${input.pending.kind})`);
    }
    const judged = lpJudgePending({
      pending: input.pending,
      positions: input.positions,
      block,
      config,
      state,
    });
    state = judged.state;
    const resolved = { pending: input.pending, outcome: judged.outcome };
    // fairSampled: this decide already pushed its fair mark above — a
    // second sample on the same mark would double-count it and could
    // evict the window's peak, releasing the drawdown suppression early.
    const cont = lpEvaluate(
      { ...input, pending: null, fairSampled: true },
      config,
      state,
    );
    return { ...cont, resolved };
  }

  const brk = lpBreakerAllows(state.breaker, block, config.resumeUsd8);
  const drainBlocked = brk.halted && block < state.drainRetryAt;

  // ---- ladder mode: one position per rung ----
  if (config.ladderRungs > 1) {
    return lpLadderEval(input, config, state, brk, drainBlocked, fairUsd8);
  }

  const managed = input.positions.find((p) => p.liquidity > 0n);
  // The tracked exposure only stands while a live position does — a drained
  // or never-landed mint leaves the market flat again.
  if (!managed && state.exposureUsd8 !== "0") {
    state = { ...state, exposureUsd8: "0" };
  }
  if (managed && drainBlocked) {
    return noop(`drain-throttled until block ${state.drainRetryAt}`);
  }

  // ---- managed position: rebalance / collect (never mint-gated) ----
  if (managed) {
    const heldBlocks = block - (input.seenAtBlock.get(managed.tokenId) ?? block);
    const rb = lpRebalanceDue({
      poolTick: input.poolTick,
      tickLower: managed.tickLower,
      tickUpper: managed.tickUpper,
      edgeBufferSpacing: config.edgeBufferSpacing,
      tickSpacing: input.tickSpacing,
      heldBlocks,
      maxHoldBlocks: config.maxHoldBlocks,
    });
    if (rb.due) {
      return {
        plan: {
          kind: "rebalance",
          tokenId: managed.tokenId,
          liquidity: managed.liquidity,
          reason: rb.reason as "out-of-range" | "aged",
          feesUsd8: managed.feesUsd8,
        },
        state,
        pending: {
          kind: "rebalance",
          tokenId: managed.tokenId,
          block,
          feesUsd8: managed.feesUsd8,
        },
      };
    }
    const collectFloorUsd8 = lpCollectFloorUsd8(
      config.collectMinUsd8,
      config.haltedCollectMinUsd8,
      brk.halted,
    );
    if (managed.feesUsd8 >= collectFloorUsd8) {
      return {
        plan: {
          kind: "collect",
          tokenId: managed.tokenId,
          feesUsd8: managed.feesUsd8,
        },
        state,
        pending: {
          kind: "collect",
          tokenId: managed.tokenId,
          block,
          feesUsd8: managed.feesUsd8,
        },
      };
    }
    return noop(`in-range (tokenId ${managed.tokenId})`);
  }

  // ---- collect-only: a zero-liquidity position can still hold fees ----
  const collectOnly = input.positions.find(
    (p) => p.liquidity === 0n && p.feesUsd8 > 0n,
  );
  if (collectOnly && !drainBlocked) {
    return {
      plan: {
        kind: "collect",
        tokenId: collectOnly.tokenId,
        feesUsd8: collectOnly.feesUsd8,
      },
      state,
      pending: {
        kind: "collect",
        tokenId: collectOnly.tokenId,
        block,
        feesUsd8: collectOnly.feesUsd8,
      },
    };
  }

  // Note: no open-position cap. A position with live liquidity is always
  // "managed" and handled by the drain path above, so at most one live
  // position exists at a time; drained zero-liq shells are collected and
  // then inert. (A count-based cap would stall the lane for good after the
  // third rebalance — the NFTs are never burned.)

  // ---- fresh mint (breaker + inventory fences + feed/divergence gated) ----
  const fence = lpMintFences(input, config, state, brk, fairUsd8);
  if (fence.reason !== null) return noop(fence.reason);
  const feedStale = fence.feedStale;

  let size = lpSize({
    wethWei: input.wethWei,
    usdcUnits: input.usdcUnits,
    budgetBps: config.budgetBps,
    maxWethWei: config.maxWethWei,
    maxUsdcUnits: config.maxUsdcUnits,
  });
  // Per-market LP exposure cap: shrink the mint's combined two-leg
  // notional to the headroom under LP_MAX_USD so the layer cannot consume
  // the whole book. Tracked exposure only stands while a live position
  // exists, so headroom is the full cap here — the subtraction keeps the
  // gate honest rather than special-cased.
  // The WETH leg must be valued even when the fair feed is dead (the
  // fullRange fallback path): mark it at the pool price instead — a
  // zero-valued leg would let the cap admit an oversized mint.
  const legPxUsd8 =
    fairUsd8 > 0n
      ? fairUsd8
      : input.poolUsdcPerWeth > 0
        ? BigInt(Math.round(input.poolUsdcPerWeth * 1e8))
        : 0n;
  let mintUsd8 =
    (size.wethWei * legPxUsd8) / 10n ** 18n + size.usdcUnits * 100n;
  if (config.maxLpUsd8 > 0n) {
    const exposure = BigInt(state.exposureUsd8 || "0");
    const headroom =
      config.maxLpUsd8 > exposure ? config.maxLpUsd8 - exposure : 0n;
    if (mintUsd8 > headroom) {
      const scale = (headroom * 10n ** 18n) / mintUsd8;
      size = {
        wethWei: (size.wethWei * scale) / 10n ** 18n,
        usdcUnits: (size.usdcUnits * scale) / 10n ** 18n,
      };
      mintUsd8 =
        (size.wethWei * legPxUsd8) / 10n ** 18n + size.usdcUnits * 100n;
    }
  }
  if (
    size.wethWei < config.minWethWei ||
    size.usdcUnits < config.minUsdcUnits
  ) {
    return noop("dust");
  }

  const useFullRange = config.fullRange || feedStale;
  const range = lpRange({
    poolTick: input.poolTick,
    tickSpacing: input.tickSpacing,
    halfWidthSpacing: config.halfWidthSpacing,
    fairUsdcPerWeth:
      input.fairUsdcPerWeth > 0 ? input.fairUsdcPerWeth : undefined,
    poolUsdcPerWeth:
      input.poolUsdcPerWeth > 0 ? input.poolUsdcPerWeth : undefined,
    fullRange: useFullRange,
  });
  return {
    plan: {
      kind: "mint",
      tickLower: range.tickLower,
      tickUpper: range.tickUpper,
      amountWethDesired: size.wethWei,
      amountUsdcDesired: size.usdcUnits,
      fullRange: useFullRange,
    },
    state: { ...state, exposureUsd8: mintUsd8.toString() },
    pending: { kind: "mint", block, feesUsd8: 0n },
  };
}

// ---- shared fresh-mint fences -----------------------------------------------------

// Every gate a fresh mint must clear, in the single-position path's order:
// breaker halt, sleeve-stop cooldown, drawdown-regime suppression, the
// base-inventory cap, then the feed/divergence gate. Returns the noop reason
// or null; `feedStale` is returned alongside so the caller can decide
// between a centered mint and the full-range fallback.
function lpMintFences(
  input: LpEvalInput,
  config: LpAgentConfig,
  state: LpLaneState,
  brk: { allow: boolean; halted: boolean },
  fairUsd8: bigint,
): { reason: string | null; feedStale: boolean } {
  if (!brk.allow) {
    return {
      reason: `breaker-halt until block ${state.breaker.haltedUntil}`,
      feedStale: false,
    };
  }
  // Sleeve-stop cooldown on this market: the taker's WETH sleeve is
  // stopped, meaning a crash exit is unwinding or re-entry is pending —
  // minting into that regime stacks base exposure on the same side the
  // sleeve is trying to shed.
  if (input.sleeveStopped && config.sleeveGate) {
    return { reason: "sleeve-cooldown", feedStale: false };
  }
  // The suppression flag persists in the lane ledger — a disabled gate
  // (or a zero lookback, which stops the sampler and can never clear it)
  // must not honor a stale armed state left by an earlier config.
  if (
    config.ddDrawdownBps > 0n &&
    config.ddLookbackBlocks > 0 &&
    state.ddSuppressed
  ) {
    return {
      reason: `drawdown-regime (>= ${config.ddDrawdownBps}bps)`,
      feedStale: false,
    };
  }
  // EDGE_MAX_BASE_USD-style cap: a mint commits WETH into the position, so
  // while the base holding marked at fair already exceeds the bound the
  // layer must not stack more of it.
  if (config.maxBaseUsd8 > 0n && fairUsd8 > 0n) {
    const baseUsd8 = (input.wethWei * fairUsd8) / 10n ** 18n;
    if (baseUsd8 >= config.maxBaseUsd8) {
      return {
        reason: `base-cap (${baseUsd8} >= ${config.maxBaseUsd8})`,
        feedStale: false,
      };
    }
  }
  const feedStale = !(input.fairUsdcPerWeth > 0) || input.fairFrozen;
  const divBps =
    input.fairUsdcPerWeth > 0
      ? lpDivergenceBps(input.poolUsdcPerWeth, input.fairUsdcPerWeth)
      : 0n;
  const gate = lpMintGate({
    feedStale,
    divBps,
    maxDivBps: config.maxDivBps,
  });
  // Same convention as lp-lane: a stale feed blocks a centered mint but the
  // full-range fallback still works — unless the operator asked for it we
  // skip rather than mint blind.
  if (gate.blocked && gate.reason === "feed-stale" && !config.fullRange) {
    return {
      reason: input.fairFrozen ? "feed-stale (frozen fair)" : "feed-stale",
      feedStale,
    };
  }
  if (gate.blocked && gate.reason === "divergence") {
    return {
      reason: `divergence ${divBps}bps >= ${config.maxDivBps}bps`,
      feedStale,
    };
  }
  return { reason: null, feedStale };
}

// ---- ladder evaluation ------------------------------------------------------

// A rung's configured half-width in ticks, derived at eval time because the
// fallback width needs the pool's tickSpacing. Fewer configured widths than
// rungs repeats the last entry; none repeats the single-position width.
function lpRungHalfTicks(
  config: LpAgentConfig,
  rung: number,
  tickSpacing: number,
): number {
  const w =
    config.ladderWidthsTicks.length > 0
      ? config.ladderWidthsTicks[
          Math.min(rung, config.ladderWidthsTicks.length - 1)
        ]
      : config.halfWidthSpacing * Math.max(1, tickSpacing);
  return lpLadderHalfTicks(w, tickSpacing);
}

// A rung's share of the LP budget in bps: the configured weight, or an equal
// split with the last rung taking the remainder. A short weight list pads
// with equal shares of what is left; weights past the rung count are ignored.
export function lpRungWeightBps(
  config: LpAgentConfig,
  rung: number,
): bigint {
  const n = Math.max(1, config.ladderRungs);
  if (config.ladderWeightsBps.length > 0 && rung < config.ladderWeightsBps.length) {
    // Clamp the cumulative weight at 10000 — an over-declared list cannot
    // size rungs past the whole LP budget.
    const used = config.ladderWeightsBps
      .slice(0, rung)
      .reduce((a, b) => a + Math.max(0, b), 0);
    return BigInt(
      Math.max(0, Math.min(Math.max(0, config.ladderWeightsBps[rung]), 10_000 - used)),
    );
  }
  const used = config.ladderWeightsBps
    .slice(0, Math.min(rung, config.ladderWeightsBps.length))
    .reduce((a, b) => a + Math.max(0, b), 0);
  const remaining = Math.max(0, 10_000 - used);
  const slotsLeft = Math.max(1, n - Math.min(rung, config.ladderWeightsBps.length));
  // Equal split of the remaining bps over the unweighted rungs, last one
  // mopping up the rounding dust.
  if (config.ladderWeightsBps.length > 0) {
    const idx = rung - config.ladderWeightsBps.length;
    const share = Math.floor(remaining / slotsLeft);
    return BigInt(idx === slotsLeft - 1 ? remaining - share * (slotsLeft - 1) : share);
  }
  const share = Math.floor(10_000 / n);
  return BigInt(rung === n - 1 ? 10_000 - share * (n - 1) : share);
}

function lpLadderEval(
  input: LpEvalInput,
  config: LpAgentConfig,
  state: LpLaneState,
  brk: { allow: boolean; halted: boolean },
  drainBlocked: boolean,
  fairUsd8: bigint,
): ReturnType<typeof lpEvaluate> {
  const noop = (reason: string): ReturnType<typeof lpEvaluate> => ({
    plan: { kind: "noop", reason },
    state,
  });
  const block = input.block;
  const live = input.positions.filter((p) => p.liquidity > 0n);

  // Reconcile the per-position exposure map against live positions — a
  // drained or externally-closed NFT releases its share of LP_MAX_USD.
  {
    const liveIds = new Set(live.map((p) => p.tokenId));
    const map = { ...state.exposureByTokenId };
    let changed = false;
    for (const k of Object.keys(map)) {
      if (!liveIds.has(k)) {
        delete map[k];
        changed = true;
      }
    }
    // A flat exposureUsd8 from single-position state (or a pre-map ledger)
    // with exactly one live position migrates onto that tokenId; with no
    // live position the aggregate clears as before.
    if (
      Object.keys(map).length === 0 &&
      live.length === 1 &&
      BigInt(state.exposureUsd8 || "0") > 0n
    ) {
      map[live[0].tokenId] = state.exposureUsd8;
      changed = true;
    }
    if (changed) {
      state = lpSyncExposure({ ...state, exposureByTokenId: map });
    }
    if (live.length === 0 && state.exposureUsd8 !== "0") {
      state = lpSyncExposure({ ...state, exposureByTokenId: {} });
    }
  }

  if (live.length > 0 && drainBlocked) {
    return noop(`drain-throttled until block ${state.drainRetryAt}`);
  }

  // Rung -> position matching: a live position belongs to the rung whose
  // aligned half-width it carries. Positions matching no rung (legacy,
  // full-range fallback, foreign width) are still drained/collected but
  // count as filling nothing.
  const halfOf = (p: LpPositionView) => (p.tickUpper - p.tickLower) / 2;
  const rungPos: (LpPositionView | undefined)[] = [];
  for (let i = 0; i < config.ladderRungs; i++) {
    const half = lpRungHalfTicks(config, i, input.tickSpacing);
    rungPos[i] = live.find(
      (p) => halfOf(p) === half && !rungPos.includes(p),
    );
  }
  const unmatched = live.filter((p) => !rungPos.includes(p));

  // ---- drain pass: re-center a rung whose tick drifted into its outer
  // band, drain a legacy-shaped position on the spacing buffer; never
  // mint-gated. One send per decide keeps the pending ledger honest.
  for (let i = 0; i < config.ladderRungs; i++) {
    const p = rungPos[i];
    if (p === undefined) continue;
    const heldBlocks = block - (input.seenAtBlock.get(p.tokenId) ?? block);
    const rb = lpLadderRebalDue({
      poolTick: input.poolTick,
      tickLower: p.tickLower,
      tickUpper: p.tickUpper,
      rebalBandBps: config.ladderRebalBandBps,
      heldBlocks,
      maxHoldBlocks: config.maxHoldBlocks,
    });
    if (rb.due) {
      return {
        plan: {
          kind: "rebalance",
          tokenId: p.tokenId,
          liquidity: p.liquidity,
          reason: rb.reason as "out-of-range" | "aged",
          feesUsd8: p.feesUsd8,
        },
        state,
        pending: {
          kind: "rebalance",
          tokenId: p.tokenId,
          block,
          feesUsd8: p.feesUsd8,
        },
      };
    }
  }
  for (const p of unmatched) {
    const heldBlocks = block - (input.seenAtBlock.get(p.tokenId) ?? block);
    const rb = lpRebalanceDue({
      poolTick: input.poolTick,
      tickLower: p.tickLower,
      tickUpper: p.tickUpper,
      edgeBufferSpacing: config.edgeBufferSpacing,
      tickSpacing: input.tickSpacing,
      heldBlocks,
      maxHoldBlocks: config.maxHoldBlocks,
    });
    if (rb.due) {
      return {
        plan: {
          kind: "rebalance",
          tokenId: p.tokenId,
          liquidity: p.liquidity,
          reason: rb.reason as "out-of-range" | "aged",
          feesUsd8: p.feesUsd8,
        },
        state,
        pending: {
          kind: "rebalance",
          tokenId: p.tokenId,
          block,
          feesUsd8: p.feesUsd8,
        },
      };
    }
  }

  // ---- collect pass: same cadence as single mode — a LIVE position
  // collects once its fees clear the dust bound (largest first so a
  // starving rung never queues behind a full one); a drained zero-liq
  // shell collects ANY positive remainder, because it can never accrue
  // new fees and every bound leaves the balance stranded forever.
  const collectFloorUsd8 = lpCollectFloorUsd8(
    config.collectMinUsd8,
    config.haltedCollectMinUsd8,
    brk.halted,
  );
  const collectible = live
    .filter((p) => p.feesUsd8 >= collectFloorUsd8)
    .sort((a, b) => (a.feesUsd8 < b.feesUsd8 ? 1 : -1))[0];
  const collectTarget =
    collectible ??
    input.positions.find((p) => p.liquidity === 0n && p.feesUsd8 > 0n);
  if (collectTarget !== undefined && !drainBlocked) {
    return {
      plan: {
        kind: "collect",
        tokenId: collectTarget.tokenId,
        feesUsd8: collectTarget.feesUsd8,
      },
      state,
      pending: {
        kind: "collect",
        tokenId: collectTarget.tokenId,
        block,
        feesUsd8: collectTarget.feesUsd8,
      },
    };
  }

  // ---- fresh mint: fill the first unfilled rung. All inventory fences
  // apply exactly as in single mode — they halt mints on EVERY rung, and
  // LP_MAX_USD caps the aggregate across rungs, not each rung alone.
  const fence = lpMintFences(input, config, state, brk, fairUsd8);
  if (fence.reason !== null) return noop(fence.reason);
  const feedStale = fence.feedStale;

  // A full-range mint — configured via LP_FULL_RANGE or forced by a stale
  // feed — lands the protocol-wide range, which matches no rung width.
  // The ladder can therefore never satisfy a rung with it: each mint
  // would leave the rungs "missing" forever and duplicate full-range
  // NFTs until the caps ran out. One live position is the whole ladder
  // in this posture — mint only while flat, and deploy the FULL lpSize
  // rather than a rung's share (a weighted slice would strand the rest
  // of the LP budget and can dip under the mint minimum).
  const useFullRange = config.fullRange || feedStale;
  if (useFullRange && live.length > 0) {
    return noop("full-range position live");
  }
  const missing = rungPos.findIndex((p) => p === undefined);
  if (missing === -1) {
    return noop(`ladder full (${config.ladderRungs}/${config.ladderRungs})`);
  }

  const base = lpSize({
    wethWei: input.wethWei,
    usdcUnits: input.usdcUnits,
    budgetBps: config.budgetBps,
    maxWethWei: config.maxWethWei,
    maxUsdcUnits: config.maxUsdcUnits,
  });
  const weight = useFullRange ? 10_000n : lpRungWeightBps(config, missing);
  let size = {
    wethWei: (base.wethWei * weight) / 10_000n,
    usdcUnits: (base.usdcUnits * weight) / 10_000n,
  };
  // Aggregate LP_MAX_USD across all rungs: the cap reads the summed
  // per-position marks (same tracked-notional posture as single mode).
  const legPxUsd8 =
    fairUsd8 > 0n
      ? fairUsd8
      : input.poolUsdcPerWeth > 0
        ? BigInt(Math.round(input.poolUsdcPerWeth * 1e8))
        : 0n;
  let mintUsd8 =
    (size.wethWei * legPxUsd8) / 10n ** 18n + size.usdcUnits * 100n;
  if (config.maxLpUsd8 > 0n) {
    const exposure = lpExposureSum(state);
    const headroom =
      config.maxLpUsd8 > exposure ? config.maxLpUsd8 - exposure : 0n;
    if (mintUsd8 > headroom) {
      const scale = (headroom * 10n ** 18n) / mintUsd8;
      size = {
        wethWei: (size.wethWei * scale) / 10n ** 18n,
        usdcUnits: (size.usdcUnits * scale) / 10n ** 18n,
      };
      mintUsd8 =
        (size.wethWei * legPxUsd8) / 10n ** 18n + size.usdcUnits * 100n;
    }
  }
  if (
    size.wethWei < config.minWethWei ||
    size.usdcUnits < config.minUsdcUnits
  ) {
    return noop("dust");
  }

  const rungHalf = lpRungHalfTicks(config, missing, input.tickSpacing);
  const range = lpRange({
    poolTick: input.poolTick,
    tickSpacing: input.tickSpacing,
    // lpRange wants spacing units: the aligned tick half-width converts
    // back exactly (it is already a spacing multiple by construction).
    halfWidthSpacing: Math.max(1, Math.round(rungHalf / Math.max(1, input.tickSpacing))),
    fairUsdcPerWeth:
      input.fairUsdcPerWeth > 0 ? input.fairUsdcPerWeth : undefined,
    poolUsdcPerWeth:
      input.poolUsdcPerWeth > 0 ? input.poolUsdcPerWeth : undefined,
    fullRange: useFullRange,
  });
  return {
    plan: {
      kind: "mint",
      tickLower: range.tickLower,
      tickUpper: range.tickUpper,
      amountWethDesired: size.wethWei,
      amountUsdcDesired: size.usdcUnits,
      fullRange: useFullRange,
    },
    state,
    pending: {
      kind: "mint",
      block,
      feesUsd8: 0n,
      exposureUsd8: mintUsd8,
      rungHalfTicks: useFullRange ? undefined : rungHalf,
    },
  };
}

// ---- breaker ledger serialization -------------------------------------------------

// Parse a persisted ledger; anything unreadable falls back to a clean one —
// same fail-soft posture as the runtime's state store (a corrupt state file
// must never wedge a decide).
export function lpLaneStateParse(raw: string): LpLaneState {
  try {
    const o = JSON.parse(raw) as {
      breaker?: string;
      drainRetryAt?: string;
      exposureUsd8?: string;
      fairWindow?: string[];
      ddSuppressed?: boolean;
      exposureByTokenId?: Record<string, string>;
    };
    return {
      breaker:
        typeof o.breaker === "string"
          ? lpBreakerParse(o.breaker)
          : lpBreakerInit(),
      drainRetryAt:
        typeof o.drainRetryAt === "string" ? BigInt(o.drainRetryAt) : 0n,
      exposureUsd8:
        typeof o.exposureUsd8 === "string" ? o.exposureUsd8 : "0",
      fairWindow: Array.isArray(o.fairWindow)
        ? o.fairWindow
            .filter((s): s is string => typeof s === "string")
            .map((s) => BigInt(s))
        : [],
      ddSuppressed: o.ddSuppressed === true,
      exposureByTokenId:
        o.exposureByTokenId !== null &&
        typeof o.exposureByTokenId === "object"
          ? Object.fromEntries(
              Object.entries(o.exposureByTokenId).filter(
                (e): e is [string, string] => typeof e[1] === "string",
              ),
            )
          : {},
    };
  } catch {
    return {
      breaker: lpBreakerInit(),
      drainRetryAt: 0n,
      exposureUsd8: "0",
      fairWindow: [],
      ddSuppressed: false,
      exposureByTokenId: {},
    };
  }
}

export function lpLaneStateSerialize(state: LpLaneState): string {
  return JSON.stringify({
    breaker: JSON.stringify(state.breaker),
    drainRetryAt: state.drainRetryAt.toString(),
    exposureUsd8: state.exposureUsd8,
    fairWindow: state.fairWindow.map((s) => s.toString()),
    ddSuppressed: state.ddSuppressed,
    exposureByTokenId: state.exposureByTokenId,
  });
}
