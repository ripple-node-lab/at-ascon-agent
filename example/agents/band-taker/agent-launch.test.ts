// agent-launch.test.ts — node:test coverage for the launch lane: the pure
// streak/size/exit math on its boundaries, the disabled-by-default gate, and
// the full watch state machine driven through injected deps (no chain):
// registration, tape-confirm entry, exit paths, end-guard re-checks at emit
// time, entry/exit re-quoting, quote-failure bounds, pool filtering, and the
// reserved-USDC subtraction. Run:
//   npx tsx --test example/agents/band-taker/agent-launch.test.ts
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { AgentObservation } from "@eris/sdk";
import { TOKENS } from "@eris/sdk/constants.js";
import {
  entrySizeUnits,
  exitReason,
  launchActionDeps,
  resetLaunchLaneForTest,
  streakNext,
  type LaunchDeps,
} from "./agent-launch.js";
import type { LaunchPool } from "../lib/launchSwap.js";

const U = 1_000_000n; // 1 USDC (6dp)
const T = 1_000_000_000_000_000_000n; // 1 token (18dp)

const POOL_ADDR = "0x00000000000000000000000000000000000000aa";
const TOKEN_ADDR = "0x00000000000000000000000000000000000000bb";
const SELF_ADDR = "0x00000000000000000000000000000000000000cc";
const CREATOR = "0x00000000000000000000000000000000000000dd";
const CODEHASH = "0x1234";

const POOL: LaunchPool = {
  pool: POOL_ADDR,
  token: TOKEN_ADDR,
  tokenIsToken0: true,
  creator: CREATOR,
  mine: false,
  registeredAtBlock: 10,
  tokenCodehash: CODEHASH,
} as LaunchPool;

function obs(block: number, remaining: number, usdcUnits: bigint): AgentObservation {
  return {
    blockNumber: BigInt(block),
    blocksRemaining: remaining,
    balances: { usdcUnits: usdcUnits.toString() },
    limits: { defaultPriorityFeePerGasWei: "0" },
  } as unknown as AgentObservation;
}

type FakeDeps = LaunchDeps & {
  calls: { codehash: number; fee: number; flow: number; state: number; balance: number; quote: number };
  flowIn: bigint;
  flowOut: bigint;
  held: bigint | undefined;
  quoteOut: bigint;
  pools: LaunchPool[];
  quoteError: boolean;
};

function makeDeps(over: Partial<FakeDeps> = {}): FakeDeps {
  const d: FakeDeps = {
    calls: { codehash: 0, fee: 0, flow: 0, state: 0, balance: 0, quote: 0 },
    flowIn: 0n,
    flowOut: 0n,
    held: undefined,
    quoteOut: 2_000n * U,
    pools: [POOL],
    quoteError: false,
    launchPools: () => d.pools,
    launchTokenCodehash: async () => {
      d.calls.codehash += 1;
      return CODEHASH;
    },
    poolFee: async () => {
      d.calls.fee += 1;
      return 3000;
    },
    poolFlow: async () => {
      d.calls.flow += 1;
      return { usdcInUnits: d.flowIn, usdcOutUnits: d.flowOut, swaps: 1 };
    },
    launchPoolState: async () => {
      d.calls.state += 1;
      return { priceUsdcPerToken: 1, liquidity: 1n, usdcReserveUnits: 10_000n * U };
    },
    tokenBalance: async () => {
      d.calls.balance += 1;
      return d.held;
    },
    quoteLaunch: async () => {
      d.calls.quote += 1;
      if (d.quoteError) throw new Error("quote failed");
      return d.quoteOut;
    },
    ...over,
  };
  return d;
}

const flush = () => new Promise<void>((r) => setImmediate(r));

async function step(o: AgentObservation, deps: FakeDeps, reserved = 0n) {
  const a = launchActionDeps(o, deps, reserved);
  await flush();
  return a;
}

beforeEach(() => {
  process.env.LAUNCH_LANE_ENABLED = "1";
  process.env.ERIS_AGENT_ADDRESS = SELF_ADDR;
  resetLaunchLaneForTest();
});

// ---- pure math: boundaries -------------------------------------------------

test("streakNext: bps boundary at MIN_FLOW_BPS (25) counts, 24 does not", () => {
  assert.equal(streakNext(0, 1n, 25), 1);
  assert.equal(streakNext(0, 1n, 24), 0);
  assert.equal(streakNext(5, 1n, 24), 5); // below floor holds, does not reset
  assert.equal(streakNext(5, -1n, 0), 0); // any negative net resets
});

test("entrySizeUnits: equal caps tie, dust below, monotonic in both inputs", () => {
  // 20% of 5000 = 1000 = 10% of 10000: either side could bind
  assert.equal(entrySizeUnits(5_000n * U, 10_000n * U), 1_000n * U);
  assert.equal(entrySizeUnits(0n, 10_000n * U), 0n);
  // Monotonic where each side is the binding one: 100k reserve -> wallet binds
  assert.ok(entrySizeUnits(6_000n * U, 100_000n * U) > entrySizeUnits(5_000n * U, 100_000n * U));
  // Reserve binds when 10% of it is under the 20% wallet cap (1000 USDC):
  // 10% of 9000 = 900 < 1000, 10% of 8000 = 800 < 900 — strictly increasing.
  assert.ok(entrySizeUnits(5_000n * U, 9_000n * U) > entrySizeUnits(5_000n * U, 8_000n * U));
});

test("exitReason: exact EXIT_FLOW_BPS boundary and precedence", () => {
  // -10bps exactly triggers sell-signal; -9 does not
  assert.equal(exitReason({ net: -1n, netBps: -10, heldBlocks: 1, remaining: 100 }), "sell-signal");
  assert.equal(exitReason({ net: -1n, netBps: -9, heldBlocks: 1, remaining: 100 }), null);
  // heldBlocks 59 no, 60 yes (MAX_HOLD_BLOCKS)
  assert.equal(exitReason({ net: 0n, netBps: 0, heldBlocks: 59, remaining: 100 }), null);
  assert.equal(exitReason({ net: 0n, netBps: 0, heldBlocks: 60, remaining: 100 }), "max-hold");
  // remaining 13 no, 12 yes (EXIT_BLOCKS)
  assert.equal(exitReason({ net: 0n, netBps: 0, heldBlocks: 1, remaining: 13 }), null);
  assert.equal(exitReason({ net: 0n, netBps: 0, heldBlocks: 1, remaining: 12 }), "end-guard");
});

// ---- state machine ---------------------------------------------------------

test("lane inert while codehash probe unanswered, and probe is rate-limited", async () => {
  const deps = makeDeps();
  deps.launchTokenCodehash = async () => {
    deps.calls.codehash += 1;
    return null; // artifact missing or RPC down: stay inert
  };
  for (let b = 11; b <= 15; b++) {
    assert.equal(await step(obs(b, 300, 100_000n * U), deps), null);
  }
  assert.equal(deps.calls.flow, 0); // never got far enough to read tape
  assert.equal(deps.calls.codehash, 1); // kicked once, then gated by retry cadence
});

test("tape-confirm entry: 3 consecutive net-buy blocks emit one rawBundle", async () => {
  const deps = makeDeps();
  deps.flowIn = 500n * U; // net +500 USDC vs 10k reserve = +500bps >> 25
  let action: unknown = null;
  for (let b = 11; b <= 18 && action === null; b++) {
    action = await step(obs(b, 300, 50_000n * U), deps);
  }
  assert.ok(action !== null, "entry bundle expected");
  const a = action as { type: string; txs: unknown[]; reason: string };
  assert.equal(a.type, "rawBundle");
  assert.equal(a.txs.length, 2); // approve + swap
  assert.match(a.reason, /launch entry/);
  assert.equal(deps.calls.quote, 1); // exactly one entry quote was needed
});

test("dud pool (zero tape) never enters", async () => {
  const deps = makeDeps(); // flowIn = 0
  for (let b = 11; b <= 20; b++) {
    assert.equal(await step(obs(b, 300, 50_000n * U), deps), null);
  }
  assert.equal(deps.calls.quote, 0);
});

test("self-created pools (mine) are never watched", async () => {
  const deps = makeDeps();
  deps.pools = [{ ...POOL, mine: true }];
  deps.flowIn = 500n * U;
  for (let b = 11; b <= 18; b++) {
    assert.equal(await step(obs(b, 300, 50_000n * U), deps), null);
  }
  assert.equal(deps.calls.flow, 0);
  assert.equal(deps.calls.fee, 0);
});

test("end guard blocks entry when EXIT_BLOCKS or fewer remain", async () => {
  const deps = makeDeps();
  deps.flowIn = 500n * U;
  for (let b = 11; b <= 18; b++) {
    assert.equal(await step(obs(b, 12, 50_000n * U), deps), null);
  }
  assert.equal(deps.calls.quote, 0);
});

test("entry quote kicked before the guard is dropped at emit time", async () => {
  const deps = makeDeps();
  deps.flowIn = 500n * U;
  // The pool registers at b=12 (b=11 returns early on the codehash probe),
  // the streak hits 3 at b=14, the entry quote is kicked and settles at
  // b=15, so the buy is due at b=16. Assert every earlier return is null,
  // flip to remaining=12 for that emit step, and only the emit-time
  // end-guard recheck can stop the buy.
  for (let b = 11; b <= 15; b++) {
    assert.equal(await step(obs(b, 13, 50_000n * U), deps), null);
  }
  assert.equal(deps.calls.quote, 1);
  assert.equal(await step(obs(16, 12, 50_000n * U), deps), null);
  // The watch was armed the whole time: once the guard lifts it re-quotes
  // and buys — proof the b=16 null came from the recheck, not a dead watch.
  assert.equal(await step(obs(17, 13, 50_000n * U), deps), null);
  const action = await step(obs(18, 13, 50_000n * U), deps);
  assert.ok(action !== null);
  assert.match((action as { reason: string }).reason, /launch entry/);
});

test("reserved USDC is subtracted before sizing the entry", async () => {
  const deps = makeDeps();
  deps.flowIn = 500n * U;
  // balance 50k, reserve cap 1000 USDC — but reserve 49,500 USDC of it and
  // only 500 USDC is unreserved: 20% of 500 = 100 USDC < 1 USDC floor? no —
  // 100e6 units > 1e6 floor, so an entry WOULD fire. Reserve nearly all of
  // it instead: 49,999 -> available 1 USDC -> size 0.2 USDC < floor.
  for (let b = 11; b <= 18; b++) {
    const a = await step(obs(b, 300, 50_000n * U), deps, 49_999_900_000n);
    assert.equal(a, null);
  }
  assert.equal(deps.calls.quote, 0);
});

test("entry quote failures give up after 3 tries, pool stops being read", async () => {
  const deps = makeDeps();
  deps.flowIn = 500n * U;
  deps.quoteError = true;
  for (let b = 11; b <= 30; b++) {
    await step(obs(b, 300, 50_000n * U), deps);
  }
  assert.equal(deps.calls.quote, 3);
});

test("full cycle: enter on wave tape, exit on sell signal, confirm via balance", async () => {
  const deps = makeDeps();
  deps.flowIn = 500n * U;
  let entered: unknown = null;
  let b = 11;
  for (; b <= 20 && entered === null; b++) {
    entered = await step(obs(b, 300, 50_000n * U), deps);
  }
  assert.ok(entered !== null);
  // Entry "lands": the token balance shows up.
  deps.held = 500n * T;
  deps.flowIn = 0n; // tape goes quiet
  // No exit while the tape is not selling.
  for (; b <= 24; b++) {
    assert.equal(await step(obs(b, 300, 50_000n * U), deps), null);
  }
  // Sell-back starts: net outflow >= 10bps of reserve (10k => >=10 USDC out)
  deps.flowOut = 200n * U;
  let exited: unknown = null;
  for (; b <= 32 && exited === null; b++) {
    exited = await step(obs(b, 300, 50_000n * U), deps);
  }
  assert.ok(exited !== null);
  const a = exited as { type: string; txs: { to: string }[]; reason: string };
  assert.equal(a.type, "rawBundle");
  assert.equal(a.reason, "launch exit");
});

test("a failed exit is re-quoted and re-emitted after the emit grace", async () => {
  const deps = makeDeps();
  deps.flowIn = 500n * U;
  let entered: unknown = null;
  let b = 11;
  for (; b <= 20 && entered === null; b++) {
    entered = await step(obs(b, 300, 50_000n * U), deps);
  }
  assert.ok(entered !== null);
  deps.held = 500n * T;
  deps.flowIn = 0n;
  deps.flowOut = 200n * U; // persistent sell signal
  let firstExitBlock = -1;
  for (; b <= 40; b++) {
    const a = await step(obs(b, 300, 50_000n * U), deps);
    if (a !== null) {
      firstExitBlock = b;
      break;
    }
  }
  assert.ok(firstExitBlock > 0, "first exit emitted");
  b = firstExitBlock + 1;
  // held stays > 0 (the first exit "never landed"): after EMIT_GRACE_BLOCKS
  // the watch must re-quote and emit again rather than giving up.
  let secondExit: unknown = null;
  const quotesBefore = deps.calls.quote;
  for (; b <= firstExitBlock + 20 && secondExit === null; b++) {
    secondExit = await step(obs(b, 300, 50_000n * U), deps);
  }
  assert.ok(secondExit !== null, "exit retried after grace");
  assert.ok(deps.calls.quote > quotesBefore);
});

test("end guard exits a held position even on a quiet tape", async () => {
  const deps = makeDeps();
  deps.flowIn = 500n * U;
  let entered: unknown = null;
  let b = 11;
  for (; b <= 20 && entered === null; b++) {
    entered = await step(obs(b, 300, 50_000n * U), deps);
  }
  assert.ok(entered !== null);
  deps.held = 500n * T;
  deps.flowIn = 0n;
  deps.flowOut = 0n; // quiet tape — only the end guard may exit
  let exited: unknown = null;
  for (; b <= 40 && exited === null; b++) {
    exited = await step(obs(b, 12, 50_000n * U), deps);
  }
  assert.ok(exited !== null);
});
