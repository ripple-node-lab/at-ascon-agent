// Unit tests for lst-carry-math.ts — the headroom sizing and net-of-gas
// spread gate behind the LST carry-entry leg in executor-runner.ts.
// Run: node --import tsx --test example/agents/band-taker/lst-carry-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  lstCarryEntryOk,
  lstCarryHeadroom,
  lstCarryNetSpreadBps,
  lstCarryWethBound,
} from "./lst-carry-math.js";
import { WAD } from "./stable-math.js";

// Live-devnet reference values (run 2026-10-05T13-03-18-334Z): vault rate
// ~1.0043 WETH/LST, WETH ~$3,000, pool buy-side discount ~20bps at <=1 WETH.
const RATE = 1_004_348_000_000_000_000n;
const USD8 = 10n ** 8n;

test("lstCarryHeadroom: cap minus held, floored at zero", () => {
  const cap = 2n * WAD;
  assert.equal(lstCarryHeadroom(0n, cap), cap);
  assert.equal(lstCarryHeadroom(5n * 10n ** 17n, cap), 15n * 10n ** 17n);
  assert.equal(lstCarryHeadroom(cap, cap), 0n);
  assert.equal(lstCarryHeadroom(cap + 1n, cap), 0n);
  assert.equal(lstCarryHeadroom(1n, 0n), 0n);
});

test("lstCarryWethBound: headroom at par, capped by the leg's input bound", () => {
  // 2-unit headroom at rate 1.004348 -> ~2.0087 WETH at par.
  const headroom = 2n * WAD;
  const atPar = lstCarryWethBound(headroom, RATE, 100n * WAD);
  assert.equal(atPar, (headroom * RATE) / WAD);
  // The per-entry cap binds first.
  assert.equal(lstCarryWethBound(headroom, RATE, WAD), WAD);
  // Zero headroom or a zero cap -> no input.
  assert.equal(lstCarryWethBound(0n, RATE, WAD), 0n);
  assert.equal(lstCarryWethBound(headroom, RATE, 0n), 0n);
  // Rate below par lowers the bound (shares are worth less than WETH).
  const sub = lstCarryWethBound(headroom, 9n * 10n ** 17n, 100n * WAD);
  assert.equal(sub, (headroom * 9n * 10n ** 17n) / WAD);
});

test("lstCarryWethBound: boundary, dust, and degenerate rate", () => {
  const headroom = 2n * WAD;
  const atPar = (headroom * RATE) / WAD;
  // maxWeth exactly at the par value -> same number back (no off-by-one).
  assert.equal(lstCarryWethBound(headroom, RATE, atPar), atPar);
  // One wei under the par value still binds.
  assert.equal(lstCarryWethBound(headroom, RATE, atPar - 1n), atPar - 1n);
  // One-wei headroom -> one wei of input at unit rate.
  assert.equal(lstCarryWethBound(1n, WAD, 100n * WAD), 1n);
  // A zero rate (dead vault mark) means no entry input at all.
  assert.equal(lstCarryWethBound(headroom, 0n, 100n * WAD), 0n);
  // At par the bought shares can never exceed the headroom (par fill = bound).
  const wethIn = lstCarryWethBound(headroom, RATE, 100n * WAD);
  assert.ok((wethIn * WAD) / RATE <= headroom);
});

test("lstCarryWethBound: par-priced — a discounted fill CAN overshoot headroom", () => {
  // Pinning the reviewed semantics: the input is bounded by the headroom's
  // PAR value, so at a 20bps pool discount the minted shares overshoot the
  // hold cap by ~20bps. The runner's post-fill queue re-probe owns that gap.
  const headroom = WAD;
  const wethIn = lstCarryWethBound(headroom, RATE, 100n * WAD);
  const discountedShares = (((wethIn * WAD) / RATE) * 10_020n) / 10_000n;
  assert.ok(discountedShares > headroom);
  // ...but the overshoot stays sub-1% at any sane discount, not a cap blowout.
  assert.ok(discountedShares < headroom + headroom / 100n);
});

test("lstCarryNetSpreadBps: net-of-gas edge over notional, in bps", () => {
  // 1-WETH notional at $3,000 = $3000e8; a 20bps gross edge = $6e8; gas $0.10.
  const notional = 3_000n * USD8;
  const edge = 6n * USD8;
  const gas = 10_000_000n; // $0.10
  // (6 - 0.1) / 3000 * 10000 = 19.67 -> 19 bps (bigint floor).
  assert.equal(lstCarryNetSpreadBps(edge, gas, notional), 19n);
  // Gas above the edge -> negative.
  assert.ok(lstCarryNetSpreadBps(edge, edge * 2n, notional) < 0n);
  // Zero gas -> the gross spread exactly.
  assert.equal(lstCarryNetSpreadBps(edge, 0n, notional), 20n);
  // Degenerate notional -> 0, never a divide-by-zero.
  assert.equal(lstCarryNetSpreadBps(edge, 0n, 0n), 0n);
  // Negative edge -> negative spread.
  assert.ok(lstCarryNetSpreadBps(-USD8, 0n, notional) < 0n);
});

test("lstCarryNetSpreadBps: zero net, negative truncation, scale invariance", () => {
  const notional = 3_000n * USD8;
  const edge = 6n * USD8;
  // Gas exactly covering the edge -> exactly 0, not -1.
  assert.equal(lstCarryNetSpreadBps(edge, edge, notional), 0n);
  // Sub-bps negative values truncate toward zero, not toward -inf: -$1 net on
  // a huge notional is 0bps, matching the signed-bps convention elsewhere.
  assert.equal(lstCarryNetSpreadBps(0n, USD8, 1_000_000n * USD8), 0n);
  // The ratio survives scaling: same bps at $300 and $300,000 when edge, gas
  // and notional all scale by the same factor (x1000).
  const small = lstCarryNetSpreadBps(60_000_000n, 1_000_000n, 300n * USD8);
  const large = lstCarryNetSpreadBps(
    60_000_000_000n,
    1_000_000_000n,
    300_000n * USD8,
  );
  assert.equal(small, large);
  // Large magnitudes don't overflow the *10000 intermediate (bigint, but
  // pin the intent): $1M notional, $200 edge, $1 gas.
  assert.equal(
    lstCarryNetSpreadBps(200n * USD8, USD8, 1_000_000n * USD8),
    1n,
  );
  // Notional of one wei -> the spread still computes without a divide-by-0.
  assert.equal(lstCarryNetSpreadBps(USD8, 0n, 1n), 1_000_000_000_000n);
});

test("lstCarryEntryOk: both the spread floor and the net floor must clear", () => {
  const notional = 3_000n * USD8; // ~1 WETH
  const edge = 6n * USD8; // 20bps gross
  const gas = 10_000_000n; // $0.10
  // 19.67bps net spread >= 10, net $5.90 >= $1 -> enter.
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: edge,
      gasUsd8: gas,
      notionalUsd8: notional,
      minSpreadBps: 10n,
      minNetUsd8: USD8,
    }),
    true,
  );
  // Spread gate fails: a 10bps gross minus $0.10 gas = 9.67bps < 10.
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: 3n * USD8,
      gasUsd8: gas,
      notionalUsd8: notional,
      minSpreadBps: 10n,
      minNetUsd8: USD8,
    }),
    false,
  );
  // Net floor fails even while the spread gate clears: $1.10 gross on $2,000
  // minus $0.20 gas = $0.90 net < $1 floor, yet 4.5bps spread >= 3.
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: 110_000_000n, // $1.10
      gasUsd8: 20_000_000n, // $0.20
      notionalUsd8: 2_000n * USD8,
      minSpreadBps: 3n,
      minNetUsd8: USD8,
    }),
    false,
  );
  // Gas eats the whole edge -> negative net fails even at spread 0.
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: gas - 1n,
      gasUsd8: gas,
      notionalUsd8: notional,
      minSpreadBps: 0n,
      minNetUsd8: 1n,
    }),
    false,
  );
});

test("lstCarryEntryOk: exact boundaries admit, one wei under rejects", () => {
  const notional = 3_000n * USD8;
  const gas = 10_000_000n; // $0.10
  // Net exactly at the floor -> admit (the gate is >=).
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: gas + USD8, // net = $1.00 exactly
      gasUsd8: gas,
      notionalUsd8: notional,
      minSpreadBps: 0n,
      minNetUsd8: USD8,
    }),
    true,
  );
  // One wei under the net floor -> reject.
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: gas + USD8 - 1n,
      gasUsd8: gas,
      notionalUsd8: notional,
      minSpreadBps: 0n,
      minNetUsd8: USD8,
    }),
    false,
  );
  // Net spread exactly at the bps floor -> admit: $6.10 edge - $0.10 gas on
  // $3,000 = 20bps net.
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: 6n * USD8 + gas,
      gasUsd8: gas,
      notionalUsd8: notional,
      minSpreadBps: 20n,
      minNetUsd8: 0n,
    }),
    true,
  );
  // One cent under the spread floor -> reject (19bps < 20).
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: 6n * USD8 + gas - 10_000_000n,
      gasUsd8: gas,
      notionalUsd8: notional,
      minSpreadBps: 20n,
      minNetUsd8: 0n,
    }),
    false,
  );
});

test("lstCarryEntryOk: disabled floors and degenerate inputs", () => {
  const notional = 3_000n * USD8;
  // Both floors at 0 with a net of exactly 0 -> the gate passes (floors are
  // >=, so a breakeven entry is allowed when nothing is configured).
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: USD8,
      gasUsd8: USD8,
      notionalUsd8: notional,
      minSpreadBps: 0n,
      minNetUsd8: 0n,
    }),
    true,
  );
  // Negative net still fails even with a zero net floor.
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: USD8 - 1n,
      gasUsd8: USD8,
      notionalUsd8: notional,
      minSpreadBps: 0n,
      minNetUsd8: 0n,
    }),
    false,
  );
  // Zero notional: spread collapses to 0 — passes only at a zero spread floor.
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: USD8,
      gasUsd8: 0n,
      notionalUsd8: 0n,
      minSpreadBps: 0n,
      minNetUsd8: 0n,
    }),
    true,
  );
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: USD8,
      gasUsd8: 0n,
      notionalUsd8: 0n,
      minSpreadBps: 1n,
      minNetUsd8: 0n,
    }),
    false,
  );
});

test("lstCarryEntryOk: live-shaped cycle clears at all-in gas", () => {
  // Mirrors the measured cycle economics: 20bps gross on ~$3k notional minus
  // the all-in cycle cost (entry send + downstream queue/claim share ~$0.36).
  const notional = 3_000n * USD8;
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: 6n * USD8, // 20bps gross
      gasUsd8: 36_000_000n, // $0.36 all-in
      notionalUsd8: notional,
      minSpreadBps: 10n,
      minNetUsd8: USD8,
    }),
    true,
  );
  // A 4bps flicker does NOT clear the same gate — the downstream cost eats
  // the spread: 4bps gross on $3k = $1.20 - $0.36 = $0.84 net < $1.
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: 120_000_000n,
      gasUsd8: 36_000_000n,
      notionalUsd8: notional,
      minSpreadBps: 10n,
      minNetUsd8: USD8,
    }),
    false,
  );
});
