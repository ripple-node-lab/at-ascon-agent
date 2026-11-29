import assert from "node:assert/strict";
import test from "node:test";

import { TOKENS } from "@eris/sdk/constants.js";
import { vulnDiscoveryModule } from "../example/agents/at/agent.js";

const USDC = (n: number) => BigInt(n) * 10n ** 6n;

function obsFor(pool: string) {
  return {
    round: 10,
    blocksRemaining: 100,
    fairPriceUsdcPerWeth: 3_000,
    fairPricesUsd: { WETH: 3_000 },
    balances: { usdcUnits: USDC(10_000).toString() },
    limits: { defaultPriorityFeePerGasWei: "100000000", maxPriorityFeePerGasWei: "1000000000000000000" },
    competition: { maxCompetitorPriorityFeeWei: "0", recentRevertRate: 0 },
    discoveredPools: [
      {
        address: pool,
        token0: TOKENS.WETH.address,
        token1: TOKENS.USDC.address,
        impliedPriceToken1PerToken0: 2_000,
      },
    ],
  };
}

const ctx = {
  address: "0x3333333333333333333333333333333333333333",
  log() {},
};

async function approveFirst(pool: string, publicClient: unknown) {
  const first = await vulnDiscoveryModule(
    obsFor(pool) as never,
    { ...ctx, publicClient } as never,
    {},
    new Set(),
  );
  assert.equal(first?.action.type, "rawTx");
}

test("vuln verify performs the quote and dry-run in parallel", async () => {
  const pool = "0x1000000000000000000000000000000000000001";
  let quoteStarted = false;
  let simulationStarted = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const publicClient = {
    readContract() {
      quoteStarted = true;
      return gate.then(() => 1_000n);
    },
    simulateContract() {
      simulationStarted = true;
      return gate.then(() => ({ result: 1_000n }));
    },
  };
  await approveFirst(pool, publicClient);
  const pending = vulnDiscoveryModule(
    obsFor(pool) as never,
    { ...ctx, publicClient } as never,
    {},
    new Set(),
  );
  for (let i = 0; i < 20 && !simulationStarted; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(quoteStarted, true);
  assert.equal(simulationStarted, true, "sequential verification would not start the dry-run yet");
  release();
  const out = await pending;
  assert.equal(out?.action.type, "rawTx");
  assert.match(out?.reason ?? "", /verified/);
});

test("a hung vuln verify is abandoned inside the bounded read window", async () => {
  const pool = "0x1000000000000000000000000000000000000002";
  const publicClient = {
    readContract: () => new Promise(() => {}),
    simulateContract: () => new Promise(() => {}),
  };
  await approveFirst(pool, publicClient);
  const started = Date.now();
  const out = await vulnDiscoveryModule(
    obsFor(pool) as never,
    { ...ctx, publicClient } as never,
    {},
    new Set(),
  );
  const elapsed = Date.now() - started;
  assert.equal(out, null);
  assert.ok(elapsed < 1_500, `hung verification was not bounded: ${elapsed}ms`);
});

test("a rejected vuln verify remains inconclusive rather than throwing the decide", async () => {
  const pool = "0x1000000000000000000000000000000000000003";
  const publicClient = {
    readContract: () => Promise.reject(new Error("rpc reset")),
    simulateContract: () => Promise.reject(new Error("rpc reset")),
  };
  await approveFirst(pool, publicClient);
  const out = await vulnDiscoveryModule(
    obsFor(pool) as never,
    { ...ctx, publicClient } as never,
    {},
    new Set(),
  );
  assert.equal(out, null);
});


test("vuln verify timeouts do not consume the permanent retry budget", async () => {
  const pool = "0x1000000000000000000000000000000000000004";
  let healthy = false;
  const publicClient = {
    readContract: () => healthy ? Promise.resolve(1_000n) : new Promise(() => {}),
    simulateContract: () => healthy ? Promise.resolve({ result: 1_000n }) : new Promise(() => {}),
  };
  await approveFirst(pool, publicClient);
  for (let i = 0; i < 5; i++) {
    const out = await vulnDiscoveryModule(
      obsFor(pool) as never,
      { ...ctx, publicClient } as never,
      {},
      new Set(),
    );
    assert.equal(out, null);
  }
  healthy = true;
  const out = await vulnDiscoveryModule(
    obsFor(pool) as never,
    { ...ctx, publicClient } as never,
    {},
    new Set(),
  );
  assert.equal(out?.action.type, "rawTx");
  assert.match(out?.reason ?? "", /verified/);
});
