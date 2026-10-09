// decide() probe tests for the opt-in thin-band micro-arb tier
// (MICRO_ARB_ENABLED / MICRO_ARB_MIN_BPS / MICRO_ARB_MARGIN_BPS /
// MICRO_ARB_MAX_PER_100BLK / MICRO_ARB_MAX_USDC). Env is read at module load,
// so each probe() spawns a fresh process — same convention as
// agent-pending.test.ts.
// Run: node --import tsx --test example/agents/band-taker/agent-micro.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const PROBE = join(DIR, "agent-micro.probe.ts");

interface Leg {
  type: string;
  tokenIn?: string;
  amountIn?: string;
}
interface DecideOut {
  type: string;
  reason?: string;
  actions?: Leg[];
}

function probe(
  steps: Record<string, unknown>[],
  env: Record<string, string> = {},
): DecideOut[] {
  const out = execFileSync("node", ["--import", "tsx", PROBE], {
    env: {
      ...process.env,
      STEPS_JSON: JSON.stringify(steps),
      // Band tier above the probe's ~40bps spread so only the micro tier can
      // fire; mirrors the live deployment's BAND_MIN_BPS=100.
      BAND_MIN_BPS: "100",
      // Live deployment also floors sells at fair+1% — mirror it so the
      // bundle tests exercise the same gate the tier runs under.
      BAND_SELL_MIN_FAIR_BPS: "100",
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
const isBundle = (d: DecideOut) => d.type === "bundle";
const reason = (d: DecideOut) => d.reason ?? "";

test("disabled by default: a sub-100bps spread still noops", () => {
  const [d0] = probe(blocks(1));
  assert.equal(d0.type, "noop");
  assert.match(reason(d0), /no band above 100bps/);
});

test("enabled: a sub-band spread above MICRO_ARB_MIN_BPS emits a bundle", () => {
  const [d0] = probe(blocks(1), { MICRO_ARB_ENABLED: "1" });
  assert.ok(isBundle(d0), `expected bundle, got ${JSON.stringify(d0)}`);
  assert.equal(d0.actions?.length, 2);
});

test("enabled: MICRO_ARB_MAX_USDC caps the buy leg", () => {
  const [d0] = probe(blocks(1), {
    MICRO_ARB_ENABLED: "1",
    MICRO_ARB_MAX_USDC: "500",
  });
  // probe notional is ~1k USDC; the 500 USDC micro cap binds.
  assert.equal(d0.actions?.[0]?.amountIn, "500000000");
});

test("enabled: the gas-margin gate rejects a spread that only covers gas", () => {
  const [d0] = probe(blocks(1), {
    MICRO_ARB_ENABLED: "1",
    MICRO_ARB_MARGIN_BPS: "40000",
  });
  assert.equal(d0.type, "noop");
  assert.match(reason(d0), /micro-arb below cost margin/);
});

test("enabled: retained-inventory mark loss blocks an over-fair buy", () => {
  // fair 2800 sits ~7% under the 3009 buy quote: the ~7% the sell leg cannot
  // claim is marked at fair — a loss bigger than the 40bps spread.
  const [d0] = probe(blocks(1, { fair: 2800 }), {
    MICRO_ARB_ENABLED: "1",
    // Sell-floor opens the gate: without it the under-fair sell venue is
    // skipped before the micro tier is even scored.
    BAND_SELL_MIN_FAIR_BPS: "-1000",
  });
  assert.equal(d0.type, "noop");
  assert.match(reason(d0), /micro-arb below cost margin/);
});

test("enabled: MICRO_ARB_MAX_PER_100BLK rate-limits sends", () => {
  const out = probe(blocks(5), {
    MICRO_ARB_ENABLED: "1",
    MICRO_ARB_MAX_PER_100BLK: "2",
  });
  assert.deepEqual(
    out.map((d) => d.type),
    ["bundle", "bundle", "noop", "noop", "noop"],
  );
  assert.match(reason(out[2]), /micro-arb rate-limited/);
});

test("a spread above BAND_MIN_BPS still takes the band tier", () => {
  // sellPx 3100 vs buy 3009 => ~300bps: band pick wins, micro path unused.
  const [d0] = probe(blocks(1, { sellPx: 3100 }), { MICRO_ARB_ENABLED: "1" });
  assert.ok(isBundle(d0), `expected band bundle, got ${JSON.stringify(d0)}`);
});
