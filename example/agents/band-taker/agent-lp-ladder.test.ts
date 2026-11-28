// agent-lp-ladder.test.ts — the multi-range LP ladder behind LP_LADDER_RUNGS.
// Covers env parsing, rung sizing math (widths/weights), the proportional
// re-center band, rung<->position matching, exposure bookkeeping across
// rungs, and the requirement that every LP_* fence gates mints on ALL rungs
// while LP_MAX_USD caps the aggregate.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  lpConfigFromEnv,
  lpEvaluate,
  lpJudgePending,
  lpLaneStateParse,
  lpLaneStateSerialize,
  lpRungWeightBps,
  type LpAgentConfig,
  type LpEvalInput,
  type LpLaneState,
  type LpPending,
  type LpPositionView,
} from "./agent-lp.js";
import {
  lpBreakerInit,
  lpLadderHalfTicks,
  lpLadderRebalDue,
} from "./lp-math.js";

const TICK = -92220;
const SPACING = 60;
const USD8 = 10n ** 8n;

const CFG: LpAgentConfig = {
  enabled: true,
  budgetBps: 3500n,
  maxWethWei: 0n,
  maxUsdcUnits: 0n,
  halfWidthSpacing: 60,
  edgeBufferSpacing: 8,
  maxHoldBlocks: 0n,
  collectMinUsd8: 5n * USD8,
  haltedCollectMinUsd8: 5n * USD8,
  fullRange: false,
  maxDivBps: 500n,
  feedFreezeRounds: 600,
  minWethWei: 5n * 10n ** 15n,
  minUsdcUnits: 10n * 10n ** 6n,
  pendingBlocks: 3,
  haltUsd8: 250n * USD8,
  haltBlocks: 150n,
  resumeUsd8: 0n,
  sendLossUsd8: 5n * USD8,
  slippageBps: 100,
  maxBaseUsd8: 0n,
  maxLpUsd8: 0n,
  ddDrawdownBps: 0n,
  ddResumeBps: 0n,
  ddLookbackBlocks: 30,
  sleeveGate: true,
  ladderRungs: 4,
  ladderWidthsTicks: [60, 120, 240, 480],
  ladderWeightsBps: [],
  ladderRebalBandBps: 2500,
};

const freshState = (): LpLaneState => ({
  breaker: lpBreakerInit(),
  drainRetryAt: 0n,
  exposureUsd8: "0",
  fairWindow: [],
  ddSuppressed: false,
  exposureByTokenId: {},
});

const baseInput = (over: Partial<LpEvalInput> = {}): LpEvalInput => ({
  block: 100n,
  poolTick: TICK,
  tickSpacing: SPACING,
  poolUsdcPerWeth: 3000,
  fairUsdcPerWeth: 3000,
  fairFrozen: false,
  wethWei: 10n ** 18n, // 1 WETH
  usdcUnits: 10_000n * 10n ** 6n, // 10k USDC
  positions: [],
  seenAtBlock: new Map(),
  pending: null,
  sleeveStopped: false,
  ...over,
});

const pos = (over: Partial<LpPositionView>): LpPositionView => ({
  tokenId: "1",
  tickLower: TICK - 60,
  tickUpper: TICK + 60,
  liquidity: 1_000_000n,
  feesUsd8: 0n,
  ...over,
});

// ---- config parsing ----------------------------------------------------------

test("ladder config: defaults keep single-position mode", () => {
  const c = lpConfigFromEnv({ LP_ENABLED: "1" });
  assert.equal(c.ladderRungs, 1);
  assert.deepEqual(c.ladderWidthsTicks, []);
  assert.deepEqual(c.ladderWeightsBps, []);
  assert.equal(c.ladderRebalBandBps, 2500);
});

test("ladder config: rungs/widths/weights/band parse, garbage degrades", () => {
  const c = lpConfigFromEnv({
    LP_ENABLED: "1",
    LP_LADDER_RUNGS: "4",
    LP_LADDER_WIDTHS_TICKS: "60,120, 240 ,480",
    LP_LADDER_WEIGHTS_BPS: "4000,3000,2000,1000",
    LP_LADDER_REBAL_BAND_BPS: "1500",
  });
  assert.equal(c.ladderRungs, 4);
  assert.deepEqual(c.ladderWidthsTicks, [60, 120, 240, 480]);
  assert.deepEqual(c.ladderWeightsBps, [4000, 3000, 2000, 1000]);
  assert.equal(c.ladderRebalBandBps, 1500);

  const bad = lpConfigFromEnv({
    LP_ENABLED: "1",
    LP_LADDER_RUNGS: "junk",
    LP_LADDER_WIDTHS_TICKS: "60,abc,-3,120",
    LP_LADDER_REBAL_BAND_BPS: "x",
  });
  assert.equal(bad.ladderRungs, 1);
  assert.deepEqual(bad.ladderWidthsTicks, [60, 120]);
  assert.equal(bad.ladderRebalBandBps, 2500);
});

// ---- lp-math helpers ----------------------------------------------------------

test("lpLadderHalfTicks floors to a spacing multiple, min one spacing", () => {
  assert.equal(lpLadderHalfTicks(60, 60), 60);
  assert.equal(lpLadderHalfTicks(119, 60), 60);
  assert.equal(lpLadderHalfTicks(120, 60), 120);
  assert.equal(lpLadderHalfTicks(0, 60), 60);
  assert.equal(lpLadderHalfTicks(30, 60), 60);
});

test("lpLadderRebalDue: band scales with rung width, edges always trip", () => {
  // 240-tick half-width, band 2500bps = 60 ticks band.
  const wide = {
    poolTick: TICK,
    tickLower: TICK - 240,
    tickUpper: TICK + 240,
    rebalBandBps: 2500,
    heldBlocks: 0n,
    maxHoldBlocks: 0n,
  };
  assert.equal(lpLadderRebalDue(wide).due, false);
  // 61 ticks from the lower edge -> inside range, outside band.
  assert.equal(
    lpLadderRebalDue({ ...wide, poolTick: TICK - 179 }).due,
    false,
  );
  // 60 ticks from the edge -> band boundary trips.
  assert.equal(
    lpLadderRebalDue({ ...wide, poolTick: TICK - 180 }).due,
    true,
  );
  // Fully out of range.
  assert.equal(
    lpLadderRebalDue({ ...wide, poolTick: TICK - 300 }).due,
    true,
  );
  // Narrow rung: 60-tick half-width, same bps => 15-tick band.
  const narrow = { ...wide, tickLower: TICK - 60, tickUpper: TICK + 60 };
  assert.equal(lpLadderRebalDue({ ...narrow, poolTick: TICK - 44 }).due, false);
  assert.equal(lpLadderRebalDue({ ...narrow, poolTick: TICK - 45 }).due, true);
  // band 0 still trips at the exact edges (1-tick floor).
  assert.equal(
    lpLadderRebalDue({ ...narrow, rebalBandBps: 0, poolTick: TICK - 60 }).due,
    true,
  );
  assert.equal(
    lpLadderRebalDue({ ...narrow, rebalBandBps: 0, poolTick: TICK - 59 }).due,
    true,
  );
  assert.equal(
    lpLadderRebalDue({ ...narrow, rebalBandBps: 0, poolTick: TICK - 58 }).due,
    false,
  );
  // Aging still fires independently of the band.
  assert.equal(
    lpLadderRebalDue({ ...narrow, heldBlocks: 10n, maxHoldBlocks: 10n }).due,
    true,
  );
});

// ---- rung weights --------------------------------------------------------------

test("lpRungWeightBps: equal split, custom list, remainder, clamp", () => {
  const cfg3 = { ...CFG, ladderRungs: 3 };
  assert.equal(lpRungWeightBps(cfg3, 0), 3333n);
  assert.equal(lpRungWeightBps(cfg3, 1), 3333n);
  assert.equal(lpRungWeightBps(cfg3, 2), 3334n);

  const custom = { ...CFG, ladderWeightsBps: [4000, 3000, 2000, 1000] };
  assert.equal(lpRungWeightBps(custom, 0), 4000n);
  assert.equal(lpRungWeightBps(custom, 3), 1000n);

  // A short list splits what is left equally over the unweighted rungs
  // (5000 left over 3 slots -> 1666/1666/1668, last takes the dust).
  const partial = { ...CFG, ladderWeightsBps: [5000] };
  assert.equal(lpRungWeightBps(partial, 0), 5000n);
  assert.equal(lpRungWeightBps(partial, 1), 1666n);
  assert.equal(lpRungWeightBps(partial, 2), 1666n);
  assert.equal(lpRungWeightBps(partial, 3), 1668n);

  // Over-declared weights cannot exceed the whole budget cumulatively.
  const over = { ...CFG, ladderWeightsBps: [8000, 8000, 8000, 8000] };
  assert.equal(lpRungWeightBps(over, 0), 8000n);
  assert.equal(lpRungWeightBps(over, 1), 2000n);
  assert.equal(lpRungWeightBps(over, 2), 0n);
});

// ---- mint emission ---------------------------------------------------------------

test("ladder: first missing rung mints its own width and weight", () => {
  const cfg = { ...CFG, ladderWeightsBps: [4000, 3000, 2000, 1000] };
  const out = lpEvaluate(baseInput(), cfg, freshState());
  assert.equal(out.plan.kind, "mint");
  if (out.plan.kind !== "mint") return;
  // rung 0: half-width 60 ticks -> centered on the fair-mapped tick.
  assert.equal(out.plan.tickUpper - out.plan.tickLower, 120);
  // budget 3500bps of (1 WETH, 10k USDC) = 0.35 WETH / 3500 USDC;
  // rung weight 4000bps -> 0.14 WETH / 1400 USDC.
  assert.equal(out.plan.amountWethDesired, 14n * 10n ** 16n);
  assert.equal(out.plan.amountUsdcDesired, 1400n * 10n ** 6n);
  assert.equal(out.pending?.kind, "mint");
  assert.equal(out.pending?.rungHalfTicks, 60);
});

test("ladder: an occupied rung shifts the mint to the next rung", () => {
  const cfg = { ...CFG, ladderRungs: 2, ladderWidthsTicks: [120, 240] };
  const existing = pos({ tickLower: TICK - 120, tickUpper: TICK + 120 });
  const out = lpEvaluate(
    baseInput({ positions: [existing] }),
    cfg,
    freshState(),
  );
  assert.equal(out.plan.kind, "mint");
  if (out.plan.kind !== "mint") return;
  assert.equal(out.plan.tickUpper - out.plan.tickLower, 480);
  // rung 1 in an equal 2-rung split gets 5000bps of the budget.
  assert.equal(out.plan.amountWethDesired, 175n * 10n ** 15n);
  assert.equal(out.plan.amountUsdcDesired, 1750n * 10n ** 6n);
});

test("ladder: all rungs filled noops", () => {
  const cfg = { ...CFG, ladderRungs: 2, ladderWidthsTicks: [120, 240] };
  const positions = [
    pos({ tokenId: "a", tickLower: TICK - 120, tickUpper: TICK + 120 }),
    pos({ tokenId: "b", tickLower: TICK - 240, tickUpper: TICK + 240 }),
  ];
  const out = lpEvaluate(baseInput({ positions }), cfg, freshState());
  assert.equal(out.plan.kind, "noop");
  if (out.plan.kind === "noop") assert.match(out.plan.reason, /ladder full/);
});

// ---- re-centering ---------------------------------------------------------------

test("ladder: rung re-centers only inside its proportional band", () => {
  const cfg = { ...CFG, ladderRungs: 2, ladderWidthsTicks: [120, 240] };
  const narrow = pos({
    tokenId: "n",
    tickLower: TICK - 120,
    tickUpper: TICK + 120,
  });
  const wide = pos({
    tokenId: "w",
    tickLower: TICK - 240,
    tickUpper: TICK + 240,
  });
  // Tick inside the narrow rung's 30-tick band (120*0.25) but far from the
  // wide rung's edges: only the narrow rung re-centers.
  const drifted = baseInput({
    poolTick: TICK - 95,
    positions: [narrow, wide],
  });
  const out = lpEvaluate(drifted, cfg, freshState());
  assert.equal(out.plan.kind, "rebalance");
  if (out.plan.kind !== "rebalance") return;
  assert.equal(out.plan.tokenId, "n");
  // Centered enough that nothing re-centers.
  const still = lpEvaluate(
    baseInput({ positions: [narrow, wide] }),
    cfg,
    freshState(),
  );
  assert.equal(still.plan.kind, "noop");
});

test("ladder: unmatched-width positions drain on the spacing buffer", () => {
  const cfg = { ...CFG, ladderRungs: 2, ladderWidthsTicks: [120, 240] };
  const legacy = pos({
    tokenId: "old",
    tickLower: TICK - 3600,
    tickUpper: TICK + 3600,
    liquidity: 1n,
  });
  const out = lpEvaluate(
    baseInput({ poolTick: TICK + 3600 - 480, positions: [legacy] }),
    cfg,
    freshState(),
  );
  assert.equal(out.plan.kind, "rebalance");
  if (out.plan.kind !== "rebalance") return;
  assert.equal(out.plan.tokenId, "old");
});

// ---- collect cadence ---------------------------------------------------------------

test("ladder: collect fires on the fee-heaviest position above the bound", () => {
  const cfg = { ...CFG, ladderRungs: 2, ladderWidthsTicks: [120, 240] };
  const positions = [
    pos({
      tokenId: "a",
      tickLower: TICK - 120,
      tickUpper: TICK + 120,
      feesUsd8: 6n * USD8,
    }),
    pos({
      tokenId: "b",
      tickLower: TICK - 240,
      tickUpper: TICK + 240,
      feesUsd8: 9n * USD8,
    }),
  ];
  const out = lpEvaluate(baseInput({ positions }), cfg, freshState());
  assert.equal(out.plan.kind, "collect");
  if (out.plan.kind !== "collect") return;
  assert.equal(out.plan.tokenId, "b");
});

// ---- exposure / LP_MAX_USD across rungs ---------------------------------------------

test("ladder: landed mint books per-tokenId exposure; drain releases it", () => {
  const state = freshState();
  const mintPending: LpPending = {
    kind: "mint",
    block: 100n,
    feesUsd8: 0n,
    exposureUsd8: 1400n * USD8,
    rungHalfTicks: 60,
  };
  const produced = pos({ tokenId: "nft1" });
  const judged = lpJudgePending({
    pending: mintPending,
    positions: [produced],
    block: 103n,
    config: CFG,
    state,
  });
  assert.equal(judged.outcome, "landed");
  assert.equal(judged.state.exposureByTokenId["nft1"], (1400n * USD8).toString());
  assert.equal(judged.state.exposureUsd8, (1400n * USD8).toString());

  // A landed rebalance on that rung releases its share of the cap.
  const drained = lpJudgePending({
    pending: {
      kind: "rebalance",
      tokenId: "nft1",
      block: 200n,
      feesUsd8: 0n,
    },
    positions: [{ ...produced, liquidity: 0n }],
    block: 203n,
    config: CFG,
    state: judged.state,
  });
  assert.equal(drained.outcome, "landed");
  assert.equal(drained.state.exposureByTokenId["nft1"], undefined);
  assert.equal(drained.state.exposureUsd8, "0");
});

test("ladder: LP_MAX_USD caps the aggregate across rungs", () => {
  // Cap $3000; rung0 already holds $1400 -> rung1 mint shrinks to $1600.
  const cfg = {
    ...CFG,
    ladderRungs: 2,
    ladderWidthsTicks: [120, 240],
    maxLpUsd8: 3000n * USD8,
  };
  const existing = pos({
    tokenId: "r0",
    tickLower: TICK - 120,
    tickUpper: TICK + 120,
  });
  const st = {
    ...freshState(),
    exposureByTokenId: { r0: (1400n * USD8).toString() },
    exposureUsd8: (1400n * USD8).toString(),
  };
  const out = lpEvaluate(baseInput({ positions: [existing] }), cfg, st);
  assert.equal(out.plan.kind, "mint");
  if (out.plan.kind !== "mint") return;
  // The mint's combined notional marks at fair ($3000/WETH):
  // weth*3000*1e8/1e18 + usdc*1e2 <= 1600e8.
  const notional =
    (out.plan.amountWethDesired * 3000n * USD8) / 10n ** 18n +
    out.plan.amountUsdcDesired * 100n;
  assert.ok(notional <= 1600n * USD8);
  assert.ok(notional > 1500n * USD8); // shrunk, not dust-blocked
});

test("ladder: LP_MAX_USD fully consumed dust-blocks the next rung", () => {
  const cfg = {
    ...CFG,
    ladderRungs: 2,
    ladderWidthsTicks: [120, 240],
    maxLpUsd8: 1500n * USD8,
  };
  const existing = pos({
    tokenId: "r0",
    tickLower: TICK - 120,
    tickUpper: TICK + 120,
  });
  const st = {
    ...freshState(),
    exposureByTokenId: { r0: (1500n * USD8).toString() },
    exposureUsd8: (1500n * USD8).toString(),
  };
  const out = lpEvaluate(baseInput({ positions: [existing] }), cfg, st);
  assert.equal(out.plan.kind, "noop");
  if (out.plan.kind === "noop") assert.equal(out.plan.reason, "dust");
});

test("ladder: externally-closed position releases exposure on reconcile", () => {
  const cfg = { ...CFG, ladderRungs: 2, ladderWidthsTicks: [120, 240] };
  const st = {
    ...freshState(),
    exposureByTokenId: { gone: (900n * USD8).toString() },
    exposureUsd8: (900n * USD8).toString(),
  };
  // No live positions: the aggregate clears and the next rung mints.
  const out = lpEvaluate(baseInput(), cfg, st);
  assert.equal(out.plan.kind, "mint");
  assert.equal(out.state.exposureUsd8, "0");
  assert.deepEqual(out.state.exposureByTokenId, {});
});

// ---- fences halt mints on ALL rungs --------------------------------------------------

test("ladder: sleeve cooldown halts mints on every rung", () => {
  const cfg = { ...CFG, ladderRungs: 2, ladderWidthsTicks: [120, 240] };
  const out = lpEvaluate(
    baseInput({ sleeveStopped: true }),
    cfg,
    freshState(),
  );
  assert.equal(out.plan.kind, "noop");
  if (out.plan.kind === "noop") assert.equal(out.plan.reason, "sleeve-cooldown");
});

test("ladder: drawdown suppression halts mints on every rung", () => {
  const cfg = {
    ...CFG,
    ladderRungs: 2,
    ddDrawdownBps: 150n,
    ddResumeBps: 60n,
  };
  // Seed the rolling window with a higher peak so the new sample still
  // reads as a suppressed drawdown regime (~625bps under the peak).
  const st = {
    ...freshState(),
    ddSuppressed: true,
    fairWindow: [3200n * USD8],
  };
  const out = lpEvaluate(baseInput(), cfg, st);
  assert.equal(out.plan.kind, "noop");
  if (out.plan.kind === "noop") {
    assert.match(out.plan.reason, /drawdown-regime/);
  }
});

test("ladder: breaker halt blocks mints but never drains", () => {
  const cfg = { ...CFG, ladderRungs: 2, ladderWidthsTicks: [120, 240] };
  const halted = {
    ...freshState(),
    breaker: { shortfallUsd8: "30000000000", haltedUntil: "200" },
  };
  // Missing rung: mint is blocked by the halt.
  const noMint = lpEvaluate(baseInput(), cfg, halted);
  assert.equal(noMint.plan.kind, "noop");
  // An out-of-band rung still re-centers under a halt (drainBlocked only
  // throttles within drainRetryAt, which is 0 here).
  const drifted = pos({
    tokenId: "n",
    tickLower: TICK - 120,
    tickUpper: TICK + 120,
  });
  const drain = lpEvaluate(
    baseInput({ poolTick: TICK - 200, positions: [drifted] }),
    cfg,
    halted,
  );
  assert.equal(drain.plan.kind, "rebalance");
});

test("ladder: feed gates still apply per mint (stale feed skips, fullRange mints)", () => {
  const cfg = { ...CFG, ladderRungs: 2 };
  const stale = lpEvaluate(
    baseInput({ fairUsdcPerWeth: 0 }),
    cfg,
    freshState(),
  );
  assert.equal(stale.plan.kind, "noop");
  const full = lpEvaluate(
    baseInput({ fairUsdcPerWeth: 0 }),
    { ...cfg, fullRange: true },
    freshState(),
  );
  assert.equal(full.plan.kind, "mint");
  if (full.plan.kind === "mint") assert.equal(full.plan.fullRange, true);
});

// ---- persistence / single-mode parity ------------------------------------------------

test("ladder: lane state round-trips the exposure map", () => {
  const st = {
    ...freshState(),
    exposureByTokenId: { a: "100", b: "200" },
    exposureUsd8: "300",
  };
  const back = lpLaneStateParse(lpLaneStateSerialize(st));
  assert.deepEqual(back.exposureByTokenId, { a: "100", b: "200" });
  assert.equal(back.exposureUsd8, "300");
  // A pre-ladder ledger (no map) still parses.
  const legacy = lpLaneStateParse('{"exposureUsd8":"42"}');
  assert.deepEqual(legacy.exposureByTokenId, {});
  assert.equal(legacy.exposureUsd8, "42");
});

test("ladder: legacy single-position exposure migrates onto its tokenId", () => {
  const cfg = { ...CFG, ladderRungs: 2, ladderWidthsTicks: [120, 240] };
  const st = { ...freshState(), exposureUsd8: "700000000" };
  // A wide legacy position (the single-position 3600-tick half) sits
  // unmatched to any rung but still in-range — migration happens anyway.
  const single = pos({
    tokenId: "solo",
    tickLower: TICK - 3600,
    tickUpper: TICK + 3600,
  });
  const out = lpEvaluate(baseInput({ positions: [single] }), cfg, st);
  assert.equal(out.state.exposureByTokenId["solo"], "700000000");
  // And the migrated exposure counts against LP_MAX_USD headroom.
  const capped = lpEvaluate(
    baseInput({ positions: [single] }),
    { ...cfg, maxLpUsd8: 8n * USD8 },
    st,
  );
  // headroom $1 under a $7 mark -> mint shrinks below the $1 headroom.
  if (capped.plan.kind === "mint") {
    const notional =
      (capped.plan.amountWethDesired * 3000n * USD8) / 10n ** 18n +
      capped.plan.amountUsdcDesired * 100n;
    assert.ok(notional <= 1n * USD8);
  } else {
    // dust-blocked is also correct behavior under a $1 headroom.
    assert.equal(capped.plan.kind, "noop");
  }
});

// ---- Devin Review regression tests ------------------------------------------------

test("ladder: LP_FULL_RANGE mints once for the whole ladder, then stops", () => {
  const cfg = {
    ...CFG,
    ladderRungs: 4,
    ladderWidthsTicks: [120, 240],
    fullRange: true,
  };
  // Flat book -> one full-range mint deploying the WHOLE lpSize (a rung's
  // weighted slice would strand the rest of the budget — BUG_0001).
  const first = lpEvaluate(baseInput(), cfg, freshState());
  assert.equal(first.plan.kind, "mint");
  if (first.plan.kind === "mint") {
    assert.equal(first.plan.fullRange, true);
    assert.equal(first.plan.amountWethDesired, 35n * 10n ** 16n); // 35% of 1 WETH
    assert.equal(first.plan.amountUsdcDesired, 3_500n * 10n ** 6n); // 35% of 10k
  }
  // The landed full-range NFT matches no rung but must not trigger
  // another mint — without the guard it would duplicate every block.
  const fullPos = pos({
    tokenId: "fr",
    tickLower: -887220,
    tickUpper: 887220,
  });
  const second = lpEvaluate(
    baseInput({ positions: [fullPos] }),
    cfg,
    freshState(),
  );
  assert.equal(second.plan.kind, "noop");
  if (second.plan.kind === "noop") {
    assert.equal(second.plan.reason, "full-range position live");
  }
});

test("ladder: a failed mint books sendLoss and no exposure, even beside an unkeyed NFT", () => {
  // An unkeyed live NFT with a DIFFERENT width than the mint's rung is
  // pre-existing — the mint's notional must not be booked onto it.
  const foreign = pos({
    tokenId: "ext",
    tickLower: TICK - 240,
    tickUpper: TICK + 240,
  });
  const judged = lpJudgePending({
    pending: {
      kind: "mint",
      block: 100n,
      feesUsd8: 0n,
      exposureUsd8: 500n * USD8,
      rungHalfTicks: 60,
    },
    positions: [foreign],
    block: 103n,
    config: CFG,
    state: freshState(),
  });
  assert.equal(judged.outcome, "missed");
  assert.deepEqual(judged.state.exposureByTokenId, {});
  assert.equal(judged.state.exposureUsd8, "0");
  assert.equal(judged.state.breaker.shortfallUsd8, (5n * USD8).toString());
});

test("ladder: a drained shell's dust fees still collect", () => {
  const cfg = { ...CFG, ladderRungs: 2, ladderWidthsTicks: [120, 240] };
  const shell = pos({
    tokenId: "sh",
    liquidity: 0n,
    feesUsd8: USD8, // $1 — under the $5 bound, unclaimable forever otherwise
  });
  const rung = pos({
    tokenId: "r0",
    tickLower: TICK - 120,
    tickUpper: TICK + 120,
  });
  const out = lpEvaluate(
    baseInput({ positions: [rung, shell] }),
    cfg,
    freshState(),
  );
  assert.equal(out.plan.kind, "collect");
  if (out.plan.kind !== "collect") return;
  assert.equal(out.plan.tokenId, "sh");
});

test("ladder: rungs=1 keeps the single-position path verbatim", () => {
  const cfg = { ...CFG, ladderRungs: 1 };
  // A live position -> in-range noop, not a second-rung mint.
  const single = pos({
    liquidity: 5n,
    tickLower: TICK - 3600,
    tickUpper: TICK + 3600,
  });
  const out = lpEvaluate(baseInput({ positions: [single] }), cfg, freshState());
  assert.equal(out.plan.kind, "noop");
  if (out.plan.kind === "noop") assert.match(out.plan.reason, /in-range/);
  // Empty book still mints the configured single range.
  const mint = lpEvaluate(baseInput(), cfg, freshState());
  assert.equal(mint.plan.kind, "mint");
});
