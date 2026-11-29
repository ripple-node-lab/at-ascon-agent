import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decodeFunctionData, parseAbi, type Address } from "viem";

import { AAVE, TOKENS } from "@eris/sdk/constants.js";
import {
  flashCrossVenueAction,
  inventorySweepAction,
  resetFlashCrossVenueForTest,
} from "../example/agents/at/lib/flash-cross-venue.js";

const flashExecutorAbi = parseAbi([
  "function run((address target, bytes data)[] calls, uint256 amount, address profitToken, uint256 minProfit, address[] sweepTokens)",
]);

test.beforeEach(() => resetFlashCrossVenueForTest());

test("flash executor sweeps base-token residue back to the scored wallet", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "at-flash-state-"));
  const agent = "0x000000000000000000000000000000000000beef" as Address;
  const executor = "0x000000000000000000000000000000000000dead" as Address;
  writeFileSync(join(stateDir, "flash-executor.json"), JSON.stringify({ address: executor }));
  process.env.ERIS_AGENT_STATE_DIR = stateDir;

  const usdc = TOKENS.USDC.address.toLowerCase();
  const weth = TOKENS.WETH.address.toLowerCase();
  const publicClient = {
    async readContract({ functionName, args }: {
      functionName: string;
      args?: readonly unknown[];
    }) {
      if (functionName === "owner") return agent;
      if (functionName === "aavePool") return AAVE.Pool;
      if (functionName === "usdc") return TOKENS.USDC.address;
      if (functionName === "FLASHLOAN_PREMIUM_TOTAL") return 0n;
      if (functionName === "quoteExactInputSingle") {
        const params = args?.[0] as { tokenIn: Address; amountIn: bigint };
        assert.equal(params.tokenIn.toLowerCase(), usdc);
        return [(params.amountIn * 10n ** 12n) / 3000n, 0n, 0, 0n];
      }
      if (functionName === "querySwap") {
        const single = args?.[0] as { assetIn: Address; amount: bigint };
        if (single.assetIn.toLowerCase() === usdc) {
          return (single.amount * 10n ** 12n) / 3000n;
        }
        assert.equal(single.assetIn.toLowerCase(), weth);
        return (single.amount * 3300n) / 10n ** 12n;
      }
      throw new Error(`unexpected read ${functionName}`);
    },
    async getBlock() {
      return { timestamp: 1_000n, baseFeePerGas: 0n };
    },
    async simulateContract() {
      return { result: undefined };
    },
  };

  const out = await flashCrossVenueAction(
    {
      round: 10,
      enabledProtocols: ["aave"],
      fairPriceUsdcPerWeth: 3000,
      blocksRemaining: 100,
      protocols: { aave: { poolLiquidity: { USDC: (1_000_000n * 10n ** 6n).toString() } } },
      limits: { defaultPriorityFeePerGasWei: "1" },
      competition: { maxCompetitorPriorityFeeWei: "0" },
    } as never,
    { address: agent, publicClient, log: () => undefined } as never,
    [
      {
        base: "WETH",
        fair: 3000,
        baseBalanceWei: "0",
        baseDecimals: 18,
        venues: [
          { protocol: "uniswap", swapType: "swap", price: 3000, feeBps: 0 },
          { protocol: "balancer", swapType: "balancerSwap", price: 3300, feeBps: 0 },
        ],
      },
    ],
    {},
    false,
    () => 1n,
  );

  assert.ok(out, "expected a profitable flash action");
  const action = out.action as { type: string; txs?: Array<{ data: `0x${string}` }> };
  assert.equal(action.type, "rawBundle");
  const decoded = decodeFunctionData({ abi: flashExecutorAbi, data: action.txs![0].data });
  const sweepTokens = decoded.args[4] as Address[];
  assert.deepEqual(sweepTokens, [TOKENS.WETH.address]);
  assert.notDeepEqual(sweepTokens, [TOKENS.USDC.address], "scoring regression: residue must not stay in the executor");
});


test("a rejected exact flash simulation suppresses the mined revert", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "at-flash-state-"));
  const agent = "0x000000000000000000000000000000000000beef" as Address;
  const executor = "0x000000000000000000000000000000000000dead" as Address;
  writeFileSync(join(stateDir, "flash-executor.json"), JSON.stringify({ address: executor }));
  process.env.ERIS_AGENT_STATE_DIR = stateDir;

  const usdc = TOKENS.USDC.address.toLowerCase();
  const weth = TOKENS.WETH.address.toLowerCase();
  const publicClient = {
    async readContract({ functionName, args }: {
      functionName: string;
      args?: readonly unknown[];
    }) {
      if (functionName === "owner") return agent;
      if (functionName === "aavePool") return AAVE.Pool;
      if (functionName === "usdc") return TOKENS.USDC.address;
      if (functionName === "FLASHLOAN_PREMIUM_TOTAL") return 0n;
      if (functionName === "quoteExactInputSingle") {
        const params = args?.[0] as { amountIn: bigint };
        return [(params.amountIn * 10n ** 12n) / 3000n, 0n, 0, 0n];
      }
      if (functionName === "querySwap") {
        const single = args?.[0] as { assetIn: Address; amount: bigint };
        if (single.assetIn.toLowerCase() === usdc) return (single.amount * 10n ** 12n) / 3000n;
        assert.equal(single.assetIn.toLowerCase(), weth);
        return (single.amount * 3300n) / 10n ** 12n;
      }
      throw new Error(`unexpected read ${functionName}`);
    },
    async getBlock() {
      return { timestamp: 1_000n, baseFeePerGas: 0n };
    },
    async simulateContract() {
      throw new Error("profit");
    },
  };
  const signals: Record<string, number> = {};
  const out = await flashCrossVenueAction(
    {
      round: 10,
      enabledProtocols: ["aave"],
      fairPriceUsdcPerWeth: 3000,
      blocksRemaining: 100,
      protocols: { aave: { poolLiquidity: { USDC: (1_000_000n * 10n ** 6n).toString() } } },
      limits: { defaultPriorityFeePerGasWei: "1" },
      competition: { maxCompetitorPriorityFeeWei: "0" },
    } as never,
    { address: agent, publicClient, log: () => undefined } as never,
    [
      {
        base: "WETH",
        fair: 3000,
        baseBalanceWei: "0",
        baseDecimals: 18,
        venues: [
          { protocol: "uniswap", swapType: "swap", price: 3000, feeBps: 0 },
          { protocol: "balancer", swapType: "balancerSwap", price: 3300, feeBps: 0 },
        ],
      },
    ],
    signals,
    false,
    () => 1n,
  );
  assert.equal(out, null);
  assert.equal(signals.flashSimRejected, 1);
});


test("a timed-out exact flash simulation suppresses dispatch inside the decide budget", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "at-flash-state-"));
  const agent = "0x000000000000000000000000000000000000beef" as Address;
  const executor = "0x000000000000000000000000000000000000dead" as Address;
  writeFileSync(join(stateDir, "flash-executor.json"), JSON.stringify({ address: executor }));
  process.env.ERIS_AGENT_STATE_DIR = stateDir;

  const usdc = TOKENS.USDC.address.toLowerCase();
  const weth = TOKENS.WETH.address.toLowerCase();
  const publicClient = {
    async readContract({ functionName, args }: {
      functionName: string;
      args?: readonly unknown[];
    }) {
      if (functionName === "owner") return agent;
      if (functionName === "aavePool") return AAVE.Pool;
      if (functionName === "usdc") return TOKENS.USDC.address;
      if (functionName === "FLASHLOAN_PREMIUM_TOTAL") return 0n;
      if (functionName === "quoteExactInputSingle") {
        const params = args?.[0] as { amountIn: bigint };
        return [(params.amountIn * 10n ** 12n) / 3000n, 0n, 0, 0n];
      }
      if (functionName === "querySwap") {
        const single = args?.[0] as { assetIn: Address; amount: bigint };
        if (single.assetIn.toLowerCase() === usdc) return (single.amount * 10n ** 12n) / 3000n;
        assert.equal(single.assetIn.toLowerCase(), weth);
        return (single.amount * 3300n) / 10n ** 12n;
      }
      throw new Error(`unexpected read ${functionName}`);
    },
    async getBlock() {
      return { timestamp: 1_000n, baseFeePerGas: 0n };
    },
    simulateContract() {
      return new Promise(() => undefined);
    },
  };
  const signals: Record<string, number> = {};
  const out = await flashCrossVenueAction(
    {
      round: 10,
      enabledProtocols: ["aave"],
      fairPriceUsdcPerWeth: 3000,
      blocksRemaining: 100,
      protocols: { aave: { poolLiquidity: { USDC: (1_000_000n * 10n ** 6n).toString() } } },
      limits: { defaultPriorityFeePerGasWei: "1" },
      competition: { maxCompetitorPriorityFeeWei: "0" },
    } as never,
    { address: agent, publicClient, log: () => undefined } as never,
    [
      {
        base: "WETH",
        fair: 3000,
        baseBalanceWei: "0",
        baseDecimals: 18,
        venues: [
          { protocol: "uniswap", swapType: "swap", price: 3000, feeBps: 0 },
          { protocol: "balancer", swapType: "balancerSwap", price: 3300, feeBps: 0 },
        ],
      },
    ],
    signals,
    false,
    () => 1n,
  );
  assert.equal(out, null);
  assert.equal(signals.flashLate, 1);
});


test("a hung flash premium read is bounded before quote evaluation", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "at-flash-state-"));
  const agent = "0x000000000000000000000000000000000000beef" as Address;
  const executor = "0x000000000000000000000000000000000000dead" as Address;
  writeFileSync(join(stateDir, "flash-executor.json"), JSON.stringify({ address: executor }));
  process.env.ERIS_AGENT_STATE_DIR = stateDir;
  const publicClient = {
    readContract({ functionName }: { functionName: string }) {
      if (functionName === "owner") return Promise.resolve(agent);
      if (functionName === "aavePool") return Promise.resolve(AAVE.Pool);
      if (functionName === "usdc") return Promise.resolve(TOKENS.USDC.address);
      if (functionName === "FLASHLOAN_PREMIUM_TOTAL") return new Promise(() => undefined);
      return Promise.reject(new Error(`unexpected read ${functionName}`));
    },
  };
  const started = Date.now();
  const out = await flashCrossVenueAction(
    {
      round: 10,
      enabledProtocols: ["aave"],
      fairPriceUsdcPerWeth: 3000,
      blocksRemaining: 100,
      protocols: { aave: { poolLiquidity: { USDC: (1_000_000n * 10n ** 6n).toString() } } },
      limits: { defaultPriorityFeePerGasWei: "1" },
      competition: { maxCompetitorPriorityFeeWei: "0" },
    } as never,
    { address: agent, publicClient, log: () => undefined } as never,
    [
      {
        base: "WETH",
        fair: 3000,
        baseBalanceWei: "0",
        baseDecimals: 18,
        venues: [
          { protocol: "uniswap", swapType: "swap", price: 3000, feeBps: 0 },
          { protocol: "balancer", swapType: "balancerSwap", price: 3300, feeBps: 0 },
        ],
      },
    ],
    {},
    false,
    () => 1n,
  );
  assert.equal(out, null);
  assert.ok(Date.now() - started < 1_200, "flash premium read was not bounded");
});

test("a hung sweep allowance read is bounded before quote evaluation", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "at-sweep-state-"));
  const agent = "0x000000000000000000000000000000000000beef" as Address;
  const executor = "0x000000000000000000000000000000000000dead" as Address;
  writeFileSync(join(stateDir, "sweep-executor.json"), JSON.stringify({ address: executor }));
  process.env.ERIS_AGENT_STATE_DIR = stateDir;
  const publicClient = {
    readContract({ functionName }: { functionName: string }) {
      if (functionName === "owner") return Promise.resolve(agent);
      if (functionName === "allowance") return new Promise(() => undefined);
      return Promise.reject(new Error(`unexpected read ${functionName}`));
    },
  };
  const started = Date.now();
  const out = await inventorySweepAction(
    {
      round: 10,
      fairPriceUsdcPerWeth: 3000,
      blocksRemaining: 100,
      balances: { usdcUnits: (100_000n * 10n ** 6n).toString() },
      limits: { defaultPriorityFeePerGasWei: "1" },
      competition: { maxCompetitorPriorityFeeWei: "0" },
    } as never,
    { address: agent, publicClient, log: () => undefined } as never,
    [
      {
        base: "WETH",
        fair: 3000,
        baseBalanceWei: "0",
        baseDecimals: 18,
        venues: [
          { protocol: "uniswap", swapType: "swap", price: 3000, feeBps: 0 },
          { protocol: "balancer", swapType: "balancerSwap", price: 3300, feeBps: 0 },
        ],
      },
    ],
    {},
    false,
    () => 1n,
  );
  assert.equal(out, null);
  assert.ok(Date.now() - started < 1_200, "sweep allowance read was not bounded");
});


test("a hung cached flash executor validation does not deploy a duplicate", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "at-flash-state-"));
  const agent = "0x000000000000000000000000000000000000beef" as Address;
  const executor = "0x000000000000000000000000000000000000dead" as Address;
  writeFileSync(join(stateDir, "flash-executor.json"), JSON.stringify({ address: executor }));
  process.env.ERIS_AGENT_STATE_DIR = stateDir;
  const publicClient = {
    readContract: () => new Promise(() => undefined),
  };
  const started = Date.now();
  const out = await flashCrossVenueAction(
    {
      round: 10,
      enabledProtocols: ["aave"],
      fairPriceUsdcPerWeth: 3000,
      blocksRemaining: 100,
      protocols: { aave: { poolLiquidity: { USDC: (1_000_000n * 10n ** 6n).toString() } } },
      limits: { defaultPriorityFeePerGasWei: "1" },
      competition: { maxCompetitorPriorityFeeWei: "0" },
    } as never,
    { address: agent, publicClient, log: () => undefined } as never,
    [
      {
        base: "WETH",
        fair: 3000,
        baseBalanceWei: "0",
        baseDecimals: 18,
        venues: [
          { protocol: "uniswap", swapType: "swap", price: 3000, feeBps: 0 },
          { protocol: "balancer", swapType: "balancerSwap", price: 3300, feeBps: 0 },
        ],
      },
    ],
    {},
    false,
    () => 1n,
  );
  assert.equal(out, null);
  assert.ok(Date.now() - started < 1_400, "cached executor validation was not bounded");
});
