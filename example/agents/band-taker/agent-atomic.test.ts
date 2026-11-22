// decide() probe tests for the opt-in atomic band emit
// (ATOMIC_BAND_ENABLED / ATOMIC_EXECUTOR_ADDRESS /
// ATOMIC_BAND_MIN_PROFIT_USDC). Drives the same chain-free probe as
// agent-pending.test.ts: one decide() per STEPS_JSON entry in a spawned
// process, so each test gets a fresh module-level pending ledger.
// Run: node --import tsx --test example/agents/band-taker/agent-atomic.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeFunctionData } from "viem";
import {
  balancerVaultAbi,
  curveTwocryptoAbi,
  executorAbi,
  swapRouterAbi,
} from "./atomic-calls.js";
import { DEFAULT_SEGMENT } from "./segment-config.js";

const DIR = dirname(fileURLToPath(import.meta.url));
const PROBE = join(DIR, "agent-pending.probe.ts");
// Any checksummed EOA works — the probe never sends; the executor is just
// the rawTx target.
const EXEC = "0x000000000000000000000000000000000000bEEF";

interface Leg {
  type: string;
  tokenIn?: string;
  amountIn?: string;
}
interface DecideOut {
  type: string;
  reason?: string;
  actions?: Leg[];
  tx?: { to?: string; data?: string };
  maxPriorityFeePerGasWei?: string;
}

function probe(
  steps: Record<string, unknown>[],
  env: Record<string, string> = {},
): DecideOut[] {
  const out = execFileSync("node", ["--import", "tsx", PROBE], {
    env: {
      ...process.env,
      BAND_SETTLE_BLOCKS: env.BAND_PENDING_BLOCKS ?? "3",
      STEPS_JSON: JSON.stringify(steps),
      ...env,
    },
    encoding: "utf8",
    cwd: DIR,
    timeout: 60_000,
  });
  return JSON.parse(out.trim());
}

const blocks = (n: number, over: Record<string, unknown> = {}) =>
  Array.from({ length: n }, (_, i) => ({ blockNumber: i + 1, ...over }));

function decodeExecute(data: string) {
  const { args } = decodeFunctionData({
    abi: executorAbi,
    data: data as `0x${string}`,
  });
  const [calls, pullToken, pullAmount, profitToken, minProfit, sweepTokens] =
    args as [
      { target: string; data: string }[],
      string,
      bigint,
      string,
      bigint,
      string[],
    ];
  return { calls, pullToken, pullAmount, profitToken, minProfit, sweepTokens };
}

// Each venue encodes the sell's minOut in a different slot; try all three.
function decodeMinOut(data: string): bigint | null {
  const d = data as `0x${string}`;
  try {
    const { functionName, args } = decodeFunctionData({
      abi: balancerVaultAbi,
      data: d,
    });
    if (functionName === "swap") return (args as readonly unknown[])[2] as bigint;
  } catch {}
  try {
    const { functionName, args } = decodeFunctionData({
      abi: swapRouterAbi,
      data: d,
    });
    if (functionName === "exactInputSingle") {
      return ((args as readonly unknown[])[0] as { amountOutMinimum: bigint })
        .amountOutMinimum;
    }
  } catch {}
  try {
    const { functionName, args } = decodeFunctionData({
      abi: curveTwocryptoAbi,
      data: d,
    });
    if (functionName === "exchange") return (args as readonly unknown[])[3] as bigint;
  } catch {}
  return null;
}

test("flag off emits the two-action bundle, unchanged", () => {
  const [d] = probe(blocks(1));
  assert.equal(d.type, "bundle");
  assert.equal(d.actions?.length, 2);
  assert.equal(d.actions?.[0]?.tokenIn, "USDC");
  assert.equal(d.actions?.[1]?.tokenIn, "WETH");
});

test("flag on + valid executor emits one rawTx execute()", () => {
  const [atomic] = probe(blocks(1), {
    ATOMIC_BAND_ENABLED: "1",
    ATOMIC_EXECUTOR_ADDRESS: EXEC,
  });
  assert.equal(atomic.type, "rawTx");
  assert.equal(atomic.tx?.to, EXEC);
  const ex = decodeExecute(atomic.tx?.data ?? "0x");
  // approve+swap, approve+swap — one leg per venue.
  assert.equal(ex.calls.length, 4);
  const usdc = DEFAULT_SEGMENT.usdc.toLowerCase();
  const weth = (
    DEFAULT_SEGMENT.markets.find((m) => m.base === "WETH")?.baseToken ?? ""
  ).toLowerCase();
  assert.equal(ex.pullToken.toLowerCase(), usdc);
  assert.equal(ex.profitToken.toLowerCase(), usdc);
  assert.deepEqual(
    ex.sweepTokens.map((t) => t.toLowerCase()),
    [weth],
  );
  // Principal = the bundle path's buy-leg size on the same fixture.
  const [bundle] = probe(blocks(1));
  assert.equal(ex.pullAmount.toString(), bundle.actions?.[0]?.amountIn);
  assert.ok(ex.minProfit > 0n, "expected a positive floor on a profitable pick");
});

// Same tri-venue shape as decodeMinOut, for the swap's input amount.
function decodeAmountIn(data: string): bigint | null {
  const d = data as `0x${string}`;
  try {
    const { functionName, args } = decodeFunctionData({
      abi: balancerVaultAbi,
      data: d,
    });
    if (functionName === "swap")
      return ((args as readonly unknown[])[0] as { amount: bigint }).amount;
  } catch {}
  try {
    const { functionName, args } = decodeFunctionData({
      abi: swapRouterAbi,
      data: d,
    });
    if (functionName === "exactInputSingle") {
      return ((args as readonly unknown[])[0] as { amountIn: bigint }).amountIn;
    }
  } catch {}
  try {
    const { functionName, args } = decodeFunctionData({
      abi: curveTwocryptoAbi,
      data: d,
    });
    if (functionName === "exchange") return (args as readonly unknown[])[2] as bigint;
  } catch {}
  return null;
}

test("the sell leg inside execute() sells the buy's guaranteed minOut", () => {
  const [atomic] = probe(blocks(1), {
    ATOMIC_BAND_ENABLED: "1",
    ATOMIC_EXECUTOR_ADDRESS: EXEC,
  });
  const ex = decodeExecute(atomic.tx?.data ?? "0x");
  // calls = [approve, buy-swap, approve, sell-swap]. Selling anything less
  // than ~the whole buy leaves the USDC delta below the pull and the
  // profit assert reverts — so the sell amount is the buy's own minOut
  // (the executor can never hold less), and the sell's minOut is the
  // runner's principal+floor idiom.
  const buyMinOut = decodeMinOut(ex.calls[1].data);
  const sellAmount = decodeAmountIn(ex.calls[3].data);
  const sellMinOut = decodeMinOut(ex.calls[3].data);
  assert.ok(
    buyMinOut !== null && sellAmount !== null && sellMinOut !== null,
    "swap calldata not decoded",
  );
  assert.equal(sellAmount, buyMinOut);
  // The swap bound is expected proceeds minus ATOMIC_SELL_MINOUT_BPS —
  // the execute() assert (pull + adjFloor) is the real floor, so this
  // bound must sit BELOW the pull: ~93% of the band-margin estimate.
  assert.ok(sellMinOut > 0n && sellMinOut < ex.pullAmount);
});

test("missing executor address falls back to the bundle", () => {
  const [d] = probe(blocks(1), { ATOMIC_BAND_ENABLED: "1" });
  assert.equal(d.type, "bundle");
  assert.equal(d.actions?.length, 2);
});

test("invalid executor address falls back to the bundle", () => {
  const [d] = probe(blocks(1), {
    ATOMIC_BAND_ENABLED: "1",
    ATOMIC_EXECUTOR_ADDRESS: "not-an-address",
  });
  assert.equal(d.type, "bundle");
  assert.equal(d.actions?.length, 2);
});

test("a malformed ARB_VENUES override falls back to the bundle", () => {
  const [d] = probe(blocks(1), {
    ATOMIC_BAND_ENABLED: "1",
    ATOMIC_EXECUTOR_ADDRESS: EXEC,
    ARB_VENUES: "{bad json",
  });
  assert.equal(d.type, "bundle");
  assert.equal(d.actions?.length, 2);
});

test("one pending entry per atomic send: the next decide sizes smaller", () => {
  const [d0, d1] = probe(blocks(2), {
    ATOMIC_BAND_ENABLED: "1",
    ATOMIC_EXECUTOR_ADDRESS: EXEC,
  });
  assert.equal(d0.type, "rawTx");
  assert.equal(d1.type, "rawTx");
  const p0 = decodeExecute(d0.tx?.data ?? "0x").pullAmount;
  const p1 = decodeExecute(d1.tx?.data ?? "0x").pullAmount;
  assert.ok(p1 < p0, `second pull ${p1} should be reserved-shrunk vs ${p0}`);
});

// ATOMIC_SETTLE_ROUNDS is pinned low so an atomic pending's reservation
// expires inside the test horizon; the live default (1800 rounds) would
// hold reservations past any test block count and miss judgments would
// never fire.
const ATOMIC = {
  ATOMIC_BAND_ENABLED: "1",
  ATOMIC_EXECUTOR_ADDRESS: EXEC,
  ATOMIC_DEADLINE_S: "4",
  // settle was deadline-derived until the chain-clock drift fix decoupled
  // them; the miss/mute test needs short reservation expiry.
  ATOMIC_SETTLE_ROUNDS: "2",
};

test("flag values other than \"1\" keep the bundle path", () => {
  for (const v of ["0", "true", "yes", "2", ""]) {
    const [d] = probe(blocks(1), {
      ATOMIC_BAND_ENABLED: v,
      ATOMIC_EXECUTOR_ADDRESS: EXEC,
    });
    assert.equal(d.type, "bundle", `ATOMIC_BAND_ENABLED=${JSON.stringify(v)}`);
  }
});

test("a flag-on fallback bundle is action-for-action the flag-off bundle", () => {
  const [off] = probe(blocks(1));
  const [on] = probe(blocks(1), { ATOMIC_BAND_ENABLED: "1" });
  assert.deepEqual(on.actions, off.actions);
});

test("the atomic rawTx carries the same priority fee as the bundle", () => {
  const [bundle] = probe(blocks(1));
  const [atomic] = probe(blocks(1), ATOMIC);
  assert.equal(atomic.maxPriorityFeePerGasWei, bundle.maxPriorityFeePerGasWei);
});

test("a lowercase (non-checksummed) executor address is still accepted", () => {
  const [d] = probe(blocks(1), {
    ...ATOMIC,
    ATOMIC_EXECUTOR_ADDRESS: EXEC.toLowerCase(),
  });
  assert.equal(d.type, "rawTx");
});

test("ATOMIC_BAND_MIN_PROFIT_USDC above the estimate becomes the floor", () => {
  const [d] = probe(blocks(1), {
    ...ATOMIC,
    ATOMIC_BAND_MIN_PROFIT_USDC: "1000",
  });
  const ex = decodeExecute(d.tx?.data ?? "0x");
  // The knob is a hard floor — the unsold-cost deduction may only lower
  // the estimate-derived part. The sell swap's own bound stays the loose
  // proceeds-minus-slippage one; the assert carries the floor.
  assert.equal(ex.minProfit, 1_000_000_000n);
  const minOut = decodeMinOut(ex.calls[3].data);
  assert.ok(minOut !== null && minOut < ex.pullAmount);
});

// Same tri-venue shape as decodeMinOut, for the swap's deadline arg
// (curve exchange carries none).
function decodeDeadline(data: string): bigint | null {
  const d = data as `0x${string}`;
  try {
    const { functionName, args } = decodeFunctionData({
      abi: balancerVaultAbi,
      data: d,
    });
    if (functionName === "swap") return (args as readonly unknown[])[3] as bigint;
  } catch {}
  try {
    const { functionName, args } = decodeFunctionData({
      abi: swapRouterAbi,
      data: d,
    });
    if (functionName === "exactInputSingle") {
      return ((args as readonly unknown[])[0] as { deadline: bigint }).deadline;
    }
  } catch {}
  return null;
}

test("the swap legs carry a deadline now + ATOMIC_DEADLINE_S", () => {
  const [d] = probe(blocks(1), {
    ATOMIC_BAND_ENABLED: "1",
    ATOMIC_EXECUTOR_ADDRESS: EXEC,
    ATOMIC_DEADLINE_S: "120",
  });
  const ex = decodeExecute(d.tx?.data ?? "0x");
  const now = BigInt(Math.floor(Date.now() / 1000));
  // Approve calls carry no deadline; both swap legs (uniswap + balancer
  // in this fixture) must embed now + ATOMIC_DEADLINE_S.
  const deadlines = ex.calls
    .map((c) => decodeDeadline(c.data))
    .filter((dl): dl is bigint => dl !== null);
  assert.equal(deadlines.length, 2);
  assert.ok(
    deadlines.every((dl) => dl - now > 100n && dl - now <= 120n),
    `deadlines ${deadlines} not ~now+120 (now=${now})`,
  );
});

test("ATOMIC_SELL_MINOUT_BPS scales the sell leg's minOut", () => {
  const env = {
    ATOMIC_BAND_ENABLED: "1",
    ATOMIC_EXECUTOR_ADDRESS: EXEC,
    ATOMIC_DEADLINE_S: "4",
  };
  const sellMinOut = (bps?: string) => {
    const [d] = probe(
      blocks(1),
      bps === undefined ? env : { ...env, ATOMIC_SELL_MINOUT_BPS: bps },
    );
    return decodeMinOut(
      decodeExecute(d.tx?.data ?? "0x").calls[3].data,
    );
  };
  const atDefault = sellMinOut();
  // An explicit "0" must be honored (minOut = full estimated proceeds),
  // not silently restored to the 700bps default.
  const atZero = sellMinOut("0");
  assert.ok(atZero !== null && atDefault !== null);
  assert.ok(atZero > atDefault);
  // applySlippage(x, 700) = x*9300/10000 — the default bound is the
  // un-clipped estimate's 93% floor.
  assert.equal((atZero * 9300n) / 10_000n, atDefault);
});

test("a long ATOMIC_SETTLE_ROUNDS holds the reservation past the miss window", () => {
  const outs = probe(blocks(6, { usdcUnits: "50000000000" }), {
    ATOMIC_BAND_ENABLED: "1",
    ATOMIC_EXECUTOR_ADDRESS: EXEC,
    // 120-round settle ≫ BAND_SETTLE_BLOCKS=3, with a SHORT deadline (4s):
    // the reservation window no longer derives from the deadline, so no
    // emit is judged a miss — with the short settle below this fixture
    // muted by block 2 (FAIL_TRIP=1).
    ATOMIC_DEADLINE_S: "4",
    ATOMIC_SETTLE_ROUNDS: "120",
    BAND_FAIL_TRIP: "1",
  });
  assert.ok(
    outs.every((d) => d.type === "rawTx"),
    outs.map((d) => `${d.type}:${d.reason ?? ""}`).join(" | "),
  );
});

test("settle window is deadline-independent: long deadline + short settle still mutes", () => {
  const outs = probe(blocks(8), {
    ATOMIC_BAND_ENABLED: "1",
    ATOMIC_EXECUTOR_ADDRESS: EXEC,
    // Days-long deadline (the drift fix) must NOT stretch the reservation:
    // a 2-round settle expires inside the probe and misses accumulate.
    ATOMIC_DEADLINE_S: "1209600",
    ATOMIC_SETTLE_ROUNDS: "2",
    BAND_FAIL_TRIP: "1",
    BAND_PENDING_BLOCKS: "1",
  });
  const tail = outs[outs.length - 1];
  assert.equal(tail.type, "noop");
  assert.match(tail.reason ?? "", /muted/);
});

test("a valid ARB_VENUES override still emits atomic", () => {
  const [d] = probe(blocks(1), {
    ...ATOMIC,
    ARB_VENUES: JSON.stringify(DEFAULT_SEGMENT),
  });
  assert.equal(d.type, "rawTx");
});

test("a segment with no two-venue market emits noop, never rawTx", () => {
  const thin = {
    ...DEFAULT_SEGMENT,
    markets: DEFAULT_SEGMENT.markets.map((m) => ({
      ...m,
      venues: m.venues.filter((v) => v.kind === "uniswapV3"),
    })),
  };
  const [d] = probe(blocks(1), { ...ATOMIC, ARB_VENUES: JSON.stringify(thin) });
  assert.notEqual(d.type, "rawTx");
});

test("execute() call targets: approve→token, swap→router/vault", () => {
  const [d] = probe(blocks(1), ATOMIC);
  const ex = decodeExecute(d.tx?.data ?? "0x");
  const usdc = DEFAULT_SEGMENT.usdc;
  const weth = DEFAULT_SEGMENT.markets.find((m) => m.base === "WETH");
  assert.equal(ex.calls[0].target.toLowerCase(), usdc.toLowerCase());
  assert.equal(
    ex.calls[1].target.toLowerCase(),
    weth?.venues.find((v) => v.kind === "uniswapV3")?.router?.toLowerCase(),
  );
  assert.equal(
    ex.calls[2].target.toLowerCase(),
    (weth?.baseToken ?? "").toLowerCase(),
  );
  assert.equal(
    ex.calls[3].target.toLowerCase(),
    weth?.venues.find((v) => v.kind === "balancerV2")?.vault?.toLowerCase(),
  );
});

test("a zero-balance decide still noop under the atomic flag", () => {
  const [d] = probe(blocks(1, { usdcUnits: "0" }), ATOMIC);
  assert.equal(d.type, "noop");
  assert.equal(d.reason, "computed size zero");
});

test("an atomic send whose balances never moved counts a miss and mutes", () => {
  const outs = probe(blocks(8), {
    ...ATOMIC,
    BAND_FAIL_TRIP: "1",
    BAND_PENDING_BLOCKS: "1",
  });
  // Every emit misses; pairs demote then mute one by one until nothing is
  // left — the tail must be a muted noop, proving an atomic revert is
  // judged a miss, not silent success.
  const tail = outs[outs.length - 1];
  assert.equal(tail.type, "noop");
  assert.ok((tail.reason ?? "").includes("muted"), tail.reason);
});

test("an atomic send that moved either balance lands and keeps emitting", () => {
  const outs = probe(
    [
      { blockNumber: 1 },
      // Only the base side moved — the executor swept bought base back; a
      // USDC-only check would misread this as a miss.
      { blockNumber: 2, wethWei: "50000000000000000" },
      { blockNumber: 3, wethWei: "50000000000000000" },
    ],
    { ...ATOMIC, BAND_FAIL_TRIP: "1", BAND_PENDING_BLOCKS: "1" },
  );
  assert.equal(outs[0].type, "rawTx");
  assert.equal(outs[1].type, "rawTx");
  assert.equal(outs[2].type, "rawTx");
});

test("a landed atomic send releases its pull reservation on USDC return", () => {
  const outs = probe(
    [
      { blockNumber: 1, usdcUnits: "5000000000" },
      // A downward USDC wiggle is NOT landing evidence (could be the
      // shared EOA's other process): the pull stays reserved and block 3
      // sizes smaller.
      { blockNumber: 2, usdcUnits: "4990000000" },
      { blockNumber: 3, usdcUnits: "4990000000" },
      // The executor swept USDC back above the emit-time balance: real
      // fill evidence — the reservation frees immediately.
      { blockNumber: 4, usdcUnits: "6000000000" },
      { blockNumber: 5, usdcUnits: "6000000000" },
    ],
    { ...ATOMIC, BAND_PENDING_BLOCKS: "1" },
  );
  const pull = (d: DecideOut) => decodeExecute(d.tx?.data ?? "0x").pullAmount;
  assert.equal(outs[0].type, "rawTx");
  // Block 2 emit: the wiggle left block 1's pull reserved -> shrunk.
  assert.equal(outs[1].type, "rawTx");
  assert.ok(pull(outs[1]) < pull(outs[0]));
  // Block 4 emit still sees block 1's reservation held (USDC only now
  // nets above emit-time -> released inside THIS decide before sizing).
  const p4 = pull(outs[3]);
  const p5 = pull(outs[4]);
  // Block 5 sizes against only block 4's in-flight pull — the landed
  // block-1 send no longer shrinks it.
  const expected = ((6_000_000_000n - p4) * 25n) / 100n;
  assert.equal(p5, expected);
});

test("an over-cap residual forces the bundle for its exit", () => {
  const outs = probe(
    [
      { blockNumber: 1, wethWei: "0" },
      // 0.5 WETH parked with a 1% sleeve cap -> excessRes > 0: the sell
      // must cover EOA-held base the executor never receives, so this
      // decide falls back to the bundle.
      { blockNumber: 2, wethWei: "500000000000000000" },
      // Once the exit bundle commits the residual (pending baseOut), the
      // next decide has no uncommitted excess -> atomic again.
      { blockNumber: 3, wethWei: "500000000000000000" },
    ],
    { ...ATOMIC, BAND_SLEEVE_CAP_BPS: "100" },
  );
  assert.equal(outs[0].type, "rawTx");
  assert.equal(outs[1].type, "bundle");
  assert.equal(outs[2].type, "rawTx");
});

test("ATOMIC_MIN_EST_USD above the estimate declines the emit", () => {
  const [d] = probe(blocks(1), {
    ATOMIC_BAND_ENABLED: "1",
    ATOMIC_EXECUTOR_ADDRESS: EXEC,
    ATOMIC_MIN_EST_USD: "999999",
  });
  assert.equal(d.type, "noop");
  assert.match(d.reason ?? "", /atomic emit below/);
});

test("ATOMIC_MIN_EST_USD unset emits rawTx as before", () => {
  const [d] = probe(blocks(1), {
    ATOMIC_BAND_ENABLED: "1",
    ATOMIC_EXECUTOR_ADDRESS: EXEC,
  });
  assert.equal(d.type, "rawTx");
});

test("a decimal ATOMIC_MIN_EST_USD still gates (numEnv not intEnv)", () => {
  // intEnv would parse "999.5" as NaN -> 0 and emit; numEnv declines.
  const [d] = probe(blocks(1), {
    ATOMIC_BAND_ENABLED: "1",
    ATOMIC_EXECUTOR_ADDRESS: EXEC,
    ATOMIC_MIN_EST_USD: "999.5",
  });
  assert.equal(d.type, "noop");
  assert.match(d.reason ?? "", /atomic emit below/);
});

// Thin-regime suppression: with the band tier priced out (BAND_MIN_BPS above
// the fixture's ~417bps spread) the same pair falls to the micro tier, and
// the 60-block peak stays under BAND_THIN_BPS — after THIN_MIN_SAMPLES=30
// samples the atomic emit declines instead of feeding the bleed cohort. The
// micro rate cap is lifted so every block reaches the emit gate.
test("thin regime suppresses the atomic emit", () => {
  const out = probe(blocks(40), {
    ATOMIC_BAND_ENABLED: "1",
    ATOMIC_EXECUTOR_ADDRESS: EXEC,
    BAND_MIN_BPS: "500",
    BAND_THIN_BPS: "500",
    MICRO_ARB_ENABLED: "1",
    MICRO_ARB_THIN_SUPPRESS: "0",
    MICRO_ARB_MAX_PER_100BLK: "50",
  });
  assert.equal(out[0].type, "rawTx", JSON.stringify(out[0]));
  for (let i = 30; i < 40; i++) {
    assert.equal(out[i].type, "noop", `block ${i + 1}: ${JSON.stringify(out[i])}`);
    assert.match(out[i].reason ?? "", /thin-regime atomic suppressed/);
  }
});

test("ATOMIC_THIN_SUPPRESS=0 keeps emitting through the thin regime", () => {
  const out = probe(blocks(35), {
    ATOMIC_BAND_ENABLED: "1",
    ATOMIC_EXECUTOR_ADDRESS: EXEC,
    BAND_MIN_BPS: "500",
    BAND_THIN_BPS: "500",
    MICRO_ARB_ENABLED: "1",
    MICRO_ARB_THIN_SUPPRESS: "0",
    MICRO_ARB_MAX_PER_100BLK: "50",
    ATOMIC_THIN_SUPPRESS: "0",
  });
  // The suppress gate is off: the emit is decided by the other gates, so the
  // reason is never the suppression one.
  assert.doesNotMatch(
    out[34].reason ?? "",
    /thin-regime atomic suppressed/,
    JSON.stringify(out[34]),
  );
});
