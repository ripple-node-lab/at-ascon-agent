// Unit tests for fee-cap-math.ts — the BAND_FEE_CAP_GWEI global ceiling layered
// over agent.ts's bid cap and emitted fee. Run: node --import tsx --test example/agents/band-taker/fee-cap-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { bandFeeWei } from "./band-math.js";
import { feeCapKnobWei, feeCapWei } from "./fee-cap-math.js";

const GWEI = 1_000_000_000n;
const MAX_FEE_WEI = 5n * GWEI; // protocol cap on the practice devnet
const THIN_CAP_WEI = 3n * GWEI; // BAND_THIN_CAP_GWEI default
const MIN_FEE_WEI = 100_000_000n; // ~0.1 gwei defaultPriorityFee ballpark

// Mirror of agent.ts's harvest-bundle fee pipeline: the knob lowers both the
// bid cap and the affordability floor, the profit-share bid clamps to
// [lo, cap], bandFeeWei bounds it by wallet affordability (a richly funded
// wallet by default), and the knob hard-caps the emitted fee.
const RICH_ETH_WEI = 10n ** 18n; // 1 ETH — well above gas x fee for these fees
const RESERVE_GAS = 750_000n; // GAS_ESTIMATE 250k x BAND_GAS_RESERVE_X 3
const BASE_FEE_WEI = 100_000_000n; // ASSUMED_BASE_FEE_WEI in agent.ts
function emittedFeeWei(
  bidWei: bigint,
  existingCapWei: bigint,
  knobWei: bigint,
  ethWei: bigint = RICH_ETH_WEI,
): bigint | null {
  const cap = feeCapWei(existingCapWei, knobWei);
  const lo = feeCapWei(MIN_FEE_WEI, knobWei);
  const want = bidWei < lo ? lo : bidWei > cap ? cap : bidWei;
  const dec = bandFeeWei({
    wantWei: want,
    minFeeWei: lo,
    capWei: MAX_FEE_WEI,
    ethWei,
    reserveGas: RESERVE_GAS,
    baseFeeWei: BASE_FEE_WEI,
  });
  if (!dec.ok) return null; // gas-gated noop in agent.ts
  return feeCapWei(dec.feeWei, knobWei);
}

test("feeCapKnobWei: unset-like values disable the knob", () => {
  // numEnv maps missing/0/negative/non-numeric env to its fallback 0, and a
  // non-positive gwei value is the disabled state.
  assert.equal(feeCapKnobWei(0), 0n);
  assert.equal(feeCapKnobWei(-1), 0n);
  assert.equal(feeCapKnobWei(Number.NaN), 0n);
  assert.equal(feeCapKnobWei(Number.POSITIVE_INFINITY), 0n);
  // Below 1 wei rounds to 0 = disabled rather than a nonzero floor.
  assert.equal(feeCapKnobWei(4e-10), 0n);
});

test("feeCapKnobWei: gwei floats convert to wei", () => {
  assert.equal(feeCapKnobWei(0.1), 100_000_000n);
  assert.equal(feeCapKnobWei(0.19), 190_000_000n);
  assert.equal(feeCapKnobWei(1.5), 1_500_000_000n);
  assert.equal(feeCapKnobWei(3), 3n * GWEI);
});

test("feeCapWei: disabled knob returns the existing cap unchanged", () => {
  // Both cap paths — the fat-regime protocol max and the thin-regime cap —
  // pass through untouched while the knob is off.
  assert.equal(feeCapWei(MAX_FEE_WEI, 0n), MAX_FEE_WEI);
  assert.equal(feeCapWei(THIN_CAP_WEI, 0n), THIN_CAP_WEI);
  assert.equal(feeCapWei(123_456_789n, 0n), 123_456_789n);
});

test("feeCapWei: layered ceiling tightens only, never raises", () => {
  assert.equal(feeCapWei(THIN_CAP_WEI, 500_000_000n), 500_000_000n);
  assert.equal(feeCapWei(MAX_FEE_WEI, 10n * GWEI), MAX_FEE_WEI);
  assert.equal(feeCapWei(MAX_FEE_WEI, MAX_FEE_WEI), MAX_FEE_WEI);
});

test("emitted fee: knob unset reproduces the existing pipeline unchanged", () => {
  // Fat band with a fat bid: bid share lands above 0.5 gwei and passes
  // bandFeeWei untouched — exactly what the pre-knob code emitted.
  assert.equal(emittedFeeWei(4_336_208_624n, MAX_FEE_WEI, 0n), 4_336_208_624n);
  // Thin regime: the thin cap still binds on its own.
  assert.equal(emittedFeeWei(7n * GWEI, THIN_CAP_WEI, 0n), THIN_CAP_WEI);
  // Cheap bid: minFee still floors.
  assert.equal(emittedFeeWei(1n, MAX_FEE_WEI, 0n), MIN_FEE_WEI);
});

test("emitted fee: knob set below the thin cap wins", () => {
  const knob = feeCapKnobWei(0.5);
  assert.equal(emittedFeeWei(7n * GWEI, THIN_CAP_WEI, knob), 500_000_000n);
  assert.equal(emittedFeeWei(7n * GWEI, MAX_FEE_WEI, knob), 500_000_000n);
});

test("emitted fee: knob above maxFee leaves the protocol cap winning", () => {
  const knob = feeCapKnobWei(10);
  assert.equal(emittedFeeWei(7n * GWEI, MAX_FEE_WEI, knob), MAX_FEE_WEI);
  // The thin-regime cap is tighter still — a knob above it changes nothing.
  assert.equal(emittedFeeWei(7n * GWEI, THIN_CAP_WEI, knob), THIN_CAP_WEI);
});

test("emitted fee: knob between min and max applies", () => {
  const knob = feeCapKnobWei(2);
  assert.equal(emittedFeeWei(7n * GWEI, MAX_FEE_WEI, knob), 2n * GWEI);
  assert.equal(emittedFeeWei(7n * GWEI, THIN_CAP_WEI, knob), 2n * GWEI);
  // Bids inside [minFee, knob] are untouched by the knob.
  assert.equal(emittedFeeWei(1n * GWEI, MAX_FEE_WEI, knob), 1n * GWEI);
  // minFee still floors cheap bids while the knob sits above it.
  assert.equal(emittedFeeWei(1n, MAX_FEE_WEI, knob), MIN_FEE_WEI);
});

test("emitted fee: knob below minFee is still a hard ceiling", () => {
  // The knob caps every emitted bundle — bandFeeWei would emit minFee for a
  // funded wallet, which would overshoot the operator's limit, so the emitted
  // fee clamps down to the knob itself.
  const knob = feeCapKnobWei(0.05); // 0.05 gwei < 0.1 gwei default priority
  assert.equal(emittedFeeWei(1n, MAX_FEE_WEI, knob), 50_000_000n);
  assert.equal(emittedFeeWei(7n * GWEI, MAX_FEE_WEI, knob), 50_000_000n);
});

test("emitted fee: knob below minFee does not gas-gate an affordable bid", () => {
  // Regression for the Devin Review finding: the affordability gate compares
  // signedBound-baseFee against the floor of what we'd emit. With the knob
  // below minFee, a wallet that can fund the knobbed bid but not minFee must
  // still emit — passing raw minFee as the floor gas-gated it as dead work.
  const knob = feeCapKnobWei(0.05); // affordable bound target: 0.07 gwei
  // signedBound = ethWei/reserveGas = 0.17 gwei; hardCap = 0.17-0.1 = 0.07 gwei:
  // above the knob (emit ok) but below minFee (raw floor would have gated).
  const ethWei = 170_000_000n * RESERVE_GAS;
  assert.equal(emittedFeeWei(7n * GWEI, MAX_FEE_WEI, knob, ethWei), 50_000_000n);
});

test("emitted fee: knob below minFee still gates a bid the wallet can't fund", () => {
  // The lowered floor is not a bypass: when even the knobbed bid's signed fee
  // exceeds the affordability bound, the emit stays dead work.
  const knob = feeCapKnobWei(0.05);
  // signedBound = 0.13 gwei; hardCap = 0.13-0.1 = 0.03 gwei < knob 0.05.
  const ethWei = 130_000_000n * RESERVE_GAS;
  assert.equal(emittedFeeWei(7n * GWEI, MAX_FEE_WEI, knob, ethWei), null);
});
