import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  decodeFunctionData,
  maxUint256,
  parseAbi,
  type Address,
} from "viem";
import type { AgentContext } from "@eris/sdk";
import type { AgentObservation, LstObservation } from "@eris/sdk/types.js";

process.env.ERIS_LOCAL_DEPLOY = "1";
process.env.ASCON_LST = "1";
process.env.ASCON_GAP = "0";
process.env.ASCON_DEFENSE = "0";
process.env.ASCON_EV_MIN_USD = "50";
process.env.ASCON_LST_PREMIUM_MIN_BPS = "200";
process.env.ASCON_LST_DISCOUNT_MIN_BPS = "200";
process.env.ASCON_LST_PREMIUM_SIZES_WETH = "0.25,0.5,1,2";
process.env.ASCON_LST_MAX_WETH = "2";
process.env.ASCON_LST_WETH_RESERVE = "0.5";
process.env.ASCON_LST_POOL_SHARE_BPS = "1000";
process.env.ASCON_LST_MIN_ACTION_WEI = "10000000000000000";
process.env.ASCON_LST_PENDING_ROUNDS = "3";
process.env.ASCON_LST_DISCOUNT_SLIPPAGE_BPS = "50";
process.env.ASCON_TWO_LEG_MODE = "spot";
process.env.ASCON_SINGLE_LEG = "1";

const { LST, TOKENS } = await import("@eris/sdk/constants.js");
const lstModuleExports = await import("../example/agents/at/lib/lst-opportunistic.js");
const atAgent = await import("../example/agents/at/agent.js");
const flash = await import("../example/agents/at/lib/flash-cross-venue.js");

const {
  lstConfigFromEnv,
  lstEstimatedProfitUsdc,
  lstNativeDecide,
  lstPrefilter,
  lstPremiumAction,
  lstPremiumCanQuote,
  resetLstPremiumRouteForTest,
} = lstModuleExports;
const { decide, lstModule, resetLstPendingForTest } = atAgent;

const WAD = 10n ** 18n;
const AGENT = "0x000000000000000000000000000000000000beef" as Address;
const SWEEP = "0x000000000000000000000000000000000000dead" as Address;
const premiumExecutorAbi = parseAbi([
  "function execute((address target, bytes data)[] calls, address pullToken, uint256 pullAmount, address profitToken, uint256 minProfit, address[] sweepTokens) returns (bool ok, uint256 profit)",
]);
const approveAbi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const depositAbi = parseAbi([
  "function deposit(uint256 assets, address receiver) returns (uint256 shares)",
]);
const exchangeAbi = parseAbi([
  "function exchange(int128 i, int128 j, uint256 dx, uint256 min_dy) returns (uint256)",
]);

function makeLst(overrides: Partial<LstObservation> = {}): LstObservation {
  return {
    redemptionRateWeth: 1,
    marketPriceWeth: 1,
    marketSellPriceWeth: 1,
    marketBuyPriceWeth: 1,
    marketQuoted: true,
    discountBps: 0,
    apyBps: 300,
    yieldPerBlockBps: 0.03,
    withdrawalDelayBlocks: 20,
    estimatedQueueDelayBlocks: 20,
    queueLength: 0,
    rewardReserveWei: (50n * WAD).toString(),
    lstBalanceWei: "0",
    lstRedemptionValueWethWei: "0",
    instantExitWethWei: "0",
    pendingWithdrawals: [],
    pendingWithdrawalWethWei: "0",
    claimableWithdrawalWethWei: "0",
    poolReserves: {
      weth: (100n * WAD).toString(),
      lst: (100n * WAD).toString(),
    },
    ...overrides,
  };
}

function makeObs(
  overrides: Record<string, unknown> = {},
): AgentObservation {
  const {
    protocols = {},
    balances = {},
    ...rest
  } = overrides as {
    protocols?: Record<string, unknown>;
    balances?: Record<string, unknown>;
  };
  return {
    kind: "observation",
    runId: "lst-test",
    round: 10,
    blockNumber: "100",
    agentAddress: AGENT,
    fairPriceUsdcPerWeth: 3_000,
    oraclePrices: { wethUsd: 3_000, usdcUsd: 1 },
    enabledProtocols: [],
    balances: {
      ethWei: "0",
      wethWei: (5n * WAD).toString(),
      usdcUnits: "0",
      ...balances,
    },
    inventory: { valueUsdc: 15_000, weth: 5, usdc: 0, eth: 0 },
    history: [],
    limits: {
      defaultPriorityFeePerGasWei: "1000000000",
      maxPriorityFeePerGasWei: "10000000000",
      defaultSlippageBps: 100,
    },
    competition: {
      maxCompetitorPriorityFeeWei: "0",
      recentRevertRate: 0,
      recentSampleSize: 0,
    },
    protocols: { lst: makeLst(), ...protocols },
    ...rest,
  } as unknown as AgentObservation;
}

function makeContext(publicClient?: Record<string, unknown>): AgentContext {
  return {
    address: AGENT,
    publicClient,
    log: () => undefined,
  } as unknown as AgentContext;
}

function makeNativeInput(
  lst: LstObservation,
  overrides: Partial<Omit<Parameters<typeof lstNativeDecide>[0], "lst">> = {},
): Parameters<typeof lstNativeDecide>[0] {
  return {
    lst,
    wethBalanceWei: 5n * WAD,
    blocksRemaining: 100,
    blockNumber: "100",
    revertSuppressed: false,
    wethCrashing: false,
    ...overrides,
  };
}

function premiumClient(options: {
  allowance?: bigint;
  simulationResult?:
    | readonly [boolean, bigint]
    | ((args: unknown) => readonly [boolean, bigint]);
  hangQuotes?: boolean;
} = {}) {
  const readCalls: string[] = [];
  const previewSizes: bigint[] = [];
  const simulationCalls: unknown[] = [];
  const client = {
    async readContract({
      functionName,
      args,
    }: {
      functionName: string;
      args?: readonly unknown[];
    }) {
      readCalls.push(functionName);
      if (functionName === "owner") return AGENT;
      if (functionName === "allowance") return options.allowance ?? maxUint256;
      if (functionName === "previewDeposit") {
        if (options.hangQuotes) return new Promise<never>(() => undefined);
        const amount = args?.[0] as bigint;
        previewSizes.push(amount);
        return (amount * 102n) / 100n;
      }
      if (functionName === "get_dy") {
        if (options.hangQuotes) return new Promise<never>(() => undefined);
        const amount = args?.[2] as bigint;
        return (amount * 101n) / 100n;
      }
      throw new Error(`unexpected readContract ${functionName}`);
    },
    async getBlock() {
      return { baseFeePerGas: 1_000_000_000n };
    },
    async getTransactionCount() {
      return 7;
    },
    async simulateContract(args: unknown) {
      simulationCalls.push(args);
      const minProfit = (args as { args: readonly unknown[] }).args[4] as bigint;
      const result = typeof options.simulationResult === "function"
        ? options.simulationResult(args)
        : options.simulationResult ?? [true, minProfit];
      return { result };
    },
  };
  return { client, readCalls, previewSizes, simulationCalls };
}

function discountClient(
  quote: (wethIn: bigint) => bigint | Promise<bigint>,
  options: {
    baseFeePerGas?: bigint | null;
    omitBaseFee?: boolean;
    throwOnGetBlock?: boolean;
  } = {},
) {
  const amounts: bigint[] = [];
  const blockCalls: string[] = [];
  const client = {
    async getBlock() {
      blockCalls.push("getBlock");
      if (options.throwOnGetBlock) throw new Error("block lookup failed");
      if (options.omitBaseFee) return {};
      return {
        baseFeePerGas:
          options.baseFeePerGas === undefined
            ? 0n
            : options.baseFeePerGas,
      };
    },
    async readContract({
      functionName,
      args,
    }: {
      functionName: string;
      args?: readonly unknown[];
    }) {
      if (functionName !== "get_dy") {
        throw new Error(`unexpected readContract ${functionName}`);
      }
      const wethIn = args?.[2] as bigint;
      amounts.push(wethIn);
      return quote(wethIn);
    },
  };
  return { client, amounts, blockCalls };
}

async function restoreSweepExecutor(
  client: Record<string, unknown>,
  obs = makeObs(),
): Promise<string> {
  const stateDir = mkdtempSync(join(tmpdir(), "at-lst-state-"));
  writeFileSync(
    join(stateDir, "sweep-executor.json"),
    JSON.stringify({ runId: obs.runId, address: SWEEP }),
  );
  process.env.ERIS_AGENT_STATE_DIR = stateDir;
  const resolved = await flash.resolveSweepExecutorAddress(
    obs,
    makeContext(client),
    {},
  );
  assert.equal(resolved, SWEEP);
  return stateDir;
}

test.beforeEach(() => {
  delete process.env.ERIS_AGENT_STATE_DIR;
  flash.resetFlashCrossVenueForTest();
  resetLstPendingForTest();
  resetLstPremiumRouteForTest();
});

test.afterEach(() => {
  delete process.env.ERIS_AGENT_STATE_DIR;
});

test("discount slippage is capped at the SDK maximum", () => {
  const cfg = lstConfigFromEnv({
    ASCON_LST_DISCOUNT_SLIPPAGE_BPS: "5000",
  });
  assert.equal(cfg.discountSlippageBps, 1_000);
});

test("discount lifecycle gas units default to 495,000 and accept an env override", () => {
  assert.equal(lstConfigFromEnv({}).discountLifecycleGasUnits, 495_000n);
  assert.equal(
    lstConfigFromEnv({
      ASCON_LST_DISCOUNT_LIFECYCLE_GAS_UNITS: "494215",
    }).discountLifecycleGasUnits,
    494_215n,
  );
});

test("prefilter accepts the 200 bps premium threshold and rejects stale or unquoted markets", () => {
  const cfg = lstConfigFromEnv({});
  assert.equal(cfg.premiumMinBps, 200);
  assert.equal(cfg.discountMinBps, 200);
  assert.deepEqual(cfg.premiumSizesWethWei, [WAD / 4n, WAD / 2n, WAD, 2n * WAD]);
  assert.equal(cfg.maxWethWei, 2n * WAD);
  assert.equal(cfg.wethReserveWei, WAD / 2n);
  assert.equal(cfg.poolShareBps, 1_000);
  assert.equal(cfg.mintDriftPpm, 10n);
  assert.equal(cfg.sellBufferBps, 10);
  assert.equal(cfg.minNetUsd, 2);
  assert.equal(cfg.gasUnits, 450_000n);
  assert.equal(cfg.queueMarginBlocks, 24);
  assert.equal(cfg.minActionWei, 10n ** 16n);
  assert.equal(cfg.pendingRounds, 3);
  assert.equal(cfg.discountSlippageBps, 50);
  const below = makeLst({ marketSellPriceWeth: 1.0199 });
  const at = makeLst({ marketSellPriceWeth: 1.02 });
  const above = makeLst({ marketSellPriceWeth: 1.0201 });
  assert.ok((lstPrefilter(below, cfg)?.premiumBps ?? Infinity) < cfg.premiumMinBps);
  assert.ok(Math.abs((lstPrefilter(at, cfg)?.premiumBps ?? 0) - 200) < 1e-8);
  assert.ok((lstPrefilter(above, cfg)?.premiumBps ?? 0) > cfg.premiumMinBps);
  assert.equal(lstPrefilter(makeLst({ stale: {} as never }), cfg), null);
  const unquoted = lstPrefilter(makeLst({ marketQuoted: false }), cfg);
  assert.equal(unquoted?.quoted, false);
  assert.equal(
    lstPremiumCanQuote(
      makeObs({ protocols: { lst: at } }),
      lstPrefilter(at, cfg),
      cfg,
      false,
      false,
    ),
    true,
  );
  assert.equal(
    lstPremiumCanQuote(
      makeObs({ protocols: { lst: at } }),
      lstPrefilter(at, cfg),
      cfg,
      true,
      false,
    ),
    false,
  );
  assert.equal(
    lstPremiumCanQuote(
      makeObs({ protocols: { lst: at } }),
      lstPrefilter(at, cfg),
      cfg,
      false,
      true,
    ),
    false,
  );
  assert.equal(
    lstPremiumCanQuote(
      makeObs({ protocols: { lst: makeLst({ marketQuoted: false, marketSellPriceWeth: 1.03 }) } }),
      unquoted,
      cfg,
      false,
      false,
    ),
    false,
  );
  assert.equal(
    lstPremiumCanQuote(makeObs({ protocols: { lst: below } }), lstPrefilter(below, cfg), cfg, false, false),
    false,
  );
  assert.equal(
    lstPremiumCanQuote(
      makeObs({ blocksRemaining: 5, protocols: { lst: at } }),
      lstPrefilter(at, cfg),
      cfg,
      false,
      false,
    ),
    false,
  );
  assert.equal(
    lstPremiumCanQuote(
      makeObs({
        balances: { wethWei: (WAD / 2n).toString() },
        protocols: { lst: at },
      }),
      lstPrefilter(at, cfg),
      cfg,
      false,
      false,
    ),
    false,
  );
  assert.equal(
    lstPremiumCanQuote(
      makeObs({
        protocols: {
          lst: makeLst({
            marketSellPriceWeth: 1.03,
            poolReserves: { weth: (100n * WAD).toString(), lst: "10000000000000000" },
          }),
        },
      }),
      lstPrefilter(
        makeLst({
          marketSellPriceWeth: 1.03,
          poolReserves: { weth: (100n * WAD).toString(), lst: "10000000000000000" },
        }),
        cfg,
      ),
      cfg,
      false,
      false,
    ),
    false,
  );
});

test("discount edges use the redemption-price basis at 199/200/201 bps", () => {
  const cfg = lstConfigFromEnv({});
  for (const bps of [199, 200, 201]) {
    const lst = makeLst({ marketBuyPriceWeth: 1 - bps / 10_000 });
    const prefilter = lstPrefilter(lst, cfg);
    assert.ok(prefilter);
    assert.ok(Math.abs(prefilter.buyEdgeBps - bps) < 1e-8);
    const decision = lstNativeDecide(makeNativeInput(lst), cfg);
    assert.equal(decision?.kind === "buy", bps >= cfg.discountMinBps);
  }
});

test("native decisions prioritize claim and queue only when it fits", () => {
  const cfg = lstConfigFromEnv({});
  const claim = lstNativeDecide(
    makeNativeInput(
      makeLst({
        claimableWithdrawalWethWei: WAD.toString(),
        discountBps: 500,
      }),
      { revertSuppressed: true },
    ),
    cfg,
  );
  assert.deepEqual(claim, { kind: "claim" });

  const queue = lstNativeDecide(
    makeNativeInput(makeLst({ lstBalanceWei: (2n * WAD).toString() })),
    cfg,
  );
  assert.deepEqual(queue, { kind: "queue", lstIn: 2n * WAD });
  assert.deepEqual(
    lstNativeDecide(
      makeNativeInput(
        makeLst({ lstBalanceWei: (2n * WAD).toString() }),
        { revertSuppressed: true },
      ),
      cfg,
    ),
    { kind: "queue", lstIn: 2n * WAD },
  );
  assert.equal(
    lstNativeDecide(
      makeNativeInput(
        makeLst({ lstBalanceWei: (2n * WAD).toString() }),
        { blocksRemaining: 44 },
      ),
      cfg,
    ),
    null,
    "queue must leave the configured delay margin",
  );
  assert.equal(
    lstNativeDecide(
      makeNativeInput(
        makeLst({ lstBalanceWei: (2n * WAD).toString() }),
        { blocksRemaining: 10 },
      ),
      cfg,
    ),
    null,
    "an unfit held position is not panic-sold",
  );
});

test("premium LST reserve caps convert shares to WETH at the redemption rate", () => {
  const cfg = {
    ...lstConfigFromEnv({}),
    maxWethWei: 20n * WAD,
    premiumSizesWethWei: [(105n * WAD) / 10n],
  };
  const lst = makeLst({
    redemptionRateWeth: 1.05,
    marketSellPriceWeth: 1.08,
    poolReserves: {
      weth: (200n * WAD).toString(),
      lst: (100n * WAD).toString(),
    },
  });
  const obs = makeObs({
    balances: { wethWei: (30n * WAD).toString() },
    protocols: { lst },
  });
  assert.equal(
    lstPremiumCanQuote(
      obs,
      lstPrefilter(lst, cfg),
      cfg,
      false,
      false,
    ),
    true,
  );
});

test("discount buys honor reserve, pool depth, queue horizon, crash, and one-position guards", () => {
  const cfg = lstConfigFromEnv({});
  const discounted = makeLst({
    marketBuyPriceWeth: 0.98,
    discountBps: 204,
    queueDelayPerWethBlocks: 3,
    poolReserves: { weth: (10n * WAD).toString(), lst: (100n * WAD).toString() },
  });
  const input = makeNativeInput(discounted);
  const buy = lstNativeDecide(input, cfg);
  assert.deepEqual(buy, { kind: "buy", wethIn: WAD });
  assert.deepEqual(
    lstNativeDecide(
      makeNativeInput(
        makeLst({
          ...discounted,
          poolReserves: {
            weth: (100n * WAD).toString(),
            lst: (100n * WAD).toString(),
          },
        }),
      ),
      cfg,
    ),
    { kind: "buy", wethIn: 2n * WAD },
  );
  assert.equal(
    lstNativeDecide(
      makeNativeInput(discounted, { wethBalanceWei: WAD / 2n }),
      cfg,
    ),
    null,
  );

  assert.equal(
    lstNativeDecide(
      makeNativeInput(discounted, { blocksRemaining: 46 }),
      cfg,
    ),
    null,
    "entry must leave the base queue delay and margin",
  );
  assert.equal(
    lstNativeDecide(
      makeNativeInput(
        makeLst({
          ...discounted,
          lstBalanceWei: cfg.minActionWei.toString(),
        }),
        { exitsAllowed: false },
      ),
      cfg,
    ),
    null,
  );
  assert.equal(
    lstNativeDecide(
      makeNativeInput(discounted, { wethCrashing: true }),
      cfg,
    ),
    null,
  );
  assert.equal(
    lstNativeDecide(
      makeNativeInput(discounted, { revertSuppressed: true }),
      cfg,
    ),
    null,
  );
  assert.equal(
    lstNativeDecide(
      makeNativeInput(discounted, {
        pendingKinds: new Set(["buy"]),
      }),
      cfg,
    ),
    null,
  );
  assert.equal(
    lstNativeDecide(
      makeNativeInput(
        makeLst({
          ...discounted,
          pendingWithdrawalWethWei: WAD.toString(),
        }),
        { blocksRemaining: 40 },
      ),
      cfg,
    ),
    null,
  );
  assert.equal(
    lstNativeDecide(input, lstConfigFromEnv({ ASCON_LST: "0" })),
    null,
  );
  assert.equal(
    lstNativeDecide(
      makeNativeInput(makeLst({ ...discounted, marketQuoted: false })),
      cfg,
    ),
    null,
  );
});

test("an outstanding unclaimed withdrawal blocks new buys at any horizon", () => {
  const cfg = lstConfigFromEnv({});
  const lst = makeLst({
    marketBuyPriceWeth: 0.95,
    pendingWithdrawalWethWei: WAD.toString(),
  });
  assert.equal(
    lstNativeDecide(
      makeNativeInput(lst, { blocksRemaining: 10_000 }),
      cfg,
    ),
    null,
  );
});

test("entry wait counts the first WETH once and adds only marginal throughput delay", () => {
  const cfg = lstConfigFromEnv({});
  const lst = makeLst({
    marketBuyPriceWeth: 0.95,
    estimatedQueueDelayBlocks: 30,
    queueDelayPerWethBlocks: 90,
    queueThroughputWeiPerBlock: (WAD / 10n).toString(),
  });
  const oneWethCfg = { ...cfg, maxWethWei: WAD };
  assert.equal(
    lstNativeDecide(
      makeNativeInput(lst, { blocksRemaining: 56 }),
      oneWethCfg,
    ),
    null,
  );
  assert.equal(
    lstNativeDecide(
      makeNativeInput(lst, { blocksRemaining: 57 }),
      oneWethCfg,
    ),
    null,
  );
  assert.equal(
    lstNativeDecide(
      makeNativeInput(lst, { blocksRemaining: 58 }),
      oneWethCfg,
    )?.kind,
    "buy",
  );

  const twoWethCfg = { ...cfg, maxWethWei: 2n * WAD };
  assert.equal(
    lstNativeDecide(
      makeNativeInput(lst, { blocksRemaining: 68 }),
      twoWethCfg,
    ),
    null,
  );
  assert.equal(
    lstNativeDecide(
      makeNativeInput(lst, { blocksRemaining: 69 }),
      twoWethCfg,
    )?.kind,
    "buy",
  );
});

test("partial withdrawal queues fit on marginal delay and cap by throughput", () => {
  const cfg = lstConfigFromEnv({});
  const throughput = WAD / 10n;
  const lst = makeLst({
    lstBalanceWei: (5n * WAD).toString(),
    redemptionRateWeth: 1.25,
    estimatedQueueDelayBlocks: 80,
    queueDelayPerWethBlocks: 50,
    queueThroughputWeiPerBlock: throughput.toString(),
  });
  const firstWethDelay =
    lst.queueDelayPerWethBlocks ??
    lst.estimatedQueueDelayBlocks ??
    lst.withdrawalDelayBlocks;
  const blocksRemaining = firstWethDelay + cfg.queueMarginBlocks + 2;
  const decision = lstNativeDecide(
    makeNativeInput(lst, { blocksRemaining }),
    cfg,
  );
  assert.equal(decision?.kind, "queue");
  const maxWeth =
    WAD +
    BigInt(
      Math.floor(
        blocksRemaining - firstWethDelay - cfg.queueMarginBlocks - 1,
      ),
    ) *
      throughput;
  const rate = (125n * WAD) / 100n;
  assert.equal(
    decision?.kind === "queue" ? decision.lstIn : 0n,
    (maxWeth * WAD) / rate,
  );
});

test("congested queue does not use the withdrawal delay in place of D1", () => {
  const cfg = lstConfigFromEnv({});
  const lst = makeLst({
    lstBalanceWei: (5n * WAD).toString(),
    estimatedQueueDelayBlocks: 80,
    queueThroughputWeiPerBlock: (WAD / 10n).toString(),
  });
  const blocksRemaining =
    lst.withdrawalDelayBlocks + cfg.queueMarginBlocks + 1;
  assert.equal(
    lstNativeDecide(makeNativeInput(lst, { blocksRemaining }), cfg),
    null,
  );
});

test("zero queue throughput permits the full balance only when D1 fits", () => {
  const cfg = lstConfigFromEnv({});
  const balance = 5n * WAD;
  const firstWethDelay = 50;
  const lst = makeLst({
    lstBalanceWei: balance.toString(),
    estimatedQueueDelayBlocks: 80,
    queueDelayPerWethBlocks: firstWethDelay,
    queueThroughputWeiPerBlock: "0",
  });
  assert.deepEqual(
    lstNativeDecide(
      makeNativeInput(lst, {
        blocksRemaining: firstWethDelay + cfg.queueMarginBlocks + 1,
      }),
      cfg,
    ),
    { kind: "queue", lstIn: balance },
  );
  assert.equal(
    lstNativeDecide(
      makeNativeInput(lst, {
        blocksRemaining: firstWethDelay + cfg.queueMarginBlocks,
      }),
      cfg,
    ),
    null,
  );
});

test("a full withdrawal queues when the full-balance delay fits", () => {
  const cfg = lstConfigFromEnv({});
  const balance = 5n * WAD;
  const fullQueueDelay = 30;
  const lst = makeLst({
    lstBalanceWei: balance.toString(),
    estimatedQueueDelayBlocks: fullQueueDelay,
    queueDelayPerWethBlocks: fullQueueDelay,
    queueThroughputWeiPerBlock: "0",
  });
  assert.deepEqual(
    lstNativeDecide(
      makeNativeInput(lst, {
        blocksRemaining: fullQueueDelay + cfg.queueMarginBlocks + 1,
      }),
      cfg,
    ),
    { kind: "queue", lstIn: balance },
  );
});

test("native buys require the absolute USD profit floor", async () => {
  resetLstPendingForTest();
  const cfg = lstConfigFromEnv({});
  const tinyCfg = {
    ...cfg,
    maxWethWei: cfg.minActionWei + 1n,
  };
  const tinyLst = makeLst({
    marketBuyPriceWeth: 0.98,
    discountBps: 204,
  });
  const discountQuotes = discountClient((wethIn) => (wethIn * 103n) / 100n);
  assert.deepEqual(
    lstNativeDecide(makeNativeInput(tinyLst), tinyCfg),
    { kind: "buy", wethIn: cfg.minActionWei + 1n },
    "the tiny candidate clears minActionWei before the profit floor",
  );
  const tiny = await lstModule(
    makeObs({ protocols: { lst: tinyLst } }),
    makeContext(discountQuotes.client),
    {},
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
    tinyCfg,
  );
  assert.equal(tiny, null);
  assert.equal(discountQuotes.blockCalls.length, 0);

  const normalSignals: Record<string, number> = {};
  const normal = await lstModule(
    makeObs({
      round: 11,
      protocols: {
        lst: makeLst({ marketBuyPriceWeth: 0.98, discountBps: 204 }),
      },
    }),
    makeContext(discountQuotes.client),
    normalSignals,
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
    cfg,
  );
  assert.equal((normal?.action as { type?: string } | undefined)?.type, "lstSwap");
  assert.ok(normalSignals.lstProfitUsd > cfg.minNetUsd);
});

test("discount buys require net profit after lifecycle gas and don't mark a rejected buy pending", async () => {
  resetLstPendingForTest();
  const cfg = lstConfigFromEnv({});
  const obs = makeObs({
    round: 30,
    protocols: { lst: makeLst({ marketBuyPriceWeth: 0.98 }) },
  });
  const quote = (wethIn: bigint) => wethIn + WAD / 300n;
  const highBaseFee = discountClient(quote, {
    baseFeePerGas: 10_000_000_000n,
  });
  const rejected = await lstModule(
    obs,
    makeContext(highBaseFee.client),
    {},
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
    cfg,
  );
  assert.equal(rejected, null);
  assert.equal(highBaseFee.blockCalls.length, 1);

  const lowBaseFee = discountClient(quote, { baseFeePerGas: 0n });
  const accepted = await lstModule(
    makeObs({
      round: 31,
      protocols: { lst: makeLst({ marketBuyPriceWeth: 0.98 }) },
    }),
    makeContext(lowBaseFee.client),
    {},
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
    cfg,
  );
  assert.equal((accepted?.action as { type?: string } | undefined)?.type, "lstSwap");
  assert.equal(lowBaseFee.blockCalls.length, 1);
});

test("discount buy skips when block fee lookup throws or has no base fee", async () => {
  const cfg = lstConfigFromEnv({});
  const obs = makeObs({
    protocols: { lst: makeLst({ marketBuyPriceWeth: 0.98 }) },
  });
  const quote = (wethIn: bigint) => wethIn + WAD / 300n;

  const throwingClient = discountClient(quote, { throwOnGetBlock: true });
  const throwingSignals: Record<string, number> = {};
  assert.equal(
    await lstModule(
      obs,
      makeContext(throwingClient.client),
      throwingSignals,
      false,
      new Set(),
      Date.now(),
      { exitsAllowed: true },
      cfg,
    ),
    null,
  );
  assert.equal(throwingClient.blockCalls.length, 1);
  assert.equal(throwingSignals.lstGasUnavailable, 1);

  resetLstPendingForTest();
  const missingBaseFeeClient = discountClient(quote, { omitBaseFee: true });
  const missingBaseFeeSignals: Record<string, number> = {};
  assert.equal(
    await lstModule(
      obs,
      makeContext(missingBaseFeeClient.client),
      missingBaseFeeSignals,
      false,
      new Set(),
      Date.now(),
      { exitsAllowed: true },
      cfg,
    ),
    null,
  );
  assert.equal(missingBaseFeeClient.blockCalls.length, 1);
  assert.equal(missingBaseFeeSignals.lstGasUnavailable, 1);
});

test("discount lifecycle gas signal uses the configured units and max priority fee", async () => {
  const cfg = lstConfigFromEnv({});
  const baseFeePerGas = 2_000_000_000n;
  const obs = makeObs({
    limits: {
      defaultPriorityFeePerGasWei: "3000000000",
      maxPriorityFeePerGasWei: "10000000000",
      defaultSlippageBps: 100,
    },
    protocols: { lst: makeLst({ marketBuyPriceWeth: 0.98 }) },
  });
  const client = discountClient(
    (wethIn) => wethIn + WAD / 300n,
    { baseFeePerGas },
  );
  const signals: Record<string, number> = {};
  const decision = await lstModule(
    obs,
    makeContext(client.client),
    signals,
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
    cfg,
  );
  assert.equal((decision?.action as { type?: string } | undefined)?.type, "lstSwap");
  const buyFeeWei = BigInt(
    (decision!.action as { maxPriorityFeePerGasWei: string })
      .maxPriorityFeePerGasWei,
  );
  const defaultPriorityFeeWei = BigInt(obs.limits.defaultPriorityFeePerGasWei);
  const perGas =
    baseFeePerGas +
    (buyFeeWei > defaultPriorityFeeWei
      ? buyFeeWei
      : defaultPriorityFeeWei);
  const expectedGasUsd =
    (Number(cfg.discountLifecycleGasUnits * perGas) / 1e18) *
    obs.fairPriceUsdcPerWeth;
  assert.equal(signals.lstLifecycleGasUsd, expectedGasUsd);
  assert.ok(signals.lstProfitUsd > cfg.minNetUsd);
});

test("discount interrupt compares best-leg profit against net LST profit", async () => {
  const cfg = lstConfigFromEnv({});
  const quote = (wethIn: bigint) => wethIn + WAD / 300n;
  const client = discountClient(quote, { baseFeePerGas: 1_000_000_000n });
  const acceptedSignals: Record<string, number> = {};
  const makeBuyObs = (round: number) =>
    makeObs({
      round,
      protocols: { lst: makeLst({ marketBuyPriceWeth: 0.98 }) },
    });

  const rejected = await lstModule(
    makeBuyObs(40),
    makeContext(client.client),
    {},
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true, minProfitUsdc: 8 },
    cfg,
  );
  assert.equal(rejected, null);

  resetLstPendingForTest();
  const accepted = await lstModule(
    makeBuyObs(41),
    makeContext(client.client),
    acceptedSignals,
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true, minProfitUsdc: 6 },
    cfg,
  );
  assert.equal((accepted?.action as { type?: string } | undefined)?.type, "lstSwap");
  assert.ok(acceptedSignals.lstProfitUsd > 6 && acceptedSignals.lstProfitUsd < 8);
});

test("discount buy halves exact quotes until the SDK edge clears and skips RPC failures", async () => {
  const cfg = lstConfigFromEnv({});
  const obs = makeObs({
    protocols: { lst: makeLst({ marketBuyPriceWeth: 0.98 }) },
  });
  const quotes = discountClient((wethIn) =>
    wethIn >= 2n * WAD
      ? (wethIn * 98n) / 100n
      : (wethIn * 104n) / 100n,
  );
  const signals: Record<string, number> = {};
  const action = await lstModule(
    obs,
    makeContext(quotes.client),
    signals,
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
    cfg,
  );
  assert.equal((action?.action as { type?: string } | undefined)?.type, "lstSwap");
  assert.equal(
    (action?.action as { amountIn?: string } | undefined)?.amountIn,
    WAD.toString(),
  );
  assert.deepEqual(quotes.amounts, [2n * WAD, WAD]);
  const actionFee = BigInt(
    (action!.action as { maxPriorityFeePerGasWei: string })
      .maxPriorityFeePerGasWei,
  );
  const defaultPriorityFee = BigInt(obs.limits.defaultPriorityFeePerGasWei);
  const expectedGasUsd =
    (Number(
      cfg.discountLifecycleGasUnits *
        (actionFee > defaultPriorityFee ? actionFee : defaultPriorityFee),
    ) / 1e18) * obs.fairPriceUsdcPerWeth;
  assert.equal(signals.lstLifecycleGasUsd, expectedGasUsd);
  assert.equal(signals.lstProfitUsd, 120 - expectedGasUsd);

  resetLstPendingForTest();
  const failedQuote = discountClient(() => {
    throw new Error("quote failed");
  });
  assert.equal(
    await lstModule(
      obs,
      makeContext(failedQuote.client),
      {},
      false,
      new Set(),
      Date.now(),
      { exitsAllowed: true },
      cfg,
    ),
    null,
  );
  assert.deepEqual(failedQuote.amounts, [2n * WAD]);
});

test("agent maps suppressed native exits to claim and queue actions", async () => {
  const cfg = lstConfigFromEnv({});
  const ctx = makeContext(
    discountClient((wethIn) => (wethIn * 103n) / 100n).client,
  );
  const claimSignals: Record<string, number> = {};
  const claimObs = makeObs({
    round: 20,
    protocols: {
      lst: makeLst({
        marketQuoted: false,
        claimableWithdrawalWethWei: WAD.toString(),
      }),
    },
  });
  const claim = await lstModule(
    claimObs,
    ctx,
    claimSignals,
    true,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
    cfg,
  );
  assert.deepEqual(claim?.action, {
    type: "lstClaimWithdraw",
    maxPriorityFeePerGasWei: "1000000000",
  });
  assert.equal(claimSignals.lstKind, 1);
  assert.equal(
    await lstModule(
      claimObs,
      ctx,
      {},
      true,
      new Set(),
      Date.now(),
      { exitsAllowed: true },
      cfg,
    ),
    null,
  );

  const queueObs = makeObs({
    round: 21,
    protocols: {
      lst: makeLst({ lstBalanceWei: (2n * WAD).toString() }),
    },
  });
  const queue = await lstModule(
    queueObs,
    ctx,
    {},
    true,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
    cfg,
  );
  assert.deepEqual(queue?.action, {
    type: "lstRequestWithdraw",
    amountLstWei: (2n * WAD).toString(),
    maxPriorityFeePerGasWei: "1000000000",
  });
  assert.equal(
    await lstModule(
      queueObs,
      ctx,
      {},
      true,
      new Set(),
      Date.now(),
      { exitsAllowed: true },
      cfg,
    ),
    null,
  );
});

test("premium module avoids RPC below the observation-only threshold", async () => {
  const cfg = lstConfigFromEnv({});
  const calls: string[] = [];
  const client = {
    async readContract({ functionName }: { functionName: string }) {
      calls.push(functionName);
      throw new Error("unexpected RPC");
    },
  };
  const staleObs = makeObs({
    protocols: { lst: makeLst({ stale: {} as never, marketSellPriceWeth: 1.03 }) },
  });
  assert.equal(
    await lstModule(
      staleObs,
      makeContext(client),
      {},
      false,
      new Set(),
      Date.now(),
      { exitsAllowed: true },
      cfg,
    ),
    null,
  );
  const belowThreshold = makeObs({
    protocols: { lst: makeLst({ marketSellPriceWeth: 1.01 }) },
  });
  assert.equal(
    await lstModule(
      belowThreshold,
      makeContext(client),
      {},
      false,
      new Set(),
      Date.now(),
      { exitsAllowed: true },
      cfg,
    ),
    null,
  );
  assert.deepEqual(calls, []);
});

test("premium window deploys a missing SweepExecutor", async () => {
  const client = premiumClient();
  const obs = makeObs({
    protocols: { lst: makeLst({ marketSellPriceWeth: 1.03 }) },
  });
  const signals: Record<string, number> = {};
  const out = await lstModule(
    obs,
    makeContext(client.client),
    signals,
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
  );
  assert.equal((out?.action as { type?: string } | undefined)?.type, "rawTx");
  assert.equal(signals.inventorySweepDeploy, 1);
  assert.equal(client.readCalls.length, 0);
});

test("without a premium window the missing executor is neither read nor deployed", async () => {
  let rpcCalls = 0;
  const client = {
    async getTransactionCount() {
      rpcCalls++;
      return 7;
    },
    async readContract() {
      rpcCalls++;
      throw new Error("unexpected RPC");
    },
  };
  const out = await lstModule(
    makeObs({
      protocols: {
        lst: makeLst({ marketSellPriceWeth: 1.01, marketBuyPriceWeth: 1 }),
      },
    }),
    makeContext(client),
    {},
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
  );
  assert.equal(out, null);
  assert.equal(rpcCalls, 0);
});

test("premium emits WETH approval before quoting when executor allowance is low", async () => {
  const client = premiumClient({ allowance: 0n });
  const obs = makeObs({
    protocols: {
      lst: makeLst({ marketSellPriceWeth: 1.03 }),
    },
  });
  await restoreSweepExecutor(client.client, obs);
  assert.equal(
    await flash.resolveSweepExecutorAddress(obs, makeContext(client.client), {}),
    SWEEP,
  );
  assert.deepEqual(client.readCalls, ["owner"]);
  const cfg = lstConfigFromEnv({});
  const out = await lstPremiumAction(
    obs,
    makeContext(client.client),
    {},
    () => 2_000_000_000n,
    Date.now(),
    SWEEP,
    cfg,
  );
  assert.equal((out?.action as { type?: string } | undefined)?.type, "rawTx");
  const tx = (out?.action as { tx: { data: `0x${string}` } }).tx;
  const approved = decodeFunctionData({ abi: approveAbi, data: tx.data });
  assert.equal(approved.args[0].toLowerCase(), SWEEP.toLowerCase());
  assert.equal(approved.args[1], cfg.maxWethWei * 4n);
  assert.deepEqual(client.readCalls, ["owner", "allowance"]);
  assert.deepEqual(client.previewSizes, []);
  assert.equal(
    await lstPremiumAction(
      obs,
      makeContext(client.client),
      {},
      () => 2_000_000_000n,
      Date.now(),
      SWEEP,
      cfg,
    ),
    null,
    "an in-flight approval must be visible before quoting",
  );
  assert.deepEqual(client.readCalls, ["owner", "allowance", "allowance"]);
  assert.deepEqual(client.previewSizes, []);
});

test("premium bundle encodes atomic mint-and-sell calls, WETH minProfit, and buffered minOut", async () => {
  const client = premiumClient();
  const obs = makeObs({
    protocols: {
      lst: makeLst({ marketSellPriceWeth: 1.03 }),
    },
  });
  await restoreSweepExecutor(client.client, obs);
  const cfg = lstConfigFromEnv({});
  let bidGasUnits: bigint | undefined;
  const signals: Record<string, number> = {};
  const out = await lstPremiumAction(
    obs,
    makeContext(client.client),
    signals,
    (_obs, _profit, _fair, _signals, gasUnits) => {
      bidGasUnits = gasUnits;
      return 2_000_000_000n;
    },
    Date.now(),
    SWEEP,
    cfg,
  );
  assert.ok(out);
  assert.equal(bidGasUnits, cfg.gasUnits);
  assert.equal(signals.lstKind, 3);
  assert.equal(signals.lstProfitUsd, out.profitUsdc);
  assert.equal(out.action.type, "rawBundle");
  const bundle = out.action as {
    txs: Array<{ to: string; data: `0x${string}` }>;
  };
  assert.deepEqual(bundle.txs.map((tx) => tx.to), [SWEEP]);
  const execute = decodeFunctionData({
    abi: premiumExecutorAbi,
    data: bundle.txs[0].data,
  });
  const [calls, pullToken, pullAmount, profitToken, minProfit, sweepTokens] =
    execute.args;
  assert.deepEqual(
    (calls as readonly { target: Address }[]).map((call) => call.target),
    [TOKENS.WETH.address, LST!.vault, LST!.lstToken, LST!.pool],
  );
  assert.equal(pullToken, TOKENS.WETH.address);
  assert.equal(pullAmount, 2n * WAD);
  assert.equal(profitToken, TOKENS.WETH.address);
  assert.deepEqual(sweepTokens, [LST!.lstToken]);
  const requiredProfitUsd =
    cfg.minNetUsd +
    (Number(cfg.gasUnits * 3_000_000_000n) / 1e18) *
      obs.fairPriceUsdcPerWeth;
  const usdMicros = BigInt(Math.ceil(requiredProfitUsd * 1_000_000));
  const fairMicros = BigInt(Math.round(obs.fairPriceUsdcPerWeth * 1_000_000));
  const expectedMinProfit =
    (usdMicros * WAD + fairMicros - 1n) / fairMicros;
  assert.equal(minProfit, expectedMinProfit);

  const deposit = decodeFunctionData({
    abi: depositAbi,
    data: (calls as readonly { data: `0x${string}` }[])[1].data,
  });
  assert.equal(deposit.args[0], 2n * WAD);
  assert.equal(deposit.args[1].toLowerCase(), SWEEP.toLowerCase());
  const exchange = decodeFunctionData({
    abi: exchangeAbi,
    data: (calls as readonly { data: `0x${string}` }[])[3].data,
  });
  const shares = ((2n * WAD) * 102n) / 100n;
  const sellDx = (shares * (1_000_000n - cfg.mintDriftPpm)) / 1_000_000n;
  const dy = (sellDx * 101n) / 100n;
  assert.equal(exchange.args[0], BigInt(LST!.poolLstIndex));
  assert.equal(exchange.args[1], BigInt(LST!.poolWethIndex));
  assert.equal(exchange.args[2], sellDx);
  assert.equal(exchange.args[3], (dy * 9_990n) / 10_000n);
  assert.equal(client.simulationCalls.length, 1);
});

test("premium action rejects failed simulation and net profit below the floor", async () => {
  const obs = makeObs({
    protocols: { lst: makeLst({ marketSellPriceWeth: 1.03 }) },
  });
  const cfg = lstConfigFromEnv({});

  const failedSimulation = premiumClient({
    simulationResult: [false, 0n],
  });
  await restoreSweepExecutor(failedSimulation.client, obs);
  assert.equal(
    await lstPremiumAction(
      obs,
      makeContext(failedSimulation.client),
      {},
      () => 1n,
      Date.now(),
      SWEEP,
      cfg,
    ),
    null,
  );

  flash.resetFlashCrossVenueForTest();
  resetLstPremiumRouteForTest();
  const belowSimulatedProfit = premiumClient({
    simulationResult: (args) => {
      const minProfit =
        (args as { args: readonly unknown[] }).args[4] as bigint;
      return [true, minProfit - 1n];
    },
  });
  await restoreSweepExecutor(belowSimulatedProfit.client, obs);
  assert.equal(
    await lstPremiumAction(
      obs,
      makeContext(belowSimulatedProfit.client),
      {},
      () => 2_000_000_000n,
      Date.now(),
      SWEEP,
      cfg,
    ),
    null,
  );
  assert.equal(belowSimulatedProfit.simulationCalls.length, 1);

  flash.resetFlashCrossVenueForTest();
  resetLstPremiumRouteForTest();
  const belowNet = premiumClient();
  await restoreSweepExecutor(belowNet.client, obs);
  assert.equal(
    await lstPremiumAction(
      obs,
      makeContext(belowNet.client),
      {},
      () => 2_000_000_000n,
      Date.now(),
      SWEEP,
      { ...cfg, minNetUsd: 10_000 },
    ),
    null,
  );
  assert.equal(belowNet.simulationCalls.length, 0);
});

test("slow premium quote is bounded by the decide budget", async () => {
  const client = premiumClient({ hangQuotes: true });
  const obs = makeObs({
    protocols: { lst: makeLst({ marketSellPriceWeth: 1.03 }) },
  });
  await restoreSweepExecutor(client.client, obs);
  const started = Date.now();
  const out = await lstPremiumAction(
    obs,
    makeContext(client.client),
    {},
    () => 1n,
    started - 2_400,
    SWEEP,
    lstConfigFromEnv({}),
  );
  assert.equal(out, null);
  assert.ok(Date.now() - started < 1_600);
});

test("pending buys persist, suppress duplicates, clear on balance change, and expire", async () => {
  const dir = mkdtempSync(join(tmpdir(), "at-lst-pending-"));
  process.env.ERIS_AGENT_STATE_DIR = dir;
  const cfg = lstConfigFromEnv({});
  const discounted = makeLst({
    marketBuyPriceWeth: 0.97,
    discountBps: 300,
  });
  const ctx = makeContext(
    discountClient((wethIn) => (wethIn * 103n) / 100n).client,
  );
  const firstObs = makeObs({
    round: 1,
    protocols: { lst: discounted },
  });
  const signals: Record<string, number> = {};
  const first = await lstModule(
    firstObs,
    ctx,
    signals,
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
    cfg,
  );
  assert.equal((first?.action as { type?: string } | undefined)?.type, "lstSwap");
  assert.equal(signals.lstKind, 4);
  assert.ok(signals.lstProfitUsd > 0);
  assert.ok(signals.lstBuyEdgeBps >= cfg.discountMinBps);
  assert.ok(Number.isFinite(signals.lstPremiumBps));
  const saved = JSON.parse(readFileSync(join(dir, "lst-pending.json"), "utf8"));
  assert.equal(saved.pending.buy.round, 1);
  resetLstPendingForTest();

  assert.equal(
    await lstModule(
      firstObs,
      ctx,
      {},
      false,
      new Set(),
      Date.now(),
      { exitsAllowed: true },
      cfg,
    ),
    null,
  );

  const changedObs = makeObs({
    round: 2,
    balances: { wethWei: (4n * WAD).toString() },
    protocols: { lst: discounted },
  });
  const changed = await lstModule(
    changedObs,
    ctx,
    {},
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
    cfg,
  );
  assert.equal((changed?.action as { type?: string } | undefined)?.type, "lstSwap");
  assert.equal(
    await lstModule(
      changedObs,
      ctx,
      {},
      false,
      new Set(),
      Date.now(),
      { exitsAllowed: true },
      cfg,
    ),
    null,
  );

  const expiredObs = makeObs({
    round: 6,
    balances: { wethWei: (4n * WAD).toString() },
    protocols: { lst: discounted },
  });
  const expired = await lstModule(
    expiredObs,
    ctx,
    {},
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
    cfg,
  );
  assert.equal((expired?.action as { type?: string } | undefined)?.type, "lstSwap");
});

test("pending LST state from another runId is ignored after an epoch reset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "at-lst-pending-"));
  process.env.ERIS_AGENT_STATE_DIR = dir;
  const cfg = lstConfigFromEnv({});
  const discounted = makeLst({
    marketBuyPriceWeth: 0.97,
    discountBps: 300,
  });
  const ctx = makeContext(
    discountClient((wethIn) => (wethIn * 103n) / 100n).client,
  );
  const firstObs = makeObs({
    runId: "epoch-a",
    round: 1,
    protocols: { lst: discounted },
  });
  const first = await lstModule(
    firstObs,
    ctx,
    {},
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
    cfg,
  );
  assert.equal((first?.action as { type?: string } | undefined)?.type, "lstSwap");
  assert.equal(
    JSON.parse(readFileSync(join(dir, "lst-pending.json"), "utf8")).runId,
    "epoch-a",
  );
  resetLstPendingForTest();

  const nextEpochObs = makeObs({
    runId: "epoch-b",
    round: 1,
    protocols: { lst: discounted },
  });
  const nextEpoch = await lstModule(
    nextEpochObs,
    ctx,
    {},
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
    cfg,
  );
  assert.equal((nextEpoch?.action as { type?: string } | undefined)?.type, "lstSwap");
});

test("foreign or unscoped executor state is not restored after an epoch reset", async () => {
  const obs = makeObs({ runId: "epoch-b" });
  for (const persisted of [
    { runId: "epoch-a", address: SWEEP },
    { address: SWEEP },
  ]) {
    flash.resetFlashCrossVenueForTest();
    const stateDir = mkdtempSync(join(tmpdir(), "at-lst-state-"));
    writeFileSync(join(stateDir, "sweep-executor.json"), JSON.stringify(persisted));
    process.env.ERIS_AGENT_STATE_DIR = stateDir;
    assert.equal(
      await flash.resolveSweepExecutorAddress(
        obs,
        makeContext({ readContract: () => Promise.resolve(AGENT) }),
        {},
      ),
      null,
    );
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("fallback uses LST, while higher-EV single-leg and two-leg actions retain priority", async () => {
  const cfg = lstConfigFromEnv({});
  const context = makeContext(
    discountClient((wethIn) => (wethIn * 103n) / 100n).client,
  );
  const noMarkets = makeObs({
    round: 100,
    protocols: {
      lst: makeLst({ marketBuyPriceWeth: 0.95, discountBps: 500 }),
    },
  });
  const fallback = await decide(noMarkets, context);
  assert.equal((fallback as { type?: string }).type, "lstSwap");

  const singleLeg = makeObs({
    round: 101,
    balances: { usdcUnits: "10000000000" },
    protocols: {
      uniswap: { pool: { priceUsdcPerWeth: 2_900, fee: 3_000 } },
      lst: makeLst({ marketBuyPriceWeth: 0.995, discountBps: 50 }),
    },
  });
  const single = await decide(singleLeg, context);
  assert.equal((single as { type?: string }).type, "swap");

  resetLstPendingForTest();
  const richLst = makeLst({ marketBuyPriceWeth: 0.95, discountBps: 500 });
  const highSingle = makeObs({
    round: 102,
    balances: { usdcUnits: "10000000000" },
    protocols: {
      uniswap: { pool: { priceUsdcPerWeth: 2_900, fee: 3_000 } },
      lst: richLst,
    },
  });
  const singleProfit =
    2_500 * (3_000 / 2_900 - 1 - (30 + 15) / 10_000);
  assert.ok(
    lstEstimatedProfitUsdc(highSingle, cfg) > singleProfit * 1.5,
  );
  const interrupted = await decide(highSingle, context);
  assert.equal((interrupted as { type?: string }).type, "lstSwap");

  resetLstPendingForTest();
  const twoLeg = makeObs({
    round: 103,
    balances: { usdcUnits: "10000000000" },
    protocols: {
      uniswap: { pool: { priceUsdcPerWeth: 2_900, fee: 3_000 } },
      balancer: { priceUsdcPerWeth: 3_100 },
      lst: richLst,
    },
  });
  const twoLegAction = await decide(twoLeg, context);
  assert.equal((twoLegAction as { type?: string }).type, "bundle");
});

test("single-leg interrupts require exact-quoted LST buy profit to beat the best leg", async () => {
  const obs = makeObs({
    round: 102,
    balances: { usdcUnits: "10000000000" },
    protocols: {
      uniswap: { pool: { priceUsdcPerWeth: 2_900, fee: 3_000 } },
      lst: makeLst({ marketBuyPriceWeth: 0.95, discountBps: 500 }),
    },
  });
  resetLstPendingForTest();
  const below = await decide(
    obs,
    makeContext(
      discountClient((wethIn) => (wethIn * 101n) / 100n).client,
    ),
  );
  assert.equal((below as { type?: string }).type, "swap");

  resetLstPendingForTest();
  const above = await decide(
    obs,
    makeContext(
      discountClient((wethIn) => (wethIn * 103n) / 100n).client,
    ),
  );
  assert.equal((above as { type?: string }).type, "lstSwap");
});

test("premium interrupts require exact-quoted profit above the best leg", async () => {
  const cfg = lstConfigFromEnv({});
  const obs = makeObs({
    protocols: { lst: makeLst({ marketSellPriceWeth: 1.03 }) },
  });
  resetLstPendingForTest();
  resetLstPremiumRouteForTest();
  const below = premiumClient();
  await restoreSweepExecutor(below.client, obs);
  const rejected = await lstModule(
    obs,
    makeContext(below.client),
    {},
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true, minProfitUsdc: 1_000_000 },
    cfg,
  );
  assert.equal(rejected, null);
  assert.equal(below.simulationCalls.length, 1);

  const nextRound = makeObs({
    round: obs.round + 1,
    protocols: { lst: makeLst({ marketSellPriceWeth: 1.03 }) },
  });
  flash.resetFlashCrossVenueForTest();
  const nextClient = premiumClient();
  await restoreSweepExecutor(nextClient.client, nextRound);
  const fallback = await lstModule(
    nextRound,
    makeContext(nextClient.client),
    {},
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
    cfg,
  );
  assert.equal(
    (fallback?.action as { type?: string } | undefined)?.type,
    "rawBundle",
  );
  assert.equal(nextClient.simulationCalls.length, 1);
  assert.equal(
    await lstModule(
      nextRound,
      makeContext(nextClient.client),
      {},
      false,
      new Set(),
      Date.now(),
      { exitsAllowed: true },
      cfg,
    ),
    null,
    "an accepted premium action is deduplicated",
  );

  flash.resetFlashCrossVenueForTest();
  resetLstPremiumRouteForTest();
  resetLstPendingForTest();
  const above = premiumClient();
  await restoreSweepExecutor(above.client, obs);
  const accepted = await lstModule(
    obs,
    makeContext(above.client),
    {},
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true, minProfitUsdc: 0 },
    cfg,
  );
  assert.equal((accepted?.action as { type?: string } | undefined)?.type, "rawBundle");
});

test("premium, sweep, and flash paths remain ahead of LST placement", () => {
  const source = readFileSync(
    new URL("../example/agents/at/agent.ts", import.meta.url),
    "utf8",
  );
  const flashIndex = source.indexOf("const flash = await flashCrossVenueAction");
  const sweepIndex = source.indexOf("const inventorySweep = Date.now()");
  const bestTwoIndex = source.indexOf(
    'if (bestTwo && TWO_LEG_MODE !== "off" && !revertSuppressed)',
  );
  const firstLstIndex = source.indexOf("const lst = await lstModule(");
  assert.ok(flashIndex >= 0 && flashIndex < sweepIndex);
  assert.ok(sweepIndex < bestTwoIndex);
  assert.ok(bestTwoIndex < firstLstIndex);
  assert.match(
    source,
    /lstEstimatedProfitUsdc\(obs, LST_OPPORTUNISTIC\)\s*>\s*bestOne\.profitUsdc \* 1\.5/,
  );
});
