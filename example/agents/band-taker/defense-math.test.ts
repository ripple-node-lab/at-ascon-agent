// Unit tests for defense-math.ts — the pure decision helpers behind
// ARB_PREFLIGHT_CHECK's per-leg probe gating / AtomicRedeem pin plan and the
// ARB_REVERT_TRIP streak breaker. Run:
//   node --import tsx --test example/agents/band-taker/defense-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  atomicPinPlan,
  flashReserveOk,
  isExitSend,
  muteActive,
  revertStreakStep,
  stableProbeGroups,
  type StableLegFlags,
} from "./defense-math.js";
import type { Address } from "viem";

const legs = (over: Partial<StableLegFlags> = {}): StableLegFlags => ({
  redeemEnabled: false,
  slowEnabled: false,
  lstEnabled: false,
  lstArbEnabled: false,
  ...over,
});

// ---- stableProbeGroups ------------------------------------------------------

test("stableProbeGroups: no legs -> nothing stable is probed", () => {
  const plan = stableProbeGroups(legs());
  assert.equal(plan.redeemOrSlow, false);
  assert.equal(plan.lstOn, false);
  assert.equal(plan.atomicOn, false);
});

test("stableProbeGroups: redeem only -> Liquity group + atomic, no lst", () => {
  const plan = stableProbeGroups(legs({ redeemEnabled: true }));
  assert.deepEqual(plan, { redeemOrSlow: true, lstOn: false, atomicOn: true });
});

test("stableProbeGroups: slow only -> Liquity group, no atomic pin or aave", () => {
  // The slow leg is non-atomic: it never flash-borrows and never calls
  // AtomicRedeem, so aavePool/atomic probes must stay off.
  const plan = stableProbeGroups(legs({ slowEnabled: true }));
  assert.deepEqual(plan, { redeemOrSlow: true, lstOn: false, atomicOn: false });
});

test("stableProbeGroups: lst only -> lst group, no Liquity", () => {
  const plan = stableProbeGroups(legs({ lstEnabled: true }));
  assert.deepEqual(plan, { redeemOrSlow: false, lstOn: true, atomicOn: false });
});

test("stableProbeGroups: lst-arb only -> lst group, no Liquity (review case)", () => {
  // A lst-arb-only run must not be blocked by a missing Liquity address.
  const plan = stableProbeGroups(legs({ lstArbEnabled: true }));
  assert.deepEqual(plan, { redeemOrSlow: false, lstOn: true, atomicOn: false });
});

test("stableProbeGroups: redeem + lst-arb -> all groups", () => {
  const plan = stableProbeGroups(
    legs({ redeemEnabled: true, lstArbEnabled: true }),
  );
  assert.deepEqual(plan, { redeemOrSlow: true, lstOn: true, atomicOn: true });
});

test("stableProbeGroups: slow + lst -> both groups, still no atomic", () => {
  const plan = stableProbeGroups(
    legs({ slowEnabled: true, lstEnabled: true }),
  );
  assert.deepEqual(plan, { redeemOrSlow: true, lstOn: true, atomicOn: false });
});

test("stableProbeGroups: all legs on -> all groups", () => {
  const plan = stableProbeGroups(
    legs({
      redeemEnabled: true,
      slowEnabled: true,
      lstEnabled: true,
      lstArbEnabled: true,
    }),
  );
  assert.deepEqual(plan, { redeemOrSlow: true, lstOn: true, atomicOn: true });
});

// ---- atomicPinPlan ----------------------------------------------------------

const CFG = {
  eusd: "0x1000000000000000000000000000000000000001" as Address,
  aavePool: "0x1000000000000000000000000000000000000002" as Address,
  eusdPool: "0x1000000000000000000000000000000000000003" as Address,
  redemptionHelper: "0x1000000000000000000000000000000000000004" as Address,
  usdcIndex: 1,
  eusdIndex: 0,
};
const USDC = "0x1000000000000000000000000000000000000005" as Address;
const WETH = "0x1000000000000000000000000000000000000006" as Address;

test("atomicPinPlan: covers the full constructor map, not just usdc/aavePool", () => {
  const plan = atomicPinPlan(CFG, USDC, WETH);
  const fns = plan.addrPins.map((p) => p.fn).sort();
  assert.deepEqual(fns, ["aavePool", "eusd", "eusdPool", "helper", "usdc", "weth"].sort());
  assert.deepEqual(plan.indexPins, [
    { fn: "usdcIndex", want: 1 },
    { fn: "eusdIndex", want: 0 },
  ]);
});

test("atomicPinPlan: each pin's want maps to its own config field", () => {
  // Regression guard: helper must pin redemptionHelper (not priceFeed), etc.
  const plan = atomicPinPlan(CFG, USDC, WETH);
  const byFn = Object.fromEntries(plan.addrPins.map((p) => [p.fn, p.want]));
  assert.equal(byFn.usdc, USDC);
  assert.equal(byFn.eusd, CFG.eusd);
  assert.equal(byFn.aavePool, CFG.aavePool);
  assert.equal(byFn.eusdPool, CFG.eusdPool);
  assert.equal(byFn.helper, CFG.redemptionHelper);
  assert.equal(byFn.weth, WETH);
});

test("atomicPinPlan: no WETH token -> weth pin omitted, the rest stay", () => {
  const plan = atomicPinPlan(CFG, USDC, undefined);
  assert.equal(plan.addrPins.some((p) => p.fn === "weth"), false);
  assert.equal(plan.addrPins.length, 5);
});

// ---- isExitSend -------------------------------------------------------------

test("isExitSend: slow buy is an entry, other slow phases are exits", () => {
  assert.equal(isExitSend("slow", "buy"), false);
  assert.equal(isExitSend("slow", "redeem"), true);
  assert.equal(isExitSend("slow", "wrap"), true);
  assert.equal(isExitSend("slow", "unwind"), true);
});

test("isExitSend: slow send without a phase counts as an entry", () => {
  assert.equal(isExitSend("slow", undefined), false);
});

test("isExitSend: lst-exit lifecycle sends are exits at every phase", () => {
  for (const phase of [undefined, "sell", "queue", "claim"]) {
    assert.equal(isExitSend("lst-exit", phase), true, `lst-exit/${phase}`);
  }
});

test("isExitSend: non-slow kinds are always entries, phase or not", () => {
  for (const kind of ["edge", "pair", "stable"]) {
    for (const phase of [undefined, "buy", "redeem", "unwind"]) {
      assert.equal(isExitSend(kind, phase), false, `${kind}/${phase}`);
    }
  }
});

// ---- revertStreakStep --------------------------------------------------------

const step = (over: Partial<Parameters<typeof revertStreakStep>[0]> = {}) =>
  revertStreakStep({
    status: "reverted",
    exit: false,
    streak: 0n,
    trip: 3n,
    muteBlocks: 60n,
    blockNumber: 100n,
    ...over,
  });

test("revertStreakStep: trip=0 leaves every send untouched (knob off)", () => {
  assert.deepEqual(step({ trip: 0n, streak: 9n }), { streak: 9n });
  assert.deepEqual(step({ trip: 0n, status: "success" }), { streak: 0n });
});

test("revertStreakStep: entry revert increments, success resets", () => {
  assert.deepEqual(step({ streak: 1n }), { streak: 2n });
  assert.deepEqual(step({ streak: 7n, status: "success" }), { streak: 0n });
});

test("revertStreakStep: exit sends are streak-neutral", () => {
  // Neither increments nor resets — an exit can't prove the entry window is
  // healthy any more than its revert proves it's broken.
  assert.deepEqual(step({ exit: true, streak: 2n }), { streak: 2n });
  assert.deepEqual(step({ exit: true, status: "success", streak: 2n }), {
    streak: 2n,
  });
});

test("revertStreakStep: tripping sets muteUntilBlock and clears the streak", () => {
  const tripped = step({ streak: 2n }); // 3rd consecutive revert at trip=3
  assert.equal(tripped.streak, 0n);
  assert.equal(tripped.muteUntilBlock, 160n); // block 100 + 60
});

test("revertStreakStep: below the trip threshold no mute is set", () => {
  for (const streak of [0n, 1n]) {
    const s = step({ streak });
    assert.equal(s.muteUntilBlock, undefined);
    assert.equal(s.streak, streak + 1n);
  }
});

// ---- muteActive --------------------------------------------------------------

test("muteActive: gate is strict-below the expiry and needs the trip on", () => {
  assert.equal(muteActive(3n, 100n, 160n), true);
  assert.equal(muteActive(3n, 159n, 160n), true);
  assert.equal(muteActive(3n, 160n, 160n), false); // expiry block un-mutes
  assert.equal(muteActive(3n, 500n, 160n), false);
  assert.equal(muteActive(0n, 100n, 160n), false); // knob off
});

test("flashReserveOk: Aave V3 config bits gate the flash lane", () => {
  const OK = (1n << 56n) | (1n << 63n); // active + flashLoanEnabled
  assert.equal(flashReserveOk(OK), true);
  assert.equal(flashReserveOk(OK & ~(1n << 56n)), false); // inactive
  assert.equal(flashReserveOk(OK | (1n << 57n)), true); // frozen still flashes in V3
  assert.equal(flashReserveOk(OK | (1n << 60n)), false); // paused
  assert.equal(flashReserveOk(OK & ~(1n << 63n)), false); // flashloan off
  assert.equal(flashReserveOk(0n), false);
});
