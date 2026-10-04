// Unit tests for band-math.ts — the affordability clamp that stops the
// band-taker's venue bundles from signing fees the wallet cannot fund.
// Run: node --import tsx --test example/agents/band-taker/band-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { bandFeeWei } from "./band-math.js";

// Reference values matching the live devnet config: default tip 0.1 gwei,
// protocol cap 5 gwei, bundle gas budget 250k x reserve multiplier 3 = 750k.
const MIN_FEE = 100_000_000n; // 0.1 gwei
const CAP = 5_000_000_000n; // 5 gwei
const RESERVE_GAS = 750_000n;

// The threshold balance: below reserveGas*minFee even the cheapest compliant
// bundle cannot be funded.
const BRICK = RESERVE_GAS * MIN_FEE; // 7.5e13 wei (0.000075 ETH)

test("funded wallet: the wanted bid passes through unchanged", () => {
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: 10n ** 17n, // 0.1 ETH — affordable cap 133 gwei >> cap
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: CAP });
});

test("thin wallet: bid clamps to balance/reserveGas, not the protocol cap", () => {
  const ethWei = 750_000_000_000_000n; // 7.5e14 wei (0.00075 ETH)
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei,
    reserveGas: RESERVE_GAS,
  });
  // affordable = 7.5e14 / 7.5e5 = 1e9 = 1 gwei
  assert.deepEqual(d, { ok: true, feeWei: 1_000_000_000n });
  // The clamped fee is exactly the affordability bound: gas*fee <= balance.
  assert.ok(d.ok && RESERVE_GAS * d.feeWei <= ethWei);
  // And the resulting estimate cap (balance/fee) clears the bundle's gas need.
  assert.ok(d.ok && ethWei / d.feeWei >= RESERVE_GAS);
});

test("wanted bid below the floor still pays the default fee when affordable", () => {
  const d = bandFeeWei({
    wantWei: 50_000_000n, // under the 0.1-gwei floor
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: 10n ** 16n,
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: MIN_FEE });
});

test("boundary: balance exactly at reserveGas*minFee stays emittable", () => {
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: BRICK,
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: MIN_FEE });
});

test("broke wallet: one wei under the brick point gates the emit", () => {
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: BRICK - 1n,
    reserveGas: RESERVE_GAS,
  });
  assert.equal(d.ok, false);
  assert.match(d.ok ? "" : d.reason, /below gas reserve/);
});

test("zero and dust balances are gated, never a zero-fee emit", () => {
  for (const ethWei of [0n, 1n, MIN_FEE]) {
    const d = bandFeeWei({
      wantWei: CAP,
      minFeeWei: MIN_FEE,
      capWei: CAP,
      ethWei,
      reserveGas: RESERVE_GAS,
    });
    assert.equal(d.ok, false);
  }
});

test("thin-regime cap can bind below the affordability bound", () => {
  // Funded enough for 4 gwei; a 3-gwei thin cap should bind tighter.
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: 3_000_000_000n,
    ethWei: RESERVE_GAS * 4_000_000_000n, // affords 4 gwei
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: 3_000_000_000n });
});
