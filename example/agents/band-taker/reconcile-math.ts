// reconcile-math.ts — pure math for the executor runner's realized-vs-quoted
// reconciliation: per-send outcome measurement from receipt Transfer logs and
// the cumulative divergence breaker that halts a leg class when fills stop
// realizing what their quotes promised.
//
// Why this exists (the phantom-edge incident): every executor fill honors its
// profit floor atomically — but the floor is denominated at the ORACLE FAIR
// price, and on the practice devnet venues sat 10-45% below fair for hours.
// A buy that "passes" delivers base marked at fair while its only realizable
// exit is a pool price already under water. 2,126 sends each logged a
// positive expected netUsd while the book bled ~$750k — nobody measured the
// realized delta. This module is the ledger that was missing, plus the
// breaker that would have stopped the bleed after a bounded divergence.
import type { Address } from "viem";

// keccak256("Transfer(address,address,uint256)")
const TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

// Minimal receipt-log shape so tests can hand synthetic entries without
// pulling the full viem Log type.
export interface ReceiptLogLike {
  address: string;
  topics: readonly string[];
  data: string;
}

const addrOfTopic = (topic: string): string => {
  const h = topic.toLowerCase().replace(/^0x/, "");
  return "0x" + h.slice(-40);
};

// Sum signed ERC20 Transfer deltas touching `eoa` from one transaction's
// logs: +value for each Transfer into the EOA, -value for each out. Reads the
// receipt's own logs, so concurrent traffic on the same wallet (the band bot
// shares the EOA) does not contaminate the measurement — only this tx's
// movements count. The executor sweeps every acquired token to the owner, so
// the full realized leg lands in these deltas.
export function receiptDeltas(
  logs: readonly ReceiptLogLike[],
  eoa: Address,
): Map<Address, bigint> {
  const deltas = new Map<Address, bigint>();
  const who = eoa.toLowerCase();
  for (const log of logs) {
    if ((log.topics[0] ?? "").toLowerCase() !== TRANSFER_TOPIC) continue;
    if (log.topics.length < 3) continue; // indexed-data variants we don't use
    const from = addrOfTopic(log.topics[1] as string);
    const to = addrOfTopic(log.topics[2] as string);
    if (from !== who && to !== who) continue;
    const value = BigInt(log.data);
    const token = log.address.toLowerCase() as Address;
    let delta = deltas.get(token) ?? 0n;
    if (to === who) delta += value;
    if (from === who) delta -= value;
    deltas.set(token, delta);
  }
  return deltas;
}

// A token's value scale: usd8PerUnit is USD(1e-8) per WHOLE base unit (the
// same units the fair feeds answer in); scale is 10^decimals, so
// delta * usd8PerUnit / scale is the delta's USD-8dec value.
export interface TokenPx {
  usd8PerUnit: bigint;
  scale: bigint;
}

// Mark a map of signed token deltas at a per-token price resolver. Returns
// the USD-8dec total plus the tokens that had no price (their deltas are
// excluded — the caller logs them rather than silently dropping).
export function valueDeltaUsd8(
  deltas: ReadonlyMap<Address, bigint>,
  px: (token: Address) => TokenPx | undefined,
): { valueUsd8: bigint; unpriced: Address[] } {
  let valueUsd8 = 0n;
  const unpriced: Address[] = [];
  for (const [token, delta] of deltas) {
    if (delta === 0n) continue;
    const p = px(token);
    if (!p || p.scale === 0n) {
      unpriced.push(token);
      continue;
    }
    valueUsd8 += (delta * p.usd8PerUnit) / p.scale;
  }
  return { valueUsd8, unpriced };
}

// ---- divergence breaker ----------------------------------------------------
// Cumulative promised-vs-realized shortfall with a fixed halt horizon. Each
// landed (or reverted) send records the net it quoted and the net it
// measured; when the open shortfall reaches haltUsd8 the gate closes for
// haltBlocks blocks. On trip the ledger "settles" the halted loss: expected
// is shifted down so the post-trip shortfall starts at resumeUsd8 — a
// Schmitt-style reset that stops a one-off bad fill from re-tripping the
// gate on every following send while still catching a sustained bleed.
export interface DivBreaker {
  expectedUsd8: bigint; // cumulative promised net since last settle
  realizedUsd8: bigint; // cumulative measured net since last settle
  shortfallUsd8: bigint; // max(0, expected - realized)
  haltedUntil: bigint; // block the gate reopens; 0 = open
}

export const divBreakerInit = (): DivBreaker => ({
  expectedUsd8: 0n,
  realizedUsd8: 0n,
  shortfallUsd8: 0n,
  haltedUntil: 0n,
});

export function divHalted(st: DivBreaker, block: bigint): boolean {
  return block < st.haltedUntil;
}

// Wire format for EDGE_DIV_STATE_PATH persistence: decimal strings (JSON
// can't carry bigint). divParse is strict on shape but tolerant of missing
// fields — a half-written or older file degrades to zeros, never throws a
// half-populated breaker back into the loop.
export function divSerialize(st: DivBreaker): Record<string, string> {
  return {
    expectedUsd8: st.expectedUsd8.toString(),
    realizedUsd8: st.realizedUsd8.toString(),
    shortfallUsd8: st.shortfallUsd8.toString(),
    haltedUntil: st.haltedUntil.toString(),
  };
}

export function divParse(text: string): DivBreaker {
  const s = JSON.parse(text) as Record<string, unknown>;
  if (typeof s !== "object" || s === null || Array.isArray(s)) {
    throw new Error("edge-div state is not an object");
  }
  const num = (v: unknown): bigint =>
    typeof v === "string" && /^-?\d+$/.test(v) ? BigInt(v) : 0n;
  return {
    expectedUsd8: num(s.expectedUsd8),
    realizedUsd8: num(s.realizedUsd8),
    shortfallUsd8: num(s.shortfallUsd8),
    haltedUntil: num(s.haltedUntil),
  };
}

// Record one outcome. expectedUsd8 is the net the send quoted (USDC units x
// USD8_PER_USDC); realizedUsd8 is the measured outcome minus charged gas —
// negative entries are expected (a reverted send realizes only -gas).
// Returns the updated state; the caller emits the event fields.
export function divRecord(
  st: DivBreaker,
  expectedUsd8: bigint,
  realizedUsd8: bigint,
  haltUsd8: bigint,
  resumeUsd8: bigint,
  haltBlocks: bigint,
  block: bigint,
): DivBreaker {
  if (haltUsd8 <= 0n) return st; // breaker disabled
  const next: DivBreaker = {
    expectedUsd8: st.expectedUsd8 + expectedUsd8,
    realizedUsd8: st.realizedUsd8 + realizedUsd8,
    shortfallUsd8: 0n,
    haltedUntil: st.haltedUntil,
  };
  const raw = next.expectedUsd8 - next.realizedUsd8;
  next.shortfallUsd8 = raw > 0n ? raw : 0n;
  if (next.shortfallUsd8 >= haltUsd8 && !divHalted(next, block)) {
    next.haltedUntil = block + haltBlocks;
    // Settle: the realized loss is acknowledged once, so the gate measures
    // divergence accumulated after the halt, not the halted loss itself.
    next.expectedUsd8 = next.realizedUsd8 + resumeUsd8;
    next.shortfallUsd8 = resumeUsd8 > 0n ? resumeUsd8 : 0n;
  }
  return next;
}
