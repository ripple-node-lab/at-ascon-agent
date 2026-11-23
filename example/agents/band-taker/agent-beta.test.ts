// agent-beta.test.ts — node:test coverage for the decide()-integrated beta
// sleeve: drift-gate entry, confirmation-based position bookkeeping,
// trailing-stop exit, budget sizing, halt ledger, legacy-state migration.
// Run: npx tsx --test example/agents/band-taker/agent-beta.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

const readState = (dir: string) =>
  JSON.parse(readFileSync(join(dir, "beta-sleeve.json"), "utf8"));

const ENV = {
  BETA_ANCHOR_BLOCKS: "100",
  BETA_GAP_BPS: "50",
  BETA_BUDGET_BPS: "2000",
  BETA_MAX_USD: "1000000",
  BETA_STOP_BPS: "200",
  BETA_LAND_BLOCKS: "60",
  BETA_HALT_USD: "1000",
  BETA_HALT_BLOCKS: "500",
  BETA_MIN_USD: "2000",
  BETA_SEND_CAP_USD: "1000000",
};

function longPos(over: Record<string, string | number> = {}) {
  return {
    mode: "long",
    entryFairUsd8: "300000000000",
    peakFairUsd8: "310000000000",
    baseEstWei: (6n * W).toString(),
    usdcInUnits: "20000000000",
    sentBlock: 0,
    ...over,
  };
}

test("beta: enters on positive drift, sized by budget bps; books pending", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {});
      const beta = await freshBeta(dir);
      const a = beta(obs(50, 3030, 100_000n * U, 0n), 0n);
      assert.ok(a);
      assert.equal(a?.type, "swap");
      assert.equal(BigInt(a!.amountIn!), 20_000n * U);
      // baseEstWei: 20k usdcUnits * 1e20 / (3030*1e8) = ~6.6 WETH (not /100).
      const est = BigInt(readState(dir).positions.WETH.baseEstWei);
      assert.ok(est > 6n * W && est < 7n * W, `est=${est}`);
      // Pending position: a second emit must not double-send while in flight.
      assert.equal(beta(obs(51, 3030, 80_000n * U, 0n), 0n), null);
      // Landing confirmed by the base balance appearing — actual units
      // replace the estimate.
      assert.equal(beta(obs(52, 3030, 80_000n * U, 7n * W), 0n), null);
      assert.equal(readState(dir).positions.WETH.baseEstWei, (7n * W).toString());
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
            usdcInUnits: "20000000000",
            sentBlock: 10,
          },
        },
      });
      const beta = await freshBeta(dir);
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
      // gap exactly at the 50bps gate still enters.
      const a50 = beta(obs(11, 3015, 100_000n * U, 0n), 0n);
      assert.ok(a50);
      // Long position: peak 3100, now 3030 < 3038 stop -> exit 6 of wallet 8.
      seed(dir, { positions: { WETH: longPos() } });
      const beta2 = await freshBeta(dir);
      const a = beta2(obs(50, 3030, 0n, 8n * W), 0n);
      assert.ok(a);
      assert.equal(a?.tokenIn, "WETH");
      assert.equal(BigInt(a!.amountIn!), 6n * W);
      // Still exiting while the balance holds the pre-send units -> no emit.
      assert.equal(beta2(obs(51, 3030, 0n, 8n * W), 0n), null);
      // Exit send lands: wallet 8 -> 2 (>= sellAmt/2 drop) -> confirmed.
      assert.equal(beta2(obs(52, 3030, 0n, 2n * W), 0n), null);
      assert.equal(readState(dir).positions.WETH, undefined);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: missed exit resets to long and retries the stop, not a re-buy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: {
          WETH: longPos({
            mode: "exiting",
            sentBlock: 0,
            exitSellWei: (6n * W).toString(),
            exitUnitsBeforeWei: (8n * W).toString(),
          }),
        },
      });
      const beta = await freshBeta(dir);
      // Wallet still holds 8 (send missed) and LAND_BLOCKS passed -> the
      // position resets to long this decide; the next one re-emits the sell.
      assert.equal(beta(obs(80, 3030, 0n, 8n * W), 0n), null);
      const a = beta(obs(81, 3030, 0n, 8n * W), 0n);
      assert.ok(a);
      assert.equal(a?.tokenIn, "WETH");
      assert.equal(BigInt(a!.amountIn!), 6n * W);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: externally-sold inventory reconciles as an exit, not a phantom long", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    // $1,820 < the $5,000 halt so the ledger keeps the loss visible.
    await withEnv({ ...ENV, BETA_HALT_USD: "5000" }, async () => {
      seed(dir, { positions: { WETH: longPos() } });
      const beta = await freshBeta(dir);
      // Another lane sold the shared WETH -> closes at mark; loss booked:
      // out = 6*3030 = 18180 vs in 20000*100 -> pnl = -1820 usd8.
      assert.equal(beta(obs(50, 3030, 50_000n * U, 0n), 0n), null);
      const st = readState(dir);
      assert.equal(st.positions.WETH, undefined);
      assert.equal(BigInt(st.lossUsd8), 1820n * 100_000_000n);
      // Drift still holds -> re-enters.
      const a = beta(obs(51, 3030, 50_000n * U, 0n), 0n);
      assert.ok(a);
      assert.equal(a?.tokenIn, "USDC");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: realized losses trip the halt; entries blocked until haltUntilBlock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      // Externally-sold at a $1,200 loss -> trips the $1,000 halt at blk 50.
      seed(dir, {
        positions: {
          WETH: longPos({ peakFairUsd8: "240000000000" }),
        },
      });
      const beta = await freshBeta(dir);
      assert.equal(beta(obs(50, 2800, 50_000n * U, 0n), 0n), null);
      const st = readState(dir);
      assert.equal(st.haltUntilBlock, 550);
      // A fresh drift up from blk 480 keeps the gate armed — the module's
      // price history is the obs feed itself, not the on-disk seed.
      assert.equal(beta(obs(480, 2900, 50_000n * U, 0n), 0n), null); // halted
      assert.equal(beta(obs(549, 3030, 50_000n * U, 0n), 0n), null); // halted
      assert.ok(beta(obs(550, 3030, 50_000n * U, 0n), 0n)); // resumed, re-enter
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: cap and reserved accounting bound the entry size", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {});
      const beta = await freshBeta(dir);
      // 20% of 10M = 2M > 1M cap.
      const a = beta(obs(50, 3030, 10_000_000n * U, 0n), 0n);
      assert.equal(BigInt(a!.amountIn!), 1_000_000n * U);
      // reserved subtracts from free: 100k - 91k = 9k -> 20% = 1800 < MIN 2000.
      seed(dir, {});
      const beta2 = await freshBeta(dir);
      assert.equal(beta2(obs(50, 3030, 100_000n * U, 0n), 91_000n * U), null);
      // 10k free -> exactly MIN_USD boundary emits.
      const b = beta2(obs(51, 3030, 100_000n * U, 0n), 90_000n * U);
      assert.ok(b);
      assert.equal(BigInt(b!.amountIn!), 2_000n * U);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: legacy on-disk position without the new fields is dropped, not fatal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: {
          WETH: { mode: "long", baseUnits: (6n * W).toString() },
        },
      });
      const beta = await freshBeta(dir);
      // Must not throw; treated as flat -> drift gate fires -> enters.
      const a = beta(obs(50, 3030, 100_000n * U, 0n), 0n);
      assert.ok(a);
      assert.equal(a?.tokenIn, "USDC");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: disabled flag and non-WETH bases stay quiet", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv({ ...ENV, BETA_LANE_ENABLED: "0" }, async () => {
      seed(dir, {});
      const beta = await freshBeta(dir);
      assert.equal(beta(obs(50, 3030, 100_000n * U, 0n), 0n), null);
    });
    await withEnv({ ...ENV, BETA_BASES: "WBTC" }, async () => {
      seed(dir, {});
      const beta = await freshBeta(dir);
      assert.equal(beta(obs(50, 3030, 100_000n * U, 0n), 0n), null);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: start-mode anchor — a bounce off the window low is not drift", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      // hist: start 3000, dip to 2900 mid-window, now 3010.
      // min-anchor would see +379bps; start-anchor sees +33bps < gate.
      seed(dir, {
        hist: {
          WETH: [
            { blk: 0, px: "300000000000" },
            { blk: 40, px: "290000000000" },
          ],
        },
      });
      const beta = await freshBeta(dir);
      assert.equal(beta(obs(50, 3010, 100_000n * U, 0n), 0n), null);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: boundaries — land age, confirm threshold, loss trip, hist edge", async () => {
  // Each of these pins the off-by-one behavior a mutation could flip.
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      // pending sent at blk0: at blk60 (== LAND_BLOCKS) still in flight.
      seed(dir, {
        positions: {
          WETH: {
            mode: "pending",
            entryFairUsd8: "303000000000",
            peakFairUsd8: "303000000000",
            baseEstWei: (6n * W).toString(),
            usdcInUnits: "20000000000",
            sentBlock: 0,
          },
        },
      });
      let beta = await freshBeta(dir);
      assert.equal(beta(obs(60, 3030, 100_000n * U, 0n), 0n), null);

      // pending confirm boundary: units == est/2 still confirms (>=).
      seed(dir, {
        positions: {
          WETH: {
            mode: "pending",
            entryFairUsd8: "303000000000",
            peakFairUsd8: "303000000000",
            baseEstWei: (6n * W).toString(),
            usdcInUnits: "20000000000",
            sentBlock: 10,
          },
        },
      });
      beta = await freshBeta(dir);
      assert.equal(beta(obs(50, 3030, 80_000n * U, 3n * W), 0n), null);
      assert.equal(readState(dir).positions.WETH.mode, "long");

      // exit confirm boundary: drop == sellAmt/2 confirms.
      seed(dir, {
        positions: {
          WETH: longPos({
            mode: "exiting",
            exitSellWei: (6n * W).toString(),
            exitUnitsBeforeWei: (8n * W).toString(),
          }),
        },
      });
      beta = await freshBeta(dir);
      assert.equal(beta(obs(50, 3030, 0n, 5n * W), 0n), null);
      assert.equal(readState(dir).positions.WETH, undefined);

      // loss boundary: a realized loss exactly at BETA_HALT_USD trips.
      seed(dir, {
        positions: {
          WETH: longPos({ usdcInUnits: "10000000000" }), // $10k in
        },
      });
      beta = await freshBeta(dir);
      // externally-sold at 1500: out 9000 vs in 10000 -> -1000 = HALT_USD.
      assert.equal(beta(obs(50, 1500, 50_000n * U, 0n), 0n), null);
      assert.equal(readState(dir).haltUntilBlock, 550);

      // hist edge: the tick exactly ANCHOR_BLOCKS old is the live anchor.
      seed(dir, {});
      beta = await freshBeta(dir);
      const a = beta(obs(100, 3030, 100_000n * U, 0n), 0n);
      assert.ok(a); // 3000@0 -> 3030@100 = +100bps vs edge anchor.

      // exiting land boundary: at blk70 (== LAND age) still exiting;
      // blk71 resets to long; blk72 re-emits the stop sell.
      seed(dir, {
        positions: {
          WETH: longPos({
            mode: "exiting",
            sentBlock: 10,
            exitSellWei: (6n * W).toString(),
            exitUnitsBeforeWei: (8n * W).toString(),
          }),
        },
      });
      beta = await freshBeta(dir);
      assert.equal(beta(obs(70, 3030, 0n, 8n * W), 0n), null);
      assert.equal(beta(obs(71, 3030, 0n, 8n * W), 0n), null);
      const s72 = beta(obs(72, 3030, 0n, 8n * W), 0n);
      assert.ok(s72);
      assert.equal(s72?.tokenIn, "WETH");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: stop boundary exits exactly at the trail; peak ratchets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, { positions: { WETH: longPos() } });
      const beta = await freshBeta(dir);
      // New high 3100 -> peak ratchets up; drop to exactly 3038 = stop.
      assert.equal(beta(obs(50, 3100, 0n, 8n * W), 0n), null);
      assert.equal(readState(dir).positions.WETH.peakFairUsd8, "310000000000");
      const a = beta(obs(51, 3038, 0n, 8n * W), 0n);
      assert.ok(a);
      assert.equal(a?.tokenIn, "WETH");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- momentumAction: the fast gap sleeve from the same factory ----

async function freshMomentum(dir: string) {
  process.env.ERIS_AGENT_STATE_DIR = dir;
  const m = await import(`./agent-beta.js?x=${Math.random()}`);
  return m.momentumAction as (
    obs: unknown,
    reservedUsdc: bigint,
  ) => { type?: string; amountIn?: string; tokenIn?: string } | null;
}

function seedMomentum(
  dir: string,
  extra: Record<string, unknown>,
  histPx8 = "300000000000",
): void {
  writeFileSync(
    join(dir, "momentum-sleeve.json"),
    JSON.stringify({
      positions: {},
      hist: { WETH: [{ blk: 0, px: histPx8 }] },
      lossUsd8: "0",
      haltUntilBlock: 0,
      ...extra,
    }),
  );
}

const readMomentum = (dir: string) =>
  JSON.parse(readFileSync(join(dir, "momentum-sleeve.json"), "utf8"));

const MENV = {
  MOMENTUM_ANCHOR_BLOCKS: "150",
  MOMENTUM_GAP_BPS: "150",
  MOMENTUM_BUDGET_BPS: "2000",
  MOMENTUM_MAX_USD: "50000",
  MOMENTUM_STOP_BPS: "75",
  MOMENTUM_LAND_BLOCKS: "15",
  MOMENTUM_HALT_USD: "2500",
  MOMENTUM_HALT_BLOCKS: "600",
  MOMENTUM_MIN_USD: "2000",
};

test("momentum: enters on +150bps gap within 150-block anchor, capped at MAX_USD", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mom-"));
  try {
    await withEnv(MENV, async () => {
      seedMomentum(dir, {});
      const mom = await freshMomentum(dir);
      // +2% drift over the window -> above the 150bps gate.
      const a = mom(obs(10, 3060, 1_000_000n * U, 0n), 0n);
      assert.ok(a);
      assert.equal(a?.tokenIn, "USDC");
      // budgeted 20% of $1M = $200k, capped at $50k.
      assert.equal(a?.amountIn, "50000000000");
      const pos = readMomentum(dir).positions.WETH;
      assert.equal(pos.mode, "pending");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("momentum: +1% drift stays below the 150bps gate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mom-"));
  try {
    await withEnv(MENV, async () => {
      seedMomentum(dir, {});
      const mom = await freshMomentum(dir);
      assert.equal(mom(obs(10, 3030, 1_000_000n * U, 0n), 0n), null);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("momentum: 75bps trail exits tighter than the beta sleeve", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mom-"));
  try {
    await withEnv(MENV, async () => {
      seedMomentum(dir, { positions: { WETH: longPos() } });
      const mom = await freshMomentum(dir);
      // Peak 3100 -> stop at 3100*(1-0.0075)=3076.75; 3076 below, 3077 above.
      assert.equal(mom(obs(50, 3077, 0n, 8n * W), 0n), null);
      const a = mom(obs(51, 3076, 0n, 8n * W), 0n);
      assert.ok(a);
      assert.equal(a?.tokenIn, "WETH");
      assert.equal(readMomentum(dir).positions.WETH.mode, "exiting");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("momentum and beta lanes keep independent state files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mom-"));
  try {
    await withEnv({ ...ENV, ...MENV }, async () => {
      seedMomentum(dir, {});
      seed(dir, {});
      process.env.ERIS_AGENT_STATE_DIR = dir;
      const m = await import(`./agent-beta.js?x=${Math.random()}`);
      const mom = m.momentumAction as (o: unknown, r: bigint) => unknown;
      const beta = m.betaAction as (o: unknown, r: bigint) => unknown;
      assert.ok(mom(obs(10, 3060, 1_000_000n * U, 0n), 0n));
      // Momentum booked its own pending position; beta's state untouched.
      assert.equal(readMomentum(dir).positions.WETH.mode, "pending");
      assert.equal(readState(dir).positions.WETH, undefined);
      assert.equal(beta(obs(11, 3060, 0n, 0n), 0n), null); // usdc drained
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function pendingPos(over: Record<string, string | number> = {}) {
  return {
    mode: "pending",
    entryUnitsBeforeWei: "0",
    entryFairUsd8: "300000000000",
    peakFairUsd8: "300000000000",
    baseEstWei: (6n * W).toString(),
    usdcInUnits: "20000000000",
    sentBlock: 0,
    ...over,
  };
}

test("beta: pending confirm books only the gained delta, capped at est", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      // Wallet already holds 8 WETH for other lanes; est = 6.
      seed(dir, {
        positions: { WETH: pendingPos({ entryUnitsBeforeWei: (8n * W).toString() }) },
      });
      const beta = await freshBeta(dir);
      // units 10 -> gained 2 < est/2=3: still pending, no confirm.
      assert.equal(beta(obs(10, 3030, 0n, 10n * W), 0n), null);
      assert.equal(readState(dir).positions.WETH.mode, "pending");
      // units 14 -> gained 6 >= est/2: confirms with own = min(6,6) = 6,
      // NOT the whole 14.
      assert.equal(beta(obs(11, 3030, 0n, 14n * W), 0n), null);
      const pos = readState(dir).positions.WETH;
      assert.equal(pos.mode, "long");
      assert.equal(pos.baseEstWei, (6n * W).toString());
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: pending delta caps at est when another lane bought too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: { WETH: pendingPos({ entryUnitsBeforeWei: (8n * W).toString() }) },
      });
      const beta = await freshBeta(dir);
      // units 17 -> gained 9 > est 6: book capped at est, not 9.
      assert.equal(beta(obs(10, 3030, 0n, 17n * W), 0n), null);
      const pos = readState(dir).positions.WETH;
      assert.equal(pos.mode, "long");
      assert.equal(pos.baseEstWei, (6n * W).toString());
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: other lane's sell re-baselines; sleeve stays long, no loss booked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      // Sleeve: est 6, before 8 -> baseline 14 total.
      seed(dir, {
        positions: {
          WETH: longPos({ entryUnitsBeforeWei: (8n * W).toString(), peakFairUsd8: "290000000000" }),
        },
      });
      const beta = await freshBeta(dir);
      // Other lane sells 3 of its 8: units 14->11, still >= est 6.
      assert.equal(beta(obs(50, 2900, 0n, 11n * W), 0n), null);
      const st = readState(dir);
      const pos = st.positions.WETH;
      assert.equal(pos.mode, "long");
      assert.equal(pos.baseEstWei, (6n * W).toString());
      assert.equal(pos.entryUnitsBeforeWei, (5n * W).toString()); // 11-6
      assert.equal(st.lossUsd8, "0"); // nothing reconciled
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: partial external sale books only the missing fraction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: {
          WETH: longPos({ entryUnitsBeforeWei: (8n * W).toString(), peakFairUsd8: "290000000000" }),
        },
      });
      const beta = await freshBeta(dir);
      // units 4 < est 6: missing 2 of the sleeve sold externally.
      // out = 2*2900*1e8/1e18... in usd8: (2e18*2900e8)/1e18 = 5800e8;
      // in = 20000 * 2/6 = 6666.67 -> inUnits truncated to 6666 * 100 = 666600e8? wait inUsd8 = inUnits*100.
      assert.equal(beta(obs(50, 2900, 0n, 4n * W), 0n), null);
      const st = readState(dir);
      const pos = st.positions.WETH;
      assert.equal(pos.baseEstWei, (4n * W).toString());
      assert.equal(pos.entryUnitsBeforeWei, "0");
      // inUnits = floor(20000e6 * 2/6) = 6666666666 units; pnl = 5800e8 - 666666.66e8 <0 -> loss booked.
      const loss = BigInt(st.lossUsd8);
      assert.ok(loss > 0n);
      // Exact: 5800e8 - 6666666600 = -6608066600 -> loss 6608066600? units: inUnits*100.
      // inUnits = (20000000000 * 2) / 6 = 6666666666; *100 = 666666666600; out8 = 580000000000 -> pnl -86666666600.
      assert.equal(loss, 86666666600n);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: empty wallet still deletes the position", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: {
          WETH: longPos({ entryUnitsBeforeWei: (8n * W).toString(), peakFairUsd8: "290000000000" }),
        },
      });
      const beta = await freshBeta(dir);
      assert.equal(beta(obs(50, 2900, 0n, 0n), 0n), null);
      assert.equal(readState(dir).positions.WETH, undefined);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: legacy pending (no entryUnitsBeforeWei) confirms on absolute units", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      const { entryUnitsBeforeWei: _d, ...legacy } = pendingPos();
      seed(dir, { positions: { WETH: legacy } });
      const beta = await freshBeta(dir);
      assert.equal(beta(obs(10, 3030, 0n, 8n * W), 0n), null);
      const pos = readState(dir).positions.WETH;
      assert.equal(pos.mode, "long");
      assert.equal(pos.baseEstWei, (8n * W).toString()); // absolute when before==0
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: pending confirm fires exactly at gained == est/2", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: { WETH: pendingPos({ entryUnitsBeforeWei: (8n * W).toString() }) },
      });
      const beta = await freshBeta(dir);
      // gained 3 == est/2 -> boundary confirms (units 8+3=11).
      assert.equal(beta(obs(10, 3030, 0n, 11n * W), 0n), null);
      const pos = readState(dir).positions.WETH;
      assert.equal(pos.mode, "long");
      assert.equal(pos.baseEstWei, (3n * W).toString());
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: blocksRemaining <= LAND_BLOCKS drains a long sleeve", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: {
          WETH: {
            mode: "long", baseEstWei: (6n * W).toString(),
            usdcInUnits: "18000000000", peakFairUsd8: "300000000000",
            entryUnitsBeforeWei: "0", sentBlock: 5,
          },
        },
      });
      const beta = await freshBeta(dir);
      // px still well above the stop — only the boundary forces the exit.
      const a = beta(
        { ...obs(10, 3020, 0n, 6n * W), blocksRemaining: 10 },
        0n,
      );
      assert.ok(a, "expected drain sell");
      assert.equal(a.tokenIn, "WETH");
      assert.equal(readState(dir).positions.WETH.mode, "exiting");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: blocksRemaining <= LAND_BLOCKS suppresses new entries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      const beta = await freshBeta(dir);
      // Prime the anchor window, then gap up past GAP_BPS — but the
      // boundary is inside the landing window, so no buy may emit.
      assert.equal(beta(obs(1, 3000, 50_000n * U, 0n), 0n), null);
      assert.equal(
        beta(
          { ...obs(10, 3060, 50_000n * U, 0n), blocksRemaining: 10 },
          0n,
        ),
        null,
      );
      assert.equal(readState(dir).positions.WETH, undefined);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: SEND_CAP chunks the entry send; target recorded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv({ ...ENV, BETA_SEND_CAP_USD: "5000" }, async () => {
      seed(dir, {});
      const beta = await freshBeta(dir);
      // Budget wants 20k USDC (2000bps of 100k); the send caps at 5k.
      const a = beta(obs(50, 3030, 100_000n * U, 0n), 0n);
      assert.ok(a);
      assert.equal(BigInt(a!.amountIn!), 5_000n * U);
      const pos = readState(dir).positions.WETH;
      assert.equal(pos.targetUnits, "20000000000");
      assert.ok(pos.pendingEstWei);
      assert.equal(pos.usdcInUnits, "5000000000");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: confirmed sleeve tops up toward target while the gate holds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv({ ...ENV, BETA_SEND_CAP_USD: "5000" }, async () => {
      seed(dir, {});
      const beta = await freshBeta(dir);
      // First chunk out (5k of a 20k target).
      assert.ok(beta(obs(50, 3030, 100_000n * U, 0n), 0n));
      // Confirm: ~1.65 WETH expected; 2 WETH appears.
      assert.equal(beta(obs(51, 3030, 95_000n * U, 2n * W), 0n), null);
      assert.equal(readState(dir).positions.WETH.mode, "long");
      // Gate still holds → next chunk of 5k emits.
      const a2 = beta(obs(52, 3030, 95_000n * U, 2n * W), 0n);
      assert.ok(a2);
      assert.equal(BigInt(a2!.amountIn!), 5_000n * U);
      const p2 = readState(dir).positions.WETH;
      assert.equal(p2.mode, "pending");
      assert.equal(p2.usdcInUnits, "10000000000");
      // Confirm chunk 2, then 3, then 4: after 20k is in, no more sends.
      assert.equal(beta(obs(53, 3030, 90_000n * U, 4n * W), 0n), null);
      const a3 = beta(obs(54, 3030, 90_000n * U, 4n * W), 0n);
      assert.ok(a3);
      assert.equal(BigInt(a3!.amountIn!), 5_000n * U);
      assert.equal(beta(obs(55, 3030, 85_000n * U, 6n * W), 0n), null);
      const a4 = beta(obs(56, 3030, 85_000n * U, 6n * W), 0n);
      assert.ok(a4);
      assert.equal(BigInt(a4!.amountIn!), 5_000n * U);
      assert.equal(beta(obs(57, 3030, 80_000n * U, 8n * W), 0n), null);
      // 20k in flight/landed: gate still holds but the sleeve is at target.
      assert.equal(beta(obs(58, 3030, 80_000n * U, 8n * W), 0n), null);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: missed top-up refunds the spend and keeps the landed book", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: {
          WETH: {
            mode: "pending",
            entryFairUsd8: "300000000000",
            peakFairUsd8: "303000000000",
            entryUnitsBeforeWei: (2n * W).toString(),
            baseEstWei: (3n * W).toString(),
            usdcInUnits: "8000000000",
            sentBlock: 0,
            targetUnits: "20000000000",
            pendingEstWei: (1n * W).toString(),
            pendingInUnits: "3000000000",
          },
        },
      });
      const beta = await freshBeta(dir);
      // Past LAND_BLOCKS with no new WETH: the top-up send missed.
      // px back at the anchor: no stop, and the gate is shut so the
      // refunded sleeve stays put instead of re-sending the chunk.
      assert.equal(beta(obs(200, 3000, 50_000n * U, 2n * W), 0n), null);
      const pos = readState(dir).positions.WETH;
      assert.equal(pos.mode, "long");
      assert.equal(pos.baseEstWei, (2n * W).toString());
      assert.equal(pos.usdcInUnits, "5000000000");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: a missed drain sell retries inside the 2x landing window", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: {
          WETH: {
            mode: "long", baseEstWei: (6n * W).toString(),
            usdcInUnits: "18000000000", peakFairUsd8: "300000000000",
            entryUnitsBeforeWei: "0", sentBlock: 5,
          },
        },
      });
      const beta = await freshBeta(dir);
      // 100 > LAND_BLOCKS but inside the 2x drain window: the sell fires
      // early enough for the miss timeout + one retry before the boundary.
      const a = beta(
        { ...obs(10, 3020, 0n, 6n * W), blocksRemaining: 100 },
        0n,
      );
      assert.ok(a, "expected drain sell inside 2x window");
      assert.equal(readState(dir).positions.WETH.mode, "exiting");
      // Wallet unchanged (the send missed) — past LAND_BLOCKS the position
      // resets to long, and the next decide re-emits the drain sell.
      assert.equal(
        beta({ ...obs(71, 3020, 0n, 6n * W), blocksRemaining: 39 }, 0n),
        null,
      );
      const b = beta(
        { ...obs(72, 3020, 0n, 6n * W), blocksRemaining: 38 },
        0n,
      );
      assert.ok(b, "expected drain retry after the miss timeout");
      assert.equal(b.tokenIn, "WETH");
      assert.equal(readState(dir).positions.WETH.mode, "exiting");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: external sale + top-up same decide keeps the shrunken book", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: {
          WETH: longPos({
            peakFairUsd8: "300000000000", // px 3000 stays above the stop
            usdcInUnits: "18000000000",
            targetUnits: "20000000000",
          }),
        },
      });
      const beta = await freshBeta(dir);
      // Prime the anchor at 3000 with the full book still in the wallet.
      assert.equal(beta(obs(10, 3000, 50_000n * U, 6n * W), 0n), null);
      // Another lane sells 4 of the sleeve's 6 WETH while px gaps +60bps:
      // the reconcile and the next chunk fire in the same decide.
      const a = beta(obs(11, 3060, 50_000n * U, 2n * W), 0n);
      assert.ok(a, "expected a top-up send");
      const pos = readState(dir).positions.WETH;
      assert.equal(pos.mode, "pending");
      // The book must be the shrunken 2 WETH plus the new send's estimate —
      // re-using the pre-shrink 6 WETH re-books units that no longer exist.
      const pendEst =
        (BigInt(a.amountIn!) * 10n ** 20n) / (3060n * 10n ** 8n);
      assert.equal(pos.baseEstWei, (2n * W + pendEst).toString());
      assert.equal(pos.usdcInUnits, "20000000000"); // 18k - 12k sold + 14k sent
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: a pending top-up cannot freeze the sleeve's exit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: {
          WETH: {
            mode: "pending",
            entryFairUsd8: "300000000000",
            peakFairUsd8: "303000000000",
            entryUnitsBeforeWei: (2n * W).toString(),
            baseEstWei: (3n * W).toString(),
            usdcInUnits: "8000000000",
            sentBlock: 190,
            targetUnits: "20000000000",
            pendingEstWei: (1n * W).toString(),
            pendingInUnits: "3000000000",
          },
        },
      });
      const beta = await freshBeta(dir);
      // Still inside LAND_BLOCKS (200 - 190 = 10 < 60) but the drain window
      // is open: the confirmed 2 WETH must sell now, not after the timeout.
      const a = beta(
        { ...obs(200, 3020, 50_000n * U, 2n * W), blocksRemaining: 100 },
        0n,
      );
      assert.ok(a, "expected the drain sell despite the pending top-up");
      assert.equal(a.tokenIn, "WETH");
      assert.equal(BigInt(a.amountIn!), 2n * W);
      const pos = readState(dir).positions.WETH;
      assert.equal(pos.mode, "exiting");
      // The in-flight spend is refunded from the book: 8k - 3k = 5k.
      assert.equal(pos.usdcInUnits, "5000000000");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: the halt blocks top-ups too, not just fresh entries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        haltUntilBlock: 1000,
        positions: {
          WETH: longPos({
            peakFairUsd8: "300000000000", // px 3000 stays above the stop
            usdcInUnits: "6000000000",
            targetUnits: "20000000000",
          }),
        },
      });
      const beta = await freshBeta(dir);
      // Anchor primed at 3000; the +60bps gap would normally top up.
      assert.equal(beta(obs(50, 3000, 50_000n * U, 6n * W), 0n), null);
      assert.equal(beta(obs(51, 3060, 50_000n * U, 6n * W), 0n), null);
      const pos = readState(dir).positions.WETH;
      assert.equal(pos.mode, "long");
      assert.equal(pos.usdcInUnits, "6000000000");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: a pending first entry inside the drain window still gets sold", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: {
          WETH: {
            mode: "pending",
            entryFairUsd8: "300000000000",
            peakFairUsd8: "303000000000",
            entryUnitsBeforeWei: "0",
            baseEstWei: (1n * W).toString(),
            usdcInUnits: "3000000000",
            sentBlock: 190,
            pendingEstWei: (1n * W).toString(),
            pendingInUnits: "3000000000",
          },
        },
      });
      const beta = await freshBeta(dir);
      // Drain window open but the send hasn't landed: the record must NOT
      // be dropped — dropping it would orphan WETH bought at the boundary.
      assert.equal(
        beta(
          { ...obs(200, 3020, 50_000n * U, 0n), blocksRemaining: 100 },
          0n,
        ),
        null,
      );
      assert.equal(readState(dir).positions.WETH.mode, "pending");
      // Send lands: confirm, then the drain sells it like any long sleeve.
      assert.equal(
        beta(
          { ...obs(201, 3020, 50_000n * U, 1n * W), blocksRemaining: 99 },
          0n,
        ),
        null,
      );
      assert.equal(readState(dir).positions.WETH.mode, "long");
      const a = beta(
        { ...obs(202, 3020, 50_000n * U, 1n * W), blocksRemaining: 98 },
        0n,
      );
      assert.ok(a, "expected the drain sell after the landing confirm");
      assert.equal(a.tokenIn, "WETH");
      assert.equal(BigInt(a.amountIn!), 1n * W);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: a landed top-up masking the sell caps the missed-exit retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: {
          WETH: {
            mode: "pending",
            entryFairUsd8: "300000000000",
            peakFairUsd8: "303000000000",
            entryUnitsBeforeWei: (2n * W).toString(),
            baseEstWei: (3n * W).toString(),
            usdcInUnits: "8000000000",
            sentBlock: 190,
            targetUnits: "20000000000",
            pendingEstWei: (1n * W).toString(),
            pendingInUnits: "3000000000",
          },
        },
      });
      const beta = await freshBeta(dir);
      // Drain fires while the top-up is in flight: refund + sell the book.
      const a = beta(
        { ...obs(200, 3020, 50_000n * U, 2n * W), blocksRemaining: 100 },
        0n,
      );
      assert.ok(a);
      // Both sends land: the top-up (+1 WETH) hides the sell's drop, so
      // the exit never confirms. At the timeout the retry must sell only
      // what this sleeve still owns (~1 WETH), not the stale 2 WETH —
      // anything more would spend another lane's share of the wallet.
      const b = beta(
        { ...obs(261, 3020, 50_000n * U, 4n * W), blocksRemaining: 39 },
        0n,
      );
      assert.equal(b, null); // flip back to long happens without an action
      const pos = readState(dir).positions.WETH;
      assert.equal(pos.mode, "long");
      // units 4W vs exit-units 2W -> drop is negative -> book stays 2W.
      assert.equal(pos.baseEstWei, (2n * W).toString());
      const c = beta(
        { ...obs(262, 3020, 50_000n * U, 4n * W), blocksRemaining: 38 },
        0n,
      );
      assert.ok(c, "expected the retry sell");
      assert.equal(c.tokenIn, "WETH");
      assert.equal(BigInt(c.amountIn!), 2n * W);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: a halt tripped by this decide's loss also blocks the top-up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: {
          WETH: longPos({
            usdcInUnits: "24000000000",
            targetUnits: "30000000000",
          }),
        },
      });
      const beta = await freshBeta(dir);
      // px 3060 keeps the gate open and above the stop — but another lane
      // sold 4 of the 6 WETH and booking that loss trips the halt now.
      assert.equal(beta(obs(11, 3060, 50_000n * U, 2n * W), 0n), null);
      const st = readState(dir);
      assert.ok(st.haltUntilBlock > 0, "loss should trip the halt");
      assert.equal(st.positions.WETH.mode, "long");
      assert.equal(st.positions.WETH.usdcInUnits, "8000000000");
      assert.equal(st.positions.WETH.baseEstWei, (2n * W).toString());
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("beta: a partially-landed exit scales the retry to the remaining book", async () => {
  const dir = mkdtempSync(join(tmpdir(), "beta-"));
  try {
    await withEnv(ENV, async () => {
      seed(dir, {
        positions: {
          WETH: {
            mode: "exiting",
            entryFairUsd8: "300000000000",
            peakFairUsd8: "303000000000",
            exitUnitsBeforeWei: (4n * W).toString(),
            exitSellWei: (4n * W).toString(),
            baseEstWei: (4n * W).toString(),
            usdcInUnits: "12000000000",
            sentBlock: 200,
          },
        },
      });
      const beta = await freshBeta(dir);
      // Only 1 of the 4 WETH left the wallet (partial fill): the drop is
      // under the half-sell confirm bar, so the exit times out — and the
      // retry may sell just the remaining 3 WETH, not the stale 4. The
      // mark is 100 under entry, so the sold fraction's loss must hit the
      // book (1 WETH * $100 = $100 in 8dp units).
      assert.equal(beta(obs(261, 2900, 50_000n * U, 3n * W), 0n), null);
      const st = readState(dir);
      const pos = st.positions.WETH;
      assert.equal(pos.mode, "long");
      assert.equal(pos.baseEstWei, (3n * W).toString());
      assert.equal(pos.usdcInUnits, "9000000000"); // 12k - 3k sold basis
      assert.equal(st.lossUsd8, (100n * 10n ** 8n).toString());
      const a = beta(
        { ...obs(262, 2900, 50_000n * U, 3n * W), blocksRemaining: 50 },
        0n,
      );
      assert.ok(a, "expected the retry sell");
      assert.equal(a.tokenIn, "WETH");
      assert.equal(BigInt(a.amountIn!), 3n * W);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
