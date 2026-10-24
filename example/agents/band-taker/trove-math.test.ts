// Unit tests for trove-math.ts — the pure decision logic behind the Liquity
// trove liquidation watcher. Run:
//   node --import tsx --test example/agents/band-taker/trove-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { parseUnits } from "viem";
import {
  ICR_NO_DEBT,
  RATIO_ONE,
  collGasCompensation,
  computeIcr,
  estPayout,
  icrToLog,
  icrWarns,
  liquidationVerdict,
  parseTroveTargets,
  gateNeedsSample,
  selectFireList,
  type LiquitySystemState,
  type TroveRow,
} from "./trove-math.js";

const MCR = (11n * RATIO_ONE) / 10n; // 1.1e18 — Liquity v1 minimum
const CCR = (15n * RATIO_ONE) / 10n; // 1.5e18 — recovery-mode threshold
const PRICE = 3000n * RATIO_ONE; // $3,000/ETH in Liquity's 1e18 scale
const GAS_COMP_EUSD = 200n * RATIO_ONE; // LUSD_GAS_COMPENSATION

const A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;
const B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as const;
const C = "0xcccccccccccccccccccccccccccccccccccccccc" as const;

function sys(partial: Partial<LiquitySystemState>): LiquitySystemState {
  return {
    mcr: MCR,
    ccr: CCR,
    tcr: 2n * RATIO_ONE, // healthy system by default
    recoveryMode: false,
    spOffsetEusdWei: 125_000n * RATIO_ONE,
    ownerCount: 5,
    ...partial,
  };
}

function row(partial: Partial<TroveRow>): TroveRow {
  return {
    borrower: A,
    label: "trove-a",
    icr: 2n * RATIO_ONE,
    collWei: 10n * RATIO_ONE,
    debtWei: 15_000n * RATIO_ONE,
    ...partial,
  };
}

test("computeIcr: coll*price/debt, sentinel on zero debt", () => {
  // 10 ETH at $3000 = $30,000 coll / $15,000 debt -> ICR 2.0.
  assert.equal(computeIcr(10n * RATIO_ONE, 15_000n * RATIO_ONE, PRICE), 2n * RATIO_ONE);
  // Matches the live devnet read (2026-10-10): 332.0793 ETH coll, 306,217 eUSD
  // debt, price 2971.7253 -> getCurrentICR 3.2227099526034263e18.
  assert.equal(
    computeIcr(332_079_322_388_817_942_083n, 306_216_988_808_244_229_347_258n, 2_971_725_340_770_000_000_000n),
    3_222_709_952_603_426_323n,
  );
  assert.equal(computeIcr(10n * RATIO_ONE, 0n, PRICE), ICR_NO_DEBT);
  assert.equal(computeIcr(0n, 15_000n * RATIO_ONE, PRICE), 0n);
});

test("liquidationVerdict — normal mode: ICR < MCR only, no owner guard", () => {
  const s = sys({ tcr: 2n * RATIO_ONE, recoveryMode: false, ownerCount: 1 });
  // Even the last trove dies in normal mode — the owner-count guard lives
  // only in _liquidateRecoveryMode.
  assert.equal(
    liquidationVerdict(row({ icr: MCR - 1n }), s),
    "liquidatable",
  );
  assert.equal(liquidationVerdict(row({ icr: MCR }), s), "above-bound");
  assert.equal(liquidationVerdict(row({ icr: 2n * RATIO_ONE }), s), "above-bound");
  // ICR <= 100% (deep underwater) is still normal-mode liquidatable.
  assert.equal(liquidationVerdict(row({ icr: RATIO_ONE / 2n }), s), "liquidatable");
});

test("liquidationVerdict — normal mode: no-debt rows never fire", () => {
  const s = sys({ tcr: 2n * RATIO_ONE, recoveryMode: false });
  assert.equal(
    liquidationVerdict(row({ icr: ICR_NO_DEBT, debtWei: 0n }), s),
    "no-debt",
  );
  // A stale env-listed trove with ICR sentinel but 0 debt is skipped, not fired.
  assert.equal(
    liquidationVerdict(row({ icr: 0n, debtWei: 0n, collWei: 0n }), s),
    "no-debt",
  );
});

test("liquidationVerdict — recovery mode: last trove is protected", () => {
  const s = sys({ tcr: (14n * RATIO_ONE) / 10n, recoveryMode: true, ownerCount: 1 });
  assert.equal(
    liquidationVerdict(row({ icr: MCR - 1n }), s),
    "last-trove",
  );
  // Two owners lift the guard.
  assert.equal(
    liquidationVerdict(row({ icr: MCR - 1n }), sys({ ...s, ownerCount: 2 })),
    "liquidatable",
  );
});

test("liquidationVerdict — recovery mode: ICR < MCR always liquidatable", () => {
  const s = sys({ tcr: (14n * RATIO_ONE) / 10n, recoveryMode: true });
  // Below 100%: pure redistribution, no SP needed.
  assert.equal(
    liquidationVerdict(row({ icr: RATIO_ONE - 1n }), s),
    "liquidatable",
  );
  // 100–110%: offset+redistribute — also unconditional.
  assert.equal(
    liquidationVerdict(row({ icr: MCR - 1n }), s),
    "liquidatable",
  );
  // Even with an empty Stability Pool the ICR<MCR paths still work.
  assert.equal(
    liquidationVerdict(
      row({ icr: MCR - 1n }),
      sys({ ...s, spOffsetEusdWei: 0n }),
    ),
    "liquidatable",
  );
});

test("liquidationVerdict — recovery mode: [MCR,TCR) needs SP capacity", () => {
  const s = sys({ tcr: (14n * RATIO_ONE) / 10n, recoveryMode: true });
  // ICR 1.2 in [MCR=1.1, TCR=1.4): liquidatable only while the whole debt
  // fits the pool's offset capacity.
  const mid = row({ icr: (12n * RATIO_ONE) / 10n, debtWei: 100_000n * RATIO_ONE });
  assert.equal(liquidationVerdict(mid, s), "liquidatable");
  assert.equal(
    liquidationVerdict(mid, sys({ ...s, spOffsetEusdWei: 99_999n * RATIO_ONE })),
    "sp-capacity",
  );
  // Debt exactly at capacity is fine (entireTroveDebt <= LUSDInSPForOffsets).
  assert.equal(
    liquidationVerdict(mid, sys({ ...s, spOffsetEusdWei: 100_000n * RATIO_ONE })),
    "liquidatable",
  );
});

test("liquidationVerdict — recovery mode: ICR >= TCR is out of scope", () => {
  const s = sys({ tcr: (14n * RATIO_ONE) / 10n, recoveryMode: true });
  assert.equal(
    liquidationVerdict(row({ icr: (14n * RATIO_ONE) / 10n }), s),
    "above-bound",
  );
  assert.equal(
    liquidationVerdict(row({ icr: 2n * RATIO_ONE }), s),
    "above-bound",
  );
});

test("liquidationVerdict — recovery mode: TCR below MCR keeps ICR<MCR liquidatable", () => {
  // Deep crash: TCR=1.05 < MCR=1.1. A trove at ICR 1.08 is above TCR but
  // below MCR — the code path liquidates it (the ICR<MCR branch ignores TCR).
  const s = sys({ tcr: (105n * RATIO_ONE) / 100n, recoveryMode: true });
  assert.equal(
    liquidationVerdict(row({ icr: (108n * RATIO_ONE) / 100n }), s),
    "liquidatable",
  );
});

test("selectFireList: partition + per-tx cap + self exclusion", () => {
  const s = sys({ tcr: 2n * RATIO_ONE, recoveryMode: false });
  const rows = [
    row({ borrower: A, label: "a", icr: MCR - 1n }), // fires
    row({ borrower: B, label: "b", icr: 2n * RATIO_ONE }), // healthy
    row({ borrower: C, label: "c", icr: MCR - 2n }), // fires
  ];
  const sel = selectFireList(rows, s, 8);
  assert.deepEqual(sel.fire.map((r) => r.borrower), [A, C]);
  assert.deepEqual(
    sel.skips.map((k) => [k.row.label, k.reason]),
    [["b", "above-bound"]],
  );
  // Batch cap pushes the overflow into skips.
  const capped = selectFireList(rows, s, 1);
  assert.deepEqual(capped.fire.map((r) => r.borrower), [A]);
  assert.equal(capped.skips[1]?.reason, "batch-cap");
  // Own EOA never fires even when liquidatable.
  const self = selectFireList(rows, s, 8, new Set([A.toLowerCase()]));
  assert.deepEqual(self.fire.map((r) => r.borrower), [C]);
  assert.equal(self.skips[0]?.reason, "self");
});

test("collGasCompensation / estPayout: 0.5% of coll + 200 eUSD each", () => {
  assert.equal(collGasCompensation(200n * RATIO_ONE), RATIO_ONE); // 1 ETH
  assert.equal(collGasCompensation(199n), 0n); // truncates
  const rows = [
    row({ collWei: 332_079_322_388_817_942_083n }), // genesis trove
    row({ collWei: 10n * RATIO_ONE }),
  ];
  const p = estPayout(rows, GAS_COMP_EUSD);
  assert.equal(p.ethWei, 1_660_396_611_944_089_710n + 50_000_000_000_000_000n);
  assert.equal(p.eusdWei, 400n * RATIO_ONE);
});

test("icrToLog: compact ratio, -1 sentinel for no-debt", () => {
  assert.equal(icrToLog(ICR_NO_DEBT), "-1");
  assert.equal(icrToLog(ICR_NO_DEBT - 1n), "-1");
  // The genesis trove's live ICR pins the format.
  assert.equal(icrToLog(3_222_709_952_603_426_323n), "322270995");
  assert.equal(icrToLog(MCR), "110000000");
  assert.equal(icrToLog(5_000_000_000n), "0"); // truncates, no decimals
});

test("icrWarns: only non-liquidatable rows inside the warn bound", () => {
  const warn = (13n * RATIO_ONE) / 10n; // 1.3
  const s = sys({ tcr: 2n * RATIO_ONE, recoveryMode: false });
  // ICR 1.25: above MCR but inside the warn band.
  assert.equal(icrWarns(row({ icr: (125n * RATIO_ONE) / 100n }), s, warn), true);
  // At/above the warn bound: healthy, no warn.
  assert.equal(icrWarns(row({ icr: warn }), s, warn), false);
  assert.equal(icrWarns(row({ icr: 2n * RATIO_ONE }), s, warn), false);
  // Already liquidatable: the fire path reports it, not the warn.
  assert.equal(icrWarns(row({ icr: MCR - 1n }), s, warn), false);
  // No debt: never warns.
  assert.equal(icrWarns(row({ icr: RATIO_ONE, debtWei: 0n }), s, warn), false);
});

test("icrWarns — recovery mode: last-trove warns only when underwater", () => {
  const warn = (16n * RATIO_ONE) / 10n;
  const s = sys({
    tcr: (14n * RATIO_ONE) / 10n,
    recoveryMode: true,
    ownerCount: 1,
  });
  // A healthy last trove (ICR 3.0) is protected but NOT warning-worthy —
  // the guard is a system property, not a risk signal on this trove.
  assert.equal(icrWarns(row({ icr: 3n * RATIO_ONE }), s, warn), false);
  // An underwater last trove (ICR 0.9 < MCR) would liquidate but for the
  // guard — that IS worth an edge-triggered line.
  assert.equal(icrWarns(row({ icr: (9n * RATIO_ONE) / 10n }), s, warn), true);
  // Inside the band but above MCR also warns (approaching, protected).
  assert.equal(icrWarns(row({ icr: (12n * RATIO_ONE) / 10n }), s, warn), true);
});

test("icrWarns — recovery mode: bound is TCR, sp-capacity always warns", () => {
  const warn = (16n * RATIO_ONE) / 10n; // 1.6
  const s = sys({ tcr: (14n * RATIO_ONE) / 10n, recoveryMode: true });
  // ICR 1.5 >= TCR(1.4) and inside warn band 1.6 → warns.
  assert.equal(icrWarns(row({ icr: (15n * RATIO_ONE) / 10n }), s, warn), true);
  // ICR >= warn bound → healthy.
  assert.equal(icrWarns(row({ icr: 2n * RATIO_ONE }), s, warn), false);
  // sp-capacity: inside the bound but pool-blocked — always worth a warn.
  assert.equal(
    icrWarns(
      row({ icr: (12n * RATIO_ONE) / 10n, debtWei: 200_000n * RATIO_ONE }),
      s,
      warn,
    ),
    true,
  );
});

test("liquidationVerdict: boundary ICR exactly at MCR / TCR", () => {
  // icr == MCR is not liquidatable in either mode (strict <).
  assert.equal(
    liquidationVerdict(row({ icr: MCR }), sys({ recoveryMode: false })),
    "above-bound",
  );
  const s = sys({ tcr: (14n * RATIO_ONE) / 10n, recoveryMode: true });
  // icr == MCR in recovery: falls into the [MCR,TCR) branch — needs SP room.
  assert.equal(
    liquidationVerdict(row({ icr: MCR, debtWei: 100_000n * RATIO_ONE }), s),
    "liquidatable",
  );
  // icr == TCR is out of scope.
  assert.equal(
    liquidationVerdict(row({ icr: s.tcr }), s),
    "above-bound",
  );
});

test("computeIcr: degenerate inputs", () => {
  // Price of zero collapses every ICR to 0 — everything reads as liquidatable;
  // the caller's oracle is live, but the math itself must not divide weirdly.
  assert.equal(computeIcr(10n * RATIO_ONE, 15_000n * RATIO_ONE, 0n), 0n);
  // Zero collateral with real debt -> ICR 0 (maximally liquidatable).
  assert.equal(computeIcr(0n, 1n, PRICE), 0n);
  // Integer division truncates: coll*price just under one debt unit -> 0.
  assert.equal(computeIcr(1n, 3n * RATIO_ONE, RATIO_ONE), 0n);
  // Negative debt is treated like zero (closed row shape).
  assert.equal(computeIcr(10n * RATIO_ONE, -5n, PRICE), ICR_NO_DEBT);
  // Max-uint collateral stays exact under the product.
  assert.equal(
    computeIcr(ICR_NO_DEBT, RATIO_ONE, RATIO_ONE),
    ICR_NO_DEBT,
  );
});

test("liquidationVerdict — normal mode: deeper edge cases", () => {
  const s = sys({ tcr: 2n * RATIO_ONE, recoveryMode: false });
  // ICR 0 (zero collateral, real debt) — the cheapest possible liquidation.
  assert.equal(
    liquidationVerdict(row({ icr: 0n, collWei: 0n }), s),
    "liquidatable",
  );
  // ownerCount 0 (system reports no troves — a stale row) still liquidates
  // in normal mode: there is no owner guard on this path.
  assert.equal(
    liquidationVerdict(row({ icr: MCR - 1n }), sys({ ...s, ownerCount: 0 })),
    "liquidatable",
  );
  // The no-debt check runs before the ICR comparison — a sentinel-ICR row
  // with debt 0 must not fire even though ICR_NO_DEBT > MCR would read as
  // merely above-bound.
  assert.equal(
    liquidationVerdict(row({ icr: 0n, debtWei: 0n }), s),
    "no-debt",
  );
});

test("liquidationVerdict — recovery mode: precedence of the guards", () => {
  const s = sys({
    tcr: (14n * RATIO_ONE) / 10n,
    recoveryMode: true,
    ownerCount: 1,
    spOffsetEusdWei: 0n, // empty pool
  });
  // last-trove wins over every other branch — even with no debt (no-debt
  // still wins: the debt check precedes everything).
  assert.equal(
    liquidationVerdict(row({ icr: MCR - 1n }), s),
    "last-trove",
  );
  assert.equal(
    liquidationVerdict(row({ debtWei: 0n }), s),
    "no-debt",
  );
  // With 2+ owners, ICR<MCR fires even on an empty SP — offset+redistribute
  // does not need pool capacity.
  assert.equal(
    liquidationVerdict(row({ icr: MCR - 1n }), sys({ ...s, ownerCount: 2 })),
    "liquidatable",
  );
  // ownerCount 0 is treated like 1 — the guard only lifts past a single trove.
  assert.equal(
    liquidationVerdict(row({ icr: MCR - 1n }), sys({ ...s, ownerCount: 0 })),
    "last-trove",
  );
});

test("liquidationVerdict: recoveryMode flag is authoritative, not TCR<CCR", () => {
  // The caller computes the flag once per block and logs the transition;
  // the verdict must use the flag as passed, not recompute from tcr/ccr.
  // A state that *looks* recovered (tcr >= ccr) but is flagged recovery
  // still applies recovery rules.
  const flagged = sys({
    tcr: 2n * RATIO_ONE,
    recoveryMode: true,
    ownerCount: 2,
  });
  const mid = row({ icr: (12n * RATIO_ONE) / 10n, debtWei: 200_000n * RATIO_ONE });
  assert.equal(liquidationVerdict(mid, flagged), "sp-capacity");
  // Same numbers flagged normal: above-bound (MCR 1.1 < ICR 1.2).
  assert.equal(
    liquidationVerdict(mid, sys({ ...flagged, recoveryMode: false })),
    "above-bound",
  );
});

test("selectFireList: order, cap semantics, exclusion edge cases", () => {
  const s = sys({ tcr: 2n * RATIO_ONE, recoveryMode: false });
  // Fire order follows input order (the contract batch processes in order —
  // sequence order can matter for TCR re-evaluation).
  const rows = [
    row({ borrower: C, label: "c", icr: MCR - 3n }),
    row({ borrower: B, label: "b", icr: MCR - 2n }),
    row({ borrower: A, label: "a", icr: MCR - 1n }),
  ];
  const sel = selectFireList(rows, s, 2);
  assert.deepEqual(sel.fire.map((r) => r.borrower), [C, B]);
  assert.equal(sel.skips[0]?.reason, "batch-cap");
  assert.equal(sel.skips[0]?.row.label, "a");

  // Exclude matching is lowercase on both sides — a checksum-cased env row
  // still matches a lowercase exclusion entry, and vice versa.
  const mixed = row({
    borrower: "0xAbCdEf000000000000000000000000000000dEaD",
    icr: MCR - 1n,
  });
  const ex = selectFireList(
    [mixed],
    s,
    8,
    new Set(["0xabcdef000000000000000000000000000000dead"]),
  );
  assert.equal(ex.fire.length, 0);
  assert.equal(ex.skips[0]?.reason, "self");

  // Exclusion that matches nothing changes nothing.
  const none = selectFireList(rows, s, 8, new Set(["0xdeadbeef"]));
  assert.equal(none.fire.length, 3);
  assert.equal(none.skips.length, 0);

  // Empty input: nothing fires, nothing skipped.
  const empty = selectFireList([], s, 8);
  assert.equal(empty.fire.length, 0);
  assert.equal(empty.skips.length, 0);

  // Cap larger than the list: everything fires, no batch-cap skips.
  const wide = selectFireList(rows, s, 99);
  assert.equal(wide.fire.length, 3);
  assert.equal(wide.skips.length, 0);
});

test("selectFireList — recovery mode: skip reasons carry the verdict", () => {
  const s = sys({
    tcr: (14n * RATIO_ONE) / 10n,
    recoveryMode: true,
    spOffsetEusdWei: 100_000n * RATIO_ONE,
  });
  const rows = [
    row({ borrower: A, label: "a", icr: MCR - 1n }), // liquidatable
    row({ borrower: B, label: "b", icr: (12n * RATIO_ONE) / 10n, debtWei: 200_000n * RATIO_ONE }), // sp-capacity
    row({ borrower: C, label: "c", icr: 2n * RATIO_ONE }), // above-bound
  ];
  const sel = selectFireList(rows, s, 8);
  assert.deepEqual(sel.fire.map((r) => r.borrower), [A]);
  assert.deepEqual(
    sel.skips.map((k) => [k.row.label, k.reason]),
    [
      ["b", "sp-capacity"],
      ["c", "above-bound"],
    ],
  );
});

test("estPayout: degenerate batches", () => {
  // Empty batch: zero of each — the fire path never calls this with []
  // but the math must not produce NaN-shaped surprises.
  assert.deepEqual(estPayout([], GAS_COMP_EUSD), { ethWei: 0n, eusdWei: 0n });
  // A deployment whose LUSD_GAS_COMPENSATION differs still scales by count.
  const p = estPayout([row({}), row({})], 250n * RATIO_ONE);
  assert.equal(p.eusdWei, 500n * RATIO_ONE);
});

test("icrToLog: boundary around the sentinel", () => {
  // Just under the sentinel still logs the huge number (it's a real, if
  // absurd, ICR — e.g. dust debt); only the top two values clamp to "-1".
  assert.equal(
    icrToLog(ICR_NO_DEBT - 2n),
    ((ICR_NO_DEBT - 2n) / 10n ** 10n).toString(),
  );
  // Exactly 1e18 -> "100000000" (1.0 * 1e8).
  assert.equal(icrToLog(RATIO_ONE), "100000000");
  assert.equal(icrToLog(0n), "0");
});

test("icrWarns: boundary at the warn bound and at MCR", () => {
  const warn = (13n * RATIO_ONE) / 10n;
  const s = sys({ tcr: 2n * RATIO_ONE, recoveryMode: false });
  // icr exactly at MCR: not liquidatable (strict <) but inside the band —
  // this is the closest a healthy trove can sit, so it warns.
  assert.equal(icrWarns(row({ icr: MCR }), s, warn), true);
  // icr one wei under the warn bound: warns; at the bound: silent.
  assert.equal(icrWarns(row({ icr: warn - 1n }), s, warn), true);
  assert.equal(icrWarns(row({ icr: warn }), s, warn), false);
});

test("parseTroveTargets: auto forms", () => {
  for (const raw of [undefined, "", "auto", "AUTO", " auto ", "AuTo"]) {
    assert.deepEqual(parseTroveTargets(raw), { mode: "auto" }, `raw=${raw}`);
  }
});

test("parseTroveTargets: comma list — trim, empty slots, labels", () => {
  const cfg = parseTroveTargets(` ${A},,${B} , `);
  assert.equal(cfg.mode, "static");
  if (cfg.mode !== "static") return;
  assert.equal(cfg.targets.length, 2);
  assert.equal(cfg.targets[0]?.borrower, A);
  assert.equal(cfg.targets[1]?.borrower, B);
  // Labels default to the short form.
  assert.equal(cfg.targets[0]?.label, `${A.slice(0, 6)}…${A.slice(-4)}`);
});

test("parseTroveTargets: JSON array of strings and objects", () => {
  const strs = parseTroveTargets(`["${A}","${B}"]`);
  assert.equal(strs.mode, "static");
  if (strs.mode !== "static") return;
  assert.equal(strs.targets.length, 2);
  assert.equal(strs.targets[1]?.borrower, B);

  const objs = parseTroveTargets(
    `[{"borrower":"${A}","label":"genesis"},{"borrower":"${B}"}]`,
  );
  if (objs.mode !== "static") assert.fail("expected static");
  assert.equal(objs.targets[0]?.label, "genesis");
  // Missing label falls back to the short address form.
  assert.equal(objs.targets[1]?.label, `${B.slice(0, 6)}…${B.slice(-4)}`);
});

test("parseTroveTargets: {user,label} alias (LIQ_WATCH_TARGETS shape)", () => {
  // The ops docs and the Aave watcher's env use `user` for the address key —
  // a target file copied between the two watchers must still resolve.
  const cfg = parseTroveTargets(
    `[{"user":"${A}","label":"mine"},{"user":"${B}"}]`,
  );
  if (cfg.mode !== "static") assert.fail("expected static");
  assert.equal(cfg.targets[0]?.borrower, A);
  assert.equal(cfg.targets[0]?.label, "mine");
  assert.equal(cfg.targets[1]?.borrower, B);
  assert.equal(cfg.targets[1]?.label, `${B.slice(0, 6)}…${B.slice(-4)}`);
  // borrower wins when both keys are present.
  const both = parseTroveTargets(`[{"user":"${A}","borrower":"${B}"}]`);
  if (both.mode !== "static") assert.fail("expected static");
  assert.equal(both.targets[0]?.borrower, B);
  // An object with neither key fails fast — never silently watches nobody.
  assert.throws(() => parseTroveTargets(`[{"label":"orphan"}]`));
});

test("parseTroveTargets: empty JSON array is a valid empty static list", () => {
  const cfg = parseTroveTargets("[]");
  assert.equal(cfg.mode, "static");
  if (cfg.mode !== "static") return;
  assert.equal(cfg.targets.length, 0);
});

test("parseTroveTargets: malformed input throws, never silently auto", () => {
  // A typo'd JSON array must not degrade into auto mode (watching every
  // trove) or an empty target list — it fails fast at startup.
  assert.throws(() => parseTroveTargets('["0xnothex'));
  assert.throws(() => parseTroveTargets("[{]"));
});

// gateNeedsSample — the adaptive-sampling trigger. The calm path must stay
// cheap (2 reads) without ever thinning when a trove could be liquidatable.
test("gateNeedsSample: calm band stays thinned", () => {
  const flags = {
    ownerCountChanged: false,
    recoveryMode: false,
    tcrBelowCcr: false,
    enumerationCapped: false,
    ownersPresent: true,
  };
  // minIcr exactly at the band is NOT inside it — still thinned.
  assert.equal(gateNeedsSample(parseUnits("1.3", 18), parseUnits("1.3", 18), flags), false);
  assert.equal(gateNeedsSample(parseUnits("3.5", 18), parseUnits("1.3", 18), flags), false);
});

test("gateNeedsSample: minIcr below band triggers a full sample", () => {
  const flags = {
    ownerCountChanged: false,
    recoveryMode: false,
    tcrBelowCcr: false,
    enumerationCapped: false,
    ownersPresent: true,
  };
  assert.equal(gateNeedsSample(parseUnits("1.29", 18), parseUnits("1.3", 18), flags), true);
  assert.equal(gateNeedsSample(parseUnits("1.05", 18), parseUnits("1.3", 18), flags), true);
});

test("gateNeedsSample: roster/system changes always resample", () => {
  const calm = parseUnits("3.5", 18);
  const band = parseUnits("1.3", 18);
  // Owner count changed — an unseen trove may be liquidatable.
  assert.equal(
    gateNeedsSample(calm, band, {
      ownerCountChanged: true,
      recoveryMode: false,
      tcrBelowCcr: false,
      enumerationCapped: false,
      ownersPresent: true,
    }),
    true,
  );
  // Recovery mode never thins.
  assert.equal(
    gateNeedsSample(calm, band, {
      ownerCountChanged: false,
      recoveryMode: true,
      tcrBelowCcr: false,
      enumerationCapped: false,
      ownersPresent: true,
    }),
    true,
  );
  // Empty cache with live owners — nothing to gate on.
  assert.equal(
    gateNeedsSample(undefined, band, {
      ownerCountChanged: false,
      recoveryMode: false,
      tcrBelowCcr: false,
      enumerationCapped: false,
      ownersPresent: true,
    }),
    true,
  );
  // Empty cache and no owners — nothing to read anyway.
  assert.equal(
    gateNeedsSample(undefined, band, {
      ownerCountChanged: false,
      recoveryMode: false,
      tcrBelowCcr: false,
      enumerationCapped: false,
      ownersPresent: false,
    }),
    false,
  );
});

test("gateNeedsSample: TCR under CCR resamples even with calm cached ICRs", () => {
  // Entering recovery makes ICR in [MCR, TCR) liquidatable — a set the
  // normal-mode slow band does not cover.
  assert.equal(
    gateNeedsSample(parseUnits("3.5", 18), parseUnits("1.3", 18), {
      ownerCountChanged: false,
      recoveryMode: false,
      tcrBelowCcr: true,
      enumerationCapped: false,
      ownersPresent: true,
    }),
    true,
  );
});

test("gateNeedsSample: capped auto enumeration never thins", () => {
  assert.equal(
    gateNeedsSample(parseUnits("3.5", 18), parseUnits("1.3", 18), {
      ownerCountChanged: false,
      recoveryMode: false,
      tcrBelowCcr: false,
      enumerationCapped: true,
      ownersPresent: true,
    }),
    true,
  );
});
