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
      // Judgments wait for BAND_SETTLE_BLOCKS (default 15) since #a3332ec;
      // the probe's short windows predate that split — expire at the old
      // PENDING_BLOCKS cadence so a miss resolves inside a dozen blocks.
      BAND_SETTLE_BLOCKS: "3",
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

// ---------------------------------------------------------------------------
// MICRO_ARB_ADAPTIVE — adaptive cap, profit-proportional size, revert brake
// ---------------------------------------------------------------------------

test("adaptive off by default: fixed cap and reason string unchanged", () => {
  const out = probe(blocks(4), {
    MICRO_ARB_ENABLED: "1",
    MICRO_ARB_MAX_PER_100BLK: "2",
  });
  assert.deepEqual(
    out.map((d) => d.type),
    ["bundle", "bundle", "noop", "noop"],
  );
  assert.match(
    reason(out[2]),
    /^micro-arb rate-limited \(2\/2 in 100 blocks, peak=/,
  );
});

test("adaptive: margin-qualified skips step the cap up toward ADAPT_MAX", () => {
  const out = probe(blocks(8), {
    MICRO_ARB_ENABLED: "1",
    MICRO_ARB_ADAPTIVE: "1",
    MICRO_ARB_MAX_PER_100BLK: "2",
    MICRO_ARB_ADAPT_MAX_PER_100BLK: "5",
    MICRO_ARB_ADAPT_STEP_SKIPS: "2",
    // Flat sizing keeps the sequence readable — the cap is under test.
    MICRO_ARB_PROFIT_SIZE_MULT: "0",
  });
  // sends 1-2 fill cap 2; skips 3-4 step cap to 3; send 5 fills it;
  // skips 6-7 step cap to 4; send 8 lands inside it.
  assert.deepEqual(
    out.map((d) => d.type),
    ["bundle", "bundle", "noop", "noop", "bundle", "noop", "noop", "bundle"],
  );
  assert.match(reason(out[3]), /cap\+1→3/);
  assert.match(reason(out[6]), /cap\+1→4/);
});

test("adaptive: the cap can never exceed ADAPT_MAX_PER_100BLK", () => {
  const out = probe(blocks(20), {
    MICRO_ARB_ENABLED: "1",
    MICRO_ARB_ADAPTIVE: "1",
    MICRO_ARB_MAX_PER_100BLK: "2",
    MICRO_ARB_ADAPT_MAX_PER_100BLK: "3",
    MICRO_ARB_ADAPT_STEP_SKIPS: "2",
    MICRO_ARB_ADAPT_DECAY_BLOCKS: "999",
    MICRO_ARB_PROFIT_SIZE_MULT: "0",
  });
  // 6 skips step the bonus +3 total but the ceiling holds at 3.
  const rateLimited = out.filter((d) => /rate-limited/.test(reason(d)));
  assert.ok(rateLimited.length > 0);
  for (const d of rateLimited)
    assert.doesNotMatch(reason(d), /\(\d+\/[4-9]/, reason(d));
  assert.equal(out.filter(isBundle).length, 3);
});

test("adaptive: the cap decays back to base after a dead window", () => {
  const steps = [
    ...blocks(4), // 2 sends + 2 qualified skips -> cap 3
    ...blocks(6, { sellPx: 3010 }).map((s, i) => ({
      ...s,
      blockNumber: 5 + i,
    })), // ~3bps spread: no micro candidate at all
    { blockNumber: 11 },
    { blockNumber: 12 },
  ];
  const out = probe(steps, {
    MICRO_ARB_ENABLED: "1",
    MICRO_ARB_ADAPTIVE: "1",
    MICRO_ARB_MAX_PER_100BLK: "2",
    MICRO_ARB_ADAPT_MAX_PER_100BLK: "5",
    MICRO_ARB_ADAPT_STEP_SKIPS: "2",
    MICRO_ARB_ADAPT_DECAY_BLOCKS: "3",
    MICRO_ARB_PROFIT_SIZE_MULT: "0",
  });
  assert.deepEqual(
    out.map((d) => d.type).slice(0, 4),
    ["bundle", "bundle", "noop", "noop"],
  );
  for (const d of out.slice(4, 10)) assert.match(reason(d), /no band above/);
  // Decayed to base: the returned spread hits the un-raised cap of 2 again,
  // and the next qualified skip re-steps it.
  assert.match(reason(out[10]), /rate-limited \(2\/2 in 100 blocks,/);
  assert.match(reason(out[11]), /cap\+1→3/);
});

test("adaptive: margin-gate rejections step the cap back down", () => {
  const steps = [
    ...blocks(4), // 2 sends + 2 qualified skips -> cap 3
    { blockNumber: 5, fair: 2800 }, // margin reject (retained mark loss)
    { blockNumber: 6 }, // back to cap 2 -> still rate-limited
  ];
  const out = probe(steps, {
    MICRO_ARB_ENABLED: "1",
    MICRO_ARB_ADAPTIVE: "1",
    MICRO_ARB_MAX_PER_100BLK: "2",
    MICRO_ARB_ADAPT_MAX_PER_100BLK: "5",
    MICRO_ARB_ADAPT_STEP_SKIPS: "2",
    MICRO_ARB_ADAPT_DOWN_REJECTS: "1",
    MICRO_ARB_PROFIT_SIZE_MULT: "0",
    // Open the sell floor so the under-fair sell reaches the margin gate.
    BAND_SELL_MIN_FAIR_BPS: "-1000",
  });
  assert.match(reason(out[4]), /micro-arb below cost margin/);
  assert.match(reason(out[5]), /rate-limited \(2\/2 in 100 blocks,/);
});

test("adaptive: profit-proportional sizing stays inside every bound", () => {
  // Default spread (~40bps): proportional size lands below the flat 500 cap
  // — thin opportunities buy less.
  const [thin] = probe(blocks(1), {
    MICRO_ARB_ENABLED: "1",
    MICRO_ARB_ADAPTIVE: "1",
  });
  const thinIn = BigInt(thin.actions?.[0]?.amountIn ?? "0");
  assert.ok(thinIn > 25_000_000n && thinIn < 500_000_000n, `${thinIn}`);
  // High multiplier: the proportional size clamps to MICRO_ARB_MAX_USDC,
  // never over. (A spread >100bps routes to the band tier instead, so the
  // cap is exercised via the multiplier.)
  const [fat] = probe(blocks(1), {
    MICRO_ARB_ENABLED: "1",
    MICRO_ARB_ADAPTIVE: "1",
    MICRO_ARB_PROFIT_SIZE_MULT: "500",
    MICRO_ARB_MAX_USDC: "500",
  });
  assert.equal(fat.actions?.[0]?.amountIn, "500000000");
  // Small multiplier: the notional floor binds, and the margin gate still
  // has the last word on whether the send goes out at all.
  const [flo] = probe(blocks(1, { sellPx: 3030 }), {
    MICRO_ARB_ENABLED: "1",
    MICRO_ARB_ADAPTIVE: "1",
    MICRO_ARB_PROFIT_SIZE_MULT: "5",
    MICRO_ARB_SIZE_FLOOR_USDC: "25",
  });
  assert.equal(flo.actions?.[0]?.amountIn, "25000000");
});

test("adaptive: consecutive micro misses mute the whole tier", () => {
  // Constant balances -> every expired reservation judges a miss.
  const flat = { usdcUnits: "5000000000", wethWei: "1000000000000000000" };
  const steps = Array.from({ length: 13 }, (_, i) => ({
    blockNumber: i + 1,
    ...flat,
  }));
  const out = probe(steps, {
    MICRO_ARB_ENABLED: "1",
    MICRO_ARB_ADAPTIVE: "1",
    MICRO_ARB_MAX_PER_100BLK: "20",
    MICRO_ARB_PROFIT_SIZE_MULT: "0",
    MICRO_ARB_FAIL_TRIP: "2",
    MICRO_ARB_MUTE_BLOCKS: "5",
    // Keep the per-pair mute out of the way — the tier-wide brake is what
    // this test is about.
    BAND_FAIL_TRIP: "99",
  });
  assert.deepEqual(
    out.map((d) => d.type).slice(0, 4),
    ["bundle", "bundle", "bundle", "bundle"],
  );
  for (let i = 4; i <= 10; i++) {
    assert.equal(out[i].type, "noop", `block ${i + 1}: ${JSON.stringify(out[i])}`);
    assert.match(reason(out[i]), /micro-arb muted after revert streak/);
  }
  // Brake released after the mute horizon.
  assert.equal(out[11].type, "bundle", JSON.stringify(out[11]));
});

test("thin regime suppresses micro sends once the window is all-thin", () => {
  // 40bps spread every block: thin regime engages after THIN_MIN_SAMPLES=30.
  const steps = Array.from({ length: 40 }, (_, i) => ({
    blockNumber: i + 1,
  }));
  const out = probe(steps, { MICRO_ARB_ENABLED: "1" });
  // Before the window fills the tier fires normally.
  assert.ok(isBundle(out[0]), JSON.stringify(out[0]));
  // Once the last-60 max peak < BAND_THIN_BPS (120), sends suppress.
  for (let i = 30; i < 40; i++) {
    assert.equal(out[i].type, "noop", `block ${i + 1}: ${JSON.stringify(out[i])}`);
    assert.match(reason(out[i]), /thin-regime micro suppressed/);
  }
});

test("thin suppression opts out with MICRO_ARB_THIN_SUPPRESS=0", () => {
  const steps = Array.from({ length: 35 }, (_, i) => ({
    blockNumber: i + 1,
  }));
  const out = probe(steps, {
    MICRO_ARB_ENABLED: "1",
    MICRO_ARB_THIN_SUPPRESS: "0",
    MICRO_ARB_MAX_PER_100BLK: "4",
  });
  // The fixed rate cap saturates long before the thin window fills, so the
  // regime-aged blocks noop on the rate limit — never on suppression.
  assert.equal(out[34].type, "noop", JSON.stringify(out[34]));
  assert.match(reason(out[34]), /micro-arb rate-limited/);
});
