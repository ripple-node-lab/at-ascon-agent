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
  pickFallbackCandidates,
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

test("fallbackSizeBps: exact clamp boundaries", () => {
  // raw = netEdge*20; floor boundary at raw=250 -> netEdge 12.5 (bigint
  // domain: 12 -> 240 clamps to 250; 13 -> 260 stays)
  assert.equal(fallbackSizeBps(12n), 250n);
  assert.equal(fallbackSizeBps(13n), 260n);
  // cap boundary at raw=2500 -> netEdge 125
  assert.equal(fallbackSizeBps(124n), 2480n);
  assert.equal(fallbackSizeBps(125n), 2500n);
  assert.equal(fallbackSizeBps(126n), 2500n);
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

test("fallbackTargetUsdc: cap and balance edge cases", () => {
  const avail = USDC(10_000);
  // cap = 0 suppresses every prescription
  assert.equal(fallbackTargetUsdc(avail, 400n, 0n), 0n);
  // prescription exactly at the cap is not trimmed
  assert.equal(fallbackTargetUsdc(avail, 100n, USDC(2_000)), USDC(2_000));
  // huge balance: still bounded by the cap
  assert.equal(fallbackTargetUsdc(USDC(1_000_000), 5n, USDC(250)), USDC(250));
  // 1 wei balance rounds down to zero
  assert.equal(fallbackTargetUsdc(1n, 50n, USDC(2_000)), 0n);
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


test("pickFallbackCandidates: every payable rung remains available in gross order", () => {
  const rungs = [
    { size: USDC(50), spreadBps: 200n, usdcBack: USDC(50) + 1_000_000n },
    { size: USDC(100), spreadBps: 200n, usdcBack: USDC(100) + 3_000_000n },
    { size: USDC(200), spreadBps: 200n, usdcBack: USDC(200) + 2_000_000n },
  ];
  const picks = pickFallbackCandidates(rungs, USDC(10_000), 60n, USDC(250));
  assert.deepEqual(
    picks.map((r) => r.size),
    [USDC(100), USDC(200), USDC(50)],
  );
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

test("pickFallbackCandidate: rung exactly at its prescription qualifies", () => {
  // 200bps spread - 60 safety = 140bps edge -> raw 2800, capped 2500bps
  // -> 25% of 200 = 50 USDC: the rung fits exactly.
  const rungs = [
    { size: USDC(50), spreadBps: 200n, usdcBack: USDC(50) + 1_000_000n },
  ];
  const pick = pickFallbackCandidate(rungs, USDC(200), 60n, USDC(1_000));
  assert.equal(pick?.size, USDC(50));
  // One unit over -> ineligible.
  const over = [
    { size: USDC(50) + 1n, spreadBps: 200n, usdcBack: USDC(50) + 1_000_000n },
  ];
  assert.equal(pickFallbackCandidate(over, USDC(200), 60n, USDC(1_000)), null);
});

test("pickFallbackCandidate: eligibility is size-only — negative spread still picks", () => {
  // Spread below the safety margin: raw = (negative)*20 -> floor 250bps,
  // so a small enough rung qualifies on size alone. The losing round trip
  // (usdcBack < size) is rejected downstream by the min-edge/net floors —
  // the picker deliberately does not judge profitability.
  const rungs = [
    { size: USDC(10), spreadBps: -50n, usdcBack: USDC(9) },
  ];
  const pick = pickFallbackCandidate(rungs, USDC(10_000), 60n, USDC(250));
  assert.equal(pick?.size, USDC(10));
});

test("pickFallbackCandidate: safety margin shrinks eligibility", () => {
  // Rung sized BETWEEN the two margins' prescriptions: the env cap must not
  // bind, or the test could not tell safety apart from a no-op margin.
  const rungs = [
    { size: USDC(1_000), spreadBps: 100n, usdcBack: USDC(1_000) + 10_000_000n },
  ];
  // safety 0: edge 100bps -> 2000bps = 20% of 10k = 2000 -> eligible
  assert.equal(
    pickFallbackCandidate(rungs, USDC(10_000), 0n, USDC(10_000))?.size,
    USDC(1_000),
  );
  // safety 60: edge 40bps -> 800bps = 8% = 800 < 1000 -> ineligible
  assert.equal(
    pickFallbackCandidate(rungs, USDC(10_000), 60n, USDC(10_000)),
    null,
  );
  // safety 95: edge 5bps -> floor 250bps = 250 < 1000 -> ineligible
  assert.equal(
    pickFallbackCandidate(rungs, USDC(10_000), 95n, USDC(10_000)),
    null,
  );
});

test("pickFallbackCandidate: gross argmax among eligible rungs", () => {
  const rungs = [
    // small gross
    { size: USDC(50), spreadBps: 400n, usdcBack: USDC(50) + 2_000_000n },
    // larger gross but only marginally eligible
    { size: USDC(250), spreadBps: 200n, usdcBack: USDC(250) + 5_000_000n },
  ];
  const pick = pickFallbackCandidate(rungs, USDC(10_000), 60n, USDC(250));
  assert.equal(pick?.size, USDC(250)); // +50 gross beats +20
});

test("pickFallbackCandidate: ties keep the earlier rung (stable)", () => {
  const rungs = [
    { size: USDC(50), spreadBps: 400n, usdcBack: USDC(60) },
    { size: USDC(60), spreadBps: 400n, usdcBack: USDC(70) },
  ];
  // gross: 10 both -> first wins
  const pick = pickFallbackCandidate(rungs, USDC(10_000), 60n, USDC(250));
  assert.equal(pick?.size, USDC(50));
});


test("fallback regression: spread-cap rejection falls through to the next payable pair", () => {
  const rungs = [
    // Higher gross and payable by its own 50bps edge, but over the 40bps cap.
    { size: USDC(200), spreadBps: 50n, usdcBack: USDC(200) + 4_000_000n },
    // Lower gross, inside the cap, and still payable by its own 35bps edge.
    { size: USDC(100), spreadBps: 35n, usdcBack: USDC(100) + 2_000_000n },
  ];
  const picks = pickFallbackCandidates(rungs, USDC(10_000), 10n, USDC(500));
  assert.deepEqual(
    picks.map((r) => r.size),
    [USDC(200), USDC(100)],
  );
  const gateInput = {
    persistArmed: true,
    depegArmed: false,
    minEdgeBps: 10n,
    maxSpreadBps: 40n,
    divergenceBps: 0n,
    maxDivergenceBps: 150n,
    drawdownBps: 0n,
    maxDrawdownBps: 150n,
    recentFailures: 0,
    maxRecentFailures: 2,
  };
  assert.deepEqual(
    fallbackGate({ ...gateInput, spreadBps: picks[0].spreadBps }),
    { ok: false, reason: "plain-fallback-spread-wide" },
  );
  assert.deepEqual(
    fallbackGate({ ...gateInput, spreadBps: picks[1].spreadBps }),
    { ok: true },
  );
});

test("fallbackGate: persistence and safety vetoes, ordered reasons", () => {
  const ok = {
    persistArmed: true,
    depegArmed: false,
    spreadBps: 30n,
    minEdgeBps: 10n,
    maxSpreadBps: 40n,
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
  assert.deepEqual(fallbackGate({ ...ok, spreadBps: 40n }), {
    ok: false,
    reason: "plain-fallback-spread-wide",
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

test("fallbackGate: boundary values are inclusive blocks", () => {
  const base = {
    persistArmed: true,
    depegArmed: false,
    spreadBps: 30n,
    minEdgeBps: 10n,
    maxSpreadBps: 40n,
    divergenceBps: 149n,
    maxDivergenceBps: 150n,
    drawdownBps: 149n,
    maxDrawdownBps: 150n,
    recentFailures: 1,
    maxRecentFailures: 2,
  };
  assert.deepEqual(fallbackGate(base), { ok: true });
  // exactly AT the threshold blocks (>= semantics, same as the mode)
  assert.deepEqual(fallbackGate({ ...base, divergenceBps: 150n }), {
    ok: false,
    reason: "plain-fallback-divergence",
  });
  assert.deepEqual(fallbackGate({ ...base, drawdownBps: 150n }), {
    ok: false,
    reason: "plain-fallback-drawdown",
  });
  // min-edge is strict-below (the runner's `spread < minEdgeBps`), so
  // exactly AT the floor still passes; one bp under blocks.
  assert.deepEqual(fallbackGate({ ...base, spreadBps: 39n }), { ok: true });
  assert.deepEqual(fallbackGate({ ...base, spreadBps: 10n }), { ok: true });
  assert.deepEqual(fallbackGate({ ...base, spreadBps: 9n }), {
    ok: false,
    reason: "plain-fallback-min-edge",
  });
  assert.deepEqual(fallbackGate({ ...base, recentFailures: 1 }), { ok: true });
});

test("fallbackGate: reason precedence when several gates trip", () => {
  const allBad = {
    persistArmed: false,
    depegArmed: true,
    spreadBps: 5n,
    minEdgeBps: 10n,
    maxSpreadBps: 40n,
    divergenceBps: 999n,
    maxDivergenceBps: 150n,
    drawdownBps: 999n,
    maxDrawdownBps: 150n,
    recentFailures: 9,
    maxRecentFailures: 2,
  };
  // persistence is checked first — a phantom spread's other signals are noise
  assert.deepEqual(fallbackGate(allBad), {
    ok: false,
    reason: "plain-fallback-persist",
  });
  // with persistence armed, min-edge fires before the stress vetoes
  assert.deepEqual(fallbackGate({ ...allBad, persistArmed: true }), {
    ok: false,
    reason: "plain-fallback-min-edge",
  });
  // then depeg before divergence/drawdown
  assert.deepEqual(
    fallbackGate({ ...allBad, persistArmed: true, spreadBps: 30n }),
    { ok: false, reason: "plain-fallback-depeg-armed" },
  );
});
