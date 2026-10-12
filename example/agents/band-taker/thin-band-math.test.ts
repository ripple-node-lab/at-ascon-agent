// Unit tests for thin-band-math.ts — the env gate and bps-window selection
// behind the executor-runner's thin-band atomic lane (ARB_THIN_BAND).
// Run: node --import tsx --test example/agents/band-taker/thin-band-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  inThinWindow,
  parseThinBandEnv,
  selectThinCandidates,
} from "./thin-band-math.js";
import { spreadBps } from "./sweep-math.js";

// Reference principal: BAND_MAX_USDC default, 10,000 USDC (6dp).
const PRINCIPAL = 10_000_000_000n;
// 1bps of the reference principal = 1 USDC in 6dp units.
const BPS_OF_PRINCIPAL = PRINCIPAL / 10_000n;

const enabled = () => parseThinBandEnv({ ARB_THIN_BAND: "1" });

const cand = (spreadInBps: bigint) => ({
  usdcBack: PRINCIPAL + BPS_OF_PRINCIPAL * spreadInBps,
  profit: BPS_OF_PRINCIPAL * spreadInBps,
});

// ---- env gate -------------------------------------------------------------

test("default off: no ARB_THIN_BAND disables the lane and selects nothing", () => {
  const cfg = parseThinBandEnv({});
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.minBps, 30n);
  assert.equal(cfg.maxBps, 100n);
  // A perfectly good in-window candidate still selects nothing when off.
  const picked = selectThinCandidates([cand(50n)], PRINCIPAL, cfg, false);
  assert.equal(picked.length, 0);
});

test("ARB_THIN_BAND=1 enables with defaults matching the micro tier", () => {
  const cfg = enabled();
  assert.equal(cfg.enabled, true);
  // Same floor as agent.ts MICRO_ARB_MIN_BPS; cap under the band tier's 100bps.
  assert.equal(cfg.minBps, 30n);
  assert.equal(cfg.maxBps, 100n);
  assert.equal(cfg.minNetUnits, 1_000_000n); // $1
});

test("disabled lane never throws on malformed or inverted knobs", () => {
  // Startup safety: an unused env must not stop every other lane.
  for (const env of [
    { THIN_BAND_MIN_BPS: "100", THIN_BAND_MAX_BPS: "30" },
    { THIN_BAND_MIN_BPS: "abc" },
    { THIN_BAND_MIN_NET_USD: "not-a-number" },
    { THIN_BAND_MIN_NET_USD: "-5" },
  ]) {
    const cfg = parseThinBandEnv(env);
    assert.equal(cfg.enabled, false);
    assert.equal(selectThinCandidates([cand(50n)], PRINCIPAL, cfg, false).length, 0);
  }
});

test("knob overrides apply; malformed window is ignored while disabled", () => {
  const cfg = parseThinBandEnv({
    ARB_THIN_BAND: "1",
    THIN_BAND_MIN_BPS: "25",
    THIN_BAND_MAX_BPS: "80",
    THIN_BAND_MIN_NET_USD: "2.5",
  });
  assert.deepEqual(
    [cfg.minBps, cfg.maxBps, cfg.minNetUnits],
    [25n, 80n, 2_500_000n],
  );
  // Disabled: even an inverted window must not kill the run.
  const off = parseThinBandEnv({
    THIN_BAND_MIN_BPS: "100",
    THIN_BAND_MAX_BPS: "30",
  });
  assert.equal(off.enabled, false);
  // Enabled: the same inversion fails fast instead of silently never firing.
  assert.throws(() =>
    parseThinBandEnv({
      ARB_THIN_BAND: "1",
      THIN_BAND_MIN_BPS: "100",
      THIN_BAND_MAX_BPS: "30",
    }),
  );
  // A negative net floor would send trades modeled as losing — rejected.
  assert.throws(() =>
    parseThinBandEnv({ ARB_THIN_BAND: "1", THIN_BAND_MIN_NET_USD: "-5" }),
  );
});

// ---- spread / window ------------------------------------------------------

// The spread helper is sweep-math.ts's own (usdcBack, usdcIn) — the thin
// lane reads the exact same spread the sweep lane reads off the same
// candidates. Kept here as a smoke check that the units line up.
test("spreadBps is the round-trip gain over principal, floored", () => {
  assert.equal(spreadBps(PRINCIPAL + 30_000_000n, PRINCIPAL), 30n); // +$30 on $10k
  assert.equal(spreadBps(PRINCIPAL, PRINCIPAL), 0n);
  assert.equal(spreadBps(PRINCIPAL - 50_000_000n, PRINCIPAL), -50n);
  assert.equal(spreadBps(10n, 0n), 0n); // no principal: no spread
});

test("inThinWindow: only [minBps, maxBps) fires", () => {
  const cfg = enabled();
  assert.equal(inThinWindow(29n, cfg), false);
  assert.equal(inThinWindow(30n, cfg), true);
  assert.equal(inThinWindow(99n, cfg), true);
  // At or above the cap the band belongs to the main pair tier.
  assert.equal(inThinWindow(100n, cfg), false);
  assert.equal(inThinWindow(250n, cfg), false);
  assert.equal(inThinWindow(-40n, cfg), false);
});

// ---- per-block selection --------------------------------------------------

test("selection: only in-window candidates come back", () => {
  const cands = [cand(10n), cand(30n), cand(75n), cand(150n)];
  const picked = selectThinCandidates(cands, PRINCIPAL, enabled(), false);
  assert.deepEqual(picked, [cand(30n), cand(75n)]);
});

test("suppressed while the main band tier has a plan, even with in-window quotes", () => {
  const cands = [cand(50n), cand(60n)];
  const picked = selectThinCandidates(cands, PRINCIPAL, enabled(), true);
  assert.equal(picked.length, 0);
});

test("selection honors window boundaries exactly: minBps in, maxBps out", () => {
  const cands = [cand(29n), cand(30n), cand(99n), cand(100n)];
  const picked = selectThinCandidates(cands, PRINCIPAL, enabled(), false);
  assert.deepEqual(picked, [cand(30n), cand(99n)]);
});

test("knob-defined window selects only its own band", () => {
  const cfg = parseThinBandEnv({
    ARB_THIN_BAND: "1",
    THIN_BAND_MIN_BPS: "50",
    THIN_BAND_MAX_BPS: "80",
  });
  const cands = [cand(30n), cand(49n), cand(50n), cand(79n), cand(80n), cand(95n)];
  const picked = selectThinCandidates(cands, PRINCIPAL, cfg, false);
  assert.deepEqual(picked, [cand(50n), cand(79n)]);
});

test("negative-spread and flat candidates never select", () => {
  const flat = { usdcBack: PRINCIPAL, profit: 0n };
  const loser = { usdcBack: PRINCIPAL - 20_000_000n, profit: -20_000_000n };
  const picked = selectThinCandidates([flat, loser], PRINCIPAL, enabled(), false);
  assert.equal(picked.length, 0);
});

test("zero principal selects nothing even with in-window spreads", () => {
  // usdcIn <= 0 guard: spreadBps has no denominator, so nothing can qualify.
  const picked = selectThinCandidates([cand(50n)], 0n, enabled(), false);
  assert.equal(picked.length, 0);
});

test("decimal min-net knob parses to 6dp units", () => {
  const cfg = parseThinBandEnv({
    ARB_THIN_BAND: "1",
    THIN_BAND_MIN_NET_USD: "0.5",
  });
  assert.equal(cfg.minNetUnits, 500_000n);
  // Whole-dollar form also works.
  assert.equal(
    parseThinBandEnv({ ARB_THIN_BAND: "1", THIN_BAND_MIN_NET_USD: "3" })
      .minNetUnits,
    3_000_000n,
  );
});

test("enabled lane fails fast on a malformed bps knob", () => {
  assert.throws(() =>
    parseThinBandEnv({ ARB_THIN_BAND: "1", THIN_BAND_MIN_BPS: "abc" }),
  );
});

test("candidates below the main floor still reach the lane (empty contenders)", () => {
  // Regression cover for the evalPairPlans early-return fix: the thin lane
  // consumes `candidates`, NOT `contenders` (profit >= BAND_MIN_PROFIT_USD).
  // Contender-hood keys on gross profit, the window on bps — so a thin-bps
  // spread only misses the main floor when principal is small (e.g. the
  // band exceeds owner USDC): $200 at 30-100bps earns under the $10 floor,
  // contenders is empty, and the lane must still see those candidates.
  const SMALL = 200_000_000n; // $200
  const MAIN_FLOOR = 10_000_000n; // BAND_MIN_PROFIT_USD default, $10
  const smallCand = (spreadInBps: bigint) => ({
    usdcBack: SMALL + (SMALL / 10_000n) * spreadInBps,
    profit: (SMALL / 10_000n) * spreadInBps,
  });
  const cands = [smallCand(35n), smallCand(60n), smallCand(95n)];
  // Every candidate's gross at this principal is under the main floor.
  for (const c of cands) assert(c.profit < MAIN_FLOOR);
  const picked = selectThinCandidates(cands, SMALL, enabled(), false);
  assert.deepEqual(picked, cands);
});

test("a >100bps band in the same list is never picked as thin", () => {
  // The fat band is the main tier's trade (it would be a contender);
  // the thin lane's window just doesn't contain it.
  const cands = [cand(120n), cand(40n)];
  const picked = selectThinCandidates(cands, PRINCIPAL, enabled(), false);
  assert.deepEqual(picked, [cand(40n)]);
});

// ---- atomic path ----------------------------------------------------------
// Thin candidates are plain pair-scan candidates: downstream the runner
// builds each pick with the same buildPlan() call shape (approve, swap,
// approve, swap -> ArbExecutor.execute, profitToken USDC, minProfit =
// floor + gasUsdc) and sends it through the same sendTx/feeFields path as a
// pair plan — the only difference is the floor argument. There is no second
// quote or send implementation to test; the gate above is the lane.

test("selected candidates carry the profit the atomic floor is built from", () => {
  const cfg = enabled();
  const [picked] = selectThinCandidates(
    [cand(45n)],
    PRINCIPAL,
    cfg,
    false,
  );
  // 45bps of $10,000 = $45 gross — the atomic route re-floors this as
  // minProfit = THIN_BAND_MIN_NET_USD + gasUsdc inside execute().
  assert.equal(picked.profit, 45_000_000n);
});
