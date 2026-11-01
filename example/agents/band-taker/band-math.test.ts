// Unit tests for band-math.ts — the affordability clamp that stops the
// band-taker's venue bundles from signing fees the wallet cannot fund.
// Run: node --import tsx --test example/agents/band-taker/band-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { bandFeeWei, competitionBidWei } from "./band-math.js";

// Reference values matching the live devnet config: default tip 0.1 gwei,
// protocol cap 5 gwei, bundle gas budget 250k x reserve multiplier 3 = 750k.
const MIN_FEE = 100_000_000n; // 0.1 gwei
const CAP = 5_000_000_000n; // 5 gwei
const RESERVE_GAS = 750_000n;

// The threshold balance: below reserveGas*minFee even the cheapest compliant
// bundle cannot be funded.
const BRICK = RESERVE_GAS * MIN_FEE; // 7.5e13 wei (0.000075 ETH)
// The threshold above which the full protocol cap is fundable.
const FULL = RESERVE_GAS * CAP; // 3.75e15 wei (0.00375 ETH)

// ---- the incident that motivated this helper -------------------------------

test("incident regression: drained wallet clamps a 5-gwei bid to ~0.83 gwei", () => {
  // Live values at the failure's peak: balance 6.2e14 wei, bid at the 5-gwei
  // cap. Old behaviour signed the cap and every estimate reverted
  // "gas required exceeds allowance". Now: affordable = 6.2e14/7.5e5 = 8.27e8.
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: 620_000_000_000_000n, // 0.00062 ETH — the drained wallet
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: 826_666_666n });
  // The clamped fee is exactly what the node's balance/feePerGas cap needs:
  // balance/fee >= the bundle's gas requirement -> estimate succeeds.
  assert.ok(d.ok && 620_000_000_000_000n / d.feeWei >= RESERVE_GAS);
});

test("incident regression: one wei less and even the drain-time clamp is gated", () => {
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: BRICK - 1n, // 7.5e13 - 1: balance/minFee < reserveGas
    reserveGas: RESERVE_GAS,
  });
  assert.equal(d.ok, false);
});

test("refill-target balance affords almost the full cap", () => {
  // maybeRefillGas targets ~0.0036 ETH — sized for 0.1-gwei txs. A 5-gwei bid
  // there clamps to ~4.8 gwei: nearly full bid, and every swap fits.
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: 3_600_000_000_000_000n, // 0.0036 ETH
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: 4_800_000_000n });
});

// ---- funded wallet: the clamp is a no-op ------------------------------------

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

test("funded wallet: a mid-range bid is preserved, not rounded to a bound", () => {
  const d = bandFeeWei({
    wantWei: 1_700_000_000n, // a real bid outcome, strictly inside the band
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: 10n ** 17n,
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: 1_700_000_000n });
});

// ---- thin wallet: clamps to balance/reserveGas ------------------------------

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

test("thin wallet: a bid already under the affordable bound is kept", () => {
  const d = bandFeeWei({
    wantWei: 200_000_000n, // under the 1-gwei affordable bound
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: 750_000_000_000_000n,
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: 200_000_000n });
});

// ---- wei-exact boundaries ----------------------------------------------------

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

test("boundary: one wei over the brick point still pays only the floor", () => {
  // BRICK+1 / RESERVE_GAS still floors to MIN_FEE — the affordable fee cannot
  // rise by a fractional wei, so the emit stays at the default.
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: BRICK + 1n,
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: MIN_FEE });
});

test("boundary: first gas-unit of headroom lifts the fee one wei", () => {
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: BRICK + RESERVE_GAS, // affordable = minFee + 1
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: MIN_FEE + 1n });
});

test("boundary: balance exactly at reserveGas*cap pays the full cap", () => {
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: FULL,
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: CAP });
});

test("boundary: one wei under the full-cap balance pays cap minus one wei", () => {
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: FULL - 1n,
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: CAP - 1n });
});

test("boundary: affordable bound lands exactly on want — no clamp applied", () => {
  const want = 2_000_000_000n;
  const d = bandFeeWei({
    wantWei: want,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: RESERVE_GAS * want, // affordable == want exactly
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: want });
});

// ---- wanted-bid edges --------------------------------------------------------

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

test("wanted bid of zero still pays the default fee when affordable", () => {
  const d = bandFeeWei({
    wantWei: 0n,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: 10n ** 16n,
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: MIN_FEE });
});

test("wanted bid above the cap clamps to the cap, not to the bid", () => {
  const d = bandFeeWei({
    wantWei: CAP * 10n, // 50 gwei — nonsense profit share
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: 10n ** 18n,
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: CAP });
});

// ---- broke wallet: emit is dead work ----------------------------------------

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

test("gated result carries a reason and no feeWei", () => {
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: 0n,
    reserveGas: RESERVE_GAS,
  });
  assert.equal(d.ok, false);
  assert.ok(!d.ok && typeof d.reason === "string" && d.reason.length > 0);
  assert.ok(!("feeWei" in d));
});

// ---- config edges -------------------------------------------------------------

test("thin-regime cap can bind below the affordability bound", () => {
  // want already carries the strategy's thin-regime bid cap (3 gwei); capWei
  // is the *signed* cap participantFees uses (5 gwei). Funded enough for 4
  // gwei, the thin cap binds tighter than affordability.
  const d = bandFeeWei({
    wantWei: 3_000_000_000n,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: RESERVE_GAS * 4_000_000_000n, // affords 4 gwei
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: 3_000_000_000n });
});

test("thin-regime cap: signed cap above bound still funds the want, baseFee aside", () => {
  // bound 3.1 gwei, want (thin-capped) 3 gwei: with no baseFee the emit keeps
  // want; the 0.2-gwei assumed baseFee shaves it to bound - baseFee so the
  // SIGNED fee stays fundable.
  const d = bandFeeWei({
    wantWei: 3_000_000_000n,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: RESERVE_GAS * 3_100_000_000n, // bound = 3.1 gwei
    reserveGas: RESERVE_GAS,
    baseFeeWei: 200_000_000n,
  });
  assert.deepEqual(d, { ok: true, feeWei: 2_900_000_000n });
});

test("cap under the floor gates everything, even on a funded wallet", () => {
  // Misconfig: cap < minFee means no fee satisfies both bounds — the emit is
  // structurally impossible, so the helper refuses rather than emitting an
  // invalid 0-priority bundle.
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: 50_000_000n, // under the 0.1-gwei floor
    ethWei: 10n ** 18n,
    reserveGas: RESERVE_GAS,
  });
  assert.equal(d.ok, false);
});

test("zero reserve gas means nothing is affordable", () => {
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: 10n ** 18n,
    reserveGas: 0n,
  });
  assert.equal(d.ok, false);
});

test("unit reserve gas: the whole balance becomes the fee bound", () => {
  // affordable = ethWei/1 = ethWei: 3 gwei of balance affords a 3-gwei fee and
  // the protocol cap never gets a say.
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: 3_000_000_000n,
    reserveGas: 1n,
  });
  assert.deepEqual(d, { ok: true, feeWei: 3_000_000_000n });
});

test("zero minimum fee lets the affordable bound decide alone", () => {
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: 0n,
    capWei: CAP,
    ethWei: 10n ** 15n,
    reserveGas: RESERVE_GAS,
  });
  // affordable = 1e15/7.5e5 = 1.33 gwei — under the cap, above nothing.
  assert.deepEqual(d, { ok: true, feeWei: 1_333_333_333n });
});

// ---- invariants over sweeps ---------------------------------------------------

test("invariant: whenever ok, fee*reserve <= balance and fee in [minFee,cap]", () => {
  // Sweep the whole operating range: dust -> brick -> drain -> thin -> refill
  // target -> fuel floor -> rich. Doubles as the regression for "sign only
  // what mempool admission (gas*fee <= balance) will accept".
  const balances = [
    0n,
    1n,
    BRICK / 2n,
    BRICK - 1n,
    BRICK,
    BRICK + 1n,
    620_000_000_000_000n, // the drained wallet
    750_000_000_000_000n, // 1 gwei affordable
    FULL - 1n,
    FULL,
    3_600_000_000_000_000n, // refill target
    10n ** 16n, // fuel floor
    10n ** 17n,
    10n ** 18n,
  ];
  for (const ethWei of balances) {
    const d = bandFeeWei({
      wantWei: CAP,
      minFeeWei: MIN_FEE,
      capWei: CAP,
      ethWei,
      reserveGas: RESERVE_GAS,
    });
    if (d.ok) {
      assert.ok(d.feeWei >= MIN_FEE, `feeWei ${d.feeWei} under floor at ${ethWei}`);
      assert.ok(d.feeWei <= CAP, `feeWei ${d.feeWei} over cap at ${ethWei}`);
      assert.ok(
        d.feeWei * RESERVE_GAS <= ethWei,
        `feeWei ${d.feeWei} unfundable at ${ethWei}`,
      );
      // The node's estimate cap (balance/fee) must clear the reserve.
      assert.ok(ethWei / d.feeWei >= RESERVE_GAS);
    } else {
      // The only gate reason: even the cheapest fee is unfundable.
      assert.ok(ethWei < BRICK);
    }
  }
});

test("invariant: fee is monotone non-decreasing in the balance", () => {
  // A bigger tank never buys a smaller bid — that would be exploitable
  // (strategic underfunding for a better effective fee).
  let prev = 0n;
  for (let i = 0n; i <= 40n; i++) {
    const ethWei = BRICK + i * (FULL - BRICK) / 40n;
    const d = bandFeeWei({
      wantWei: CAP,
      minFeeWei: MIN_FEE,
      capWei: CAP,
      ethWei,
      reserveGas: RESERVE_GAS,
    });
    assert.ok(d.ok);
    assert.ok(d.ok && d.feeWei >= prev, `dip at ${ethWei}: ${prev} -> ${d.feeWei}`);
    prev = d.feeWei;
  }
});

test("invariant: deterministic — same inputs give the identical decision", () => {
  const args = {
    wantWei: 2_500_000_000n,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: 800_000_000_000_000n,
    reserveGas: RESERVE_GAS,
  };
  assert.deepEqual(bandFeeWei(args), bandFeeWei(args));
});

test("invariant: result never exceeds want when want is inside the band", () => {
  // The clamp only ever lowers the bid toward affordability — it must never
  // raise it above what the strategy chose to pay.
  for (const wantWei of [MIN_FEE, 1_000_000_000n, 3_000_000_000n, CAP]) {
    const d = bandFeeWei({
      wantWei,
      minFeeWei: MIN_FEE,
      capWei: CAP,
      ethWei: 10n ** 18n,
      reserveGas: RESERVE_GAS,
    });
    assert.ok(d.ok && d.feeWei <= wantWei);
  }
});

test("huge balances: no precision loss and the cap still binds", () => {
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: 10n ** 22n, // 10,000 ETH — well past any real wallet
    reserveGas: RESERVE_GAS,
  });
  assert.deepEqual(d, { ok: true, feeWei: CAP });
});

// ---- base fee (the signed fee is min(baseFee + bid, cap)) ---------------------

test("baseFee: consumes the affordability bound when the cap does not bind", () => {
  // bound = 7.5e14/7.5e5 = 1 gwei; with a 0.2-gwei assumed baseFee the bid
  // keeps only the remainder: baseFee + bid <= bound -> bid <= 0.8 gwei.
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: 750_000_000_000_000n,
    reserveGas: RESERVE_GAS,
    baseFeeWei: 200_000_000n, // 0.2 gwei
  });
  assert.deepEqual(d, { ok: true, feeWei: 800_000_000n });
  // Sanity: the signed fee min(baseFee + bid, cap) = 1 gwei == bound exactly.
  assert.ok(d.ok && 200_000_000n + d.feeWei <= 1_000_000_000n);
});

test("baseFee: a cap inside the bound makes baseFee irrelevant — even absurd ones", () => {
  // cap 3 gwei <= bound 4 gwei: signed fee min(baseFee + bid, cap) = cap <=
  // bound no matter how large the base fee, so the bid keeps the cap.
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: 3_000_000_000n,
    ethWei: RESERVE_GAS * 4_000_000_000n,
    reserveGas: RESERVE_GAS,
    baseFeeWei: 10n ** 12n, // 1000 gwei — the cap still binds the signed fee
  });
  assert.deepEqual(d, { ok: true, feeWei: 3_000_000_000n });
});

test("baseFee: eats the whole bound -> gated (cap does not rescue)", () => {
  // bound 0.25 gwei < assumed 0.2 gwei + minFee 0.1 gwei: after baseFee there
  // is no room even for the default tip -> the emit is dead work.
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: RESERVE_GAS * 250_000_000n, // bound = 0.25 gwei
    reserveGas: RESERVE_GAS,
    baseFeeWei: 200_000_000n,
  });
  assert.equal(d.ok, false);
});

test("baseFee: boundary — bound minus baseFee exactly the floor stays emittable", () => {
  const d = bandFeeWei({
    wantWei: CAP,
    minFeeWei: MIN_FEE,
    capWei: CAP,
    ethWei: RESERVE_GAS * (MIN_FEE + 200_000_000n), // bound = minFee + 0.2 gwei
    reserveGas: RESERVE_GAS,
    baseFeeWei: 200_000_000n,
  });
  assert.deepEqual(d, { ok: true, feeWei: MIN_FEE });
});

test("baseFee: no cap (economicGas 1e18 cap) leaves bound - baseFee as the limit", () => {
  // obs.limits.maxPriorityFeePerGasWei = 1e18 under economicGas: cap >> bound,
  // so the bid is bounded purely by balance minus the assumed baseFee.
  const d = bandFeeWei({
    wantWei: 10n ** 18n,
    minFeeWei: MIN_FEE,
    capWei: 10n ** 18n,
    ethWei: RESERVE_GAS * 2_000_000_000n, // bound = 2 gwei
    reserveGas: RESERVE_GAS,
    baseFeeWei: 500_000_000n, // 0.5 gwei
  });
  assert.deepEqual(d, { ok: true, feeWei: 1_500_000_000n });
});

test("invariant with baseFee: signed fee always within the funded bound", () => {
  const baseFee = 200_000_000n;
  for (const ethWei of [BRICK, 10n ** 15n, 3_600_000_000_000_000n, 10n ** 16n]) {
    const d = bandFeeWei({
      wantWei: CAP,
      minFeeWei: MIN_FEE,
      capWei: CAP,
      ethWei,
      reserveGas: RESERVE_GAS,
      baseFeeWei: baseFee,
    });
    if (!d.ok) continue;
    const signed = baseFee + d.feeWei < CAP ? baseFee + d.feeWei : CAP;
    assert.ok(
      signed * RESERVE_GAS <= ethWei,
      `signed ${signed} unfundable at ${ethWei}`,
    );
  }
});

// competitionBidWei — shave the value bid down to the observed auction.

test("competitionBidWei: no competitor bid leaves the value bid untouched", () => {
  assert.equal(
    competitionBidWei({
      wantWei: 500_000_000n,
      competitorMaxWei: 0n,
      overbidBps: 1000n,
    }),
    500_000_000n,
  );
});

test("competitionBidWei: competitor below the value bid shaves to compMax + margin", () => {
  // compMax 0.1 gwei + 10% + 1 wei = 110,000,001 < want 0.5 gwei
  assert.equal(
    competitionBidWei({
      wantWei: 500_000_000n,
      competitorMaxWei: 100_000_000n,
      overbidBps: 1000n,
    }),
    110_000_001n,
  );
});

test("competitionBidWei: competitor above the value bid keeps the value bid (lost on purpose)", () => {
  assert.equal(
    competitionBidWei({
      wantWei: 100_000_000n,
      competitorMaxWei: 5_000_000_000n,
      overbidBps: 1000n,
    }),
    100_000_000n,
  );
});

test("competitionBidWei: overbidBps=0 shaves to compMax + 1 wei", () => {
  assert.equal(
    competitionBidWei({
      wantWei: 500_000_000n,
      competitorMaxWei: 100_000_000n,
      overbidBps: 0n,
    }),
    100_000_001n,
  );
});
