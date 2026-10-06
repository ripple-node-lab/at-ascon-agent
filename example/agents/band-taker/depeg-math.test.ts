// Unit tests for depeg-math.ts — the fee-decay model and the persist detector
// behind the eUSD redemption legs' timing in executor-runner.ts.
// Run: node --import tsx --test example/agents/band-taker/depeg-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  decayedFeeWad,
  depegArmed,
  depegNew,
  depegObserve,
  feeSlackWad,
  minutesToFeeWad,
  MINUTE_DECAY_WAD,
  REDEMPTION_FEE_FLOOR_WAD,
} from "./depeg-math.js";
import { WAD } from "./stable-math.js";

const BPS = 10n ** 14n; // 1bp in wad
const FLOOR = REDEMPTION_FEE_FLOOR_WAD; // 0.5%

// Live anchors (segment 2026-10-05-s00): the rate ratcheted to 878.9bps by
// block 19333 and read 520.2bps ~585min later — the model's strongest check.
const RATE_PEAK = 879n * BPS;
const RATE_LIVE = 5_201_958_337_733_979n * 10n; // 5.201958337733979% (wad)

test("decayedFeeWad: one minute of decay multiplies the base by 0.9990378", () => {
  const rate = 100n * BPS; // 1.00%
  const next = decayedFeeWad(rate, 1n);
  // expected: floor + (1% - 0.5%) * 0.9990378 = 0.5% + 0.49951% ≈ 0.99951%
  const expected =
    FLOOR + ((rate - FLOOR) * MINUTE_DECAY_WAD) / WAD;
  assert.equal(next, expected);
  assert.ok(next < rate);
  assert.ok(next > FLOOR);
});

test("decayedFeeWad: at/below floor is a fixed point — decay only reaches baseRate", () => {
  assert.equal(decayedFeeWad(FLOOR, 100n), FLOOR);
  assert.equal(decayedFeeWad(FLOOR - 1n, 100n), FLOOR);
  // a rate already under the floor (impossible on-chain) still returns floor
  assert.equal(decayedFeeWad(0n, 60n), FLOOR);
});

test("decayedFeeWad: zero minutes is identity, large decay approaches floor", () => {
  const rate = 880n * BPS;
  assert.equal(decayedFeeWad(rate, 0n), rate);
  // 12h half-life ⇒ after ~720min the base is roughly halved:
  // (879−50)/2 ≈ 414bps → total ≈ 464bps
  const halfLife = decayedFeeWad(rate, 720n);
  assert.ok(halfLife > 450n * BPS && halfLife < 480n * BPS);
  // after ~5 days it is within 1bp of the floor
  assert.ok(decayedFeeWad(rate, 7200n) - FLOOR < BPS);
});

test("decayedFeeWad matches the live segment: 879bps -> 520bps in ~585min", () => {
  // block 19333 read 878.9bps at ~23:01Z; the live read 585min later was
  // 5.202%. Model: 50 + 829*decay^585 — expect within 2bps of the live read.
  const predicted = decayedFeeWad(RATE_PEAK, 585n);
  const drift = predicted > RATE_LIVE ? predicted - RATE_LIVE : RATE_LIVE - predicted;
  assert.ok(
    drift < 2n * BPS,
    `predicted ${predicted / BPS}bps vs live ${RATE_LIVE / BPS}bps`,
  );
});

test("minutesToFeeWad: exact crossing and floor semantics", () => {
  const rate = 879n * BPS;
  // already under target -> 0
  assert.equal(minutesToFeeWad(rate, rate + 1n), 0n);
  assert.equal(minutesToFeeWad(rate, rate), 0n);
  // one minute of decay already lands under a 1bp-shallower target
  const m1 = minutesToFeeWad(rate, decayedFeeWad(rate, 1n));
  assert.ok(m1 !== null && m1 <= 1n);
  // a target under the floor can never be reached by decay
  assert.equal(minutesToFeeWad(rate, FLOOR - 1n), null);
  // reaching the floor itself takes ~40k minutes (~28 days) — beyond the
  // default search cap it reports unreachable rather than runaway
  assert.equal(minutesToFeeWad(rate, FLOOR), null);
  assert.ok(minutesToFeeWad(rate, FLOOR, 50_000n) !== null);
});

test("minutesToFeeWad: live-scale ETA (879->520bps ≈ 585min)", () => {
  const eta = minutesToFeeWad(RATE_PEAK, RATE_LIVE);
  // model says the live crossing took ~585min; accept the measured band.
  assert.ok(eta !== null && eta >= 580n && eta <= 590n, `eta ${eta}`);
});

test("feeSlackWad: rate reduction that zeroes the gap to the floor", () => {
  // net 2 USDC short of the floor on a 20k USDC candidate → -1bp of slack.
  const size20k = 20_000n * 1_000_000n; // USDC units, 6dp
  const slack = feeSlackWad(3_000_000n, 5_000_000n, size20k);
  assert.equal(slack, -BPS);
  // a profitable quote has positive slack (the fee could rise that much)
  assert.equal(feeSlackWad(7_000_000n, 5_000_000n, size20k), BPS);
  assert.equal(feeSlackWad(0n, 5_000_000n, 0n), 0n);
});

// ---- persist detector -----------------------------------------------------

const feed = (
  s: ReturnType<typeof depegNew>,
  from: number,
  discs: number[],
  size = 1_000n,
) =>
  discs.forEach((d, i) =>
    depegObserve(s, BigInt(from + i), BigInt(Math.round(d)), size),
  );

test("depegObserve: a single flicker never arms (K=3)", () => {
  const s = depegNew(20n, 3, 8n);
  feed(s, 1, [0, 100, 0, 0, 0, 0, 0, 0]);
  assert.equal(depegArmed(s, 8n), false);
  assert.equal(s.hits.length, 1);
});

test("depegObserve: K-of-M arms on the third hit, not earlier", () => {
  const s = depegNew(20n, 3, 8n);
  feed(s, 1, [0, 50, 0]);
  assert.equal(depegArmed(s, 3n), false); // 1 of 8
  feed(s, 4, [60, 0, 40]); // hits at 2,4,6
  assert.equal(depegArmed(s, 6n), true);
  assert.equal(s.armedSince, 6n);
});

test("depegObserve: hits age out; needs a full clean window to disarm", () => {
  const s = depegNew(20n, 3, 8n);
  feed(s, 1, [50, 50, 50]); // armed at 3
  assert.equal(depegArmed(s, 3n), true);
  // three clean blocks: hits still in the window, still armed
  feed(s, 4, [0, 0, 0]);
  assert.equal(depegArmed(s, 6n), true);
  // a shallow-but-present dip keeps it alive — the fade case
  feed(s, 7, [30, 0, 0]);
  assert.equal(depegArmed(s, 9n), true);
  // A hit counts on h .. h+m-1 (m blocks): hit@7 with m=8 covers 7..14.
  feed(s, 10, [0, 0, 0, 0, 0]);
  assert.equal(depegArmed(s, 14n), true); // 7 back — last covered block
  assert.equal(depegArmed(s, 15n), false); // 8 back — aged out (lazy)
  depegObserve(s, 15n, 0n, 1_000n); // the clean-window observe clears the flag
  assert.equal(s.armedSince, null);
});

test("depegObserve: per block the smallest quote size wins, not the first", () => {
  const s = depegNew(20n, 3, 8n);
  depegObserve(s, 10n, 100n, 20_000n); // big size first: a hit
  assert.equal(s.hits.length, 1);
  depegObserve(s, 10n, 5n, 500n); // a smaller quote reads less discount
  assert.equal(s.hits.length, 0); // the better sample replaces + reconciles
  depegObserve(s, 10n, -500n, 50_000n); // worse/equal sizes never overwrite
  assert.equal(s.hits.length, 0);
  depegObserve(s, 10n, 300n, 50_000n); // even a hit at a larger size is ignored
  assert.equal(s.hits.length, 0);
  depegObserve(s, 9n, 500n, 1_000n); // out-of-order block: ignored
  assert.equal(s.hits.length, 0);
});

test("depegObserve: a smaller same-block quote can also upgrade a miss to a hit", () => {
  const s = depegNew(20n, 3, 8n);
  depegObserve(s, 10n, 10n, 500n); // small quote: under the threshold
  assert.equal(s.hits.length, 0);
  depegObserve(s, 10n, 60n, 250n); // smaller still shows it — reconciles up
  assert.equal(s.hits.length, 1);
  assert.equal(s.hits[0], 10n);
});

test("depegObserve: an un-sorted ladder feed converges to the min-size sample", () => {
  const s = depegNew(20n, 3, 8n);
  // ladder listed largest-first: 20k sees a hit, 8k a miss, 1k a hit — the
  // recorded sample must be the 1k quote regardless of feed order.
  depegObserve(s, 10n, 60n, 20_000n);
  depegObserve(s, 10n, 10n, 8_000n);
  depegObserve(s, 10n, 55n, 1_000n);
  assert.equal(s.hits.length, 1); // 1k's 55bps > 20bps: a hit
  assert.equal(s.lastSize, 1_000n);
});

test("depegObserve: a same-block arm earned by a worse sample is un-earned", () => {
  const s = depegNew(20n, 3, 8n);
  depegObserve(s, 10n, 60n, 20_000n); // hit 1
  depegObserve(s, 11n, 60n, 20_000n); // hit 2
  depegObserve(s, 12n, 60n, 20_000n); // hit 3 — arms at 12 on the big quote
  assert.equal(s.armedSince, 12n);
  depegObserve(s, 12n, 10n, 500n); // the better quote says "no discount"
  assert.equal(s.hits.length, 2);
  assert.equal(s.armedSince, null); // the premature arm is revoked
  assert.equal(depegArmed(s, 12n), false);
});

test("depegObserve: K=1,M=1 degenerates to a single-block trigger", () => {
  const s = depegNew(20n, 1, 1n);
  depegObserve(s, 5n, 100n, 1_000n);
  assert.equal(depegArmed(s, 5n), true);
  // ...but the window is one block — the next clean block disarms it
  depegObserve(s, 6n, 0n, 1_000n);
  assert.equal(depegArmed(s, 6n), false);
});

test("depegObserve: the depeg episode shape arms and rides through hold+decay", () => {
  // ramp 4 / hold 10 / decay 12 with the discount >20bps for ~14 blocks —
  // the detector should arm inside the ramp and stay armed into the tail.
  const s = depegNew(20n, 3, 8n);
  const episode = [
    0, 0, // pre-episode
    40, 120, 300, 500, // ramp
    ...Array(10).fill(500), // hold
    ...Array(12).fill(25), // decay tail: shallow but still present
    ...Array(10).fill(0), // re-peg
  ];
  let armedAt: number | null = null;
  let disarmedAt: number | null = null;
  episode.forEach((d, i) => {
    depegObserve(s, BigInt(i), BigInt(d), 1_000n);
    if (armedAt === null && depegArmed(s, BigInt(i))) armedAt = i;
    if (armedAt !== null && disarmedAt === null && !depegArmed(s, BigInt(i)))
      disarmedAt = i;
  });
  assert.equal(armedAt, 4); // third hit at index 4 (ramp's third block)
  assert.ok(disarmedAt === null || disarmedAt > 19, `disarmed at ${disarmedAt}`);
});

test("depegObserve: premium readings never arm", () => {
  const s = depegNew(20n, 3, 8n);
  // this segment's reality: disc stayed <= 0 all run
  feed(s, 100, [-5, -6, -12, -28, -85, -208, -241, -240]);
  assert.equal(depegArmed(s, 107n), false);
  assert.equal(s.hits.length, 0);
});
