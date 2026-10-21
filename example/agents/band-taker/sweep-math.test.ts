// Unit tests for sweep-math.ts — the scalar helpers and the leg-failure
// cooldown state behind the 2-tx sweeper leg in executor-runner.ts. Run:
//   node --import tsx --test example/agents/band-taker/sweep-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  allowanceDecrements,
  atomicBreakevenBps,
  buyPxUsd8,
  clearsFairFloor,
  discountedUsdc,
  divergenceBps,
  pairExemptDivergence,
  pairStressAtSize,
  rankSweepAttempts,
  venueDivAtSize,
  fairValueUsd8,
  leg2FloorUsdc,
  pickSweepPlan,
  sellPxUsd8,
  spreadBps,
  sweepBuyFloorBase,
  sweepFailNew,
  sweepFailRecord,
  sweepMuted,
  sweepRecentFailures,
} from "./sweep-math.js";
import { USD8_PER_USDC } from "./edge-math.js";

const WETH_SCALE = 10n ** 18n;
const WBTC_SCALE = 10n ** 8n;

test("spreadBps: signed bps of the USDC input", () => {
  // 400.50 back on 400 in = +12.5bps -> 12 (truncates toward zero)
  assert.equal(spreadBps(400_500_000n, 400_000_000n), 12n);
  assert.equal(spreadBps(404_000_000n, 400_000_000n), 100n); // exactly +1%
  assert.equal(spreadBps(396_000_000n, 400_000_000n), -100n); // -1%
  assert.equal(spreadBps(400_000_000n, 0n), 0n); // degenerate input
});

test("atomicBreakevenBps: cost as bps of notional", () => {
  // $4 atomic cost on $400 notional = 100bps; on $800 = 50bps.
  assert.equal(atomicBreakevenBps(4_000_000n, 400_000_000n), 100n);
  assert.equal(atomicBreakevenBps(4_000_000n, 800_000_000n), 50n);
  assert.equal(atomicBreakevenBps(4_000_000n, 0n), 0n);
});

test("buyPxUsd8 / sellPxUsd8: implied per-base price from a quote", () => {
  // $800 USDC buys 0.25 WETH -> implied $3,200/WETH.
  const buyPx = buyPxUsd8(800_000_000n, 25n * 10n ** 16n, WETH_SCALE);
  assert.equal(buyPx, 3200n * 10n ** 8n);
  // Selling 0.25 WETH returns $790 -> implied $3,160/WETH.
  const sellPx = sellPxUsd8(790_000_000n, 25n * 10n ** 16n, WETH_SCALE);
  assert.equal(sellPx, 3160n * 10n ** 8n);
  // WBTC scale: $400 buys 0.0065 WBTC -> ~$61,538.46/BTC (usd8).
  const btcPx = buyPxUsd8(400_000_000n, 650_000n, WBTC_SCALE);
  assert.equal(btcPx, 6_153_846_153_846n);
  assert.equal(buyPxUsd8(100n, 0n, WETH_SCALE), 0n); // zero-fill quote
});

test("pairExemptDivergence: the pair's own venues do not count as stress", () => {
  const div = new Map<string, bigint>([
    ["uni", 40n],
    ["curve", 800n],
    ["bal", 120n],
  ]);
  // (b) case: the outlier venue is the pair's buy leg — it IS the arb, so
  // the stress signal reads only the remaining venues.
  assert.equal(pairExemptDivergence(div, ["curve"]), 120n);
  // Multiple exemptions still work (generic helper behavior).
  assert.equal(pairExemptDivergence(div, ["curve", "bal"]), 40n);
  // No exemption reproduces the raw max.
  assert.equal(pairExemptDivergence(div, []), 800n);
  // Exempting every venue leaves no evidence of stress at all.
  assert.equal(pairExemptDivergence(div, ["uni", "curve", "bal"]), 0n);
  // Unknown venue ids are harmless no-ops.
  assert.equal(pairExemptDivergence(div, ["zzz"]), 800n);
  assert.equal(pairExemptDivergence(new Map(), ["uni"]), 0n);
});

test("divergenceBps: absolute distance from fair in bps", () => {
  const fair = 3000n * 10n ** 8n;
  assert.equal(divergenceBps(3030n * 10n ** 8n, fair), 100n); // +1%
  assert.equal(divergenceBps(2970n * 10n ** 8n, fair), 100n); // -1%
  assert.equal(divergenceBps(fair, fair), 0n);
  assert.equal(divergenceBps(100n, 0n), 0n);
});

test("fairValueUsd8: base amount priced at the feed", () => {
  // 0.5 WETH at $3,000 = $1,500.
  assert.equal(
    fairValueUsd8(5n * 10n ** 17n, 3000n * 10n ** 8n, WETH_SCALE),
    1500n * 10n ** 8n,
  );
});

test("discountedUsdc: slippage haircut on a quote", () => {
  assert.equal(discountedUsdc(1_000_000_000n, 300n), 970_000_000n);
  assert.equal(discountedUsdc(1_000_000_000n, 0n), 1_000_000_000n);
});

test("leg2FloorUsdc: principal + gas + net floor", () => {
  // $400 principal, $1.10 two-leg gas, $0.25 floor -> minOut $401.35.
  assert.equal(
    leg2FloorUsdc(400_000_000n, 1_100_000n, 250_000n),
    401_350_000n,
  );
});

test("sweepBuyFloorBase: buy-fill bound that still covers the round-trip floor", () => {
  const baseOut = 25n * 10n ** 16n; // 0.25 WETH bought for $800
  // floor $800.30 on a $800.40 quote -> bound sits 1bp under the quote.
  const floor = 800_300_000n;
  const usdcBack = 800_400_000n;
  const bound = sweepBuyFloorBase(floor, baseOut, usdcBack);
  // bound * usdcBack >= floor * baseOut (ceil rounding keeps it above the
  // exact breakeven), and bound <= baseOut because floor <= usdcBack.
  assert.ok(bound <= baseOut);
  assert.ok(bound * usdcBack >= floor * baseOut);
  assert.ok((bound - 1n) * usdcBack < floor * baseOut);
  // Floor above the quote (impossible post-net-gate) clamps past baseOut.
  assert.ok(sweepBuyFloorBase(900_000_000n, baseOut, usdcBack) > baseOut);
  // Degenerate inputs never produce a bound.
  assert.equal(sweepBuyFloorBase(0n, baseOut, usdcBack), 0n);
  assert.equal(sweepBuyFloorBase(floor, 0n, usdcBack), 0n);
  assert.equal(sweepBuyFloorBase(floor, baseOut, 0n), 0n);
});

test("clearsFairFloor: signed floor comparison is exact", () => {
  const fair = 1500n * 10n ** 8n;
  // minBps=0: quote must cover fair exactly.
  assert.equal(clearsFairFloor(fair, fair, 0n), true);
  assert.equal(clearsFairFloor(fair - 1n, fair, 0n), false);
  // minBps=-50: 0.5% under fair still clears; deeper does not.
  const under = (fair * 9_950n) / 10_000n;
  assert.equal(clearsFairFloor(under, fair, -50n), true);
  assert.equal(clearsFairFloor(under - 1n, fair, -50n), false);
  // minBps=+100: quote must BEAT fair by 1%.
  assert.equal(clearsFairFloor(fair, fair, 100n), false);
  assert.equal(clearsFairFloor((fair * 10_100n) / 10_000n, fair, 100n), true);
});

test("sweepFailRecord: streak trips the mute after N failures", () => {
  const s = sweepFailNew();
  assert.equal(sweepMuted(s, 100n), false);
  // failures at blocks 100, 101 -> trip=3 not yet
  assert.equal(sweepFailRecord(s, 100n, true, 3, 60n), false);
  assert.equal(sweepFailRecord(s, 101n, true, 3, 60n), false);
  // success resets the streak without clearing the mute that wasn't set
  assert.equal(sweepFailRecord(s, 102n, false, 3, 60n), false);
  assert.equal(s.streak, 0);
  // three consecutive failures trip at the third
  assert.equal(sweepFailRecord(s, 200n, true, 3, 60n), false);
  assert.equal(sweepFailRecord(s, 201n, true, 3, 60n), false);
  assert.equal(sweepFailRecord(s, 202n, true, 3, 60n), true);
  assert.equal(s.muteUntil, 262n);
  assert.equal(sweepMuted(s, 261n), true);
  assert.equal(sweepMuted(s, 262n), false); // boundary is exclusive
});

test("sweepRecentFailures: counts failures inside the trailing window", () => {
  const s = sweepFailNew();
  for (const b of [10n, 20n, 30n, 45n]) sweepFailRecord(s, b, true, 99, 0n);
  // window 30 at block 45 covers (15, 45] -> blocks 20, 30, 45
  assert.equal(sweepRecentFailures(s, 45n, 30n), 3);
  // aged entries are trimmed on read
  assert.equal(sweepRecentFailures(s, 100n, 30n), 0);
  assert.deepEqual(s.recent, []);
});

test("allowanceDecrements: clean sends always count the pull", () => {
  for (const o of [
    "landed-executed",
    "landed-noop",
    "landed",
    "dry-run",
    "send-error",
  ] as const) {
    assert.equal(allowanceDecrements(false, o), true, `outcome=${o}`);
  }
});

test("allowanceDecrements: noop-override counts only a confirmed Executed", () => {
  assert.equal(allowanceDecrements(true, "landed-executed"), true);
  // Noop and reverted receipts both prove the pull rolled back; a sendPlan
  // throw resyncs the real allowance in the runner instead of decrementing.
  assert.equal(allowanceDecrements(true, "landed-noop"), false);
  assert.equal(allowanceDecrements(true, "landed"), false);
  assert.equal(allowanceDecrements(true, "send-error"), false);
  assert.equal(allowanceDecrements(true, "dry-run"), false);
});

test("pickSweepPlan: empty and single-candidate cases", () => {
  assert.equal(pickSweepPlan([]), null);
  const only = { net: 5n };
  assert.equal(pickSweepPlan([only]), only);
  const onlyOverride = { net: 5n, noopOverride: true };
  assert.equal(pickSweepPlan([onlyOverride]), onlyOverride);
});

test("pickSweepPlan: clean sim outranks a higher-net override", () => {
  const clean = { net: 5n };
  const fatOverride = { net: 999n, noopOverride: true };
  assert.equal(pickSweepPlan([fatOverride, clean]), clean);
  assert.equal(pickSweepPlan([clean, fatOverride]), clean);
});

test("pickSweepPlan: override fires only when no clean plan exists", () => {
  const o1 = { net: 5n, noopOverride: true };
  const o2 = { net: 9n, noopOverride: true };
  assert.equal(pickSweepPlan([o1, o2]), o2);
});

test("pickSweepPlan: highest net wins within each class; ties keep earlier", () => {
  const c1 = { net: 5n };
  const c2 = { net: 9n };
  const c3 = { net: 9n };
  assert.equal(pickSweepPlan([c1, c2, c3]), c2); // tie keeps first-seen
  const o1 = { net: 9n, noopOverride: true };
  const o2 = { net: 9n, noopOverride: true };
  assert.equal(pickSweepPlan([o1, o2]), o1);
});

test("pickSweepPlan: undefined noopOverride counts as clean", () => {
  const implicit = { net: 3n }; // noopOverride absent
  const explicit = { net: 8n, noopOverride: undefined };
  const override = { net: 100n, noopOverride: true };
  assert.equal(pickSweepPlan([override, implicit, explicit]), explicit);
});

test("venueDivAtSize: per-size reading wins over the venue max", () => {
  const bySize = new Map([["v1", new Map([[100n, 50n]])]]);
  const venueMax = new Map([["v1", 900n]]);
  assert.equal(venueDivAtSize(bySize, venueMax, "v1", 100n), 50n);
});

test("venueDivAtSize: missing rung falls back to the venue max", () => {
  const bySize = new Map([["v1", new Map([[100n, 50n]])]]);
  const venueMax = new Map([["v1", 900n]]);
  // scaled rung has no per-size reading -> conservative fallback
  assert.equal(venueDivAtSize(bySize, venueMax, "v1", 200n), 900n);
});

test("venueDivAtSize: unknown venue reads 0", () => {
  const bySize = new Map([["v1", new Map([[100n, 50n]])]]);
  const venueMax = new Map([["v1", 900n]]);
  assert.equal(venueDivAtSize(bySize, venueMax, "vX", 100n), 0n);
  assert.equal(venueDivAtSize(new Map(), new Map(), "v1", 100n), 0n);
});

test("pairStressAtSize: exempt pick follows the candidate's size, not the max", () => {
  // v1 is dislocated at size 100 but clean at size 200; v2 is dislocated at
  // 200 but clean at 100. Cross-size maxes inflate both — at-size readings
  // pick the right leg and read the right stress.
  const bySize = new Map([
    ["v1", new Map([[100n, 800n], [200n, 10n]])],
    ["v2", new Map([[100n, 5n], [200n, 700n]])],
    ["v3", new Map([[100n, 3n], [200n, 4n]])],
  ]);
  const venueMax = new Map([["v1", 800n], ["v2", 700n], ["v3", 4n]]);
  const at100 = pairStressAtSize(bySize, venueMax, ["v1", "v2"], 100n);
  assert.equal(at100.exemptId, "v1");
  // v2 at size 100 is fair (5) and v3 is fair (3) -> no stress left.
  assert.equal(at100.stressBps, 5n);
  const at200 = pairStressAtSize(bySize, venueMax, ["v1", "v2"], 200n);
  assert.equal(at200.exemptId, "v2");
  assert.equal(at200.stressBps, 10n);
});

test("pairStressAtSize: a venue dislocated only at another rung is not stress", () => {
  // v3 is off fair at size 200 (thin pool at size) but tracks at size 100.
  // Reading its cross-size max would veto a size-100 trade as "stressed".
  const bySize = new Map([
    ["v1", new Map([[100n, 600n], [200n, 590n]])],
    ["v2", new Map([[100n, 4n], [200n, 4n]])],
    ["v3", new Map([[100n, 5n], [200n, 900n]])],
  ]);
  const venueMax = new Map([["v1", 600n], ["v2", 4n], ["v3", 900n]]);
  const at100 = pairStressAtSize(bySize, venueMax, ["v1", "v2"], 100n);
  assert.equal(at100.exemptId, "v1");
  assert.equal(at100.stressBps, 5n); // v3's big-rung div does not leak in
});

test("pairStressAtSize: both leg venues dislocated leaves the other as stress", () => {
  const bySize = new Map([
    ["v1", new Map([[100n, 800n]])],
    ["v2", new Map([[100n, 700n]])],
  ]);
  const venueMax = new Map([["v1", 800n], ["v2", 700n]]);
  const r = pairStressAtSize(bySize, venueMax, ["v1", "v2"], 100n);
  assert.equal(r.exemptId, "v1");
  assert.equal(r.stressBps, 700n); // v2 still counts -> gate can trip
});

test("pairStressAtSize: equal div breaks the exempt tie to the first leg", () => {
  const venueMax = new Map([["v1", 500n], ["v2", 500n]]);
  const r = pairStressAtSize(new Map(), venueMax, ["v1", "v2"], 100n);
  assert.equal(r.exemptId, "v1");
  assert.equal(r.stressBps, 500n);
});

test("pairStressAtSize: venues absent from the max map contribute nothing", () => {
  const bySize = new Map([["v3", new Map([[100n, 900n]])]]);
  const venueMax = new Map([["v1", 600n], ["v2", 4n]]);
  const r = pairStressAtSize(bySize, venueMax, ["v1", "v2"], 100n);
  assert.equal(r.exemptId, "v1");
  // v3 has a per-size reading but no venue-max entry; the stress map is
  // built from divByVenue keys only, matching the runner's construction.
  assert.equal(r.stressBps, 4n);
});

test("rankSweepAttempts: orders by gross descending across sizes", () => {
  const a = { size: 100n, usdcBack: 110n }; // gross 10
  const b = { size: 200n, usdcBack: 240n }; // gross 40
  const c = { size: 50n, usdcBack: 80n }; // gross 30
  const r = rankSweepAttempts([a, b, c]);
  assert.deepEqual(r, [b, c, a]);
});

test("rankSweepAttempts: negative gross still sorts after smaller positive", () => {
  const win = { size: 100n, usdcBack: 105n };
  const lose = { size: 100n, usdcBack: 90n };
  assert.deepEqual(rankSweepAttempts([lose, win]), [win, lose]);
});

test("rankSweepAttempts: empty and single-element lists", () => {
  assert.deepEqual(rankSweepAttempts([]), []);
  const one = { size: 1n, usdcBack: 2n };
  assert.deepEqual(rankSweepAttempts([one]), [one]);
});

test("rankSweepAttempts: ties keep insertion order and input is untouched", () => {
  const a = { size: 10n, usdcBack: 20n, tag: "first" };
  const b = { size: 10n, usdcBack: 20n, tag: "second" };
  const input = [a, b];
  const r = rankSweepAttempts(input);
  assert.deepEqual(r, [a, b]);
  assert.deepEqual(input, [a, b]); // no in-place mutation
});
