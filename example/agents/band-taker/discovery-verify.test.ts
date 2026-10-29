// discovery-verify.test.ts — decide()-side state machine for the verified
// discovered-pool lane. No chain needed: the pool list comes from the obs and
// the async verifyContract leg is exercised by state transitions only.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, maxUint256 } from "viem";
import type { Address } from "viem";
import { TOKENS } from "@eris/sdk/constants.js";
import { erc20ApproveAbi } from "../lib/vulnAbi.js";
import {
  discoveryAction,
  discoveryVerifyReset,
  discoveryVerifyState,
} from "./discovery-verify.js";

const USDC = TOKENS.USDC.address;
const WETH = TOKENS.WETH.address;
const POOL = "0x00000000000000000000000000000000c0ffee01" as Address;
const POOL2 = "0x00000000000000000000000000000000c0ffee02" as Address;
const SELF = "0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba";

function obsWithPools(
  pools: Array<Record<string, unknown>>,
  overrides: Record<string, unknown> = {},
): Parameters<typeof discoveryAction>[0] {
  return {
    blockNumber: 100,
    round: 10,
    discoveredPools: pools,
    balances: { usdcUnits: "5000000000", ethWei: "50000000000000000" },
    limits: { defaultPriorityFeePerGasWei: "100000000" },
    fairPriceUsdcPerWeth: 3000,
    fairPricesUsd: { WETH: 3000, WBTC: 60000 },
    ...overrides,
  } as never;
}

function fundedPool(
  address: Address,
  token0: Address,
  token1: Address,
  implied: number,
): Record<string, unknown> {
  return {
    address,
    token0,
    token1,
    token0Decimals: 18,
    token1Decimals: 6,
    feeBps: 30,
    createdAtBlock: 90,
    reserve0: "1000000000000000000",
    reserve1: "1000000",
    impliedPriceToken1PerToken0: implied,
    codehash: "0x00",
  };
}

beforeEach(() => {
  process.env.ERIS_AGENT_ADDRESS = SELF;
  delete process.env.DISCOVERY_VERIFY_ENABLED;
  discoveryVerifyReset();
});

test("no discovered pools -> null", () => {
  assert.equal(discoveryAction(obsWithPools([])), null);
});

test("discounted pool emits a probe-sized approve (never maxUint256)", () => {
  // WETH/USDC pool quoting WETH at 2000 USDC vs fair 3000 = ~50% discount.
  const obs = obsWithPools([fundedPool(POOL, WETH, USDC, 2000)]);
  const action = discoveryAction(obs) as {
    type: string;
    tx: { to: string; data: `0x${string}` };
  } | null;
  assert.equal(action?.type, "rawTx");
  assert.equal(action.tx.to.toLowerCase(), USDC.toLowerCase());
  const decoded = decodeFunctionData({
    abi: erc20ApproveAbi,
    data: action.tx.data,
  });
  assert.equal(decoded.functionName, "approve");
  const [spender, amount] = decoded.args as [Address, bigint];
  assert.equal(spender.toLowerCase(), POOL.toLowerCase());
  // 10% of 5000 USDC = 500 USDC units — the probe, not the whole wallet.
  assert.equal(amount, 500_000_000n);
  assert.notEqual(amount, maxUint256);
  assert.equal(discoveryVerifyState(POOL), "approving");
});

test("pool without a USDC leg is skipped", () => {
  const other = "0x00000000000000000000000000000000bace0001" as Address;
  const obs = obsWithPools([fundedPool(POOL, WETH, other, 0.05)]);
  assert.equal(discoveryAction(obs), null);
  assert.equal(discoveryVerifyState(POOL), undefined);
});

test("pool at/below the gap threshold is skipped", () => {
  // WETH at 2990 vs fair 3000 = ~33bps < 100bps default.
  const obs = obsWithPools([fundedPool(POOL, WETH, USDC, 2990)]);
  assert.equal(discoveryAction(obs), null);
  assert.equal(discoveryVerifyState(POOL), undefined);
});

test("unfunded pool (null implied price) is skipped", () => {
  const obs = obsWithPools([fundedPool(POOL, WETH, USDC, 0)]);
  assert.equal(discoveryAction(obs), null);
});

test("approving state kicks verification and emits nothing", () => {
  const obs = obsWithPools([fundedPool(POOL, WETH, USDC, 2000)]);
  discoveryAction(obs); // -> approving
  const second = discoveryAction(obs);
  assert.equal(second, null);
  assert.equal(discoveryVerifyState(POOL), "verifying");
});

test("a second discounted pool is handled independently", () => {
  const obs = obsWithPools([
    fundedPool(POOL, WETH, USDC, 2000),
    fundedPool(POOL2, WETH, USDC, 1500),
  ]);
  const first = discoveryAction(obs);
  assert.equal(first?.type, "rawTx");
  // Pool already tracked moves to verifying; the second pool's approve goes next.
  const second = discoveryAction(obs);
  assert.equal(discoveryVerifyState(POOL), "verifying");
  assert.equal(second?.type, "rawTx");
  assert.equal(discoveryVerifyState(POOL2), "approving");
});
