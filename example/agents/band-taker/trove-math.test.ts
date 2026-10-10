// Unit tests for trove-math.ts — the pure decision logic behind the Liquity
// trove liquidation watcher. Run:
//   node --import tsx --test example/agents/band-taker/trove-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  ICR_NO_DEBT,
  RATIO_ONE,
  collGasCompensation,
  computeIcr,
  estPayout,
  icrToLog,
  icrWarns,
  liquidationVerdict,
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
