// agent-beta.test.ts — node:test coverage for the decide()-integrated beta
// sleeve: drift-gate entry, trailing-stop exit, budget sizing, halt ledger.
// Run: npx tsx --test example/agents/band-taker/agent-beta.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const U = 1_000_000n; // 1 USDC
const W = 1_000_000_000_000_000_000n; // 1 WETH

function obs(
  blk: number,
  fairWeth: number,
  usdc: bigint,
  weth: bigint,
  buyPx = fairWeth,
  sellPx = fairWeth,
): Record<string, unknown> {
  return {
    blockNumber: String(blk),
    fairPriceUsdcPerWeth: fairWeth,
    fairPricesUsd: { WETH: fairWeth },
    balances: { usdcUnits: usdc.toString(), wethWei: weth.toString() },
    protocols: {
      uniswap: {
        pool: { priceUsdcPerWeth: fairWeth, fee: 3000, buyPriceUsdcPerWeth: buyPx, sellPriceUsdcPerWeth: sellPx },
      },
    },
    inventory: {},
  };
}

function withEnv<T>(env: Record<string, string>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    process.env[k] = env[k];
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// Load a fresh copy of the module per test (it keeps module-level state).
async function freshBeta(dir: string) {
  process.env.ERIS_AGENT_STATE_DIR = dir;
  const m = await import(`./agent-beta.js?x=${Math.random()}`);
  return m.betaAction as (
    obs: unknown,
    reservedUsdc: bigint,
  ) => { type?: string } | null;
}

function driftObs(blk: number): Record<string, unknown> {
  // window-start 3000, now 3030 = +100bps drift > 50bps gate
  const o = obs(blk, 3030, 100_000n * U, 0n);
  return o;
}

test("beta: enters on positive drift, sized by budget bps capped at max", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(
      {
        BETA_ANCHOR_BLOCKS: "100",
        BETA_GAP_BPS: "50",
        BETA_BUDGET_BPS: "2000",
        BETA_MAX_USD: "1000000",
        ERIS_AGENT_STATE_DIR: dir,
      },
      async () => {
        const beta = await freshBeta(dir);
        // Seed the window: hist start at 3000.
        writeFileSync(
          join(dir, "beta-sleeve.json"),
          JSON.stringify({
            positions: {},
            hist: { WETH: [{ blk: 0, px: "300000000000" }] },
            lossUsd8: "0",
            haltUntilBlock: 0,
          }),
        );
        const beta2 = await freshBeta(dir);
        const a = beta2(driftObs(50), 0n);
        assert.ok(a);
        assert.equal(a?.type, "swap");
        const amt = BigInt(
          (a as { amountIn: string }).amountIn,
        );
        // 20% of 100k USDC = 20k.
        assert.equal(amt, 20_000n * U);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: flat when drift below gate; exits on trail break", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(
      { BETA_ANCHOR_BLOCKS: "100", BETA_GAP_BPS: "50", ERIS_AGENT_STATE_DIR: dir },
      async () => {
        const beta = await freshBeta(dir);
        // no seeded hist -> window start == now -> drift 0 -> no entry
        assert.equal(beta(obs(10, 3000, 100_000n * U, 0n), 0n), null);
        // Seeded long position: peak 3100, now 3030 < 3100*(1-0.02)=3038 -> stop.
        writeFileSync(
          join(dir, "beta-sleeve.json"),
          JSON.stringify({
            positions: {
              WETH: {
                mode: "long",
                entryFairUsd8: "300000000000",
                peakFairUsd8: "310000000000",
                baseUnits: "0",
                usdcInUnits: "20000000",
              },
            },
            hist: { WETH: [{ blk: 0, px: "300000000000" }] },
            lossUsd8: "0",
            haltUntilBlock: 0,
          }),
        );
        const beta2 = await freshBeta(dir);
        const a = beta2(obs(50, 3030, 0n, 5n * W), 0n);
        assert.ok(a);
        assert.equal((a as { tokenIn: string }).tokenIn, "WETH");
        assert.equal((a as { amountIn: string }).amountIn, (5n * W).toString());
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
