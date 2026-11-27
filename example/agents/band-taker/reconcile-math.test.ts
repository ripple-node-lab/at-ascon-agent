// Unit tests for reconcile-math.ts — the realized-vs-quoted ledger the
// executor runner writes after every send, and the divergence breaker that
// halts a leg class when fills stop realizing what quotes promised.
// Run: node --import tsx --test example/agents/band-taker/reconcile-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  divBreakerInit,
  divHalted,
  divLedgersGet,
  divLedgersHalted,
  divLedgersInit,
  divLedgersParse,
  divLedgersRecord,
  divLedgersSerialize,
  divLedgersStale,
  DIV_SHARED_BASE,
  divParse,
  divRecord,
  divSerialize,
  divStale,
  exitPxPerUnit,
  NATIVE_TOKEN,
  receiptDeltas,
  transferDeltasFrom,
  redeemSpentPx,
  lstShareExitPx,
  resalePx,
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
const DEPOSIT =
  "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const WITHDRAWAL =
  "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
const WETH = "0x4806dddb01a3518a45fc51ca745bf153a0c42ee2";
const EUSD = "0xdf2fa95a33ad6d8f31eacbc3b0f4249cc0e8cdd4";
const ZERO = "0x0000000000000000000000000000000000000000";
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

// WETH9 Deposit(dst, wad) / Withdrawal(src, wad) — one indexed address, wad in
// data. The devnet WETH emits these INSTEAD of Transfer on mint/burn.
function wethEv(topic: string, who: string, wad: bigint): ReceiptLogLike {
  return { address: WETH, topics: [topic, pad(who)], data: hex(wad) };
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

test("transferDeltasFrom: sums only direct contract-to-owner transfers", () => {
  const logs = [
    xfer(USDC, EXEC, EOA, 25n),
    xfer(USDC, EXEC, EOA, 7n),
    xfer(USDC, EOA, EXEC, 100n),
    xfer(USDC, EXEC, OTHER, 100n),
    xfer(USDC, OTHER, EOA, 100n),
  ];
  const d = transferDeltasFrom(logs, EXEC, EOA);
  assert.equal(d.get(USDC), 32n);
  assert.equal(d.size, 1);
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
    savedAtBlock: 8_800n,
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

// ---- WETH9 Deposit/Withdrawal folding + NATIVE sentinel ---------------------
// The devnet WETH emits Deposit/Withdrawal (not Transfer) on mint/burn, and
// the eUSD-redeem-slow leg pays out native ETH — invisible to a Transfer-only
// ledger. These cover the review finding that slow-phase rows invented loss.

test("receiptDeltas: Deposit folds to +WETH/-NATIVE at the EOA", () => {
  const wad = 700_000_000_000_000_000n; // 0.7 ETH
  const d = receiptDeltas([wethEv(DEPOSIT, EOA, wad)], EOA, WETH);
  assert.equal(d.get(WETH), wad);
  assert.equal(d.get(NATIVE_TOKEN), -wad);
});

test("receiptDeltas: Withdrawal folds to -WETH/+NATIVE at the EOA", () => {
  const wad = 300_000_000_000_000_000n;
  const d = receiptDeltas([wethEv(WITHDRAWAL, EOA, wad)], EOA, WETH);
  assert.equal(d.get(WETH), -wad);
  assert.equal(d.get(NATIVE_TOKEN), wad);
});

test("receiptDeltas: Deposit/Withdrawal for other accounts ignored", () => {
  const logs = [
    wethEv(DEPOSIT, OTHER, 1_000n), // contract-internal wrap (e.g. AtomicRedeem)
    wethEv(WITHDRAWAL, OTHER, 2_000n),
  ];
  const d = receiptDeltas(logs, EOA, WETH);
  assert.equal(d.size, 0);
});

test("receiptDeltas: Deposit/Withdrawal need the weth contract opt-in", () => {
  const logs = [wethEv(DEPOSIT, EOA, 1_000n)];
  // Without `weth` they are not Transfer events -> ignored entirely.
  assert.equal(receiptDeltas(logs, EOA).size, 0);
  // A Deposit event on a DIFFERENT token contract never folds either.
  const other = { address: USDC, topics: [DEPOSIT, pad(EOA)], data: hex(5n) };
  const d = receiptDeltas([other], EOA, WETH);
  assert.equal(d.size, 0);
});

test("receiptDeltas: wrap + Transfer mixes net per token", () => {
  // A tx that both wraps 0.5 ETH and sends a plain WETH transfer out.
  const logs = [
    wethEv(DEPOSIT, EOA, 500_000_000_000_000_000n),
    xfer(WETH, EOA, POOL, 200_000_000_000_000_000n),
  ];
  const d = receiptDeltas(logs, EOA, WETH);
  assert.equal(d.get(WETH), 300_000_000_000_000_000n);
  assert.equal(d.get(NATIVE_TOKEN), -500_000_000_000_000_000n);
});

test("wrap row prices to ~zero at the WETH mark, not invented profit", () => {
  // The review finding: a wrap leg "receives WETH for free" under a
  // Transfer-only reader. Folded, the pair marks to ~-gas.
  const wad = 800_000_000_000_000_000n;
  const d = receiptDeltas([wethEv(DEPOSIT, EOA, wad)], EOA, WETH);
  const WETH_PX: TokenPx = { usd8PerUnit: 3_000n * 10n ** 8n, scale: 10n ** 18n };
  const px = (t: string) =>
    t === NATIVE_TOKEN || t === WETH ? WETH_PX : undefined;
  const v = valueDeltaUsd8(d as Map<`0x${string}`, bigint>, px);
  assert.equal(v.valueUsd8, 0n); // +wad*px - wad*px — no invented value
  assert.deepEqual(v.unpriced, []);
});

test("slow-trip regression: the four-phase ledger nets to ~-gas, not a loss", () => {
  // The review finding verbatim: a successful slow redemption recorded the
  // eUSD spend as a loss and never recovered the ETH payout. Rebuild the
  // trip's receipts at math level and sum them the way the runner does.
  const eusdWei = 4_100n * 10n ** 18n; // ~4,100 eUSD bought
  const ethOut = 1_400_000_000_000_000_000n; // 1.4 ETH payout
  const usdcOut = 4_180_000_000n; // $4,180 USDC from the unwind
  const receipts: ReceiptLogLike[][] = [
    // buy: -USDC, +eUSD at the pool discount
    [xfer(USDC, EOA, POOL, 4_000_000_000n), xfer(EUSD, POOL, EOA, eusdWei)],
    // redeem: -eUSD (burn/pull), +ETH (no event -> extraDeltas in the runner;
    // simulated here by injecting the NATIVE delta directly)
    [xfer(EUSD, EOA, EXEC, eusdWei)],
    // wrap: Deposit mints WETH, ETH side invisible in logs
    [wethEv(DEPOSIT, EOA, ethOut)],
    // unwind: -WETH, +USDC
    [xfer(WETH, EOA, POOL, ethOut), xfer(USDC, POOL, EOA, usdcOut)],
  ];
  const total = new Map<`0x${string}`, bigint>();
  const addAll = (d: Map<`0x${string}`, bigint>) => {
    for (const [t, v] of d) total.set(t, (total.get(t) ?? 0n) + v);
  };
  for (const logs of receipts) addAll(receiptDeltas(logs, EOA, WETH));
  // The redeem phase's synthetic delta (ethOut decoded from Redeemed).
  total.set(NATIVE_TOKEN, (total.get(NATIVE_TOKEN) ?? 0n) + ethOut);
  const WETH_PX: TokenPx = { usd8PerUnit: 3_000n * 10n ** 8n, scale: 10n ** 18n };
  const EUSD_PX: TokenPx = {
    usd8PerUnit: (ethOut * WETH_PX.usd8PerUnit) / eusdWei, // redeemable px
    scale: 10n ** 18n,
  };
  const px = (t: string): TokenPx | undefined =>
    t === USDC
      ? USDC_PX
      : t === WETH || t === NATIVE_TOKEN
        ? WETH_PX
        : t === EUSD
          ? EUSD_PX
          : undefined;
  const v = valueDeltaUsd8(total, px);
  // -$4000 + $4180 = +$180; eUSD/NATIVE legs cancel. The old ledger would
  // have shown ~-$4,000 (eUSD spend invisible + payout invisible).
  assert.equal(v.valueUsd8, 180n * 10n ** 8n);
  assert.deepEqual(v.unpriced, []);
});

test("valueDeltaUsd8: NATIVE marks through its resolver like any token", () => {
  const WETH_PX: TokenPx = { usd8PerUnit: 2_500n * 10n ** 8n, scale: 10n ** 18n };
  const deltas = new Map<`0x${string}`, bigint>([[NATIVE_TOKEN, 2n * 10n ** 18n]]);
  const v = valueDeltaUsd8(deltas, (t) => (t === NATIVE_TOKEN ? WETH_PX : undefined));
  assert.equal(v.valueUsd8, 5_000n * 10n ** 8n); // 2 ETH * $2,500
  const u = valueDeltaUsd8(deltas, () => undefined);
  assert.deepEqual(u.unpriced, [NATIVE_TOKEN]);
});

// ---- exitPxPerUnit ---------------------------------------------------------

test("exitPxPerUnit: marked value is a lower bound on every admitted fill", () => {
  // Gate quotes resale of floorBase=3_756_529 WBTC-sat for 199_997_603_960 usd8.
  // The mark divides by the EXPECTED fill amountOut=4_000_000, so any fill F in
  // [floorBase, amountOut] marks <= resaleFloor <= resale(F) — the breaker sees
  // real divergence instead of a floor-size per-unit px hiding it.
  const floor = 3_756_529n;
  const amountOut = 4_000_000n;
  const resaleUsd8 = 199_997_603_960n;
  const scale = 10n ** 8n;
  const px = exitPxPerUnit(resaleUsd8, amountOut, scale);
  // Fill exactly at floor: marked < its true resale (conservative).
  const markedFloor = (floor * px) / scale;
  assert.ok(markedFloor <= resaleUsd8);
  // Fill at amountOut: marked == resale quote (exact at the expected size).
  const markedOut = (amountOut * px) / scale;
  assert.ok(markedOut <= resaleUsd8);
  assert.ok(markedOut >= resaleUsd8 - scale); // within the int division remainder
  // The OLD (buggy) floor-size px would have marked the expected fill HIGHER
  // than its resale — assert the new px is strictly lower for amountOut > floor.
  const pxOld = exitPxPerUnit(resaleUsd8, floor, scale);
  assert.ok(pxOld > px);
  assert.ok((amountOut * pxOld) / scale > resaleUsd8);
});

test("exitPxPerUnit: zero/dust inputs guard to zero", () => {
  assert.equal(exitPxPerUnit(100n, 0n, 10n ** 8n), 0n);
  assert.equal(exitPxPerUnit(0n, 5n, 10n ** 8n), 0n);
  // Rounding truncates toward zero, never up: 1e9 / 3 = 333,333,333.33…
  assert.equal(exitPxPerUnit(10n, 3n, 10n ** 8n), 333_333_333n);
});

// ---- savedAtBlock / divStale ----------------------------------------------

test("divStale: a save point above the chain tip is stale", () => {
  // The reset-devnet scenario: state was written at block 286,000; the fresh
  // chain sits at block 500. savedAt > block proves the file is foreign.
  const st = divParse(
    JSON.stringify({ haltedUntil: "286150", savedAtBlock: "286000" }),
  );
  assert.equal(divStale(st, 500n), true);
  assert.equal(divStale(st, 286_000n), false);
  assert.equal(divStale(st, 286_100n), false);
});

test("divStale: init and fieldless files are never stale", () => {
  assert.equal(divStale(divBreakerInit(), 1n), false);
  assert.equal(divParse("{}").savedAtBlock, 0n);
  assert.equal(divStale(divParse("{}"), 1n), false);
  // An old-format file (no savedAtBlock) parses to 0 -> honored, not dropped.
  const old = divParse(JSON.stringify({ haltedUntil: "250" }));
  assert.equal(divStale(old, 120n), false);
  assert.equal(divHalted(old, 120n), true);
});

test("divRecord: preserves savedAtBlock across records", () => {
  let st = divBreakerInit();
  st = { ...st, savedAtBlock: 700n };
  st = divRecord(st, 0n, -300n * 10n ** 8n, HALT, RESUME, HALT_BLOCKS, 701n);
  assert.equal(st.savedAtBlock, 700n);
  assert.equal(st.haltedUntil, 701n + HALT_BLOCKS);
});

test("divSerialize: savedAtBlock round-trips through the wire format", () => {
  const st: DivBreaker = {
    ...divBreakerInit(),
    haltedUntil: 900n,
    savedAtBlock: 750n,
  };
  const back = divParse(JSON.stringify(divSerialize(st)));
  assert.equal(back.savedAtBlock, 750n);
  assert.deepEqual(back, st);
});

// ---- resalePx / redeemSpentPx (post-trade measured marks) -----------------

test("resalePx: valueDeltaUsd8 returns the whole-amount quote exactly", () => {
  // A re-quoted resale prices the realized fill with zero rounding loss —
  // the px scale is the delta itself.
  const deltas = new Map<`0x${string}`, bigint>([
    ["0xbase", 399_690_000_000_000_000n],
  ]);
  const resaleUsd8 = 10_250n * 10n ** 8n;
  const marked = valueDeltaUsd8(
    deltas,
    () => resalePx(resaleUsd8, 399_690_000_000_000_000n),
  );
  assert.equal(marked.valueUsd8, resaleUsd8);
});

test("resalePx: works for dust-sized deltas", () => {
  const deltas = new Map<`0x${string}`, bigint>([["0xbase", 7n]]);
  const marked = valueDeltaUsd8(deltas, () => resalePx(3n, 7n));
  assert.equal(marked.valueUsd8, 3n);
});

test("resalePx: a sell leg's negative delta is not priced by the re-quote", () => {
  // The caller only wraps positive deltas — a spent base leg must stay at its
  // pxMarks cost basis so below-fair sells still show their loss.
  const deltas = new Map<`0x${string}`, bigint>([
    ["0xbase", -1_000_000_000_000_000_000n],
  ]);
  const costBasis: TokenPx = { usd8PerUnit: 3_000n * 10n ** 8n, scale: 10n ** 18n };
  const marked = valueDeltaUsd8(
    deltas,
    () => costBasis, // no override applied for d <= 0
  );
  assert.equal(marked.valueUsd8, -3_000n * 10n ** 8n);
});

test("redeemSpentPx: full redemption prices the spend at the payout ratio", () => {
  // 100 eUSD spent, 0.0328 ETH out, WETH at $3,000 -> eUSD marks at 98.4c.
  const px = redeemSpentPx(
    32_800_000_000_000_000n,
    100n * 10n ** 18n,
    3_000n * 10n ** 8n,
  );
  assert.equal(px, 98_400_000n);
});

test("redeemSpentPx: partial redemption still cancels the ETH leg exactly", () => {
  // 50 of 100 held eUSD actually redeemed for the same 0.0328 ETH payout —
  // the per-SPENT mark doubles so the ledger row nets to ~zero, not +profit.
  const wethUsd8 = 3_000n * 10n ** 8n;
  const ethOut = 32_800_000_000_000_000n;
  const spent = 50n * 10n ** 18n;
  const px = redeemSpentPx(ethOut, spent, wethUsd8);
  const deltas = new Map<`0x${string}`, bigint>([
    ["0xeusd", -spent],
    [NATIVE_TOKEN, ethOut],
  ]);
  const marked = valueDeltaUsd8(deltas, (t) =>
    t === NATIVE_TOKEN
      ? { usd8PerUnit: wethUsd8, scale: 10n ** 18n }
      : { usd8PerUnit: px, scale: 10n ** 18n },
  );
  assert.equal(marked.valueUsd8, 0n);
});

test("redeemSpentPx: zero spend returns zero (mark irrelevant)", () => {
  assert.equal(redeemSpentPx(10n ** 18n, 0n, 3_000n * 10n ** 8n), 0n);
});

// ---- lstShareExitPx --------------------------------------------------------
// The LST pool sell moves `shares` out for `poolOut` WETH. The share leg's
// TokenPx must value on the SAME basis as the +WETH leg — whatever px the
// proceeds get (requote override or stored exit) — or a fair-vs-market gap
// books a phantom loss of the whole notional (observed -$20.3k on a +$55
// expected sell).

const SHARES = 10_997_393_637_735_612_405n; // ~11.0e18 shares
const POOL_OUT = 11_056_281_263_193_870_927n; // ~11.06e18 wei WETH
const WETH_EXIT: TokenPx = { usd8PerUnit: 114_800_000_000n, scale: 10n ** 18n }; // $1,148/WETH

test("lstShareExitPx: exact fill cancels the WETH leg to zero", () => {
  const sharePx = lstShareExitPx(POOL_OUT, SHARES, WETH_EXIT);
  const deltas = new Map<`0x${string}`, bigint>([
    ["0xlst", -SHARES],
    ["0xweth", POOL_OUT],
  ]);
  const marked = valueDeltaUsd8(deltas, (t) =>
    t === "0xlst" ? sharePx : WETH_EXIT,
  );
  assert.equal(marked.valueUsd8, 0n);
});

test("lstShareExitPx: fair-vs-market basis gap is eliminated", () => {
  // The phantom the fix removes: share leg at fair feed ($3k/WETH basis)
  // against proceeds at real resale ($1,148/WETH) booked ~-$20k for an
  // ~11-WETH sell. Same-basis marking yields ~0 regardless of the fair px.
  const sharePx = lstShareExitPx(POOL_OUT, SHARES, WETH_EXIT);
  const deltas = new Map<`0x${string}`, bigint>([["0xlst", -SHARES]]);
  const v = valueDeltaUsd8(deltas, () => sharePx).valueUsd8;
  // share leg alone: -poolOut * wethExit = -(11.056 WETH * $1,148)
  const expected = -(POOL_OUT * WETH_EXIT.usd8PerUnit) / WETH_EXIT.scale;
  assert.equal(v, expected);
  assert.ok(v < 0n && v > -13_000n * 10n ** 8n); // ~-$12.7k, never -$33k
});

test("lstShareExitPx: scales with a partial share delta", () => {
  // If the receipt's share delta is half the quoted size, the leg values at
  // half the proceeds — proportional, not all-or-nothing.
  const sharePx = lstShareExitPx(POOL_OUT, SHARES, WETH_EXIT);
  const half = valueDeltaUsd8(
    new Map<`0x${string}`, bigint>([["0xlst", -SHARES / 2n]]),
    () => sharePx,
  ).valueUsd8;
  const full = -(POOL_OUT * WETH_EXIT.usd8PerUnit) / WETH_EXIT.scale;
  assert.equal(half, full / 2n);
});

test("lstShareExitPx: a degraded WETH exit px propagates", () => {
  // A cheaper WETH mark shrinks the share leg symmetrically — both legs
  // always sit on one basis, so a stale or degraded WETH px can never
  // re-open the basis gap.
  const low: TokenPx = { usd8PerUnit: 800n * 10n ** 8n, scale: 10n ** 18n };
  const px = lstShareExitPx(POOL_OUT, SHARES, low);
  const deltas = new Map<`0x${string}`, bigint>([
    ["0xlst", -SHARES],
    ["0xweth", POOL_OUT],
  ]);
  assert.equal(valueDeltaUsd8(deltas, (t) => (t === "0xlst" ? px : low)).valueUsd8, 0n);
});

test("lstShareExitPx: small-scale WETH px keeps precision", () => {
  // TokenPx scale follows the marked amount (resalePx style) — a non-WAD
  // scale must still cancel exactly.
  const pxOdd: TokenPx = { usd8PerUnit: 12_686_500_000n, scale: 11_056_281_263_193_870_927n };
  const px = lstShareExitPx(POOL_OUT, SHARES, pxOdd);
  const deltas = new Map<`0x${string}`, bigint>([
    ["0xlst", -SHARES],
    ["0xweth", POOL_OUT],
  ]);
  const v = valueDeltaUsd8(deltas, (t) => (t === "0xlst" ? px : pxOdd));
  assert.equal(v.valueUsd8, 0n);
});

test("lstShareExitPx: degenerate inputs return a zero px, not a crash", () => {
  for (const [pool, sh] of [
    [0n, SHARES],
    [POOL_OUT, 0n],
    [-1n, SHARES],
    [POOL_OUT, -1n],
  ] as const) {
    const px = lstShareExitPx(pool, sh, WETH_EXIT);
    assert.equal(px.usd8PerUnit, 0n);
  }
  // Zero WETH scale is degenerate too.
  assert.equal(
    lstShareExitPx(POOL_OUT, SHARES, { usd8PerUnit: 1n, scale: 0n }).usd8PerUnit,
    0n,
  );
});

test("lstShareExitPx: overflow headroom on realistic sizes", () => {
  // 1e30-scale share/pool values still fit bigint arithmetic with room.
  const bigShares = 10n ** 30n;
  const bigPool = 10n ** 30n;
  const px = lstShareExitPx(bigPool, bigShares, WETH_EXIT);
  const deltas = new Map<`0x${string}`, bigint>([
    ["0xlst", -bigShares],
    ["0xweth", bigPool],
  ]);
  assert.equal(
    valueDeltaUsd8(deltas, (t) => (t === "0xlst" ? px : WETH_EXIT)).valueUsd8,
    0n,
  );
});

// ---- per-base divergence ledgers ---------------------------------------------

test("divLedgersRecord: a bleed halts only the bleeding base", () => {
  let l = divLedgersInit();
  // WBTC bleeds past the halt bound; WETH stays clean.
  l = divLedgersRecord(l, "WBTC", 0n, -(HALT + 1n), HALT, RESUME, HALT_BLOCKS, 1n);
  assert.equal(divLedgersHalted(l, "WBTC", 1n), true);
  assert.equal(divLedgersHalted(l, "WETH", 1n), false);
  // The halt horizon is per-base and expires on its own clock.
  assert.equal(divLedgersHalted(l, "WBTC", 1n + HALT_BLOCKS), false);
});

test("divLedgersGet: unknown bases fall back to the shared ledger", () => {
  let l = divLedgersInit();
  l = divLedgersRecord(l, DIV_SHARED_BASE, 0n, -(HALT + 1n), HALT, RESUME, HALT_BLOCKS, 1n);
  assert.equal(divLedgersHalted(l, "WBTC", 1n), true);
  assert.equal(divLedgersHalted(l, "WETH", 1n), true);
});

test("divLedgersRecord: a base's own entry takes over from the shared one", () => {
  let l = divLedgersInit();
  l = divLedgersRecord(l, DIV_SHARED_BASE, 0n, -100n * 10n ** 8n, HALT, RESUME, HALT_BLOCKS, 1n);
  // WBTC records a profit: its own entry starts from the shared ledger's
  // accumulated counters and then diverges.
  l = divLedgersRecord(l, "WBTC", 0n, 200n * 10n ** 8n, HALT, RESUME, HALT_BLOCKS, 2n);
  assert.equal(divLedgersGet(l, "WBTC").shortfallUsd8, 0n);
  assert.equal(divLedgersGet(l, "WETH").shortfallUsd8, 100n * 10n ** 8n);
  assert.notEqual(l.bases.has("WBTC"), false);
});

test("divLedgers round-trip: per-base state survives serialize/parse", () => {
  let l = divLedgersInit();
  l = divLedgersRecord(l, "WBTC", 0n, -(HALT + 1n), HALT, RESUME, HALT_BLOCKS, 1n);
  l = { ...l, savedAtBlock: 7n };
  const back = divLedgersParse(JSON.stringify(divLedgersSerialize(l)));
  assert.equal(back.savedAtBlock, 7n);
  assert.equal(divLedgersHalted(back, "WBTC", 1n), true);
  assert.equal(divLedgersHalted(back, "WETH", 1n), false);
});

test("divLedgersParse: the v1 flat file upgrades to a shared halt", () => {
  let st = divBreakerInit();
  st = divRecord(st, 0n, -(HALT + 1n), HALT, RESUME, HALT_BLOCKS, 5n);
  const legacy = JSON.stringify(divSerialize(st));
  const back = divLedgersParse(legacy);
  assert.equal(divLedgersHalted(back, "WBTC", 6n), true);
  assert.equal(divLedgersHalted(back, "WETH", 6n), true);
});

test("divLedgersParse: a v1 file missing expectedUsd8 keeps its halt", () => {
  // A flat file carrying only haltedUntil must still upgrade to the shared
  // entry — gating the upgrade on expectedUsd8 would reopen a live halt.
  const back = divLedgersParse(JSON.stringify({ haltedUntil: "500" }));
  assert.equal(divLedgersHalted(back, "WBTC", 499n), true);
  assert.equal(divLedgersHalted(back, "WBTC", 500n), false);
});

test("divLedgersStale: a file stamped above the tip is foreign", () => {
  const l = { ...divLedgersInit(), savedAtBlock: 100n };
  assert.equal(divLedgersStale(l, 99n), true);
  assert.equal(divLedgersStale(l, 100n), false);
});
