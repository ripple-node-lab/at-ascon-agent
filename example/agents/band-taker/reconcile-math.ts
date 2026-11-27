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
// keccak256("Deposit(address,uint256)") / keccak256("Withdrawal(address,uint256)")
// — WETH9 mints/burns WITHOUT a Transfer event, so a Transfer-only reader sees
// wrap legs as WETH appearing from nowhere (and unwrap legs as it vanishing).
const DEPOSIT_TOPIC =
  "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const WITHDRAWAL_TOPIC =
  "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";

// Sentinel key for native-ETH deltas. The zero address cannot collide with an
// ERC20 contract; callers resolve it against the WETH mark (ETH ~ WETH 1:1).
export const NATIVE_TOKEN =
  "0x0000000000000000000000000000000000000000" as Address;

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
//
// When `weth` is given, WETH9 Deposit/Withdrawal events on that contract fold
// into paired deltas: Deposit mints +wad WETH against -wad of NATIVE_TOKEN
// (the ETH paid is invisible to logs), Withdrawal the mirror. Priced at the
// same mark the pair nets to ~zero, so wrap/unwrap rows stay honest instead
// of inventing profit (WETH appeared) or loss (ETH spent).
export function receiptDeltas(
  logs: readonly ReceiptLogLike[],
  eoa: Address,
  weth?: Address,
): Map<Address, bigint> {
  const deltas = new Map<Address, bigint>();
  const who = eoa.toLowerCase();
  const wethLc = weth?.toLowerCase();
  const add = (token: Address, delta: bigint) => {
    deltas.set(token, (deltas.get(token) ?? 0n) + delta);
  };
  for (const log of logs) {
    const topic0 = (log.topics[0] ?? "").toLowerCase();
    if (topic0 === TRANSFER_TOPIC) {
      if (log.topics.length < 3) continue; // indexed-data variants we don't use
      const from = addrOfTopic(log.topics[1] as string);
      const to = addrOfTopic(log.topics[2] as string);
      if (from !== who && to !== who) continue;
      const value = BigInt(log.data);
      const token = log.address.toLowerCase() as Address;
      if (to === who) add(token, value);
      if (from === who) add(token, -value);
      continue;
    }
    if (!wethLc || log.address.toLowerCase() !== wethLc) continue;
    if (topic0 === DEPOSIT_TOPIC) {
      const dst = addrOfTopic(log.topics[1] as string);
      if (dst !== who) continue;
      const wad = BigInt(log.data);
      add(wethLc as Address, wad);
      add(NATIVE_TOKEN, -wad);
    } else if (topic0 === WITHDRAWAL_TOPIC) {
      const src = addrOfTopic(log.topics[1] as string);
      if (src !== who) continue;
      const wad = BigInt(log.data);
      add(wethLc as Address, -wad);
      add(NATIVE_TOKEN, wad);
    }
  }
  return deltas;
}

// Sum ERC20 Transfer amounts sent directly from one address to another in a
// single receipt. Unlike receiptDeltas this is directional and never nets
// against owner inventory movements, so the flash lane can identify exactly
// the executor contract's profit sweeps to its owner.
export function transferDeltasFrom(
  logs: readonly ReceiptLogLike[],
  from: Address,
  to: Address,
): Map<Address, bigint> {
  const deltas = new Map<Address, bigint>();
  const src = from.toLowerCase();
  const dst = to.toLowerCase();
  for (const log of logs) {
    if ((log.topics[0] ?? "").toLowerCase() !== TRANSFER_TOPIC) continue;
    if (log.topics.length < 3) continue;
    if (addrOfTopic(log.topics[1] as string) !== src) continue;
    if (addrOfTopic(log.topics[2] as string) !== dst) continue;
    const token = log.address.toLowerCase() as Address;
    deltas.set(token, (deltas.get(token) ?? 0n) + BigInt(log.data));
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
  // Block the ledger was last written at. A persisted state whose save point
  // sits ABOVE the current chain height came from a reset devnet (or another
  // chain): savedAtBlock > block proves the file is stale, so the caller can
  // drop it instead of honoring a foreign chain's halt horizon.
  savedAtBlock: bigint;
}

export const divBreakerInit = (): DivBreaker => ({
  expectedUsd8: 0n,
  realizedUsd8: 0n,
  shortfallUsd8: 0n,
  haltedUntil: 0n,
  savedAtBlock: 0n,
});

export function divHalted(st: DivBreaker, block: bigint): boolean {
  return block < st.haltedUntil;
}

export function divStale(st: DivBreaker, block: bigint): boolean {
  return st.savedAtBlock > block;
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
    savedAtBlock: st.savedAtBlock.toString(),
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
    savedAtBlock: num(s.savedAtBlock),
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
    savedAtBlock: st.savedAtBlock,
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

// ---- per-base divergence ledgers -------------------------------------------
// One DivBreaker per base token, so a bleed on one market (e.g. WBTC venues
// stuck under fair = phantom edge) halts that base's edge legs only and the
// rest of the class keeps trading. The "*" entry is the shared fallback for
// sends whose detail carries no base and — via divLedgersParse — for a state
// file written by the older single-breaker format, whose halt keeps covering
// every base until it expires instead of silently reopening on upgrade.
export interface DivLedgers {
  bases: Map<string, DivBreaker>;
  // Last block the file was written at — same stale-on-fork rule as a lone
  // DivBreaker, lifted to the container so per-base entries need no stamp.
  savedAtBlock: bigint;
}

export const DIV_SHARED_BASE = "*";

export const divLedgersInit = (): DivLedgers => ({
  bases: new Map(),
  savedAtBlock: 0n,
});

// The ledger a base's sends charge: its own entry, else the shared fallback.
export function divLedgersGet(l: DivLedgers, base: string): DivBreaker {
  return l.bases.get(base) ?? l.bases.get(DIV_SHARED_BASE) ?? divBreakerInit();
}

export function divLedgersHalted(
  l: DivLedgers,
  base: string,
  block: bigint,
): boolean {
  return divHalted(divLedgersGet(l, base), block);
}

// A persisted ledgers file stamped above the chain tip came from a reset
// devnet — drop the whole container rather than honor a foreign halt.
export function divLedgersStale(l: DivLedgers, block: bigint): boolean {
  return l.savedAtBlock > block;
}

// Record an outcome under a concrete base. Always writes the base's own
// entry — even when the shared fallback supplied the prior ledger — so
// post-upgrade shortfalls stop attributing to every base at once.
export function divLedgersRecord(
  l: DivLedgers,
  base: string,
  expectedUsd8: bigint,
  realizedUsd8: bigint,
  haltUsd8: bigint,
  resumeUsd8: bigint,
  haltBlocks: bigint,
  block: bigint,
): DivLedgers {
  const st = divRecord(
    divLedgersGet(l, base),
    expectedUsd8,
    realizedUsd8,
    haltUsd8,
    resumeUsd8,
    haltBlocks,
    block,
  );
  const bases = new Map(l.bases);
  bases.set(base, st);
  return { bases, savedAtBlock: l.savedAtBlock };
}

// Wire format: {bases: {BASE: divSerialize fields}, savedAtBlock}. The v1
// single-breaker file (flat divSerialize fields) parses as a "*" shared
// entry so a live halt survives the upgrade; anything else malformed throws
// and the caller starts fresh.
export function divLedgersSerialize(
  l: DivLedgers,
): Record<string, unknown> {
  const bases: Record<string, Record<string, string>> = {};
  for (const [k, v] of l.bases) bases[k] = divSerialize(v);
  return { bases, savedAtBlock: l.savedAtBlock.toString() };
}

export function divLedgersParse(text: string): DivLedgers {
  const s = JSON.parse(text) as Record<string, unknown>;
  if (typeof s !== "object" || s === null || Array.isArray(s)) {
    throw new Error("edge-div state is not an object");
  }
  const num = (v: unknown): bigint =>
    typeof v === "string" && /^-?\d+$/.test(v) ? BigInt(v) : 0n;
  const bases = new Map<string, DivBreaker>();
  if (typeof s.bases === "object" && s.bases !== null) {
    for (const [k, v] of Object.entries(
      s.bases as Record<string, unknown>,
    )) {
      bases.set(k, divParse(JSON.stringify(v)));
    }
  } else {
    // No `bases` map at all: this is a v1 flat divSerialize file. Parse it
    // unconditionally — gating on any one field (e.g. expectedUsd8) would
    // silently drop a live haltedUntil on files that lack that field.
    bases.set(DIV_SHARED_BASE, divParse(text));
  }
  return { bases, savedAtBlock: num(s.savedAtBlock) };
}

// Per-unit exit mark from a quoted resale: resaleUsd8 covers `units` whole
// base units at `scale` decimals. When the quote was taken at a smaller size
// than the fill it prices (e.g. the gate's floor-size resale applied to an
// expected amountOut fill), dividing by the larger unit count keeps the mark
// a LOWER bound on every admitted fill's resale — resale is monotone in
// input, so fill >= minFill implies resale(fill) >= quoted resale, and a
// fill <= units implies marked <= quoted resale <= resale(fill). The breaker
// then errs toward showing divergence rather than hiding it.
export function exitPxPerUnit(
  resaleUsd8: bigint,
  units: bigint,
  scale: bigint,
): bigint {
  return units > 0n ? (resaleUsd8 * scale) / units : 0n;
}

// Wrap a quoted whole-amount resale as a TokenPx whose scale IS the measured
// amount: valueDeltaUsd8's `delta * usd8PerUnit / scale` then returns the
// quote exactly, no unit-rounding loss in either direction.
export function resalePx(resaleUsd8: bigint, amount: bigint): TokenPx {
  return { usd8PerUnit: resaleUsd8, scale: amount };
}

// LST pool-sell share leg on the same basis as its WETH proceeds: the sell
// moved `shares` shares out for `poolOutWei` WETH, so the share's TokenPx
// returns exactly (|delta|/shares * poolOut * wethPx.usd8PerUnit / wethPx
// .scale) under valueDeltaUsd8 — matching whatever mark the +WETH leg gets
// (requote override or stored exit), regardless of how fresh or stale the
// stored share mark is. Returns a zero-value px when either leg is empty —
// callers should guard before using it (a zero px silently contributes 0).
export function lstShareExitPx(
  poolOutWei: bigint,
  shares: bigint,
  wethPx: TokenPx,
): TokenPx {
  if (poolOutWei <= 0n || shares <= 0n || wethPx.scale <= 0n)
    return { usd8PerUnit: 0n, scale: 1n };
  return { usd8PerUnit: poolOutWei * wethPx.usd8PerUnit, scale: shares * wethPx.scale };
}

// eUSD mark from a redemption's realized payout: the redemption helper can
// spend less eUSD than was held (the remainder is refunded), so the honest
// per-unit price is ethOut per eUSD the receipt shows SPENT — marking per
// held unit would underprice a partial spend and book the refunded balance
// as invented profit. 0 when nothing was spent (mark irrelevant).
export function redeemSpentPx(
  ethWei: bigint,
  eusdSpent: bigint,
  wethUsd8PerUnit: bigint,
): bigint {
  return eusdSpent > 0n ? (ethWei * wethUsd8PerUnit) / eusdSpent : 0n;
}
