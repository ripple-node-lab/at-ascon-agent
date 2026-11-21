// decide() probe tests for the BAND_SELL_MIN_FAIR_BPS sell floor — the
// phantom-edge mitigation that keeps held inventory off sell venues whose
// probe price is under fair x (1 + bps/1e4). Since the floor-sell change the
// gate no longer vetoes the pair itself: a sub-floor sell venue still trades
// as a pure round-trip (the atomic buy+sell books only the pool spread), and
// only the residual-inventory component of the sell leg is suppressed.
// The round-trip only emits through the atomic executor: a non-atomic
// bundle cannot guarantee the sell leg touches just the bought base (a
// reverted buy + landed sell would dump inventory below fair), so without
// ATOMIC_BAND the under-fair pick is a noop.
// The knob is read at module load, so each scenario spawns the probe script
// in a fresh process (testing-agent-env-knobs skill's chain-free decide()
// pattern).
// Run: node --import tsx --test example/agents/band-taker/agent-sell-floor.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const PROBE = join(DIR, "agent-sell-floor.probe.ts");

interface DecideOut {
  type: string;
  reason?: string;
  actions?: { type?: string }[];
  tx?: { to?: string; data?: string };
  maxPriorityFeePerGasWei?: string;
}

function probe(env: Record<string, string>): DecideOut {
  const out = execFileSync("node", ["--import", "tsx", PROBE], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    cwd: DIR,
    timeout: 60_000,
  });
  return JSON.parse(out.trim());
}

// fair = $3,000 throughout. The probe's uniswap buy keeps profitBps ~350,
// so MIN_BPS never masks the floor's decision.
const ATOMIC = {
  ATOMIC_BAND_ENABLED: "1",
  ATOMIC_EXECUTOR_ADDRESS: "0x1111111111111111111111111111111111111111",
};

test("bps=100 (live default): sell probe under fair+1% still round-trips", () => {
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "100",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "3010", // fair + 0.33% < fair + 1%
    ...ATOMIC,
  });
  assert.equal(r.type, "rawTx", JSON.stringify(r));
  assert.equal((r as { tx?: { to?: string } }).tx?.to, ATOMIC.ATOMIC_EXECUTOR_ADDRESS);
});

test("under-fair round-trip stays a noop without the atomic executor", () => {
  // The floor-sell trade is atomic-only: emitted as a two-tx bundle the
  // sell leg could drain held inventory below fair when the buy leg
  // reverts. No executor -> the pick is skipped, never degraded to a
  // bundle.
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "100",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "3010",
  });
  assert.equal(r.type, "noop", JSON.stringify(r));
  assert.match(r.reason ?? "", /atomic executor unavailable/);
});

test("bps=100: sell probe exactly at fair+1% passes the boundary", () => {
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "100",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "3030", // floor is strict-< so the boundary admits
  });
  assert.equal(r.type, "bundle", JSON.stringify(r));
});

test("bps=100: sell probe above the floor emits the buy+sell bundle", () => {
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "100",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "3060",
  });
  assert.equal(r.type, "bundle", JSON.stringify(r));
  assert.equal(r.actions?.length, 2);
});

test("bps=100: a phantom-regime probe price (fair-1.7%) still round-trips", () => {
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "100",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "2950",
    ...ATOMIC,
  });
  assert.equal(r.type, "rawTx", JSON.stringify(r));
});

test("bps=100: under-fair sell with no spendable USDC sells nothing", () => {
  // The floor's residual protection: held base must not join the sell leg
  // under fair. With usdcIn=0 there is no bought base either, so nothing can
  // be sold — the emit dies as a zero-size noop rather than unwinding the
  // sleeve below fair.
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "100",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "2950",
    USDC_UNITS: "0",
    WETH_WEI: "5000000000000000000",
  });
  assert.equal(r.type, "noop", JSON.stringify(r));
});

test("bps=0: sell at exactly fair or a tick under both round-trip", () => {
  const atFair = probe({
    BAND_SELL_MIN_FAIR_BPS: "0",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "3000",
  });
  assert.equal(atFair.type, "bundle", JSON.stringify(atFair));
  const under = probe({
    BAND_SELL_MIN_FAIR_BPS: "0",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "2999",
    ...ATOMIC,
  });
  assert.equal(under.type, "rawTx", JSON.stringify(under));
});

test("bps=-50 (signedIntEnv): 40bps and 60bps under fair both round-trip", () => {
  // Verifies negative values actually parse — the flag the review caught
  // (intEnv silently dropped "-50" to the default).
  const inside = probe({
    BAND_SELL_MIN_FAIR_BPS: "-50",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "2985", // fair - 0.5% == the floor boundary
  });
  assert.equal(inside.type, "bundle", JSON.stringify(inside));
  const outside = probe({
    BAND_SELL_MIN_FAIR_BPS: "-50",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "2984",
    ...ATOMIC,
  });
  assert.equal(outside.type, "rawTx", JSON.stringify(outside));
});

test("bps=1000 (extreme buffer): realistic sells still round-trip", () => {
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "1000",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "3100", // still under fair+10%
    ...ATOMIC,
  });
  assert.equal(r.type, "rawTx", JSON.stringify(r));
});

test("no fair feed: no market views at all -> plain 'no band' noop", () => {
  // The floor's fp<=0 inert path is unreachable through fairPricesUsd — a
  // base only becomes a view when its fair is positive. Pin that behavior.
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "100",
    FAIR_PX_USD: "0",
    SELL_PX_USD: "2990",
  });
  assert.equal(r.type, "noop");
  assert.match(r.reason ?? "", /no band above/);
});

test("malformed env falls back to the 0 default (strict fair floor)", () => {
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "garbage",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "2999",
    ...ATOMIC,
  });
  assert.equal(r.type, "rawTx", JSON.stringify(r));
  const ok = probe({
    BAND_SELL_MIN_FAIR_BPS: "garbage",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "3000",
  });
  assert.equal(ok.type, "bundle", JSON.stringify(ok));
});

// ---------------------------------------------------------------------------
// floorSell emit-path edge cases (PR #194 review coverage)
// ---------------------------------------------------------------------------

test("floor round-trip rawTx carries the executor call payload", () => {
  // Shape of the atomic emit: the tx must target the configured executor
  // with the encoded execute(calls) calldata and a fee bid.
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "100",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "3010",
    ...ATOMIC,
  });
  assert.equal(r.type, "rawTx", JSON.stringify(r));
  assert.equal(r.tx?.to, ATOMIC.ATOMIC_EXECUTOR_ADDRESS);
  assert.match(r.tx?.data ?? "", /^0x[0-9a-fA-F]+$/);
  assert.ok(
    (r.tx?.data?.length ?? 0) > 200,
    `execute calldata too short: ${r.tx?.data}`,
  );
  assert.equal(typeof r.maxPriorityFeePerGasWei, "string");
});

test("the skip reason names the winning under-fair pair", () => {
  // Two floor-hit candidates exist here (balancer ~350bps, curve ~190bps):
  // the fallback keeps the fattest one, so the skipped reason must name
  // the balancer leg pair.
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "100",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "3010",
  });
  assert.equal(r.type, "noop", JSON.stringify(r));
  assert.match(r.reason ?? "", /WETH swap->balancerSwap/);
});

test("ATOMIC_BAND=1 without an executor address stays a noop", () => {
  // The lane flag alone is not enough — isAddress() rejects the missing
  // address, so the floor pick cannot emit.
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "100",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "3010",
    ATOMIC_BAND_ENABLED: "1",
  });
  assert.equal(r.type, "noop", JSON.stringify(r));
  assert.match(r.reason ?? "", /atomic executor unavailable/);
});

test("ATOMIC_BAND=1 with a malformed executor address stays a noop", () => {
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "100",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "3010",
    ATOMIC_BAND_ENABLED: "1",
    ATOMIC_EXECUTOR_ADDRESS: "0xnotanaddress",
  });
  assert.equal(r.type, "noop", JSON.stringify(r));
  assert.match(r.reason ?? "", /atomic executor unavailable/);
});

test("ATOMIC_BAND=1 with a malformed ARB_VENUES map stays a noop", () => {
  // The venue map fails to parse -> ATOMIC_SEGMENT is null -> no leg can
  // be built, so the floor pick must not silently degrade to a bundle.
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "100",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "3010",
    ...ATOMIC,
    ARB_VENUES: "{not json",
  });
  assert.equal(r.type, "noop", JSON.stringify(r));
  assert.match(r.reason ?? "", /atomic executor unavailable/);
});

test("a clean pair still outranks the under-fair fallback", () => {
  // balancer sell is floor-hit (~350bps) while curve sells clean (~420bps):
  // the floor pick is the last resort, so the clean curve pair wins and the
  // emit is the ordinary two-tx bundle even under the atomic env.
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "100",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "3010",
    CURVE_SELL_PX_USD: "3031",
  });
  assert.equal(r.type, "bundle", JSON.stringify(r));
  assert.equal(r.actions?.[1]?.type, "curveSwap");
});

test("a micro-range under-fair pair is vetoed, not micro-picked", () => {
  // Regression for review finding 2: profit inside the micro band
  // (MICRO_MIN < p < BAND_MIN) with a sell under the floor must NOT reach
  // the micro tier as an ordinary bundle — the floor gate runs first.
  // CURVE_SELL_PX_USD=2900 puts the curve leg's buy->sell direction in the
  // same micro range, so BOTH under-fair pairs sit below the band
  // threshold and both must be vetoed — neither may emit a micro bundle.
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "100",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "2920", // ~38bps over the ~2909 buy, under fair+1%
    CURVE_SELL_PX_USD: "2900",
    MICRO_ARB_ENABLED: "1",
  });
  assert.equal(r.type, "noop", JSON.stringify(r));
  assert.match(r.reason ?? "", /no band above/);
  assert.ok((r.actions?.length ?? 0) === 0, "no micro bundle may emit");
});

test("a micro-range under-fair pair stays vetoed under the atomic env", () => {
  // Same spreads as above with the atomic lane on: 38bps is below the
  // band threshold so no floorPick either — nothing emits at all.
  const r = probe({
    BAND_SELL_MIN_FAIR_BPS: "100",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "2920",
    CURVE_SELL_PX_USD: "2900",
    MICRO_ARB_ENABLED: "1",
    ...ATOMIC,
  });
  assert.equal(r.type, "noop", JSON.stringify(r));
  assert.match(r.reason ?? "", /no band above/);
});

test("held inventory does not change the atomic-only rule", () => {
  // A 5 WETH residual must not be dragged into an under-fair sell: the
  // round trip sells only the just-bought base, so a fat bag neither
  // widens the emit nor lets it degrade to a bundle without the executor.
  const env = {
    BAND_SELL_MIN_FAIR_BPS: "100",
    FAIR_PX_USD: "3000",
    SELL_PX_USD: "3010",
    WETH_WEI: "5000000000000000000",
  };
  const atomic = probe({ ...env, ...ATOMIC });
  assert.equal(atomic.type, "rawTx", JSON.stringify(atomic));
  const noAtomic = probe(env);
  assert.equal(noAtomic.type, "noop", JSON.stringify(noAtomic));
  assert.match(noAtomic.reason ?? "", /atomic executor unavailable/);
});
