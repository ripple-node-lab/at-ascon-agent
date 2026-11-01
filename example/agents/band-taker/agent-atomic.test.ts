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

test("the sell leg inside execute() commits the same baseIn as the bundle", () => {
  const [bundle] = probe(blocks(1));
  const [atomic] = probe(blocks(1), {
    ATOMIC_BAND_ENABLED: "1",
    ATOMIC_EXECUTOR_ADDRESS: EXEC,
  });
  const ex = decodeExecute(atomic.tx?.data ?? "0x");
  // The balancer sell leg is calls[3] (approve=calls[2]); its swap encodes
  // `amount` — decode it via the fixture's own sell amountIn instead of
  // re-deriving: with no EOA residual in play both paths commit the
  // identical figure (bought-keep capped at the probe size).
  const bundleSell = bundle.actions?.[1]?.amountIn;
  const sellData = ex.calls[3].data;
  assert.ok(
    sellData.toLowerCase().includes(
      BigInt(bundleSell ?? "0").toString(16).padStart(64, "0"),
    ),
    `sell leg amount ${bundleSell} not found in swap calldata`,
  );
  // The sell's minOut covers the SOLD share's principal + floor only —
  // demanding the full pull back while a slice stays unsold would revert
  // every ordinary band.
  const pull = ex.pullAmount;
  const minOut = decodeMinOut(ex.calls[3].data);
  assert.ok(minOut !== null, "sell leg minOut not decoded");
  assert.ok(
    minOut !== null && minOut > pull / 2n && minOut < pull + ex.minProfit,
    `sell minOut ${minOut} should be below principal+floor, not above`,
  );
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
