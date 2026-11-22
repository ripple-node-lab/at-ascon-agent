// agent-beta.test.ts — node:test coverage for the decide()-integrated beta
// sleeve: drift-gate entry, confirmation-based position bookkeeping,
// trailing-stop exit, budget sizing, halt ledger.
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
): Record<string, unknown> {
  return {
    blockNumber: String(blk),
    fairPriceUsdcPerWeth: fairWeth,
    fairPricesUsd: { WETH: fairWeth },
    balances: { usdcUnits: usdc.toString(), wethWei: weth.toString() },
    protocols: {
      uniswap: {
        pool: { priceUsdcPerWeth: fairWeth, fee: 3000 },
      },
    },
    inventory: {},
  };
}

async function withEnv<T>(
  env: Record<string, string>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    process.env[k] = env[k];
  }
  try {
    return await fn();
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
  ) => { type?: string; amountIn?: string; tokenIn?: string } | null;
}

function seed(
  dir: string,
  extra: Record<string, unknown>,
  histPx8 = "300000000000",
): void {
  writeFileSync(
    join(dir, "beta-sleeve.json"),
    JSON.stringify({
      positions: {},
      hist: { WETH: [{ blk: 0, px: histPx8 }] },
      lossUsd8: "0",
      haltUntilBlock: 0,
      ...extra,
    }),
  );
}

const ENV = {
  BETA_ANCHOR_BLOCKS: "100",
  BETA_GAP_BPS: "50",
  BETA_BUDGET_BPS: "2000",
  BETA_MAX_USD: "1000000",
  BETA_STOP_BPS: "200",
  BETA_LAND_BLOCKS: "60",
};

test("beta: enters on positive drift, sized by budget bps; books pending", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {});
      const beta = await freshBeta(dir);
      // window-start 3000 -> now 3030 = +100bps > 50bps gate.
      const a = beta(obs(50, 3030, 100_000n * U, 0n), 0n);
      assert.ok(a);
      assert.equal(a?.type, "swap");
      // 20% of 100k USDC = 20k.
      assert.equal(BigInt(a!.amountIn!), 20_000n * U);
      // Pending position: a second emit must not double-send while in flight.
      assert.equal(beta(obs(51, 3030, 80_000n * U, 0n), 0n), null);
      // Landing confirmed by the base balance appearing.
      assert.equal(beta(obs(52, 3030, 80_000n * U, 7n * W), 0n), null);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: missed entry ages out to flat and can re-enter", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: {
          WETH: {
            mode: "pending",
            entryFairUsd8: "303000000000",
            peakFairUsd8: "303000000000",
            baseEstWei: (6n * W).toString(),
            usdcInUnits: "20000000",
            sentBlock: 10,
          },
        },
      });
      const beta = await freshBeta(dir);
      // 70 blocks later, no base landed -> dropped back to flat, and drift
      // still holds -> re-enters immediately.
      const a = beta(obs(80, 3030, 100_000n * U, 0n), 0n);
      assert.ok(a);
      assert.equal(a?.tokenIn, "USDC");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: flat when drift below gate; exits on trail break, sells sleeve units", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      const beta = await freshBeta(dir);
      assert.equal(beta(obs(10, 3000, 100_000n * U, 0n), 0n), null);
      // Long position: peak 3100, now 3030 < 3100*(1-0.02)=3038 -> stop.
      // Wallet holds MORE WETH than the sleeve owns (8 vs 6): only the
      // sleeve's units go out.
      seed(dir, {
        positions: {
          WETH: {
            mode: "long",
            entryFairUsd8: "300000000000",
            peakFairUsd8: "310000000000",
            baseEstWei: (6n * W).toString(),
            usdcInUnits: "20000000",
            sentBlock: 0,
          },
        },
      });
      const beta2 = await freshBeta(dir);
      const a = beta2(obs(50, 3030, 0n, 8n * W), 0n);
      assert.ok(a);
      assert.equal(a?.tokenIn, "WETH");
      assert.equal(BigInt(a!.amountIn!), 6n * W);
      // Still exiting while the balance holds -> no re-emit of another leaf.
      assert.equal(beta2(obs(51, 3030, 0n, 8n * W), 0n), null);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: externally-sold inventory reconciles as an exit, not a phantom long", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: {
          WETH: {
            mode: "long",
            entryFairUsd8: "300000000000",
            peakFairUsd8: "310000000000",
            baseEstWei: (6n * W).toString(),
            usdcInUnits: "20000000",
            sentBlock: 0,
          },
        },
      });
      const beta = await freshBeta(dir);
      // Another lane sold the shared WETH -> position closes at the mark;
      // next block the drift gate can re-enter (px still above start+50bps).
      assert.equal(beta(obs(50, 3030, 50_000n * U, 0n), 0n), null);
      const a = beta(obs(51, 3030, 50_000n * U, 0n), 0n);
      assert.ok(a);
      assert.equal(a?.tokenIn, "USDC");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
