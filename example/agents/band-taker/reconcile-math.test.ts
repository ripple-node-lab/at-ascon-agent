// Unit tests for reconcile-math.ts — the realized-vs-quoted ledger the
// executor runner writes after every send, and the divergence breaker that
// halts a leg class when fills stop realizing what quotes promised.
// Run: node --import tsx --test example/agents/band-taker/reconcile-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  divBreakerInit,
  divHalted,
  divParse,
  divRecord,
  divSerialize,
  receiptDeltas,
  valueDeltaUsd8,
  type DivBreaker,
  type ReceiptLogLike,
  type TokenPx,
} from "./reconcile-math.js";

const EOA = "0x813fdd41688a057c77ebd1c5a09fe93d53fdd4ba";
const USDC = "0x04370d7f67549867eb93427b453ff5f6ceb0a27a";
const WBTC = "0x1645e05b9061d79d47f208d1f3a6e8da20800e07";
const POOL = "0x4778ff4d4aa83ebf9826ae607a73df31b50cac30";
const EXEC = "0xb6dcce0b6977c9422b26726d9807a6c5b1bd39f2";
const OTHER = "0x1111111111111111111111111111111111111111";

const TRANSFER =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const pad = (a: string) => "0x" + "0".repeat(24) + a.slice(2).toLowerCase();
const hex = (v: bigint) => "0x" + v.toString(16);

function xfer(
  token: string,
  from: string,
  to: string,
  value: bigint,
): ReceiptLogLike {
  return {
    address: token,
    topics: [TRANSFER, pad(from), pad(to)],
    data: hex(value),
  };
}

const USDC_PX: TokenPx = { usd8PerUnit: 10n ** 8n, scale: 1_000_000n };
const WBTC_FAIR_PX: TokenPx = {
  usd8PerUnit: 60_000n * 10n ** 8n,
  scale: 10n ** 8n,
};
const WBTC_EXIT_PX: TokenPx = {
  usd8PerUnit: 48_000n * 10n ** 8n, // venues 20% below fair — the phantom regime
  scale: 10n ** 8n,
};

test("receiptDeltas: sums only transfers touching the EOA", () => {
  const logs: ReceiptLogLike[] = [
    xfer(USDC, EOA, EXEC, 1_620_000_000n), // pull out
    xfer(USDC, POOL, EXEC, 1_620_000_000n), // venue leg — not the EOA's money
    xfer(WBTC, EXEC, EOA, 2_980_000n), // sweep in
    xfer(WBTC, POOL, EXEC, 9_900_000n), // pool -> executor leg
    xfer(USDC, OTHER, OTHER, 5_000n), // unrelated
  ];
  const d = receiptDeltas(logs, EOA);
  assert.equal(d.get(USDC), -1_620_000_000n);
  assert.equal(d.get(WBTC), 2_980_000n);
  assert.equal(d.size, 2);
});

test("receiptDeltas: self-transfers net to zero; non-Transfer logs ignored", () => {
  const logs: ReceiptLogLike[] = [
    xfer(USDC, EOA, EOA, 700n),
    {
      address: USDC,
      topics: ["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", pad(EOA), pad(POOL)],
      data: hex(999n),
    },
  ];
  const d = receiptDeltas(logs, EOA);
  assert.equal(d.get(USDC), 0n);
});

test("receiptDeltas: malformed entries skipped", () => {
  const logs: ReceiptLogLike[] = [
    { address: USDC, topics: [TRANSFER], data: hex(1n) }, // missing topics
    { address: USDC, topics: [], data: hex(1n) },
    xfer(USDC, POOL, EOA, 10n),
  ];
  const d = receiptDeltas(logs, EOA);
  assert.equal(d.get(USDC), 10n);
});

test("valueDeltaUsd8: marks a buy leg at fair and at exit", () => {
  // Buy 0.0298 WBTC for $1,620 — at fair +$168, at exit (80% of fair) -$189.
  const deltas = new Map<string, bigint>([
    [USDC, -1_620_000_000n],
    [WBTC, 2_980_000n],
  ]) as Map<`0x${string}`, bigint>;
  const fair = valueDeltaUsd8(
    deltas,
    (t) => (t === USDC ? USDC_PX : t === WBTC ? WBTC_FAIR_PX : undefined),
  );
  const exit = valueDeltaUsd8(
    deltas,
    (t) => (t === USDC ? USDC_PX : t === WBTC ? WBTC_EXIT_PX : undefined),
  );
  // -$1620 + 0.0298 * $60_000 = +$168
  assert.equal(fair.valueUsd8, 168n * 10n ** 8n);
  // -$1620 + 0.0298 * $48_000 = -$189.60
  assert.equal(exit.valueUsd8, -18_960_000_000n);
  assert.deepEqual(fair.unpriced, []);
});

test("valueDeltaUsd8: unpriced tokens are reported, not dropped silently", () => {
  const deltas = new Map<string, bigint>([[WBTC, 100n], ["0xdeaddeaddeaddeaddeaddeaddeaddeaddeaddead", 7n]]) as Map<
    `0x${string}`,
    bigint
  >;
  const r = valueDeltaUsd8(deltas, (t) =>
    t === WBTC ? WBTC_FAIR_PX : undefined,
  );
  assert.equal(r.valueUsd8, (100n * WBTC_FAIR_PX.usd8PerUnit) / WBTC_FAIR_PX.scale);
  assert.deepEqual(r.unpriced, ["0xdeaddeaddeaddeaddeaddeaddeaddeaddeaddead"]);
});

test("valueDeltaUsd8: zero deltas and empty maps", () => {
  const deltas = new Map<`0x${string}`, bigint>([[USDC, 0n]]);
  const r = valueDeltaUsd8(deltas, () => USDC_PX);
  assert.equal(r.valueUsd8, 0n);
  const empty = valueDeltaUsd8(new Map(), () => undefined);
  assert.equal(empty.valueUsd8, 0n);
  assert.deepEqual(empty.unpriced, []);
});

// ---- divergence breaker ----------------------------------------------------

const HALT = 250n * 10n ** 8n; // $250
const RESUME = 0n;
const HALT_BLOCKS = 150n;

test("divRecord: on-promise fills leave the gate open", () => {
  let st: DivBreaker = divBreakerInit();
  for (let i = 0; i < 100; i++) {
    st = divRecord(st, 4n * 10n ** 8n, 4n * 10n ** 8n, HALT, RESUME, HALT_BLOCKS, BigInt(i));
  }
  assert.equal(st.shortfallUsd8, 0n);
  assert.equal(st.haltedUntil, 0n);
  assert.equal(divHalted(st, 99n), false);
});

test("divRecord: profitable fills cannot trip the breaker", () => {
  let st = divBreakerInit();
  st = divRecord(st, 4n * 10n ** 8n, 40n * 10n ** 8n, HALT, RESUME, HALT_BLOCKS, 1n);
  assert.equal(st.shortfallUsd8, 0n); // realized > expected -> surplus, not shortfall
  assert.equal(st.haltedUntil, 0n);
});

test("divRecord: sustained under-delivery trips at the bound", () => {
  let st = divBreakerInit();
  // Each fill promises +$4, realizes -$100 — the phantom regime.
  st = divRecord(st, 4n * 10n ** 8n, -100n * 10n ** 8n, HALT, RESUME, HALT_BLOCKS, 1n);
  assert.equal(st.shortfallUsd8, 104n * 10n ** 8n);
  assert.equal(divHalted(st, 1n), false);
  st = divRecord(st, 4n * 10n ** 8n, -100n * 10n ** 8n, HALT, RESUME, HALT_BLOCKS, 2n);
  assert.equal(st.shortfallUsd8, 208n * 10n ** 8n);
  assert.equal(divHalted(st, 2n), false);
  // Third fill crosses $250: gate closes for HALT_BLOCKS.
  st = divRecord(st, 4n * 10n ** 8n, -100n * 10n ** 8n, HALT, RESUME, HALT_BLOCKS, 3n);
  assert.equal(divHalted(st, 3n), true);
  assert.equal(st.haltedUntil, 3n + HALT_BLOCKS);
});

test("divRecord: halt settles the loss so it cannot re-trip on the same bleed", () => {
  let st = divBreakerInit();
  st = divRecord(st, 0n, -300n * 10n ** 8n, HALT, RESUME, HALT_BLOCKS, 5n);
  assert.equal(divHalted(st, 5n), true);
  assert.equal(st.shortfallUsd8, RESUME); // settled to the resume baseline
  // The halt horizon is absolute — still halted inside it.
  assert.equal(divHalted(st, 5n + HALT_BLOCKS - 1n), true);
  assert.equal(divHalted(st, 5n + HALT_BLOCKS), false);
  // After the horizon a fresh -$100 fill re-arms below the bound, not at it.
  st = divRecord(st, 0n, -100n * 10n ** 8n, HALT, RESUME, HALT_BLOCKS, 5n + HALT_BLOCKS);
  assert.equal(st.shortfallUsd8, 100n * 10n ** 8n);
  assert.equal(divHalted(st, 5n + HALT_BLOCKS), false);
});

test("divRecord: recovery before the bound shrinks the shortfall", () => {
  let st = divBreakerInit();
  st = divRecord(st, 0n, -200n * 10n ** 8n, HALT, RESUME, HALT_BLOCKS, 1n);
  assert.equal(st.shortfallUsd8, 200n * 10n ** 8n);
  st = divRecord(st, 0n, 180n * 10n ** 8n, HALT, RESUME, HALT_BLOCKS, 2n);
  assert.equal(st.shortfallUsd8, 20n * 10n ** 8n);
  st = divRecord(st, 0n, -100n * 10n ** 8n, HALT, RESUME, HALT_BLOCKS, 3n);
  assert.equal(st.shortfallUsd8, 120n * 10n ** 8n);
  assert.equal(divHalted(st, 3n), false);
});

test("divRecord: disabled breaker never trips", () => {
  let st = divBreakerInit();
  st = divRecord(st, 0n, -10_000n * 10n ** 8n, 0n, RESUME, HALT_BLOCKS, 1n);
  assert.equal(st.haltedUntil, 0n);
  assert.equal(divHalted(st, 1n), false);
});

test("phantom-edge regression: a persistent phantom regime halts on fill one", () => {
  // The incident shape: every buy quotes +10% edge at fair and delivers
  // inventory whose realizable exit is ~15% under cost — promise +$400,
  // realized -$580 on a $4k leg. Without the breaker the bleed ran 2,126
  // fills / ~$750k; with HALT=$250 the first fill already trips it.
  let st = divBreakerInit();
  const promised = 400n * 10n ** 8n;
  const realized = -580n * 10n ** 8n;
  let sends = 0;
  for (let block = 1n; block < 10_000n && !divHalted(st, block); block++) {
    sends++;
    st = divRecord(st, promised, realized, HALT, RESUME, HALT_BLOCKS, block);
  }
  // shortfall = 400 - (-580) = $980 >= $250 — the phantom cannot sustain.
  assert.equal(sends, 1);
  assert.equal(divHalted(st, 1n), true);
  // The settled ledger acknowledges the loss once: fresh divergence is
  // measured against the resume baseline after the halt horizon.
  assert.equal(st.shortfallUsd8, RESUME);
});

test("phantom-edge regression: small divergences still bound the bleed", () => {
  // A subtler phantom: each fill promises +$4 and realizes -$100 — the
  // gate closes on fill 3 (shortfall $312 >= $250), capping the realized
  // bleed at ~3 legs instead of compounding for 8.5 hours.
  let st = divBreakerInit();
  const promised = 4n * 10n ** 8n;
  const realized = -100n * 10n ** 8n;
  let sends = 0;
  let totalRealized = 0n;
  for (let block = 1n; block < 10_000n && !divHalted(st, block); block++) {
    sends++;
    totalRealized += realized;
    st = divRecord(st, promised, realized, HALT, RESUME, HALT_BLOCKS, block);
  }
  assert.equal(sends, 3);
  assert.equal(totalRealized, -300n * 10n ** 8n);
  assert.equal(st.haltedUntil, 3n + HALT_BLOCKS);
  // While halted no sends fire — the loop's gate kept the count at 3.
  assert.equal(divHalted(st, 150n), true);
  assert.equal(divHalted(st, 154n), false);
});

test("receiptDeltas: keys are lowercase — pxMarks lookups must match", () => {
  // Contract the runner's pxMarks normalization relies on (Devin Review
  // bug: mixed-case token keys made every delta unpriced).
  const MIXED = "0x04370d7F67549867eB93427B453FF5F6ceb0A27A" as `0x${string}`;
  const logs: ReceiptLogLike[] = [xfer(MIXED, POOL, EOA, 42n)];
  const d = receiptDeltas(logs, EOA);
  assert.deepEqual([...d.keys()], [MIXED.toLowerCase()]);
});

test("divSerialize/divParse round-trips the breaker", () => {
  const st: DivBreaker = {
    expectedUsd8: 123_456_789n,
    realizedUsd8: -987_654n,
    shortfallUsd8: 42_000n,
    haltedUntil: 9_999n,
  };
  const back = divParse(JSON.stringify(divSerialize(st)));
  assert.deepEqual(back, st);
  assert.equal(divHalted(back, 9_998n), true);
  assert.equal(divHalted(back, 9_999n), false);
});

test("divParse: restart inside the halt horizon stays halted", () => {
  // The watchdog-relaunch scenario: halted at block 100 until 250; a restart
  // at block 120 must reload haltedUntil, not reopen the edge class.
  let st = divRecord(
    divBreakerInit(),
    400n * 10n ** 8n,
    -580n * 10n ** 8n,
    HALT,
    RESUME,
    HALT_BLOCKS,
    100n,
  );
  assert.equal(st.haltedUntil, 250n);
  st = divParse(JSON.stringify(divSerialize(st)));
  assert.equal(divHalted(st, 120n), true);
  assert.equal(divHalted(st, 250n), false);
});

test("divParse: missing fields degrade to zero, garbage throws", () => {
  const st = divParse('{"haltedUntil":"77"}');
  assert.equal(st.haltedUntil, 77n);
  assert.equal(st.shortfallUsd8, 0n);
  assert.equal(divParse("{}").haltedUntil, 0n);
  assert.throws(() => divParse("not json"));
  assert.throws(() => divParse("[1,2,3]"));
  assert.throws(() => divParse("null"));
  // Malformed numerics read as zero rather than NaN-ing a BigInt.
  assert.equal(divParse('{"haltedUntil":"abc"}').haltedUntil, 0n);
});
