import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { maxUint256, type Address } from "viem";

process.env.ERIS_LOCAL_DEPLOY = "1";

const { AAVE, TOKENS } = await import("@eris/sdk/constants.js");
const { lstConfigFromEnv } = await import("../example/agents/at/lib/lst-opportunistic.js");
const {
  flashCrossVenueAction,
  inventorySweepAction,
  resolveSweepExecutorAddress,
  resetFlashCrossVenueForTest,
} = await import("../example/agents/at/lib/flash-cross-venue.js");
const { lstModule } = await import("../example/agents/at/agent.js");

const AGENT = "0x000000000000000000000000000000000000beef" as Address;
const EXECUTOR = "0x000000000000000000000000000000000000dead" as Address;
const OTHER = "0x000000000000000000000000000000000000cafe" as Address;
const RUN_ID = "restore-run";
const WAD = 10n ** 18n;
const USDC_SCALE = 10n ** 6n;

type RestoreOutcome = "timeout" | "throw" | "match" | "mismatch";

let stateDirs: string[] = [];

function writeExecutorState(
  name: "flash-executor.json" | "sweep-executor.json",
  runId = RUN_ID,
): void {
  const dir = mkdtempSync(join(tmpdir(), "at-executor-restore-"));
  stateDirs.push(dir);
  process.env.ERIS_AGENT_STATE_DIR = dir;
  writeFileSync(join(dir, name), JSON.stringify({ runId, address: EXECUTOR }));
}

function makeClient(
  outcomeForAttempt: (attempt: number) => RestoreOutcome = () => "match",
) {
  const readCalls: string[] = [];
  const nonceCalls: string[] = [];
  let ownerReads = 0;
  const client = {
    readContract({
      functionName,
      args,
    }: {
      functionName: string;
      args?: readonly unknown[];
    }) {
      readCalls.push(functionName);
      if (functionName === "owner") {
        const outcome = outcomeForAttempt(++ownerReads);
        if (outcome === "timeout") return new Promise<never>(() => undefined);
        if (outcome === "throw") throw new Error("429 Too Many Requests");
        return outcome === "mismatch" ? OTHER : AGENT;
      }
      if (functionName === "aavePool") return AAVE.Pool;
      if (functionName === "usdc") return TOKENS.USDC.address;
      if (functionName === "FLASHLOAN_PREMIUM_TOTAL") return 0n;
      if (functionName === "allowance") return maxUint256;
      if (functionName === "quoteExactInputSingle") {
        const { tokenIn, amountIn } = args?.[0] as {
          tokenIn: Address;
          amountIn: bigint;
        };
        return tokenIn.toLowerCase() === TOKENS.USDC.address.toLowerCase()
          ? [(amountIn * 10n ** 12n) / 3_000n, 0n, 0, 0n]
          : [(amountIn * 3_000n) / 10n ** 12n, 0n, 0, 0n];
      }
      if (functionName === "querySwap") {
        const { assetIn, amount } = args?.[0] as {
          assetIn: Address;
          amount: bigint;
        };
        return assetIn.toLowerCase() === TOKENS.USDC.address.toLowerCase()
          ? (amount * 10n ** 12n) / 3_000n
          : (amount * 3_000n) / 10n ** 12n;
      }
      throw new Error(`unexpected read ${functionName}`);
    },
    async getBlock() {
      return { timestamp: 1_000n, baseFeePerGas: 0n };
    },
    async getTransactionCount() {
      nonceCalls.push("getTransactionCount");
      return 7;
    },
    async simulateContract() {
      return { result: undefined };
    },
  };
  return { client, readCalls, nonceCalls };
}

function makeContext(client: ReturnType<typeof makeClient>["client"], logs: string[] = []) {
  return {
    address: AGENT,
    publicClient: client,
    log: ({ reason }: { reason: string }) => logs.push(reason),
  };
}

function flashObs(round = 10) {
  return {
    runId: RUN_ID,
    round,
    enabledProtocols: ["aave"],
    fairPriceUsdcPerWeth: 3_000,
    blocksRemaining: 100,
    balances: { usdcUnits: (100_000n * USDC_SCALE).toString(), wethWei: "0" },
    protocols: { aave: { poolLiquidity: { USDC: (1_000_000n * USDC_SCALE).toString() } } },
    limits: { defaultPriorityFeePerGasWei: "1" },
    competition: { maxCompetitorPriorityFeeWei: "0" },
  };
}

function sweepObs(round = 10) {
  return {
    runId: RUN_ID,
    round,
    fairPriceUsdcPerWeth: 3_000,
    blocksRemaining: 100,
    balances: { usdcUnits: (100_000n * USDC_SCALE).toString() },
    limits: { defaultPriorityFeePerGasWei: "1" },
    competition: { maxCompetitorPriorityFeeWei: "0" },
  };
}

function flashViews() {
  return [
    {
      base: "WETH",
      fair: 3_000,
      baseBalanceWei: "0",
      baseDecimals: 18,
      venues: [
        { protocol: "uniswap", swapType: "swap", price: 3_000, feeBps: 0 },
        { protocol: "balancer", swapType: "balancerSwap", price: 3_300, feeBps: 0 },
      ],
    },
  ];
}

async function runFlash(
  client: ReturnType<typeof makeClient>["client"],
  round: number,
  signals: Record<string, number>,
  logs: string[] = [],
) {
  return flashCrossVenueAction(
    flashObs(round) as never,
    makeContext(client, logs) as never,
    flashViews() as never,
    signals,
    false,
    () => 1n,
  );
}

async function runSweep(
  client: ReturnType<typeof makeClient>["client"],
  round: number,
  signals: Record<string, number>,
) {
  return inventorySweepAction(
    sweepObs(round) as never,
    makeContext(client) as never,
    flashViews() as never,
    signals,
    false,
    () => 1n,
  );
}

function assertNoDeploy(
  out: { action: unknown; reason: string } | null,
  deployReason: string,
): void {
  assert.notEqual(out?.reason, deployReason);
}

function assertDeploy(
  out: { action: unknown; reason: string } | null,
  reason: string,
): void {
  assert.ok(out, `expected ${reason}`);
  assert.equal(out.reason, reason);
  assert.equal((out.action as { type: string }).type, "rawTx");
}

test.beforeEach(() => {
  resetFlashCrossVenueForTest();
  delete process.env.ERIS_AGENT_STATE_DIR;
  stateDirs = [];
});

test.afterEach(() => {
  delete process.env.ERIS_AGENT_STATE_DIR;
  for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true });
});

test("flash restore retries a timed-out verification and then restores without deploying", async () => {
  writeExecutorState("flash-executor.json");
  const { client, nonceCalls } = makeClient((attempt) => attempt === 1 ? "timeout" : "match");
  const logs: string[] = [];
  const firstSignals: Record<string, number> = {};
  const first = await runFlash(client, 10, firstSignals, logs);
  assertNoDeploy(first, "deploy flash executor");
  assert.equal(firstSignals.flashRestoreRetry, 1);

  const secondSignals: Record<string, number> = {};
  const second = await runFlash(client, 11, secondSignals, logs);
  assertNoDeploy(second, "deploy flash executor");
  assert.ok(logs.some((line) => line.startsWith(`flash executor restored at ${EXECUTOR}`)));
  assert.equal(nonceCalls.length, 0);
});

test("flash restore retries thrown RPC errors and then restores without deploying", async () => {
  writeExecutorState("flash-executor.json");
  const { client, nonceCalls } = makeClient((attempt) => attempt <= 2 ? "throw" : "match");
  const logs: string[] = [];
  for (let round = 10; round < 12; round++) {
    const signals: Record<string, number> = {};
    const out = await runFlash(client, round, signals, logs);
    assertNoDeploy(out, "deploy flash executor");
    assert.equal(signals.flashRestoreRetry, round - 9);
    assert.equal(nonceCalls.length, 0);
  }
  const restored = await runFlash(client, 12, {}, logs);
  assertNoDeploy(restored, "deploy flash executor");
  assert.ok(logs.some((line) => line.startsWith(`flash executor restored at ${EXECUTOR}`)));
  assert.equal(nonceCalls.length, 0);
});

test("flash restore gives up after four failures and deploys on the fourth decide", async () => {
  writeExecutorState("flash-executor.json");
  const { client, readCalls, nonceCalls } = makeClient(() => "throw");
  for (let round = 10; round <= 12; round++) {
    const signals: Record<string, number> = {};
    const out = await runFlash(client, round, signals);
    assertNoDeploy(out, "deploy flash executor");
    assert.equal(signals.flashRestoreRetry, round - 9);
    assert.equal(signals.flashRestoreGaveUp, undefined);
    const sameRound = await runFlash(client, round, signals);
    assertNoDeploy(sameRound, "deploy flash executor");
    assert.equal(signals.flashRestoreRetry, round - 9);
    assert.equal(readCalls.filter((name) => name === "owner").length, round - 9);
    assert.equal(nonceCalls.length, 0);
  }
  const signals: Record<string, number> = {};
  const out = await runFlash(client, 13, signals);
  assertDeploy(out, "deploy flash executor");
  assert.equal(signals.flashRestoreRetry, 4);
  assert.equal(signals.flashRestoreGaveUp, 1);
  assert.equal(readCalls.filter((name) => name === "owner").length, 4);
  assert.equal(nonceCalls.length, 1);
});

test("a mismatching flash executor owner deploys immediately", async () => {
  writeExecutorState("flash-executor.json");
  const { client } = makeClient(() => "mismatch");
  const out = await runFlash(client, 10, {});
  assertDeploy(out, "deploy flash executor");
});

test("flash deploys immediately when its state file is absent", async () => {
  process.env.ERIS_AGENT_STATE_DIR = mkdtempSync(join(tmpdir(), "at-executor-restore-"));
  stateDirs.push(process.env.ERIS_AGENT_STATE_DIR);
  const { client, readCalls } = makeClient();
  const out = await runFlash(client, 10, {});
  assertDeploy(out, "deploy flash executor");
  assert.equal(readCalls.includes("owner"), false);
});

test("a flash state file from another run is treated as absent", async () => {
  writeExecutorState("flash-executor.json", "previous-run");
  const { client, readCalls } = makeClient();
  const out = await runFlash(client, 10, {});
  assertDeploy(out, "deploy flash executor");
  assert.equal(readCalls.includes("owner"), false);
});

test("sweep restore retries a timed-out verification and then restores without deploying", async () => {
  writeExecutorState("sweep-executor.json");
  const { client, readCalls, nonceCalls } = makeClient((attempt) => attempt === 1 ? "timeout" : "match");
  const firstSignals: Record<string, number> = {};
  const first = await runSweep(client, 10, firstSignals);
  assert.equal(first, null);
  assertNoDeploy(first, "deploy inventory sweep executor");
  assert.equal(firstSignals.inventorySweepRestoreTimedOut, 1);
  assert.equal(readCalls.includes("allowance"), false);
  assert.equal(nonceCalls.length, 0);

  const secondSignals: Record<string, number> = {};
  const second = await runSweep(client, 11, secondSignals);
  assertNoDeploy(second, "deploy inventory sweep executor");
  assert.equal(secondSignals.inventorySweepExecutor, 1);
  assert.equal(nonceCalls.length, 0);
});

test("sweep restore retries thrown RPC errors and then restores without deploying", async () => {
  writeExecutorState("sweep-executor.json");
  const { client, nonceCalls } = makeClient((attempt) => attempt <= 2 ? "throw" : "match");
  for (let round = 10; round < 12; round++) {
    const signals: Record<string, number> = {};
    const out = await runSweep(client, round, signals);
    assertNoDeploy(out, "deploy inventory sweep executor");
    assert.equal(signals.inventorySweepRestoreTimedOut, 1);
    assert.equal(nonceCalls.length, 0);
  }
  const signals: Record<string, number> = {};
  const restored = await resolveSweepExecutorAddress(
    sweepObs(12) as never,
    makeContext(client) as never,
    signals,
  );
  assert.equal(restored, EXECUTOR);
  assert.equal(signals.inventorySweepExecutor, 1);
  assert.equal(nonceCalls.length, 0);
});

test("sweep restore gives up after four failures and deploys on the fourth decide", async () => {
  writeExecutorState("sweep-executor.json");
  const { client, readCalls, nonceCalls } = makeClient(() => "throw");
  for (let round = 10; round <= 12; round++) {
    const signals: Record<string, number> = {};
    for (let attempt = 0; attempt < 2; attempt++) {
      const resolved = await resolveSweepExecutorAddress(
        sweepObs(round) as never,
        makeContext(client) as never,
        signals,
      );
      assert.equal(resolved, null);
      assert.equal(signals.inventorySweepRestoreTimedOut, 1);
    }
    assert.equal(readCalls.filter((name) => name === "owner").length, round - 9);
    assert.equal(nonceCalls.length, 0);
    assert.equal(signals.inventorySweepRestoreGaveUp, undefined);
  }
  const signals: Record<string, number> = {};
  const out = await runSweep(client, 13, signals);
  assertDeploy(out, "deploy inventory sweep executor");
  assert.equal(signals.inventorySweepRestoreTimedOut, undefined);
  assert.equal(signals.inventorySweepRestoreGaveUp, 1);
  assert.equal(readCalls.filter((name) => name === "owner").length, 4);
  assert.equal(nonceCalls.length, 1);
});

test("a mismatching sweep executor owner deploys immediately", async () => {
  writeExecutorState("sweep-executor.json");
  const { client } = makeClient(() => "mismatch");
  const out = await runSweep(client, 10, {});
  assertDeploy(out, "deploy inventory sweep executor");
});

test("sweep deploys immediately when its state file is absent", async () => {
  process.env.ERIS_AGENT_STATE_DIR = mkdtempSync(join(tmpdir(), "at-executor-restore-"));
  stateDirs.push(process.env.ERIS_AGENT_STATE_DIR);
  const { client, readCalls } = makeClient();
  const out = await runSweep(client, 10, {});
  assertDeploy(out, "deploy inventory sweep executor");
  assert.equal(readCalls.includes("owner"), false);
});

test("a sweep state file from another run is treated as absent", async () => {
  writeExecutorState("sweep-executor.json", "previous-run");
  const { client, readCalls } = makeClient();
  const out = await runSweep(client, 10, {});
  assertDeploy(out, "deploy inventory sweep executor");
  assert.equal(readCalls.includes("owner"), false);
});

test("pending sweep restoration suppresses deployment and approval from the LST caller", async () => {
  writeExecutorState("sweep-executor.json");
  const { client, readCalls, nonceCalls } = makeClient(() => "throw");
  const cfg = {
    ...lstConfigFromEnv({}),
    enabled: true,
    premiumMinBps: 200,
    premiumSizesWethWei: [WAD],
    maxWethWei: WAD,
    wethReserveWei: WAD / 2n,
    poolShareBps: 1_000,
  };
  const obs = {
    ...sweepObs(10),
    blockNumber: "100",
    enabledProtocols: [],
    fairPriceUsdcPerWeth: 3_000,
    balances: { usdcUnits: "0", wethWei: (5n * WAD).toString() },
    protocols: {
      lst: {
        redemptionRateWeth: 1,
        marketSellPriceWeth: 1.03,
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
        poolReserves: { weth: (100n * WAD).toString(), lst: (100n * WAD).toString() },
      },
    },
  };
  const inventorySignals: Record<string, number> = {};
  const inventoryOut = await runSweep(client, 10, inventorySignals);
  assert.equal(inventoryOut, null);
  assert.equal(inventorySignals.inventorySweepRestoreTimedOut, 1);
  assert.equal(readCalls.filter((name) => name === "owner").length, 1);

  const signals: Record<string, number> = {};
  const out = await lstModule(
    obs as never,
    makeContext(client) as never,
    signals,
    false,
    new Set(),
    Date.now(),
    { exitsAllowed: true },
    cfg,
  );
  assert.equal(out, null);
  assert.equal(signals.inventorySweepRestoreTimedOut, 1);
  assert.equal(signals.inventorySweepDeploy, undefined);
  assert.equal(readCalls.filter((name) => name === "owner").length, 1);
  assert.equal(readCalls.includes("allowance"), false);
  assert.equal(nonceCalls.length, 0);
});
