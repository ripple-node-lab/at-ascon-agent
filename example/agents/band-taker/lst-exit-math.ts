// lst-exit-math.ts — pure math for the LST share lifecycle in
// executor-runner.ts (the held-position exit the LST legs were designed
// without): pool sell, queued vault redemption, and the reconcile mark that
// prices a held position like the scorer does. Same convention as
// stable-math.ts / lst-arb-math.ts: scalar bigint math, USD as 8 decimals
// (USD8), WETH/share rates as 18-decimal wads, no chain access.
import { WAD } from "./stable-math.js";

const BPS = 10_000n;

// Walk-away price for a pool sell, in WETH: the position's vault-rate value
// (convertToAssets) discounted by the configured cap. A fill under it reverts
// the whole send — the shares stay put for the queue path or a later offer.
export function lstExitFloorWei(
  shareAssetsWei: bigint,
  maxDiscountBps: bigint,
): bigint {
  if (shareAssetsWei <= 0n || maxDiscountBps < 0n) return 0n;
  if (maxDiscountBps >= BPS) return 0n;
  return (shareAssetsWei * (BPS - maxDiscountBps)) / BPS;
}

// min_dy for the pool exchange: the quoted offer minus the slippage buffer,
// but never below the fair floor — so a moved quote reverts rather than fills
// deeper than the discount cap.
export function lstExitMinDyWei(
  offerWei: bigint,
  floorWei: bigint,
  slippageBps: bigint,
): bigint {
  if (offerWei <= 0n) return 0n;
  const slipped =
    slippageBps >= BPS ? 0n : (offerWei * (BPS - slippageBps)) / BPS;
  return slipped > floorWei ? slipped : floorWei;
}

// Net of the sell over the floor, in USD8: what the exit books beyond the
// worst acceptable fill, minus the send's gas. The leg fires only when this
// clears LST_EXIT_MIN_NET_USD.
export function lstExitNetUsd8(
  offerWei: bigint,
  floorWei: bigint,
  wethFair: bigint,
  gasUsd8: bigint,
): bigint {
  if (offerWei <= 0n || wethFair <= 0n) return -gasUsd8;
  return ((offerWei - floorWei) * wethFair) / WAD - gasUsd8;
}

// Per-share pool-exit px in WETH (wad) for a held balance: the full-size
// get_dy outcome spread over the shares — the same size-aware mark the
// scorer's instant-exit applies, not the marginal price.
export function lstShareExitPxWad(exitWei: bigint, shares: bigint): bigint {
  if (shares <= 0n || exitWei <= 0n) return 0n;
  return (exitWei * WAD) / shares;
}

// Whether a queue redemption of this size can still finalize before the
// horizon: block + wait <= horizon, the scorer's own reachability bound —
// margin is zero for the mark (what the scorer would credit) and the
// configured safety pad for the action (what we would send).
export function lstQueueFits(
  waitBlocks: bigint,
  marginBlocks: bigint,
  block: bigint,
  horizon: bigint,
): boolean {
  if (horizon <= 0n) return false;
  return block + waitBlocks + marginBlocks <= horizon;
}

// Whether to request the withdrawal THIS block: inside the window that opens
// `wait + margin + lead` blocks before the horizon and closes at
// `wait + margin`. Queuing as late as safely possible keeps the carry (the
// request locks the rate at request time) and keeps the pool-sell option open
// longest; the lead spreads the griefing risk of the queue's drain estimate
// slipping between the eval and the mined tx.
export function lstQueueDue(
  waitBlocks: bigint,
  marginBlocks: bigint,
  leadBlocks: bigint,
  block: bigint,
  horizon: bigint,
): boolean {
  if (!lstQueueFits(waitBlocks, marginBlocks, block, horizon)) return false;
  return block + waitBlocks + marginBlocks + leadBlocks >= horizon;
}

// Pool offer that beats waiting for the queue window, in WETH: the
// walk-away floor plus the send's margin (min-net + modeled gas) converted
// to WETH at the fair feed. A zero floor (a 100% discount cap) leaves the
// margin as the whole bound — the eager check still applies. Returns 0
// when the margin or the feed is degenerate; 0 disables the check in
// lstExitAction.
export function lstExitEagerFloorWei(
  floorWei: bigint,
  marginUsd8: bigint,
  wethFair: bigint,
): bigint {
  if (floorWei < 0n || marginUsd8 <= 0n || wethFair <= 0n) return 0n;
  return floorWei + (marginUsd8 * WAD) / wethFair;
}

// The execution floor (min_dy bound) a sell decision was justified on:
// the eager bound when the offer could only have cleared the eager
// branch of the precedence table — an offer below par that is still at
// or above the eager floor while the queue still fits — otherwise the
// plain discount floor. An eager sell bounded at the discount floor
// could fill all the way down to it and lose the entire margin the
// decision was made on; a last-out sell (queue no longer fits) keeps
// the plain floor, since any fill at/above it is acceptable there.
export function lstExitSellFloorWei(input: {
  poolOutWei: bigint;
  shareAssetsWei: bigint;
  floorWei: bigint;
  eagerFloorWei?: bigint;
  queueFits: boolean;
}): bigint {
  if (
    input.queueFits &&
    input.eagerFloorWei !== undefined &&
    input.eagerFloorWei > input.floorWei &&
    input.poolOutWei > 0n &&
    input.poolOutWei < input.shareAssetsWei &&
    input.poolOutWei >= input.eagerFloorWei
  )
    return input.eagerFloorWei;
  return input.floorWei;
}

// One send's share count under the unwind tranche cap: the whole pile
// while it fits, else the cap itself. A pile several times the cap can
// never clear its own full-size quote (the pool prices depth it cannot
// absorb, the queue's wait outruns the horizon) — sizing each send to the
// tranche makes it price its own depth, so an over-cap holding unwinds a
// tranche a block instead of holding forever. The cap bounds new carry
// notional, not this inventory: a zero/negative cap means no tranching
// and the send covers the whole pile.
export function lstExitTrancheUnits(
  shares: bigint,
  trancheCapUnits: bigint,
): bigint {
  if (shares <= 0n) return 0n;
  if (trancheCapUnits <= 0n) return shares;
  return shares <= trancheCapUnits ? shares : trancheCapUnits;
}

// What the lane does with a freshly-read position, in precedence order:
// claim a matured request, take a pool offer at/above the full vault rate
// (it beats the carry), queue inside the safe window, take a pool offer
// that clears floor+margin ahead of the queue window (capital rotation —
// optional, via `eagerFloorWei`), or — when the queue can no longer prove
// finalization inside the horizon — sell at/above the floor as the last
// out. Anything else holds. `queueDue`/`queueFits` arrive pre-computed
// from lstQueueDue/lstQueueFits so this stays a pure precedence table.
export function lstExitAction(input: {
  claimableAssets: bigint;
  holding: boolean;
  shareAssetsWei: bigint;
  poolOutWei: bigint;
  floorWei: bigint;
  eagerFloorWei?: bigint;
  queueDue: boolean;
  queueFits: boolean;
}): "claim" | "queue" | "sell" | "hold" {
  if (input.claimableAssets > 0n) return "claim";
  if (!input.holding || input.shareAssetsWei <= 0n) return "hold";
  if (input.poolOutWei <= 0n)
    return input.queueDue ? "queue" : "hold";
  if (input.poolOutWei >= input.shareAssetsWei) return "sell";
  if (input.queueDue) return "queue";
  if (
    input.eagerFloorWei !== undefined &&
    input.eagerFloorWei > 0n &&
    input.poolOutWei >= input.eagerFloorWei
  )
    return "sell";
  if (!input.queueFits && input.poolOutWei >= input.floorWei) return "sell";
  return "hold";
}

// How much of the WETH receivable a claim unwinds: only what this session
// actually booked at request time. A request queued elsewhere still claims
// — the un-booked portion then books its payout honestly instead of being
// netted against a receivable the ledger never carried.
export function lstReceivableUnwind(
  claimableAssets: bigint,
  receivableWei: bigint,
): bigint {
  if (claimableAssets <= 0n || receivableWei <= 0n) return 0n;
  return claimableAssets < receivableWei ? claimableAssets : receivableWei;
}

// The next scored-day boundary block from the manifest's wall-clock day grid:
// day k ends at startedAt + (k+1) x dayHours, and the coordinator rolls at the
// first block it processes at or after that instant — so the boundary block
// is the current block plus the wall-clock remainder at blockTimeSec. Returns
// 0 when the manifest carries no day grid (dayHours = 0) — the queue path then
// never auto-fires and only the pool-exit/claim actions remain.
export function lstDayEndBlock(
  blockNumber: bigint,
  blockTsSec: bigint,
  startedAtMs: number,
  dayHours: number,
  blockTimeSec: number,
): bigint {
  if (dayHours <= 0 || blockTimeSec <= 0) return 0n;
  const nowMs = Number(blockTsSec) * 1000;
  const dayMs = dayHours * 3_600_000;
  const k = Math.max(0, Math.floor((nowMs - startedAtMs) / dayMs));
  const endMs = startedAtMs + (k + 1) * dayMs;
  const leftMs = Math.max(0, endMs - nowMs);
  const blocksLeft = Math.ceil(leftMs / (blockTimeSec * 1000));
  return blockNumber + BigInt(blocksLeft);
}

// The scored run's own end block from the manifest's period extent. Two
// encodings exist: once the run has started the manifest carries
// `startBlock` + `blocks` (end = startBlock + blocks); a manifest generated
// BEFORE the start has `blocks` but no `startBlock`, and only `endsAt` —
// converting the wall-clock end the same way lstDayEndBlock converts the
// day boundary is the documented fallback ("`endsAt` ... the fallback
// while the run has not started"). An extent that cannot be resolved at
// all returns 0 — the caller must not invent a horizon, since a wrong one
// silently halts LST buys and queue sends mid-run.
export function lstPeriodEndBlock(input: {
  blockNumber: bigint;
  blockTsSec: bigint;
  periodBlocks: number;
  periodStartBlock: number;
  endsAtMs: number;
  blockTimeSec: number;
}): bigint {
  const { blockNumber, blockTsSec, periodBlocks, periodStartBlock, endsAtMs, blockTimeSec } =
    input;
  if (periodBlocks > 0 && periodStartBlock > 0)
    return (
      BigInt(Math.trunc(periodStartBlock)) + BigInt(Math.trunc(periodBlocks))
    );
  if (Number.isFinite(endsAtMs) && endsAtMs > 0 && blockTimeSec > 0) {
    const leftMs = Math.max(0, endsAtMs - Number(blockTsSec) * 1000);
    return blockNumber + BigInt(Math.ceil(leftMs / (blockTimeSec * 1000)));
  }
  return 0n;
}

// The reconcile mark for a held share balance, per unit in WETH (wad): the
// scorer's realizableWethWei rule — max of the vault rate (while a same-size
// redemption could still finalize by the horizon) and the full-size
// pool-exit px — so the ledger stops carrying held LST at a stale or
// pool-only px while the fair claim exists.
// `undefined` marks the position unpriced rather than inventing a number —
// the same failure semantics the lst leg already uses on a quote outage.
export function lstShareMarkWad(input: {
  shares: bigint;
  shareAssetsWei: bigint; // convertToAssets(shares)
  rateWad: bigint; // convertToAssets(1e18)
  exitWei: bigint | undefined; // pool get_dy for the full size
  waitBlocks: bigint | undefined; // estimateDelayBlocks(shareAssets)
  block: bigint;
  horizon: bigint;
}): bigint | undefined {
  if (input.shares <= 0n) return undefined;
  const exitPx =
    input.exitWei !== undefined
      ? lstShareExitPxWad(input.exitWei, input.shares)
      : 0n;
  let par = 0n;
  if (
    input.shareAssetsWei > 0n &&
    input.waitBlocks !== undefined &&
    lstQueueFits(input.waitBlocks, 0n, input.block, input.horizon)
  ) {
    par = input.rateWad;
  }
  const mark = par > exitPx ? par : exitPx;
  return mark > 0n ? mark : undefined;
}
