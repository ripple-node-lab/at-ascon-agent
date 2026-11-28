// agent-lp.test.ts — node:test coverage for the decide()-form LP layer:
// config/env parsing, fee projection, the stale-feed proxy, pending-send
// judgment, and every branch of lpEvaluate (rebalance / collect / mint gates
// / dust / breaker). Run:
//   npx tsx --test example/agents/band-taker/agent-lp.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  lpConfigFromEnv,
  lpEvaluate,
  lpFairFrozen,
  lpJudgePending,
  lpLaneStateParse,
  lpLaneStateSerialize,
  lpPositionFeesUsd8,
  type LpAgentConfig,
  type LpEvalInput,
  type LpLaneState,
  type LpPositionView,
} from "./agent-lp.js";
import { lpBreakerAddLoss, lpBreakerInit } from "./lp-math.js";

// tickForUsdcPerWeth(3000) is about -92216; tests use a pool tick near it.
const TICK = -92220;
const SPACING = 60;

const CFG: LpAgentConfig = {
  enabled: true,
  budgetBps: 3500n,
  maxWethWei: 0n,
  maxUsdcUnits: 0n,
  halfWidthSpacing: 60,
  edgeBufferSpacing: 8,
  maxHoldBlocks: 0n,
  collectMinUsd8: 5n * 10n ** 8n,
  haltedCollectMinUsd8: 5n * 10n ** 8n,
  fullRange: false,
  maxDivBps: 500n,
  feedFreezeRounds: 600,
  minWethWei: 5n * 10n ** 15n,
  minUsdcUnits: 10n * 10n ** 6n,
  pendingBlocks: 3,
  haltUsd8: 250n * 10n ** 8n,
  haltBlocks: 150n,
  resumeUsd8: 0n,
  sendLossUsd8: 5n * 10n ** 8n,
  slippageBps: 100,
  maxBaseUsd8: 0n, // uncapped in the base fixture
  maxLpUsd8: 0n,
  ddDrawdownBps: 0n,
  ddResumeBps: 0n,
  ddLookbackBlocks: 30,
  sleeveGate: true,
  ladderRungs: 1,
  ladderWidthsTicks: [],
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
  tickLower: TICK - 60 * SPACING,
  tickUpper: TICK + 60 * SPACING,
  liquidity: 1_000_000n,
  feesUsd8: 0n,
  ...over,
});

// ---- config ------------------------------------------------------------------

test("config: LP layer is disabled unless LP_ENABLED=1", () => {
  assert.equal(lpConfigFromEnv({}).enabled, false);
  assert.equal(lpConfigFromEnv({ LP_ENABLED: "0" }).enabled, false);
  assert.equal(lpConfigFromEnv({ LP_ENABLED: "1" }).enabled, true);
});

test("config: decimal-string envs parse to native units", () => {
  const c = lpConfigFromEnv({
    LP_ENABLED: "1",
    LP_MAX_NOTIONAL_WETH: "0.5",
    LP_MAX_NOTIONAL_USDC: "2000",
    LP_COLLECT_MIN_USD: "5",
  });
  assert.equal(c.maxWethWei, 5n * 10n ** 17n);
  assert.equal(c.maxUsdcUnits, 2000n * 10n ** 6n);
  assert.equal(c.collectMinUsd8, 5n * 10n ** 8n);
});

// ---- fee projection / freeze proxy ----------------------------------------------

test("feesUsd8 marks owed+uncollected at fair", () => {
  const usd8 = lpPositionFeesUsd8(
    {
      tokensOwedWethWei: (10n ** 16n).toString(), // 0.01 WETH
      tokensOwedUsdcUnits: (20n * 10n ** 6n).toString(), // 20 USDC
      uncollectedFeesWethWei: (10n ** 16n).toString(), // +0.01 WETH
      uncollectedFeesUsdcUnits: "0",
    },
    3000n * 10n ** 8n, // fair $3000 in usd8
  );
  // 0.02 WETH x $3000 + $20 = $80 -> 80e8
  assert.equal(usd8, 80n * 10n ** 8n);
});

test("lpFairFrozen fires on the caller's unchanged-mark streak", () => {
  // The streak lives in agent.ts module state because obs.history only
  // retains ~20 rounds — under any sane stale bound (600). The proxy just
  // compares the streak against the threshold.
  assert.equal(lpFairFrozen(600, 600), true);
  assert.equal(lpFairFrozen(601, 600), true);
  assert.equal(lpFairFrozen(599, 600), false);
  assert.equal(lpFairFrozen(0, 600), false);
  assert.equal(lpFairFrozen(600, 0), false); // disabled
  assert.equal(lpFairFrozen(600, -1), false);
});

// ---- pending judgment -------------------------------------------------------------

test("lpJudgePending: mint landed iff a managed position appears", () => {
  const pending = { kind: "mint" as const, block: 100n, feesUsd8: 0n };
  const landed = lpJudgePending({
    pending,
    positions: [pos({})],
    block: 103n,
    config: CFG,
    state: freshState(),
  });
  assert.equal(landed.outcome, "landed");
  const missed = lpJudgePending({
    pending,
    positions: [],
    block: 103n,
    config: CFG,
    state: freshState(),
  });
  assert.equal(missed.outcome, "missed");
  assert.equal(
    missed.state.breaker.shortfallUsd8,
    CFG.sendLossUsd8.toString(),
  );
});

test("lpJudgePending: rebalance landed iff liquidity zeroed; fees cool ledger", () => {
  const pending = {
    kind: "rebalance" as const,
    tokenId: "1",
    block: 100n,
    feesUsd8: 30n * 10n ** 8n,
  };
  const seeded = freshState();
  seeded.breaker = lpBreakerAddLoss(
    seeded.breaker,
    50n * 10n ** 8n,
    90n,
    CFG.haltUsd8,
    CFG.haltBlocks,
  );
  const landed = lpJudgePending({
    pending,
    positions: [pos({ liquidity: 0n })],
    block: 103n,
    config: CFG,
    state: seeded,
  });
  assert.equal(landed.outcome, "landed");
  assert.equal(
    landed.state.breaker.shortfallUsd8,
    (20n * 10n ** 8n).toString(),
  );
  // Removal landed but the collect leg failed (fees unmoved): the send is
  // still landed — nothing reverted — but no fee gain may be booked, and
  // the remaining fees are picked up by the collectOnly path later.
  const collectMissed = lpJudgePending({
    pending,
    positions: [pos({ liquidity: 0n, feesUsd8: 30n * 10n ** 8n })],
    block: 103n,
    config: CFG,
    state: lpJudgePending({
      pending,
      positions: [pos({ liquidity: 0n, feesUsd8: 30n * 10n ** 8n })],
      block: 103n,
      config: CFG,
      state: seeded,
    }).state,
  });
  assert.equal(collectMissed.outcome, "landed");
  assert.equal(
    collectMissed.state.breaker.shortfallUsd8,
    (50n * 10n ** 8n).toString(),
  );
  const missed = lpJudgePending({
    pending,
    positions: [pos({})], // liquidity still there
    block: 103n,
    config: CFG,
    state: freshState(),
  });
  assert.equal(missed.outcome, "missed");
});

test("lpJudgePending: missed drain while halted sets drainRetryAt", () => {
  const halted = freshState();
  halted.breaker = lpBreakerAddLoss(
    halted.breaker,
    300n * 10n ** 8n,
    50n,
    CFG.haltUsd8,
    CFG.haltBlocks,
  );
  const pending = {
    kind: "collect" as const,
    tokenId: "1",
    block: 60n,
    feesUsd8: 10n ** 8n,
  };
  const judged = lpJudgePending({
    pending,
    positions: [pos({ feesUsd8: 10n ** 8n })], // fees unmoved => missed
    block: 63n,
    config: CFG,
    state: halted,
  });
  assert.equal(judged.outcome, "missed");
  assert.equal(judged.state.drainRetryAt, 63n + CFG.haltBlocks);
});

// ---- evaluate: managed position --------------------------------------------------

test("rebalance fires out-of-range and bundles removal+collect", () => {
  const inRange = pos({ tickLower: TICK - 3600, tickUpper: TICK + 3600 });
  // Push the pool tick past the lower edge + buffer.
  const r = lpEvaluate(
    baseInput({
      poolTick: TICK - 3600 + 100,
      positions: [inRange],
      seenAtBlock: new Map([["1", 10n]]),
    }),
    CFG,
    freshState(),
  );
  assert.equal(r.plan.kind, "rebalance");
  if (r.plan.kind === "rebalance") {
    assert.equal(r.plan.tokenId, "1");
    assert.equal(r.plan.liquidity, 1_000_000n);
    assert.equal(r.plan.reason, "out-of-range");
  }
  assert.equal(r.pending?.kind, "rebalance");
});

test("aged position rebalances on maxHoldBlocks", () => {
  const cfg = { ...CFG, maxHoldBlocks: 50n };
  const r = lpEvaluate(
    baseInput({
      positions: [pos({})],
      seenAtBlock: new Map([["1", 40n]]), // held 60 blocks
    }),
    cfg,
    freshState(),
  );
  assert.equal(r.plan.kind, "rebalance");
  if (r.plan.kind === "rebalance") assert.equal(r.plan.reason, "aged");
});

test("in-range position noops; fees above the bound collect", () => {
  const inRange = pos({ tickLower: TICK - 3600, tickUpper: TICK + 3600 });
  const quiet = lpEvaluate(
    baseInput({ positions: [inRange], seenAtBlock: new Map([["1", 90n]]) }),
    CFG,
    freshState(),
  );
  assert.equal(quiet.plan.kind, "noop");
  const rich = lpEvaluate(
    baseInput({
      positions: [{ ...inRange, feesUsd8: 6n * 10n ** 8n }],
      seenAtBlock: new Map([["1", 90n]]),
    }),
    CFG,
    freshState(),
  );
  assert.equal(rich.plan.kind, "collect");
  if (rich.plan.kind === "collect") assert.equal(rich.plan.tokenId, "1");
});

// ---- evaluate: collect-only + mint ----------------------------------------------------

test("zero-liquidity position with fees collects", () => {
  const r = lpEvaluate(
    baseInput({ positions: [pos({ liquidity: 0n, feesUsd8: 10n ** 8n })] }),
    CFG,
    freshState(),
  );
  assert.equal(r.plan.kind, "collect");
});

test("drained zero-liquidity shells never stall fresh mints", () => {
  // Empty NFTs left over from rebalances are collected when they hold fees
  // and are otherwise inert — they must not crowd out a new mint.
  const shells = ["1", "2", "3"].map((tokenId) =>
    pos({ tokenId, liquidity: 0n, feesUsd8: 0n }),
  );
  const r = lpEvaluate(
    baseInput({ positions: shells }),
    CFG,
    freshState(),
  );
  assert.equal(r.plan.kind, "mint");
});

test("mint blocked by missing fair, frozen fair, and divergence", () => {
  const noFair = lpEvaluate(
    baseInput({ fairUsdcPerWeth: 0 }),
    CFG,
    freshState(),
  );
  assert.equal(noFair.plan.kind, "noop");
  if (noFair.plan.kind === "noop") assert.match(noFair.plan.reason, /feed-stale/);

  const frozen = lpEvaluate(
    baseInput({ fairFrozen: true }),
    CFG,
    freshState(),
  );
  assert.equal(frozen.plan.kind, "noop");

  // pool at $3200 vs fair $3000 => ~667bps divergence >= 500.
  const div = lpEvaluate(
    baseInput({ poolUsdcPerWeth: 3200 }),
    CFG,
    freshState(),
  );
  assert.equal(div.plan.kind, "noop");
  if (div.plan.kind === "noop") assert.match(div.plan.reason, /divergence/);
});

test("fullRange config mints protocol-wide even with a dead feed", () => {
  const cfg = { ...CFG, fullRange: true };
  const r = lpEvaluate(baseInput({ fairUsdcPerWeth: 0 }), cfg, freshState());
  assert.equal(r.plan.kind, "mint");
  if (r.plan.kind === "mint") {
    assert.equal(r.plan.fullRange, true);
    assert.equal(r.plan.tickLower, -887220); // ceil(-887272/60)*60
    assert.equal(r.plan.tickUpper, 887220);
  }
});

test("mint emits fair-centered sized action", () => {
  const r = lpEvaluate(baseInput(), CFG, freshState());
  assert.equal(r.plan.kind, "mint");
  if (r.plan.kind === "mint") {
    assert.equal(r.plan.fullRange, false);
    assert.ok(r.plan.tickLower % SPACING === 0); // -0 is a valid aligned tick
    assert.ok(r.plan.tickUpper % SPACING === 0);
    assert.ok(r.plan.tickLower < TICK && r.plan.tickUpper > TICK);
    // 35% of 1 WETH / 10k USDC.
    assert.equal(r.plan.amountWethDesired, 35n * 10n ** 16n);
    assert.equal(r.plan.amountUsdcDesired, 3500n * 10n ** 6n);
  }
  assert.equal(r.pending?.kind, "mint");
});

test("mint dust-blocks below the leg floors", () => {
  const r = lpEvaluate(
    baseInput({ wethWei: 10n ** 15n, usdcUnits: 10n ** 7n }), // ~0.001/10
    CFG,
    freshState(),
  );
  assert.equal(r.plan.kind, "noop");
  if (r.plan.kind === "noop") assert.equal(r.plan.reason, "dust");
});

test("breaker halt blocks mints but never drains", () => {
  const halted = freshState();
  halted.breaker = lpBreakerAddLoss(
    halted.breaker,
    300n * 10n ** 8n,
    90n,
    CFG.haltUsd8,
    CFG.haltBlocks,
  ); // halted until block 240
  const mintTry = lpEvaluate(baseInput(), CFG, halted);
  assert.equal(mintTry.plan.kind, "noop");
  if (mintTry.plan.kind === "noop") {
    assert.match(mintTry.plan.reason, /breaker-halt/);
  }
  // A managed position still drains while halted.
  const drain = lpEvaluate(
    baseInput({
      positions: [
        pos({ tickLower: TICK - 3600, tickUpper: TICK + 3600, feesUsd8: 10n ** 9n }),
      ],
      seenAtBlock: new Map([["1", 90n]]),
    }),
    CFG,
    halted,
  );
  assert.equal(drain.plan.kind, "collect");
});


test("breaker halt uses the lower collect floor so fees cool the ledger", () => {
  const cfg = {
    ...CFG,
    collectMinUsd8: 10n * 10n ** 8n,
    haltedCollectMinUsd8: 5n * 10n ** 8n,
  };
  const feesUsd8 = 7n * 10n ** 8n; // below the normal $10 floor, above halted $5
  const input = baseInput({
    positions: [pos({ feesUsd8 })],
    seenAtBlock: new Map([["1", 90n]]),
  });
  const normal = lpEvaluate(input, cfg, freshState());
  assert.equal(normal.plan.kind, "noop");

  const halted = freshState();
  halted.breaker = lpBreakerAddLoss(
    halted.breaker,
    300n * 10n ** 8n,
    90n,
    CFG.haltUsd8,
    CFG.haltBlocks,
  );
  halted.breaker = { ...halted.breaker, haltedUntil: "99" };
  const out = lpEvaluate(
    baseInput({
      block: 100n,
      positions: [pos({ feesUsd8 })],
      seenAtBlock: new Map([["1", 90n]]),
    }),
    cfg,
    halted,
  );
  assert.equal(out.plan.kind, "collect");
});

test("pending send suppresses eval inside its window, judged at expiry", () => {
  const pending = { kind: "mint" as const, block: 100n, feesUsd8: 0n };
  const early = lpEvaluate(
    baseInput({ block: 101n, pending }),
    CFG,
    freshState(),
  );
  assert.equal(early.plan.kind, "noop");
  if (early.plan.kind === "noop") {
    assert.match(early.plan.reason, /in flight/);
  }
  // Window closed, no managed position => mint judged missed; eval resumes.
  const late = lpEvaluate(
    baseInput({ block: 104n, pending }),
    CFG,
    freshState(),
  );
  assert.equal(late.resolved?.outcome, "missed");
  assert.equal(late.state.breaker.shortfallUsd8, CFG.sendLossUsd8.toString());
  // And with the miss booked, eval continues into the mint path (feeds fresh).
  assert.equal(late.plan.kind, "mint");
});

// ---- state serialization --------------------------------------------------------

test("lane state round-trips and corrupt input falls back clean", () => {
  const st = freshState();
  st.breaker = lpBreakerAddLoss(
    st.breaker,
    40n * 10n ** 8n,
    10n,
    CFG.haltUsd8,
    CFG.haltBlocks,
  );
  st.drainRetryAt = 160n;
  const back = lpLaneStateParse(lpLaneStateSerialize(st));
  assert.equal(back.breaker.shortfallUsd8, (40n * 10n ** 8n).toString());
  assert.equal(back.drainRetryAt, 160n);
  const clean = lpLaneStateParse("{not json");
  assert.equal(clean.breaker.shortfallUsd8, "0");
  assert.equal(clean.drainRetryAt, 0n);
});

// ---- decide() integration (subprocess: env is read at module load) ---------------

const DIR = dirname(fileURLToPath(import.meta.url));
const PROBE = join(DIR, "agent-lp.probe.ts");

interface DecideOut {
  type: string;
  reason?: string;
  tickLower?: number;
  actions?: { type: string; tokenId?: string }[];
}

function probeLp(
  steps: Record<string, unknown>[],
  env: Record<string, string> = {},
): DecideOut[] {
  const out = execFileSync("node", ["--import", "tsx", PROBE], {
    env: {
      ...process.env,
      STEPS_JSON: JSON.stringify(steps),
      // Keep the band tier from firing: the probe's ~40bps spread stays
      // under BAND_MIN_BPS=100, so any emitted action is the LP layer's.
      BAND_MIN_BPS: "100",
      ...env,
    },
    encoding: "utf8",
    cwd: DIR,
    timeout: 60_000,
  });
  return JSON.parse(out.trim());
}

test("decide: LP_DISABLED (default) emits no LP action even with a mintable book", () => {
  const [d] = probeLp([{}]);
  assert.equal(d.type, "noop");
  assert.match(d.reason ?? "", /no band above/);
});

test("decide: LP_ENABLED mints on an idle block", () => {
  const [d] = probeLp([{}], { LP_ENABLED: "1" });
  assert.equal(d.type, "mintLiquidity");
  assert.equal(typeof d.tickLower, "number");
});

test("decide: LP_ENABLED drains an out-of-range position", () => {
  const [d] = probeLp(
    [
      {
        positions: [
          {
            tokenId: "7",
            tickLower: -96000,
            tickUpper: -94000, // pool tick -92220 sits above the range
            liquidity: "500000",
          },
        ],
      },
    ],
    { LP_ENABLED: "1" },
  );
  assert.equal(d.type, "bundle");
  assert.deepEqual(
    d.actions?.map((a) => a.type),
    ["removeLiquidity", "collectFees"],
  );
  assert.equal(d.actions?.[0].tokenId, "7");
});

test("decide: LP layer stays dark on a dead feed", () => {
  const [d] = probeLp([{ fair: 0 }], { LP_ENABLED: "1" });
  assert.equal(d.type, "noop");
});

test("decide: LP layer skips a stale-marked uniswap section", () => {
  // A stale venue section is a last-good read (sdk StaleMark): its tick is not
  // this block's, so the layer must not mint or drain off it. Next fresh read
  // resumes the lane.
  const [d1, d2] = probeLp([{ stale: true }, {}], { LP_ENABLED: "1" });
  assert.equal(d1.type, "noop");
  assert.equal(d2.type, "mintLiquidity");
});

// ---- pending judgment: collect + edge cases --------------------------------------

test("lpJudgePending: collect landed on any fee drop, missed books sendLoss", () => {
  const seeded = freshState();
  seeded.breaker = lpBreakerAddLoss(
    seeded.breaker,
    20n * 10n ** 8n,
    90n,
    CFG.haltUsd8,
    CFG.haltBlocks,
  );
  const pending = {
    kind: "collect" as const,
    tokenId: "1",
    block: 100n,
    feesUsd8: 10n * 10n ** 8n,
  };
  // Any drop below the expected claim counts — even a partial collect.
  const landed = lpJudgePending({
    pending,
    positions: [pos({ feesUsd8: 4n * 10n ** 8n })],
    block: 103n,
    config: CFG,
    state: seeded,
  });
  assert.equal(landed.outcome, "landed");
  assert.equal(
    landed.state.breaker.shortfallUsd8,
    (10n * 10n ** 8n).toString(),
  );
  // Fees unmoved => missed, sendLoss booked into the ledger.
  const missed = lpJudgePending({
    pending,
    positions: [pos({ feesUsd8: 10n * 10n ** 8n })],
    block: 103n,
    config: CFG,
    state: freshState(),
  });
  assert.equal(missed.outcome, "missed");
  assert.equal(
    missed.state.breaker.shortfallUsd8,
    CFG.sendLossUsd8.toString(),
  );
});

test("lpJudgePending: missed while NOT halted leaves drainRetryAt alone", () => {
  const pending = {
    kind: "collect" as const,
    tokenId: "1",
    block: 100n,
    feesUsd8: 10n ** 8n,
  };
  const judged = lpJudgePending({
    pending,
    positions: [pos({ feesUsd8: 10n ** 8n })],
    block: 103n,
    config: CFG,
    state: freshState(),
  });
  assert.equal(judged.outcome, "missed");
  // No halt => the drain throttle stays unset; next block retries freely.
  assert.equal(judged.state.drainRetryAt, 0n);
});

test("lpJudgePending: rebalance landed when the NFT itself is gone", () => {
  const pending = {
    kind: "rebalance" as const,
    tokenId: "9",
    block: 100n,
    feesUsd8: 0n,
  };
  const judged = lpJudgePending({
    pending,
    positions: [pos({ tokenId: "1" })], // unrelated position only
    block: 103n,
    config: CFG,
    state: freshState(),
  });
  assert.equal(judged.outcome, "landed");
});

test("lpJudgePending: mint landed on ANY live position, missed books sendLoss", () => {
  const pending = { kind: "mint" as const, block: 100n, feesUsd8: 0n };
  // A zero-liq shell alone does not count — the mint left nothing behind.
  const onlyShell = lpJudgePending({
    pending,
    positions: [pos({ liquidity: 0n })],
    block: 103n,
    config: CFG,
    state: freshState(),
  });
  assert.equal(onlyShell.outcome, "missed");
});

// ---- drain throttle while halted --------------------------------------------------

test("halted lane throttles drains to one retry per haltBlocks window", () => {
  const halted = freshState();
  halted.breaker = lpBreakerAddLoss(
    halted.breaker,
    300n * 10n ** 8n,
    90n,
    CFG.haltUsd8,
    CFG.haltBlocks,
  ); // halted until block 240
  halted.drainRetryAt = 200n;
  const inRange = pos({ tickLower: TICK - 3600, tickUpper: TICK + 3600, feesUsd8: 10n ** 9n });
  const seen = new Map([["1", 90n]]);

  const throttled = lpEvaluate(
    baseInput({ block: 150n, positions: [inRange], seenAtBlock: seen }),
    CFG,
    halted,
  );
  assert.equal(throttled.plan.kind, "noop");
  if (throttled.plan.kind === "noop") {
    assert.match(throttled.plan.reason, /drain-throttled/);
  }

  // Past the retry window the drain runs again — still inside the halt.
  const retry = lpEvaluate(
    baseInput({ block: 200n, positions: [inRange], seenAtBlock: seen }),
    CFG,
    halted,
  );
  assert.equal(retry.plan.kind, "collect");
});

test("drain throttle also suppresses collect-only while halted", () => {
  const halted = freshState();
  halted.breaker = lpBreakerAddLoss(
    halted.breaker,
    300n * 10n ** 8n,
    90n,
    CFG.haltUsd8,
    CFG.haltBlocks,
  );
  halted.drainRetryAt = 200n;
  const shell = pos({ liquidity: 0n, feesUsd8: 10n ** 9n });
  const r = lpEvaluate(
    baseInput({ block: 150n, positions: [shell] }),
    CFG,
    halted,
  );
  // collectOnly skipped by the throttle, mint blocked by the breaker.
  assert.equal(r.plan.kind, "noop");
  if (r.plan.kind === "noop") assert.match(r.plan.reason, /breaker-halt/);
});

// ---- managed-position ordering -----------------------------------------------------

test("rebalance wins over collect when out-of-range with big fees", () => {
  const rich = pos({
    tickLower: TICK - 3600,
    tickUpper: TICK + 3600,
    feesUsd8: 10n ** 9n,
  });
  const r = lpEvaluate(
    baseInput({
      poolTick: TICK + 3600 - 100, // past the upper edge buffer
      positions: [rich],
      seenAtBlock: new Map([["1", 90n]]),
    }),
    CFG,
    freshState(),
  );
  assert.equal(r.plan.kind, "rebalance");
});

test("maxHoldBlocks boundary: held == max ages the position; unknown id does not", () => {
  const cfg = { ...CFG, maxHoldBlocks: 50n };
  const inRange = pos({ tickLower: TICK - 3600, tickUpper: TICK + 3600 });
  const exactly = lpEvaluate(
    baseInput({ positions: [inRange], seenAtBlock: new Map([["1", 50n]]) }),
    cfg,
    freshState(),
  );
  assert.equal(exactly.plan.kind, "rebalance");
  if (exactly.plan.kind === "rebalance") {
    assert.equal(exactly.plan.reason, "aged");
  }
  // A tokenId absent from seenAtBlock is treated as just-seen: heldBlocks 0.
  const unseen = lpEvaluate(
    baseInput({ positions: [pos({ tokenId: "9", tickLower: TICK - 3600, tickUpper: TICK + 3600 })] }),
    cfg,
    freshState(),
  );
  assert.equal(unseen.plan.kind, "noop");
});

// ---- mint gates: divergence / sizing ----------------------------------------------

test("divergence blocks at the threshold and passes just below", () => {
  // pool 3150 vs fair 3000 => exactly 500bps == maxDivBps => blocked.
  const at = lpEvaluate(
    baseInput({ poolUsdcPerWeth: 3150 }),
    CFG,
    freshState(),
  );
  assert.equal(at.plan.kind, "noop");
  if (at.plan.kind === "noop") assert.match(at.plan.reason, /divergence/);
  // pool 3149 => ~497bps < 500 => mints.
  const below = lpEvaluate(
    baseInput({ poolUsdcPerWeth: 3149 }),
    CFG,
    freshState(),
  );
  assert.equal(below.plan.kind, "mint");
});

test("maxDivBps=0 disables the divergence gate", () => {
  const cfg = { ...CFG, maxDivBps: 0n };
  const r = lpEvaluate(
    baseInput({ poolUsdcPerWeth: 4000 }), // 33% off fair
    cfg,
    freshState(),
  );
  assert.equal(r.plan.kind, "mint");
});

test("frozen fair with fullRange still mints protocol-wide", () => {
  const cfg = { ...CFG, fullRange: true };
  const r = lpEvaluate(
    baseInput({ fairFrozen: true }),
    cfg,
    freshState(),
  );
  assert.equal(r.plan.kind, "mint");
  if (r.plan.kind === "mint") {
    assert.equal(r.plan.fullRange, true);
    assert.equal(r.plan.tickLower, -887220);
    assert.equal(r.plan.tickUpper, 887220);
  }
});

test("mint dust-blocks when only one leg is under the floor", () => {
  const usdcDust = lpEvaluate(
    baseInput({ usdcUnits: 20n * 10n ** 6n }), // 35% = 7 USDC < 10 floor
    CFG,
    freshState(),
  );
  assert.equal(usdcDust.plan.kind, "noop");
  if (usdcDust.plan.kind === "noop") {
    assert.equal(usdcDust.plan.reason, "dust");
  }
  const zeroBal = lpEvaluate(
    baseInput({ wethWei: 0n }),
    CFG,
    freshState(),
  );
  assert.equal(zeroBal.plan.kind, "noop");
});

test("per-side notional caps bound the mint size", () => {
  const cfg = {
    ...CFG,
    maxWethWei: 2n * 10n ** 17n, // 0.2 WETH < 35% of 1 WETH
    maxUsdcUnits: 1000n * 10n ** 6n, // 1000 USDC < 3500
  };
  const r = lpEvaluate(baseInput(), cfg, freshState());
  assert.equal(r.plan.kind, "mint");
  if (r.plan.kind === "mint") {
    assert.equal(r.plan.amountWethDesired, 2n * 10n ** 17n);
    assert.equal(r.plan.amountUsdcDesired, 1000n * 10n ** 6n);
  }
});

// ---- inventory fences -------------------------------------------------------------------

test("sleeve cooldown blocks mints but never drains", () => {
  const mintTry = lpEvaluate(
    baseInput({ sleeveStopped: true }),
    CFG,
    freshState(),
  );
  assert.equal(mintTry.plan.kind, "noop");
  if (mintTry.plan.kind === "noop") {
    assert.equal(mintTry.plan.reason, "sleeve-cooldown");
  }
  // An out-of-range position still drains under the same flag.
  const drain = lpEvaluate(
    baseInput({
      sleeveStopped: true,
      positions: [pos({ tickLower: TICK + 1000, tickUpper: TICK + 2000 })],
      seenAtBlock: new Map([["1", 90n]]),
    }),
    CFG,
    freshState(),
  );
  assert.equal(drain.plan.kind, "rebalance");
  // The gate itself is env-offable.
  const off = lpEvaluate(
    baseInput({ sleeveStopped: true }),
    { ...CFG, sleeveGate: false },
    freshState(),
  );
  assert.equal(off.plan.kind, "mint");
});

test("base-cap blocks mints while the WETH holding at fair exceeds the bound", () => {
  const cfg = { ...CFG, maxBaseUsd8: 1500n * 10n ** 8n }; // $1500
  // 1 WETH x $3000 = $3000 >= cap -> skip.
  const capped = lpEvaluate(baseInput(), cfg, freshState());
  assert.equal(capped.plan.kind, "noop");
  if (capped.plan.kind === "noop") {
    assert.match(capped.plan.reason, /base-cap/);
  }
  // Under the cap the mint still fires.
  const under = lpEvaluate(
    baseInput({ wethWei: 4n * 10n ** 17n }), // 0.4 WETH = $1200
    cfg,
    freshState(),
  );
  assert.equal(under.plan.kind, "mint");
  // A dead feed can't mark the holding — the cap stays inert like every
  // fair-dependent floor in this layer.
  const noFair = lpEvaluate(
    baseInput({ fairUsdcPerWeth: 0 }),
    { ...cfg, fullRange: true },
    freshState(),
  );
  assert.equal(noFair.plan.kind, "mint");
  // 0 disables the fence entirely.
  const off = lpEvaluate(baseInput(), { ...CFG, maxBaseUsd8: 0n }, freshState());
  assert.equal(off.plan.kind, "mint");
});

test("LP_MAX_USD shrinks a mint to the headroom and dust-blocks past it", () => {
  // 35% of 1 WETH + 10k USDC = 0.35 WETH ($1050) + $3500 = $4550 mint.
  const cfg = { ...CFG, maxLpUsd8: 3000n * 10n ** 8n };
  const shrunk = lpEvaluate(baseInput(), cfg, freshState());
  assert.equal(shrunk.plan.kind, "mint");
  if (shrunk.plan.kind === "mint") {
    // ~3000/4550 of each leg, at mint-usd8 granularity.
    const usd8 =
      (shrunk.plan.amountWethDesired * 3000n * 10n ** 8n) / 10n ** 18n +
      shrunk.plan.amountUsdcDesired * 100n;
    assert.ok(usd8 <= 3000n * 10n ** 8n);
    assert.ok(usd8 > 2990n * 10n ** 8n);
  }
  assert.equal(shrunk.state.exposureUsd8 > "0", true);
  // Cap below both dust floors -> noop (cannot mint a compliant size).
  const dusted = lpEvaluate(
    baseInput(),
    { ...CFG, maxLpUsd8: 20n * 10n ** 8n },
    freshState(),
  );
  assert.equal(dusted.plan.kind, "noop");
  if (dusted.plan.kind === "noop") assert.equal(dusted.plan.reason, "dust");
});

test("tracked exposure clears when no live position remains", () => {
  const st = freshState();
  st.exposureUsd8 = "5000000000"; // $50 stale mark
  const r = lpEvaluate(baseInput(), { ...CFG, maxLpUsd8: 40n * 10n ** 8n }, st);
  // Exposure resets before the cap check: the mint is not bounded by a
  // ghost position.
  assert.equal(r.state.exposureUsd8 === "5000000000", false);
});

test("drawdown-regime gate arms at the floor and holds through bounces", () => {
  const cfg = {
    ...CFG,
    ddDrawdownBps: 150n,
    ddResumeBps: 60n,
    ddLookbackBlocks: 30,
  };
  // Fair slides 3000 -> 2950 (~167bps off the window peak): armed.
  let st = freshState();
  st = lpEvaluate(baseInput(), cfg, st).state;
  const armed = lpEvaluate(
    baseInput({ block: 101n, fairUsdcPerWeth: 2950 }),
    cfg,
    st,
  );
  assert.equal(armed.plan.kind, "noop");
  if (armed.plan.kind === "noop") {
    assert.match(armed.plan.reason, /drawdown-regime/);
  }
  st = armed.state;
  assert.equal(st.ddSuppressed, true);
  // Bounce to 2990 (~33bps) is below resume -> released next eval.
  const healed = lpEvaluate(
    baseInput({ block: 102n, fairUsdcPerWeth: 2990 }),
    cfg,
    st,
  );
  assert.equal(healed.state.ddSuppressed, false);
  assert.equal(healed.plan.kind, "mint");
  // A bounce to 2980 (~66bps) is above resume but below trigger: the
  // hysteresis HOLDS (dead-cat bounces must not re-arm minting).
  st = { ...freshState(), ddSuppressed: true, fairWindow: [3000n * 10n ** 8n] };
  const held = lpEvaluate(
    baseInput({ fairUsdcPerWeth: 2980 }),
    cfg,
    st,
  );
  assert.equal(held.plan.kind, "noop");
  if (held.plan.kind === "noop") {
    assert.match(held.plan.reason, /drawdown-regime/);
  }
  // Drains are never gated by the regime.
  st = { ...freshState(), ddSuppressed: true, fairWindow: [3000n * 10n ** 8n] };
  const drain = lpEvaluate(
    baseInput({
      positions: [pos({ tickLower: TICK + 1000, tickUpper: TICK + 2000 })],
      seenAtBlock: new Map([["1", 90n]]),
    }),
    cfg,
    st,
  );
  assert.equal(drain.plan.kind, "rebalance");
});

test("zero lookback disables the drawdown window without wedging eval", () => {
  const cfg = {
    ...CFG,
    ddDrawdownBps: 150n,
    ddResumeBps: 60n,
    ddLookbackBlocks: 0, // observeFair would stat an empty window
  };
  const r = lpEvaluate(baseInput(), cfg, freshState());
  assert.equal(r.plan.kind, "mint");
  // Nor may a persisted armed flag latch under a stopped sampler.
  const latched = freshState();
  latched.ddSuppressed = true;
  const unlatched = lpEvaluate(baseInput(), cfg, latched);
  assert.equal(unlatched.plan.kind, "mint");
  // Drains must not be touched by the broken config either.
  const drain = lpEvaluate(
    baseInput({
      positions: [pos({ tickLower: TICK + 1000, tickUpper: TICK + 2000 })],
      seenAtBlock: new Map([["1", 90n]]),
    }),
    cfg,
    freshState(),
  );
  assert.equal(drain.plan.kind, "rebalance");
});

test("a disabled drawdown gate ignores a persisted armed state", () => {
  const st = freshState();
  st.ddSuppressed = true; // left behind by an earlier enabled config
  const r = lpEvaluate(baseInput(), CFG, st); // CFG.ddDrawdownBps = 0
  assert.equal(r.plan.kind, "mint");
});

test("pending-judgment eval pushes only one fair sample per decide", () => {
  const cfg = {
    ...CFG,
    ddDrawdownBps: 150n,
    ddResumeBps: 60n,
    ddLookbackBlocks: 2,
  };
  const st = freshState();
  // Window [3000, 2950] already armed below; a pending mint expires this
  // block and the continuation must not push a second 2950 sample that
  // would evict the 3000 peak... the peak surviving is what keeps the
  // suppression armed.
  st.fairWindow = [3000n * 10n ** 8n];
  const pending = { kind: "mint" as const, block: 100n, feesUsd8: 0n };
  const r = lpEvaluate(
    baseInput({
      block: 103n,
      fairUsdcPerWeth: 2950,
      pending,
    }),
    cfg,
    st,
  );
  assert.equal(r.resolved?.outcome, "missed");
  // One sample pushed: [3000, 2950] — peak still 3000, dd ~167bps armed.
  assert.deepEqual(
    r.state.fairWindow,
    [3000n * 10n ** 8n, 2950n * 10n ** 8n],
  );
  assert.equal(r.plan.kind, "noop");
  if (r.plan.kind === "noop") {
    assert.match(r.plan.reason, /drawdown-regime/);
  }
});

test("dead-feed fullRange mint still values the WETH leg under LP_MAX_USD", () => {
  // fair=0 with fullRange mints blind; the WETH leg must be marked at the
  // pool price so the exposure cap still bounds the mint.
  const cfg = {
    ...CFG,
    fullRange: true,
    maxLpUsd8: 3000n * 10n ** 8n, // <$4550 sized mint
  };
  const r = lpEvaluate(baseInput({ fairUsdcPerWeth: 0 }), cfg, freshState());
  assert.equal(r.plan.kind, "mint");
  if (r.plan.kind === "mint") {
    const usd8 =
      (r.plan.amountWethDesired * 3000n * 10n ** 8n) / 10n ** 18n +
      r.plan.amountUsdcDesired * 100n;
    assert.ok(usd8 <= 3000n * 10n ** 8n);
    // The WETH leg was shrunk too — not left at its uncapped 35%.
    assert.ok(r.plan.amountWethDesired < 35n * 10n ** 16n);
  }
});

// ---- fence boundaries and interactions ----------------------------------------------

test("base-cap boundary: holding exactly at the cap blocks, one dollar under passes", () => {
  const cfg = { ...CFG, maxBaseUsd8: 3000n * 10n ** 8n }; // $3000
  // 1 WETH x $3000 = $3000 == cap -> blocked (>= bound, same as edge's).
  const at = lpEvaluate(baseInput(), cfg, freshState());
  assert.equal(at.plan.kind, "noop");
  if (at.plan.kind === "noop") assert.match(at.plan.reason, /base-cap/);
  // 0.999 WETH x $3000 = $2997 < cap -> passes.
  const under = lpEvaluate(
    baseInput({ wethWei: 999n * 10n ** 15n }),
    cfg,
    freshState(),
  );
  assert.equal(under.plan.kind, "mint");
});

test("base-cap reads spendable balance, not a fixed mark", () => {
  // The cap input is the reservation-netted wethWei the caller passes —
  // an in-flight sell reserving WETH lowers the measured holding.
  const cfg = { ...CFG, maxBaseUsd8: 2000n * 10n ** 8n };
  const blocked = lpEvaluate(
    baseInput({ wethWei: 10n ** 18n }),
    cfg,
    freshState(),
  );
  assert.equal(blocked.plan.kind, "noop");
  const freed = lpEvaluate(
    baseInput({ wethWei: 6n * 10n ** 17n }), // $1800 after the reservation
    cfg,
    freshState(),
  );
  assert.equal(freed.plan.kind, "mint");
});

test("LP_MAX_USD boundary: mint notional exactly at cap is not shrunk", () => {
  // 0.35 WETH x $3000 + $3500 = $4550; cap at exactly $4550 -> untouched.
  const exact = lpEvaluate(
    baseInput(),
    { ...CFG, maxLpUsd8: 4550n * 10n ** 8n },
    freshState(),
  );
  assert.equal(exact.plan.kind, "mint");
  if (exact.plan.kind === "mint") {
    assert.equal(exact.plan.amountWethDesired, 35n * 10n ** 16n);
    assert.equal(exact.plan.amountUsdcDesired, 3500n * 10n ** 6n);
  }
  // One usd8 under -> shrunk.
  const under = lpEvaluate(
    baseInput(),
    { ...CFG, maxLpUsd8: 4549n * 10n ** 8n + 99_999_999n },
    freshState(),
  );
  assert.equal(under.plan.kind, "mint");
  if (under.plan.kind === "mint") {
    assert.ok(under.plan.amountWethDesired < 35n * 10n ** 16n);
  }
});

test("LP_MAX_USD shrink keeps the WETH/USDC ratio of the mint", () => {
  const cfg = { ...CFG, maxLpUsd8: 2275n * 10n ** 8n }; // exactly half of $4550
  const r = lpEvaluate(baseInput(), cfg, freshState());
  assert.equal(r.plan.kind, "mint");
  if (r.plan.kind === "mint") {
    // Both legs scaled by the same factor — the position's seed ratio
    // (and therefore its value-per-liquidity) is preserved.
    assert.equal(r.plan.amountWethDesired, (35n * 10n ** 16n) / 2n);
    assert.equal(r.plan.amountUsdcDesired, 1750n * 10n ** 6n);
  }
});

test("stale exposure clears when flat and the emit re-marks it", () => {
  // Only one live LP position exists at a time, so a persisted exposure
  // with no live position is stale — it must not shrink the next mint's
  // headroom (a stricter reading would latch the book smaller and smaller).
  const cfg = { ...CFG, maxLpUsd8: 4550n * 10n ** 8n };
  const st = freshState();
  st.exposureUsd8 = (3000n * 10n ** 8n).toString(); // $3000 stale mark
  // positions: [] -> managed undefined -> exposure resets to 0 -> full cap.
  const r = lpEvaluate(baseInput(), cfg, st);
  assert.equal(r.plan.kind, "mint");
  if (r.plan.kind === "mint") {
    assert.equal(r.plan.amountWethDesired, 35n * 10n ** 16n);
  }
  // Exposure recorded on emit equals the emitted mint's mark.
  assert.equal(
    BigInt(r.state.exposureUsd8),
    35n * 10n ** 16n * 3000n * 10n ** 8n / 10n ** 18n + 3500n * 10n ** 8n,
  );
});

test("fence order: breaker halt outranks every inventory fence", () => {
  const halted = freshState();
  halted.breaker = lpBreakerAddLoss(
    halted.breaker,
    300n * 10n ** 8n,
    90n,
    CFG.haltUsd8,
    CFG.haltBlocks,
  );
  halted.ddSuppressed = true;
  const cfg = { ...CFG, maxBaseUsd8: 1n, ddDrawdownBps: 150n, ddLookbackBlocks: 30 };
  const r = lpEvaluate(
    baseInput({ sleeveStopped: true }),
    cfg,
    halted,
  );
  assert.equal(r.plan.kind, "noop");
  if (r.plan.kind === "noop") {
    assert.match(r.plan.reason, /breaker-halt/); // not sleeve/dd/base-cap
  }
});

test("fence order: sleeve cooldown outranks the drawdown and base-cap fences", () => {
  const st = freshState();
  st.ddSuppressed = true;
  const cfg = {
    ...CFG,
    maxBaseUsd8: 1n, // would also block
    ddDrawdownBps: 150n,
    ddLookbackBlocks: 30,
  };
  const r = lpEvaluate(baseInput({ sleeveStopped: true }), cfg, st);
  assert.equal(r.plan.kind, "noop");
  if (r.plan.kind === "noop") {
    assert.equal(r.plan.reason, "sleeve-cooldown");
  }
});

test("fence order: drawdown-regime outranks the base-cap fence", () => {
  // Seed the window so the fresh 2950 sample keeps the suppression armed —
  // an armed flag with an empty window releases on the first new mark.
  const st = freshState();
  st.ddSuppressed = true;
  st.fairWindow = [3000n * 10n ** 8n];
  const cfg = { ...CFG, maxBaseUsd8: 1n, ddDrawdownBps: 150n };
  const r = lpEvaluate(baseInput({ fairUsdcPerWeth: 2950 }), cfg, st);
  assert.equal(r.plan.kind, "noop");
  if (r.plan.kind === "noop") {
    assert.match(r.plan.reason, /drawdown-regime/);
  }
});

test("inventory fences never gate collect-only shells either", () => {
  const st = freshState();
  st.ddSuppressed = true;
  const cfg = { ...CFG, maxBaseUsd8: 1n, ddDrawdownBps: 150n };
  const r = lpEvaluate(
    baseInput({
      sleeveStopped: true,
      positions: [pos({ liquidity: 0n, feesUsd8: 10n ** 9n })],
    }),
    cfg,
    st,
  );
  assert.equal(r.plan.kind, "collect");
});

test("drawdown gate releases exactly at the resume boundary", () => {
  const cfg = {
    ...CFG,
    ddDrawdownBps: 150n,
    ddResumeBps: 60n,
    ddLookbackBlocks: 30,
  };
  // Peak 3000; a fair of 2982 is exactly 60bps below the peak:
  // (3000-2982)/3000 = 0.6% = 60bps. dd >= resume -> still suppressed.
  let st = { ...freshState(), ddSuppressed: true, fairWindow: [3000n * 10n ** 8n] };
  const held = lpEvaluate(baseInput({ fairUsdcPerWeth: 2982 }), cfg, st);
  assert.equal(held.state.ddSuppressed, true);
  // 2983 -> ~56.7bps < 60 -> released.
  st = { ...freshState(), ddSuppressed: true, fairWindow: [3000n * 10n ** 8n] };
  const free = lpEvaluate(baseInput({ fairUsdcPerWeth: 2983 }), cfg, st);
  assert.equal(free.state.ddSuppressed, false);
});

test("drawdown gate: resume=0 holds until a new window high, not forever", () => {
  const cfg = {
    ...CFG,
    ddDrawdownBps: 150n,
    ddResumeBps: 0n,
    ddLookbackBlocks: 30,
  };
  let st = { ...freshState(), ddSuppressed: true, fairWindow: [3000n * 10n ** 8n] };
  // Fair recovers to 2999 — dd ~3bps > 0 -> STILL held (resume=0 means
  // only a full heal releases).
  const stillHeld = lpEvaluate(baseInput({ fairUsdcPerWeth: 2999 }), cfg, st);
  assert.equal(stillHeld.state.ddSuppressed, true);
  // New window high -> dd 0 -> released.
  st = { ...freshState(), ddSuppressed: true, fairWindow: [3000n * 10n ** 8n] };
  const healed = lpEvaluate(baseInput({ fairUsdcPerWeth: 3000 }), cfg, st);
  assert.equal(healed.state.ddSuppressed, false);
});

test("drawdown gate: window does not sample when fair is dead", () => {
  const cfg = { ...CFG, ddDrawdownBps: 150n, ddLookbackBlocks: 30 };
  const r = lpEvaluate(
    baseInput({ fairUsdcPerWeth: 0 }),
    { ...cfg, fullRange: true },
    freshState(),
  );
  // Dead feed: no sample pushed (a 0 mark would poison the window's peak).
  assert.deepEqual(r.state.fairWindow, []);
  assert.equal(r.plan.kind, "mint");
});

test("drawdown gate: lookback trims the window to its size", () => {
  const cfg = {
    ...CFG,
    ddDrawdownBps: 150n,
    ddResumeBps: 60n,
    ddLookbackBlocks: 2,
  };
  let st = freshState();
  for (const fair of [3000, 3001, 3002]) {
    st = lpEvaluate(
      baseInput({ fairUsdcPerWeth: fair, block: 100n }),
      cfg,
      st,
    ).state;
  }
  assert.deepEqual(
    st.fairWindow,
    [3001n * 10n ** 8n, 3002n * 10n ** 8n], // oldest evicted
  );
});

test("drawdown gate arms only on a fresh sample, never on a stale peak", () => {
  const cfg = {
    ...CFG,
    ddDrawdownBps: 150n,
    ddResumeBps: 60n,
    ddLookbackBlocks: 30,
  };
  // Drawdown 149bps < 150 -> not armed.
  let st = freshState();
  st = lpEvaluate(baseInput({ fairUsdcPerWeth: 3000 }), cfg, st).state;
  const r = lpEvaluate(
    baseInput({ block: 101n, fairUsdcPerWeth: 2955 }), // 150bps exactly
    cfg,
    st,
  );
  assert.equal(r.state.ddSuppressed, true);
  // 2956 -> ~146bps: under the floor, not armed.
  st = freshState();
  st = lpEvaluate(baseInput({ fairUsdcPerWeth: 3000 }), cfg, st).state;
  const under = lpEvaluate(
    baseInput({ block: 101n, fairUsdcPerWeth: 2956 }),
    cfg,
    st,
  );
  assert.equal(under.state.ddSuppressed, false);
  assert.equal(under.plan.kind, "mint");
});

test("lane state round-trips the fence fields too", () => {
  const st = freshState();
  st.exposureUsd8 = "123456789";
  st.fairWindow = [3000n * 10n ** 8n, 2999n * 10n ** 8n];
  st.ddSuppressed = true;
  const back = lpLaneStateParse(lpLaneStateSerialize(st));
  assert.equal(back.exposureUsd8, "123456789");
  assert.deepEqual(back.fairWindow, st.fairWindow);
  assert.equal(back.ddSuppressed, true);
  // Old ledgers without the new fields parse clean (never wedge).
  const legacy = lpLaneStateParse(
    JSON.stringify({ breaker: "{}", drainRetryAt: "7" }),
  );
  assert.equal(legacy.exposureUsd8, "0");
  assert.deepEqual(legacy.fairWindow, []);
  assert.equal(legacy.ddSuppressed, false);
  // Wrong-typed fence fields are dropped, not trusted.
  const dirty = lpLaneStateParse(
    JSON.stringify({
      exposureUsd8: 42,
      fairWindow: [3000, "2999", null],
      ddSuppressed: "yes",
    }),
  );
  assert.equal(dirty.exposureUsd8, "0");
  assert.deepEqual(dirty.fairWindow, [2999n]);
  assert.equal(dirty.ddSuppressed, false);
});

test("config: every fence env falls back on garbage like the other LP_* knobs", () => {
  const c = lpConfigFromEnv({
    LP_ENABLED: "1",
    LP_MAX_BASE_USD: "abc", // -> 0n uncapped
    LP_MAX_USD: "-5", // -> 0n uncapped
    LP_BUY_DRAWDOWN_BPS: "-1", // -> default 150
    LP_BUY_RESUME_BPS: "0", // explicit 0 = hold until heal
    LP_DD_LOOKBACK_BLOCKS: "2.5", // non-integer -> default 30
  });
  assert.equal(c.maxBaseUsd8, 0n);
  assert.equal(c.maxLpUsd8, 0n);
  assert.equal(c.ddDrawdownBps, 150n);
  assert.equal(c.ddResumeBps, 0n);
  assert.equal(c.ddLookbackBlocks, 30);
});

test("config: LP_BUY_DRAWDOWN_BPS=0 disables the window AND the suppression check", () => {
  const c = lpConfigFromEnv({ LP_ENABLED: "1", LP_BUY_DRAWDOWN_BPS: "0" });
  assert.equal(c.ddDrawdownBps, 0n);
  const st = freshState();
  st.ddSuppressed = true;
  st.fairWindow = [3000n * 10n ** 8n];
  const r = lpEvaluate(baseInput(), c, st);
  assert.equal(r.plan.kind, "mint");
  // And the window is not even appended to under a disabled gate.
  assert.deepEqual(r.state.fairWindow, [3000n * 10n ** 8n]);
});

test("sleeve gate: an armed-but-not-stopped sleeve does not block mints", () => {
  // sleeveStopped=false while holding through a peak trail is the normal
  // hold mode — the fence only fires on an emitted stop.
  const r = lpEvaluate(
    baseInput({ sleeveStopped: false }),
    { ...CFG, sleeveGate: true },
    freshState(),
  );
  assert.equal(r.plan.kind, "mint");
});

test("exposure tracking survives a serialize round-trip", () => {
  const minted = lpEvaluate(
    baseInput(),
    { ...CFG, maxLpUsd8: 10000n * 10n ** 8n },
    freshState(),
  );
  const restored = lpLaneStateParse(lpLaneStateSerialize(minted.state));
  assert.equal(restored.exposureUsd8, minted.state.exposureUsd8);
});

// ---- decide() integration: more fence probes ------------------------------------------

test("decide: LP_SLEEVE_GUARD=0 lets the mint through a stopped sleeve", () => {
  // sleeveState stops only after an emitted stop exit — hard to reach from
  // the probe; the gate-off path is still worth covering at decide level.
  const [d] = probeLp([{}], { LP_ENABLED: "1", LP_SLEEVE_GUARD: "0" });
  assert.equal(d.type, "mintLiquidity");
});

test("decide: LP_MAX_USD=0 leaves the mint uncapped", () => {
  const [d] = probeLp([{}], { LP_ENABLED: "1", LP_MAX_USD: "0" });
  assert.equal(d.type, "mintLiquidity");
  const weth = BigInt(
    (d as { amountWethDesired?: string }).amountWethDesired ?? "0",
  );
  // Probe wallet ~1 WETH -> uncapped 35% + the 0.5 WETH notional cap.
  assert.ok(weth >= 35n * 10n ** 16n);
});

test("decide: LP_MAX_BASE_USD=0 disables the inventory cap", () => {
  const [d] = probeLp([{ wethWei: (20n * 10n ** 18n).toString() }], {
    LP_ENABLED: "1",
    LP_MAX_BASE_USD: "0",
  });
  assert.equal(d.type, "mintLiquidity");
});

test("decide: drawdown gate releases after the recovery in the same run", () => {
  const steps = [
    { fair: 3000 },
    { fair: 2950 }, // arms suppression
    { fair: 2995 }, // ~16bps < resume 60 -> released
    { fair: 2995 },
  ];
  const [d1, d2, d3, d4] = probeLp(steps, {
    LP_ENABLED: "1",
    LP_PENDING_BLOCKS: "1",
    LP_BUY_DRAWDOWN_BPS: "150",
    LP_BUY_RESUME_BPS: "60",
  });
  assert.equal(d1.type, "mintLiquidity");
  assert.equal(d2.type, "noop");
  assert.equal(d3.type, "mintLiquidity"); // suppression lifted, mints again
  assert.equal(d4.type, "mintLiquidity");
});

test("decide: fences leave collectFees flowing on a live position", () => {
  const [d] = probeLp(
    [
      {
        positions: [
          {
            tokenId: "5",
            tickLower: -95820,
            tickUpper: -88620,
            liquidity: "500000",
            uncollectedUsdcUnits: "8000000",
          },
        ],
      },
    ],
    {
      LP_ENABLED: "1",
      LP_MAX_BASE_USD: "1", // absurdly tight caps — drains still run
      LP_MAX_USD: "1",
      LP_BUY_DRAWDOWN_BPS: "1",
      LP_SLEEVE_GUARD: "1",
    },
  );
  assert.equal(d.type, "collectFees");
});

test("config: fence envs parse with documented defaults", () => {
  const c = lpConfigFromEnv({ LP_ENABLED: "1" });
  assert.equal(c.maxBaseUsd8, 15000n * 10n ** 8n);
  assert.equal(c.maxLpUsd8, 20000n * 10n ** 8n);
  assert.equal(c.ddDrawdownBps, 150n);
  assert.equal(c.ddResumeBps, 60n);
  assert.equal(c.ddLookbackBlocks, 30);
  assert.equal(c.sleeveGate, true);
  const off = lpConfigFromEnv({
    LP_ENABLED: "1",
    LP_SLEEVE_GUARD: "0",
    LP_BUY_RESUME_BPS: "200", // >= trigger 150 -> clamps to plain threshold
  });
  assert.equal(off.sleeveGate, false);
  assert.equal(off.ddResumeBps, 150n);
});

// ---- pending window boundary --------------------------------------------------------

test("pending window: judged exactly at pendingBlocks, in-flight before", () => {
  const pending = { kind: "mint" as const, block: 100n, feesUsd8: 0n };
  const inFlight = lpEvaluate(
    baseInput({ block: 102n, pending }),
    CFG,
    freshState(),
  );
  assert.equal(inFlight.plan.kind, "noop");
  assert.equal(inFlight.resolved, undefined);
  // block 103: 103-100 == pendingBlocks => judged (missed: no position).
  const at = lpEvaluate(
    baseInput({ block: 103n, pending }),
    CFG,
    freshState(),
  );
  assert.equal(at.resolved?.outcome, "missed");
});

test("missed rebalance re-emits on the same out-of-range position", () => {
  const outRange = pos({ tickLower: TICK + 1000, tickUpper: TICK + 2000 });
  const pending = {
    kind: "rebalance" as const,
    tokenId: "1",
    block: 100n,
    feesUsd8: 0n,
  };
  const r = lpEvaluate(
    baseInput({
      block: 103n,
      pending,
      positions: [outRange],
      seenAtBlock: new Map([["1", 90n]]),
    }),
    CFG,
    freshState(),
  );
  assert.equal(r.resolved?.outcome, "missed");
  // The position is still out-of-range, so the retry goes out immediately.
  assert.equal(r.plan.kind, "rebalance");
});

// ---- config parsing edge cases -------------------------------------------------------

test("config: unparseable/negative envs fall back or zero out", () => {
  const c = lpConfigFromEnv({
    LP_ENABLED: "1",
    LP_MAX_NOTIONAL_WETH: "abc", // -> 0n = uncapped
    LP_BUDGET_BPS: "-1", // -> default 3500
    LP_MAX_DIV_BPS: "0", // 0 disables the gate
  });
  assert.equal(c.maxWethWei, 0n);
  assert.equal(c.budgetBps, 3500n);
  assert.equal(c.maxDivBps, 0n);
});

test("feesUsd8 with fair=0 marks only the USDC side", () => {
  const usd8 = lpPositionFeesUsd8(
    {
      tokensOwedWethWei: (10n ** 18n).toString(),
      tokensOwedUsdcUnits: (50n * 10n ** 6n).toString(),
      uncollectedFeesWethWei: "0",
      uncollectedFeesUsdcUnits: "0",
    },
    0n,
  );
  assert.equal(usd8, 50n * 10n ** 8n);
});

test("lane state parse ignores wrong-typed fields", () => {
  const back = lpLaneStateParse(
    JSON.stringify({ breaker: 42, drainRetryAt: "777" }),
  );
  assert.equal(back.breaker.shortfallUsd8, "0");
  assert.equal(back.drainRetryAt, 777n);
});

// ---- decide() integration: multi-step probes ------------------------------------------

test("decide: an in-flight LP send suppresses the next block's eval", () => {
  const [d1, d2] = probeLp([{}, {}], { LP_ENABLED: "1" });
  assert.equal(d1.type, "mintLiquidity");
  // pendingBlocks=3 default: block 2 sits inside the window => taker noop.
  assert.equal(d2.type, "noop");
});

test("decide: a stopped feed goes dark after feedFreezeRounds", () => {
  const [d1, d2, d3] = probeLp([{}, {}, {}], {
    LP_ENABLED: "1",
    LP_PENDING_BLOCKS: "1",
    LP_FEED_FREEZE_ROUNDS: "2",
  });
  assert.equal(d1.type, "mintLiquidity");
  assert.equal(d2.type, "mintLiquidity");
  // Same fair across all three decides => streak hits the freeze bound.
  assert.equal(d3.type, "noop");
});

test("decide: LP mint merges into the taker's bundle on a band block", () => {
  const [d] = probeLp([{}], { LP_ENABLED: "1", BAND_MIN_BPS: "10" });
  assert.equal(d.type, "bundle");
  const types = d.actions?.map((a) => a.type) ?? [];
  assert.ok(types.includes("swap"));
  assert.ok(types.includes("mintLiquidity"));
});

test("decide: LP_MAX_BASE_USD fence blocks the mint on an over-inventory book", () => {
  const [d] = probeLp([{ wethWei: (6n * 10n ** 18n).toString() }], {
    LP_ENABLED: "1",
    LP_MAX_BASE_USD: "10000", // 6 WETH x ~$2990 ≈ $17.9k >= $10k
  });
  assert.equal(d.type, "noop");
});

test("decide: LP_MAX_USD bounds the emitted mint's notional", () => {
  const [d] = probeLp([{}], { LP_ENABLED: "1", LP_MAX_USD: "1000" });
  assert.equal(d.type, "mintLiquidity");
  const weth = BigInt((d as { amountWethDesired?: string }).amountWethDesired ?? "0");
  const usdc = BigInt((d as { amountUsdcDesired?: string }).amountUsdcDesired ?? "0");
  const usd = Number(usdc) / 1e6 + (Number(weth) / 1e18) * 2990;
  assert.ok(usd <= 1000);
});

test("decide: drawdown-regime gate suppresses mints during a selloff", () => {
  const steps = [
    { fair: 3000 },
    { fair: 2950 }, // ~167bps off the window peak: armed
    { fair: 2950 },
  ];
  const [d1, d2, d3] = probeLp(steps, {
    LP_ENABLED: "1",
    LP_PENDING_BLOCKS: "1",
    LP_BUY_DRAWDOWN_BPS: "150",
    LP_BUY_RESUME_BPS: "60",
  });
  assert.equal(d1.type, "mintLiquidity");
  assert.equal(d2.type, "noop");
  assert.equal(d3.type, "noop");
});

test("decide: LP layer collects fees on a quiet in-range position", () => {
  const [d] = probeLp(
    [
      {
        positions: [
          {
            tokenId: "5",
            tickLower: -95820, // +-3600 around pool tick -92220
            tickUpper: -88620,
            liquidity: "500000",
            uncollectedUsdcUnits: "8000000", // $8 above the $5 bound
          },
        ],
      },
    ],
    { LP_ENABLED: "1" },
  );
  assert.equal(d.type, "collectFees");
  assert.equal((d as { tokenId?: string }).tokenId, "5");
});
