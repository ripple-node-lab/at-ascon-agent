// agent-launch.test.ts — node:test coverage for the launch lane's pure math:
// streak accumulation, entry sizing, exit triggers, and the disabled-by-default
// gate. Run: npx tsx --test example/agents/band-taker/agent-launch.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  entrySizeUnits,
  exitReason,
  launchAction,
  streakNext,
} from "./agent-launch.js";

const U = 1_000_000n; // 1 USDC (6dp)

// MIN_FLOW_BPS = 25 (default), SIZE_BPS = 2000, MAX_RESERVE_BPS = 1000.

test("streakNext increments only on net buying above the flow floor", () => {
  assert.equal(streakNext(0, 100n * U, 30), 1);
  assert.equal(streakNext(2, 100n * U, 25), 3);
  // positive flow below the floor: streak holds, no reset (tape is noise)
  assert.equal(streakNext(2, 10n * U, 10), 2);
  // any net selling resets
  assert.equal(streakNext(2, -5n * U, -3), 0);
  assert.equal(streakNext(0, 0n, 0), 0);
});

test("entrySizeUnits is capped by both wallet and reserve", () => {
  // wallet cap binds: 20% of $10k = $2000 < 10% of $50k reserve = $5000
  assert.equal(entrySizeUnits(10_000n * U, 50_000n * U), 2_000n * U);
  // reserve cap binds: 10% of $15k = $1500 < 20% of $100k = $20000
  assert.equal(entrySizeUnits(100_000n * U, 15_000n * U), 1_500n * U);
  // empty reserve -> zero size
  assert.equal(entrySizeUnits(100_000n * U, 0n), 0n);
});

test("exitReason fires on sell signal, max hold, and end guard", () => {
  // EXIT_FLOW_BPS = 10, MAX_HOLD_BLOCKS = 60, EXIT_BLOCKS = 12
  assert.equal(
    exitReason({ net: -100n * U, netBps: -15, heldBlocks: 5, remaining: 200 }),
    "sell-signal",
  );
  // small outflow below exit floor is not a signal
  assert.equal(
    exitReason({ net: -1n * U, netBps: -5, heldBlocks: 5, remaining: 200 }),
    null,
  );
  assert.equal(
    exitReason({ net: 0n, netBps: 0, heldBlocks: 60, remaining: 200 }),
    "max-hold",
  );
  assert.equal(
    exitReason({ net: 0n, netBps: 0, heldBlocks: 10, remaining: 12 }),
    "end-guard",
  );
  assert.equal(
    exitReason({ net: 5n * U, netBps: 30, heldBlocks: 10, remaining: 100 }),
    null,
  );
  // sell signal outranks the other two
  assert.equal(
    exitReason({ net: -100n * U, netBps: -50, heldBlocks: 100, remaining: 5 }),
    "sell-signal",
  );
});

test("launchAction is inert when LAUNCH_LANE_ENABLED is unset (default off)", () => {
  // ENABLED is read at module load; the test process does not set the env, so
  // any observation must return null without touching the chain.
  const obs = {
    blockNumber: 100n,
    blocksRemaining: 200,
    balances: { usdcUnits: "100000000000" },
    limits: { defaultPriorityFeePerGasWei: "0" },
    registry: { entries: [] },
  } as never;
  assert.equal(launchAction(obs), null);
});
