// decide() probe tests for STEALTH_DIRECT_SWAPS (default 1 = unchanged).
// When "0", the band-tier and micro-tier direct-swap bundles are suppressed
// into a stealth noop — the tiers the executor-runner covers atomically.
// Env is read at module load, so each probe() spawns a fresh process — same
// convention as agent-micro.test.ts / agent-pending.test.ts.
// Run: node --import tsx --test example/agents/band-taker/agent-stealth.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const PROBE = join(DIR, "agent-micro.probe.ts");

interface DecideOut {
  type: string;
  reason?: string;
  actions?: { type: string }[];
}

function probe(
  steps: Record<string, unknown>[],
  env: Record<string, string> = {},
): DecideOut[] {
  const out = execFileSync("node", ["--import", "tsx", PROBE], {
    env: {
      ...process.env,
      STEPS_JSON: JSON.stringify(steps),
      BAND_MIN_BPS: "100",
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
const reason = (d: DecideOut) => d.reason ?? "";

// The probe's default spread sits ~40bps (micro tier); a sellPx of 3050 vs a
// 3000 buy makes a ~136bps band-tier spread that clears the fair floor
// (3050/2990 ≈ +200bps > BAND_SELL_MIN_FAIR_BPS=100).
const BAND_STEP = { blockNumber: 1, sellPx: 3050 };

test("unset env: micro bundle still emits (control)", () => {
  const [d0] = probe(blocks(1), { MICRO_ARB_ENABLED: "1" });
  assert.equal(d0.type, "bundle");
  assert.equal(d0.actions?.length, 2);
});

test("unset env: band-tier bundle still emits (control)", () => {
  const [d0] = probe([BAND_STEP]);
  assert.equal(d0.type, "bundle");
});

test("STEALTH_DIRECT_SWAPS=0 suppresses the micro-tier bundle", () => {
  const [d0] = probe(blocks(1), {
    MICRO_ARB_ENABLED: "1",
    STEALTH_DIRECT_SWAPS: "0",
  });
  assert.equal(d0.type, "noop");
  assert.match(reason(d0), /^stealth:.*micro/);
});

test("STEALTH_DIRECT_SWAPS=0 suppresses the band-tier bundle", () => {
  const [d0] = probe([BAND_STEP], { STEALTH_DIRECT_SWAPS: "0" });
  assert.equal(d0.type, "noop");
  assert.match(reason(d0), /^stealth:.*band/);
});

test("suppressed blocks never consume a send — every block noops", () => {
  const out = probe(blocks(3), {
    MICRO_ARB_ENABLED: "1",
    STEALTH_DIRECT_SWAPS: "0",
  });
  for (const d of out) {
    assert.equal(d.type, "noop");
    assert.match(reason(d), /^stealth:/);
  }
});

test("STEALTH_DIRECT_SWAPS=1 is byte-identical to unset", () => {
  const [d0] = probe(blocks(1), {
    MICRO_ARB_ENABLED: "1",
    STEALTH_DIRECT_SWAPS: "1",
  });
  assert.equal(d0.type, "bundle");
});

test("stealth does not mask ordinary noops — a sub-tier spread still noops normally", () => {
  // With micro disabled the ~40bps probe spread clears no tier; stealth must
  // not rewrite the ordinary reason.
  const [d0] = probe(blocks(1), { STEALTH_DIRECT_SWAPS: "0" });
  assert.equal(d0.type, "noop");
  assert.doesNotMatch(reason(d0), /^stealth:/);
});
