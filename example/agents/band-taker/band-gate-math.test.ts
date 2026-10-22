// Unit tests for band-gate-math.ts — the same-band revert brake
// (ARB_BAND_REVERT_COOLDOWN_BLOCKS) and the observed-margin floor
// (SEND_MIN_NET_USD). Run:
//   node --import tsx --test example/agents/band-taker/band-gate-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  bandCooled,
  bandFloorUsd8,
  bandGateInit,
  bandGateRecord,
  bandKeyOf,
  bandKeysOf,
  bandNeutralSend,
  gateBandPlans,
} from "./band-gate-math.js";

const PAIR_D = { base: "WETH", buy: "vA", sell: "vB" };
const EDGE_D = { base: "WETH", venue: "vA", direction: "buy" };

// ---- bandKeyOf --------------------------------------------------------------

test("bandKeyOf: pair -> pair:<base>:<buy>><sell>", () => {
  assert.equal(bandKeyOf("pair", PAIR_D), "pair:WETH:vA>vB");
});

test("bandKeyOf: sweep -> sweep:<base>:<buy>><sell>", () => {
  assert.equal(bandKeyOf("sweep", PAIR_D), "sweep:WETH:vA>vB");
});

test("bandKeyOf: edge -> edge:<base>:<venue>:<direction>", () => {
  assert.equal(bandKeyOf("edge", EDGE_D), "edge:WETH:vA:buy");
});

test("bandKeyOf: pair and sweep on the same venues are different bands", () => {
  assert.notEqual(bandKeyOf("pair", PAIR_D), bandKeyOf("sweep", PAIR_D));
});

test("bandKeyOf: non-band kinds return undefined", () => {
  for (const kind of ["stable", "lst-carry", "slow", "lst-exit", "x"]) {
    assert.equal(bandKeyOf(kind, PAIR_D), undefined);
    assert.equal(bandKeyOf(kind, EDGE_D), undefined);
  }
});

test("bandKeyOf: missing fields return undefined", () => {
  assert.equal(bandKeyOf("pair", undefined), undefined);
  assert.equal(bandKeyOf("pair", {}), undefined);
  assert.equal(bandKeyOf("pair", { base: "WETH" }), undefined);
  assert.equal(bandKeyOf("pair", { base: "WETH", buy: "vA" }), undefined);
  assert.equal(bandKeyOf("edge", { base: "WETH", venue: "vA" }), undefined);
  assert.equal(
    bandKeyOf("edge", { base: "WETH", direction: "buy" }),
    undefined,
  );
  // non-string fields don't accidentally key
  assert.equal(bandKeyOf("pair", { base: 1, buy: "vA", sell: "vB" }), undefined);
  assert.equal(
    bandKeyOf("edge", { base: "WETH", venue: "vA", direction: 5 }),
    undefined,
  );
});

test("bandKeyOf: extra fields (leg/phase/venue) don't disturb the key", () => {
  assert.equal(
    bandKeyOf("pair", { ...PAIR_D, leg: "pair", phase: "entry", venue: "vA" }),
    "pair:WETH:vA>vB",
  );
});

// ---- bandKeysOf -------------------------------------------------------------

test("bandKeysOf: single send derives one key", () => {
  assert.deepEqual(bandKeysOf("pair", PAIR_D), ["pair:WETH:vA>vB"]);
});

test("bandKeysOf: detail.bands wins over the derived single key", () => {
  const bands = ["pair:WETH:vA>vB", "pair:WETH:vC>vD"];
  assert.deepEqual(bandKeysOf("pair", { ...PAIR_D, bands }), bands);
});

test("bandKeysOf: detail.bands=[] suppresses the derived key", () => {
  assert.deepEqual(bandKeysOf("pair", { ...PAIR_D, bands: [] }), []);
});

test("bandKeysOf: non-band kind -> empty", () => {
  assert.deepEqual(bandKeysOf("slow", PAIR_D), []);
  assert.deepEqual(bandKeysOf("pair", undefined), []);
});

// ---- bandNeutralSend --------------------------------------------------------

test("bandNeutralSend: lst-exit is neutral either way", () => {
  assert.equal(bandNeutralSend("lst-exit", {}, true), true);
  assert.equal(bandNeutralSend("lst-exit", {}, false), true);
});

test("bandNeutralSend: slow non-buy phases are neutral, buy is not", () => {
  assert.equal(bandNeutralSend("slow", { phase: "sell" }, true), true);
  assert.equal(bandNeutralSend("slow", { phase: "redeem" }, false), true);
  assert.equal(bandNeutralSend("slow", { phase: "buy" }, true), false);
  assert.equal(bandNeutralSend("slow", { phase: "buy" }, false), false);
  assert.equal(bandNeutralSend("slow", {}, true), false);
});

test("bandNeutralSend: sweep leg-1 buy SUCCESS is mid-trip neutral", () => {
  const d = { ...PAIR_D, phase: "buy" };
  assert.equal(bandNeutralSend("sweep", d, true), true);
  // ...but the same leg REVERTING is a band loss
  assert.equal(bandNeutralSend("sweep", d, false), false);
  // ...and every other sweep phase records normally
  assert.equal(bandNeutralSend("sweep", { ...PAIR_D, phase: "sell" }, true), false);
  assert.equal(bandNeutralSend("sweep", { ...PAIR_D, phase: "rescue" }, false), false);
  assert.equal(bandNeutralSend("sweep", { ...PAIR_D, phase: "unwind" }, true), false);
});

test("bandNeutralSend: pair and edge always record", () => {
  for (const success of [true, false]) {
    assert.equal(bandNeutralSend("pair", PAIR_D, success), false);
    assert.equal(bandNeutralSend("edge", EDGE_D, success), false);
  }
});

// ---- bandGateRecord ---------------------------------------------------------

test("bandGateRecord: revert sets cooldown until = block + cooldownBlocks", () => {
  const st = bandGateInit();
  bandGateRecord(st, ["pair:WETH:vA>vB"], {
    success: false,
    block: 100n,
    cooldownBlocks: 30n,
    expectedUsd8: 0n,
  });
  assert.equal(st.cooldownUntil.get("pair:WETH:vA>vB"), 130n);
});

test("bandGateRecord: returns the keys whose cooldown moved", () => {
  const st = bandGateInit();
  const cooled = bandGateRecord(st, ["k1", "k2"], {
    success: false,
    block: 10n,
    cooldownBlocks: 30n,
    expectedUsd8: 0n,
  });
  assert.deepEqual(cooled.sort(), ["k1", "k2"]);
  // a shorter later window does not extend the entry and is not reported
  const again = bandGateRecord(st, ["k1"], {
    success: false,
    block: 11n,
    cooldownBlocks: 5n,
    expectedUsd8: 0n,
  });
  assert.deepEqual(again, []);
  assert.equal(st.cooldownUntil.get("k1"), 40n);
  // a longer later window extends it
  const longer = bandGateRecord(st, ["k1"], {
    success: false,
    block: 20n,
    cooldownBlocks: 30n,
    expectedUsd8: 0n,
  });
  assert.deepEqual(longer, ["k1"]);
  assert.equal(st.cooldownUntil.get("k1"), 50n);
});

test("bandGateRecord: cooldownBlocks=0 sets no cooldown but still records floor", () => {
  const st = bandGateInit();
  const cooled = bandGateRecord(st, ["pair:WETH:vA>vB"], {
    success: false,
    block: 100n,
    cooldownBlocks: 0n,
    expectedUsd8: 5_000n,
  });
  assert.deepEqual(cooled, []);
  assert.equal(st.cooldownUntil.size, 0);
  assert.equal(st.minNetUsd8.get("pair:WETH:vA>vB"), 5_000n);
});

test("bandGateRecord: floor ratchets up only", () => {
  const st = bandGateInit();
  const k = "pair:WETH:vA>vB";
  bandGateRecord(st, [k], {
    success: false, block: 1n, cooldownBlocks: 0n, expectedUsd8: 8_000n,
  });
  bandGateRecord(st, [k], {
    success: false, block: 2n, cooldownBlocks: 0n, expectedUsd8: 3_000n,
  });
  assert.equal(st.minNetUsd8.get(k), 8_000n);
  bandGateRecord(st, [k], {
    success: false, block: 3n, cooldownBlocks: 0n, expectedUsd8: 9_000n,
  });
  assert.equal(st.minNetUsd8.get(k), 9_000n);
});

test("bandGateRecord: multi-key revert cools every key but ratchets NO floor", () => {
  const st = bandGateInit();
  const keys = ["pair:WETH:vA>vB", "pair:WETH:vC>vD"];
  bandGateRecord(st, keys, {
    success: false,
    block: 50n,
    cooldownBlocks: 30n,
    expectedUsd8: 20_000n, // the bundle's COMBINED net — unattributable
  });
  assert.equal(st.cooldownUntil.get(keys[0]), 80n);
  assert.equal(st.cooldownUntil.get(keys[1]), 80n);
  assert.equal(st.minNetUsd8.size, 0);
});

test("bandGateRecord: success clears cooldown and floor for every key", () => {
  const st = bandGateInit();
  const k = "pair:WETH:vA>vB";
  bandGateRecord(st, [k], {
    success: false, block: 1n, cooldownBlocks: 30n, expectedUsd8: 7_000n,
  });
  const cooled = bandGateRecord(st, [k], {
    success: true, block: 2n, cooldownBlocks: 30n, expectedUsd8: 0n,
  });
  assert.deepEqual(cooled, []);
  assert.equal(st.cooldownUntil.size, 0);
  assert.equal(st.minNetUsd8.size, 0);
});

// ---- bandCooled -------------------------------------------------------------

test("bandCooled: half-open window — inside at until-1, open at until", () => {
  const st = bandGateInit();
  const k = "pair:WETH:vA>vB";
  bandGateRecord(st, [k], {
    success: false, block: 100n, cooldownBlocks: 30n, expectedUsd8: 0n,
  });
  assert.equal(bandCooled(st, [k], 100n), true);
  assert.equal(bandCooled(st, [k], 129n), true);
  assert.equal(bandCooled(st, [k], 130n), false);
});

test("bandCooled: unknown and empty keys never cool", () => {
  const st = bandGateInit();
  assert.equal(bandCooled(st, ["never-seen"], 0n), false);
  assert.equal(bandCooled(st, [], 0n), false);
});

test("bandCooled: any cooled key cools the whole multi-key set", () => {
  const st = bandGateInit();
  bandGateRecord(st, ["hot"], {
    success: false, block: 10n, cooldownBlocks: 30n, expectedUsd8: 0n,
  });
  assert.equal(bandCooled(st, ["cold", "hot"], 15n), true);
  assert.equal(bandCooled(st, ["cold", "hot"], 40n), false);
});

// ---- bandFloorUsd8 ----------------------------------------------------------

test("bandFloorUsd8: no observation -> the static floor", () => {
  const st = bandGateInit();
  assert.equal(bandFloorUsd8(st, ["k"], 100n), 100n);
  assert.equal(bandFloorUsd8(st, ["k"], 0n), 0n);
});

test("bandFloorUsd8: observed margin beats the static floor by +1 (strictly)", () => {
  const st = bandGateInit();
  bandGateRecord(st, ["k"], {
    success: false, block: 1n, cooldownBlocks: 0n, expectedUsd8: 500n,
  });
  assert.equal(bandFloorUsd8(st, ["k"], 100n), 501n);
  assert.equal(bandFloorUsd8(st, ["k"], 600n), 600n); // static still wins when bigger
});

test("bandFloorUsd8: observed floor applies even with the static knob off", () => {
  const st = bandGateInit();
  bandGateRecord(st, ["k"], {
    success: false, block: 1n, cooldownBlocks: 0n, expectedUsd8: 500n,
  });
  assert.equal(bandFloorUsd8(st, ["k"], 0n), 501n);
});

test("bandFloorUsd8: multi-key plan takes the highest observation", () => {
  const st = bandGateInit();
  bandGateRecord(st, ["a"], {
    success: false, block: 1n, cooldownBlocks: 0n, expectedUsd8: 300n,
  });
  bandGateRecord(st, ["b"], {
    success: false, block: 1n, cooldownBlocks: 0n, expectedUsd8: 900n,
  });
  assert.equal(bandFloorUsd8(st, ["a", "b"], 0n), 901n);
});

// ---- gateBandPlans ----------------------------------------------------------

const plan = (keys: string[], netUsd8: bigint) => ({ keys, netUsd8 });

test("gateBandPlans: cooled plan drops, others keep trading", () => {
  const st = bandGateInit();
  bandGateRecord(st, ["pair:WETH:vA>vB"], {
    success: false, block: 10n, cooldownBlocks: 30n, expectedUsd8: 0n,
  });
  const r = gateBandPlans(
    [plan(["pair:WETH:vA>vB"], 5000n), plan(["pair:WBTC:vA>vB"], 5000n)],
    (p) => p.keys,
    (p) => p.netUsd8,
    st,
    100n,
    15n,
  );
  assert.equal(r.cooled, 1);
  assert.equal(r.thin, 0);
  assert.deepEqual(r.kept.map((p) => p.keys), [["pair:WBTC:vA>vB"]]);
});

test("gateBandPlans: cooled band re-opens at until", () => {
  const st = bandGateInit();
  bandGateRecord(st, ["k"], {
    success: false, block: 10n, cooldownBlocks: 30n, expectedUsd8: 0n,
  });
  const at = (block: bigint) =>
    gateBandPlans([plan(["k"], 999n)], (p) => p.keys, (p) => p.netUsd8, st, 0n, block)
      .kept.length;
  assert.equal(at(39n), 0);
  assert.equal(at(40n), 1);
});

test("gateBandPlans: static floor skips thin quotes; equal-to-floor passes", () => {
  const st = bandGateInit();
  const r = gateBandPlans(
    [plan(["a"], 99n), plan(["b"], 100n), plan(["c"], 101n)],
    (p) => p.keys,
    (p) => p.netUsd8,
    st,
    100n,
    0n,
  );
  assert.equal(r.thin, 1);
  assert.deepEqual(r.kept.map((p) => p.keys), [["b"], ["c"]]);
});

test("gateBandPlans: observed floor needs a strictly-better quote", () => {
  const st = bandGateInit();
  bandGateRecord(st, ["k"], {
    success: false, block: 1n, cooldownBlocks: 0n, expectedUsd8: 500n,
  });
  // re-quoting at the exact margin that reverted is skipped
  const r = gateBandPlans(
    [plan(["k"], 500n), plan(["k"], 501n)],
    (p) => p.keys,
    (p) => p.netUsd8,
    st,
    0n,
    5n,
  );
  assert.equal(r.thin, 1);
  assert.equal(r.kept.length, 1);
  assert.equal(r.kept[0].netUsd8, 501n);
});

test("gateBandPlans: plans with no band key always keep their own floors", () => {
  const st = bandGateInit();
  const r = gateBandPlans(
    [plan([], 0n)],
    (p) => p.keys,
    (p) => p.netUsd8,
    st,
    1_000_000n,
    0n,
  );
  assert.equal(r.kept.length, 1);
  assert.equal(r.cooled + r.thin, 0);
});

test("gateBandPlans: a bundle drops when ANY constituent is cooled", () => {
  const st = bandGateInit();
  bandGateRecord(st, ["pair:WETH:vA>vB"], {
    success: false, block: 10n, cooldownBlocks: 30n, expectedUsd8: 0n,
  });
  const r = gateBandPlans(
    [plan(["pair:WETH:vA>vB", "pair:WBTC:vA>vB"], 9_999n)],
    (p) => p.keys,
    (p) => p.netUsd8,
    st,
    0n,
    15n,
  );
  assert.equal(r.kept.length, 0);
  assert.equal(r.cooled, 1);
});

test("gateBandPlans: a bundle must beat every constituent's floor", () => {
  const st = bandGateInit();
  bandGateRecord(st, ["a"], {
    success: false, block: 1n, cooldownBlocks: 0n, expectedUsd8: 800n,
  });
  bandGateRecord(st, ["b"], {
    success: false, block: 1n, cooldownBlocks: 0n, expectedUsd8: 200n,
  });
  const r = gateBandPlans(
    [plan(["a", "b"], 800n), plan(["a", "b"], 801n)],
    (p) => p.keys,
    (p) => p.netUsd8,
    st,
    0n,
    5n,
  );
  assert.equal(r.kept.length, 1);
  assert.equal(r.kept[0].netUsd8, 801n);
});

test("gateBandPlans: counters separate cooled from thin in one pass", () => {
  const st = bandGateInit();
  bandGateRecord(st, ["hot"], {
    success: false, block: 1n, cooldownBlocks: 30n, expectedUsd8: 0n,
  });
  bandGateRecord(st, ["floor"], {
    success: false, block: 1n, cooldownBlocks: 0n, expectedUsd8: 500n,
  });
  const r = gateBandPlans(
    [plan(["hot"], 9_999n), plan(["floor"], 500n), plan(["ok"], 1n)],
    (p) => p.keys,
    (p) => p.netUsd8,
    st,
    0n,
    5n,
  );
  assert.equal(r.cooled, 1);
  assert.equal(r.thin, 1);
  assert.deepEqual(r.kept.map((p) => p.keys), [["ok"]]);
});

test("gateBandPlans: full round trip — revert, cool, thin floor, land, re-open", () => {
  const st = bandGateInit();
  const k = "pair:WETH:vA>vB";
  // band reverts at block 100 with a 400-usd8 quote
  bandGateRecord(st, [k], {
    success: false, block: 100n, cooldownBlocks: 30n, expectedUsd8: 400n,
  });
  const keep = (net: bigint, block: bigint) =>
    gateBandPlans([plan([k], net)], (p) => p.keys, (p) => p.netUsd8, st, 100n, block)
      .kept.length;
  assert.equal(keep(9_999n, 110n), 0); // still cooled regardless of margin
  assert.equal(keep(400n, 131n), 0); // window over but margin not better
  assert.equal(keep(401n, 131n), 1); // strictly better re-quotes
  // a landed send re-opens the band entirely: cooldown AND observed floor
  // reset, only the static floor remains
  bandGateRecord(st, [k], {
    success: true, block: 140n, cooldownBlocks: 30n, expectedUsd8: 0n,
  });
  assert.equal(keep(99n, 141n), 0); // still under the static floor
  assert.equal(keep(100n, 141n), 1);
});
