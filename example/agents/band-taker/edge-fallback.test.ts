// Unit tests for edge-fallback-math.ts — the EDGE_PLAIN_FALLBACK plain-swap
// fallback's sizing rule and safety gates. Run:
//   node --import tsx --test example/agents/band-taker/edge-fallback.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  FALLBACK_MAX_SIZE_BPS,
  FALLBACK_MIN_SIZE_BPS,
  fallbackGate,
  fallbackSizeBps,
  fallbackTargetUsdc,
  pickFallbackCandidate,
} from "./edge-fallback-math.js";

const USDC = (n: number) => BigInt(n) * 1_000_000n;

test("fallbackSizeBps: clean-arb linear gain, 2.5% floor / 25% cap", () => {
  // netEdge 12.5bps -> 250bps = 2.5%; 125bps -> 2500bps = 25% (cap)
  assert.equal(fallbackSizeBps(0n), 250n);
  assert.equal(fallbackSizeBps(-50n), 250n); // negative clamps to the floor
  assert.equal(fallbackSizeBps(50n), 1000n); // 50bps edge -> 10% of balance
  assert.equal(fallbackSizeBps(125n), 2500n);
  assert.equal(fallbackSizeBps(400n), 2500n);
  assert.equal(FALLBACK_MIN_SIZE_BPS, 250n);
  assert.equal(FALLBACK_MAX_SIZE_BPS, 2500n);
});

test("fallbackTargetUsdc: fraction of balance capped by the env knob", () => {
  const avail = USDC(10_000);
  // 50bps edge -> 10% -> 1000 USDC, under the cap
  assert.equal(fallbackTargetUsdc(avail, 50n, USDC(2_000)), USDC(1_000));
  // 125bps edge -> 25% -> 2500 USDC but the cap binds at 250
  assert.equal(fallbackTargetUsdc(avail, 125n, USDC(250)), USDC(250));
  // floor: tiny edge still prescribes 2.5% = 250 USDC
  assert.equal(fallbackTargetUsdc(avail, 0n, USDC(2_000)), USDC(250));
  // empty wallet sizes to zero
  assert.equal(fallbackTargetUsdc(0n, 400n, USDC(2_000)), 0n);
});

test("pickFallbackCandidate: rung must fit its own edge's size prescription", () => {
  const rungs = [
    // thin edge rung: 20bps spread prescribes (20-60)*20 -> floor 250bps,
    // so on a 10k balance it covers 250 USDC — only the smallest rung fits.
    { size: USDC(50), spreadBps: 20n, usdcBack: USDC(50) + 100_000n },
    { size: USDC(400), spreadBps: 20n, usdcBack: USDC(400) + 800_000n },
    // fat edge rung: 200bps spread prescribes (200-60)*20=2800 -> cap 2500bps
    // = 2500 USDC — covers its own 800 USDC rung.
    { size: USDC(800), spreadBps: 200n, usdcBack: USDC(800) + 16_000_000n },
  ];
  const pick = pickFallbackCandidate(rungs, USDC(10_000), 60n, USDC(250));
  // The 800 USDC rung's own edge covers it, but the env cap trims its
  // prescription to 250 -> ineligible; the 400 rung's edge only covers 250;
  // the 50 rung wins by eligibility, not by gross.
  assert.equal(pick?.size, USDC(50));
  // With the cap lifted the fat-edge rung qualifies and wins on gross.
  const pick2 = pickFallbackCandidate(rungs, USDC(10_000), 60n, USDC(10_000));
  assert.equal(pick2?.size, USDC(800));
});

test("pickFallbackCandidate: null when no rung is payable", () => {
  const rungs = [
    { size: USDC(500), spreadBps: 5n, usdcBack: USDC(500) + 250_000n },
  ];
  assert.equal(
    pickFallbackCandidate(rungs, USDC(10_000), 60n, USDC(250)),
    null,
  );
  assert.equal(pickFallbackCandidate([], USDC(10_000), 60n, USDC(250)), null);
});

test("fallbackGate: persistence and safety vetoes, ordered reasons", () => {
  const ok = {
    persistArmed: true,
    depegArmed: false,
    spreadBps: 40n,
    minEdgeBps: 10n,
    divergenceBps: 20n,
    maxDivergenceBps: 150n,
    drawdownBps: 30n,
    maxDrawdownBps: 150n,
    recentFailures: 0,
    maxRecentFailures: 2,
  };
  assert.deepEqual(fallbackGate(ok), { ok: true });
  // Single-tick phantoms must not send: persistence is the first check.
  assert.deepEqual(fallbackGate({ ...ok, persistArmed: false }), {
    ok: false,
    reason: "plain-fallback-persist",
  });
  assert.deepEqual(fallbackGate({ ...ok, spreadBps: 5n }), {
    ok: false,
    reason: "plain-fallback-min-edge",
  });
  // An armed depeg is market stress — the same veto the mode applies.
  assert.deepEqual(fallbackGate({ ...ok, depegArmed: true }), {
    ok: false,
    reason: "plain-fallback-depeg-armed",
  });
  assert.deepEqual(fallbackGate({ ...ok, divergenceBps: 150n }), {
    ok: false,
    reason: "plain-fallback-divergence",
  });
  assert.deepEqual(fallbackGate({ ...ok, drawdownBps: 150n }), {
    ok: false,
    reason: "plain-fallback-drawdown",
  });
  // Unmeasured drawdown blocks too — the mode's signal-doubt.
  assert.deepEqual(fallbackGate({ ...ok, drawdownBps: null }), {
    ok: false,
    reason: "plain-fallback-drawdown-null",
  });
  assert.deepEqual(fallbackGate({ ...ok, recentFailures: 2 }), {
    ok: false,
    reason: "plain-fallback-failures",
  });
});
