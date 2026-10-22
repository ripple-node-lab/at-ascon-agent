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
// stores all fields as strings). The caller persists it to
// $ERIS_AGENT_STATE_DIR/lp-breaker.json when the runtime mounts a state
// directory; absent the dir it stays a module-level ledger — per-process,
// which matches every other ledger in this agent (pendingSends, sleeveState)
// and is correct for a worker that may be respawned mid-run.
import {
  lpBreakerAddGain,
  lpBreakerAddLoss,
  lpBreakerAllows,
  lpBreakerInit,
  lpBreakerParse,
  lpDivergenceBps,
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
  // Range half-width in multiples of tickSpacing (60 = the wide default).
  halfWidthSpacing: number;
  // Drift buffer inside the range edges that triggers a rebalance.
  edgeBufferSpacing: number;
  // Force a rebalance every N blocks; 0 = drift only.
  maxHoldBlocks: bigint;
  // collectFees fires only at/above this pending-fee estimate (usd8).
  collectMinUsd8: bigint;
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
}

// Env parsing is kept in this module so the knob surface is testable without
// spawning a process. Names follow the lane's LP_* vocabulary; the master
// switch is LP_ENABLED (default off).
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
    budgetBps: BigInt(int("LP_BUDGET_BPS", 3500)),
    maxWethWei: units("LP_MAX_NOTIONAL_WETH", "0.5", 18),
    maxUsdcUnits: units("LP_MAX_NOTIONAL_USDC", "2000", 6),
    halfWidthSpacing: int("LP_HALF_WIDTH_SPACING", 60),
    edgeBufferSpacing: int("LP_EDGE_BUFFER_SPACING", 8),
    maxHoldBlocks: BigInt(int("LP_MAX_HOLD_BLOCKS", 0)),
    collectMinUsd8: units("LP_COLLECT_MIN_USD", "5", 8),
    fullRange: env.LP_FULL_RANGE === "1",
    maxDivBps: BigInt(int("LP_MAX_DIV_BPS", 500)),
    feedFreezeRounds: int("LP_FEED_FREEZE_ROUNDS", 600),
    minWethWei: units("LP_MIN_WETH", "0.005", 18),
    minUsdcUnits: units("LP_MIN_USDC", "10", 6),
    pendingBlocks: int("LP_PENDING_BLOCKS", 3),
    haltUsd8: units("LP_HALT_USD", "250", 8),
    haltBlocks: BigInt(int("LP_HALT_BLOCKS", 150)),
    resumeUsd8: units("LP_RESUME_USD", "0", 8),
    sendLossUsd8: units("LP_SEND_LOSS_USD", "5", 8),
    slippageBps: int("LP_SLIPPAGE_BPS", 100),
    maxBaseUsd8: units("LP_MAX_BASE_USD", "15000", 8),
    maxLpUsd8: units("LP_MAX_USD", "20000", 8),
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
  const state: LpLaneState = { ...opts.state };
  const managed = positions.find((p) => p.liquidity > 0n);
  const target = positions.find((p) => p.tokenId === pending.tokenId);
  let landed: boolean;
  switch (pending.kind) {
    case "mint":
      // A landed mint leaves a managed position behind.
      landed = managed !== undefined;
      break;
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
    if (managed.feesUsd8 >= config.collectMinUsd8) {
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
  if (!brk.allow) {
    return noop(`breaker-halt until block ${state.breaker.haltedUntil}`);
  }
  // Sleeve-stop cooldown on this market: the taker's WETH sleeve is
  // stopped, meaning a crash exit is unwinding or re-entry is pending —
  // minting into that regime stacks base exposure on the same side the
  // sleeve is trying to shed.
  if (input.sleeveStopped && config.sleeveGate) {
    return noop("sleeve-cooldown");
  }
  // The suppression flag persists in the lane ledger — a disabled gate
  // (or a zero lookback, which stops the sampler and can never clear it)
  // must not honor a stale armed state left by an earlier config.
  if (
    config.ddDrawdownBps > 0n &&
    config.ddLookbackBlocks > 0 &&
    state.ddSuppressed
  ) {
    return noop(`drawdown-regime (>= ${config.ddDrawdownBps}bps)`);
  }
  // EDGE_MAX_BASE_USD-style cap: a mint commits WETH into the position, so
  // while the base holding marked at fair already exceeds the bound the
  // layer must not stack more of it.
  if (config.maxBaseUsd8 > 0n && fairUsd8 > 0n) {
    const baseUsd8 = (input.wethWei * fairUsd8) / 10n ** 18n;
    if (baseUsd8 >= config.maxBaseUsd8) {
      return noop(`base-cap (${baseUsd8} >= ${config.maxBaseUsd8})`);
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
    return noop(input.fairFrozen ? "feed-stale (frozen fair)" : "feed-stale");
  }
  if (gate.blocked && gate.reason === "divergence") {
    return noop(`divergence ${divBps}bps >= ${config.maxDivBps}bps`);
  }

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
    };
  } catch {
    return {
      breaker: lpBreakerInit(),
      drainRetryAt: 0n,
      exposureUsd8: "0",
      fairWindow: [],
      ddSuppressed: false,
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
  });
}
