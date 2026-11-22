// agent-beta.ts — drift-gated sleeves as decide()-integrated lanes.
//
// On the practice devnet these run as standalone momentum-lane processes on
// dedicated EOAs (ops/run-executor-momentum.sh, ops/run-executor-beta.sh).
// On production there are no lane EOAs — the submission is one agent on one
// EOA — so the same gate lives here, inside decide(): hold base while the
// lookback-window drift is positive, flatten back to USDC when the trail
// breaks. Reuses momentum-math's pure anchors: "start" = px at the window's
// edge, i.e. signed drift (the "min" anchor fires on a bounce off the
// window low — a bounce is not drift).
//
// Two lane instances:
//   betaAction     — slow sleeve: 6h start-anchor, +50bps drift gate,
//                    200bps trail. The A' regime-following beta.
//   momentumAction — fast sleeve: 5min start-anchor, +150bps gap, 75bps
//                    trail. The ops momentum-lane made decide()-side.
//
// Emits at most one plain swap per decide per lane and only when the
// taker, LP, yield, launch and discovery layers all passed — a passive
// sleeve must never displace a harvestable edge. Sizing is relative
// (*_BUDGET_BPS of the wallet's free USDC, capped at *_MAX_USD) so the
// same defaults stay sane on any endowment scale. Each lane's state
// persists to its own $ERIS_AGENT_STATE_DIR/<name>-sleeve.json.
//
// Position bookkeeping is CONFIRMATION-based: an emit never mutates the
// ledger optimistically. An entry is booked as pending and only confirmed
// once the base balance appears in a later obs (a missed/reverted send
// ages out back to flat and can re-enter); an exit is booked the same way
// and retried while the balance still holds the sleeve's units. Loss
// accounting is per-sleeve-unit (pos.baseEstWei vs pos.usdcInUnits) so
// pre-existing base in the wallet cannot mask a sleeve loss from the halt
// ledger, and a balance drop the sleeve did not send (another lane sold
// the shared WETH) is reconciled as an exit at the current mark instead
// of leaving a phantom long that can never re-enter.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAction, AgentObservation } from "@eris/sdk";
import { marketViews } from "../lib/markets.js";
import { anchorPx, gapMoveBps, stopPx } from "./momentum-math.js";

const num = (v: string | undefined, d: number): number => {
  const n = v === undefined ? d : Number(v);
  return Number.isFinite(n) ? n : d;
};

export type DriftLaneOpts = {
  // Env prefix and state-file stem ("beta" -> BETA_*, beta-sleeve.json).
  name: string;
  anchorBlocks: number;
  gapBps: number;
  stopBps: number;
  maxUsd: number;
  budgetBps: number;
  slipBps: number;
  haltUsd: number;
  haltBlocks: number;
  minUsd: number;
  landBlocks: number;
  bases: string[];
};

type BetaPos = {
  // pending: an entry send is out, awaiting the base balance to confirm.
  // long: confirmed sleeve inventory (baseEstWei expected units).
  // exiting: an exit send is out, awaiting the balance drop.
  mode: "pending" | "long" | "exiting";
  // units observed at entry-send time: other lanes share this wallet, so
  // the sleeve's own inventory is (units - entryUnitsBeforeWei), not units.
  entryUnitsBeforeWei: string;
  entryFairUsd8: string;
  peakFairUsd8: string;
  baseEstWei: string;
  usdcInUnits: string;
  sentBlock: number;
  // exiting only: units sent and the wallet balance observed at send time.
  // The wallet is shared with other lanes, so a flat "units < est" check
  // cannot tell our landed sell apart from someone else's inventory — the
  // delta from the send-time balance can.
  exitSellWei?: string;
  exitUnitsBeforeWei?: string;
};
type BetaState = {
  positions: Record<string, BetaPos>;
  hist: Record<string, { blk: number; px: string }[]>;
  lossUsd8: string;
  haltUntilBlock: number;
};

const baseUnits = (obs: AgentObservation, base: string): bigint =>
  base === "WETH" ? BigInt(obs.balances.wethWei || "0") : 0n;

// Build one decide()-side drift lane. The returned function keeps its own
// state (file + in-memory) so several lanes can coexist on one wallet.
export function makeDriftLane(
  o: DriftLaneOpts,
): (obs: AgentObservation, reservedUsdc: bigint) => AgentAction | null {
  const P = o.name.toUpperCase();
  const ON = process.env[`${P}_LANE_ENABLED`] !== "0";
  const ANCHOR_BLOCKS = num(process.env[`${P}_ANCHOR_BLOCKS`], o.anchorBlocks);
  const GAP_BPS = BigInt(num(process.env[`${P}_GAP_BPS`], o.gapBps));
  const STOP_BPS = BigInt(num(process.env[`${P}_STOP_BPS`], o.stopBps));
  const MAX_USD = num(process.env[`${P}_MAX_USD`], o.maxUsd);
  const BUDGET_BPS = num(process.env[`${P}_BUDGET_BPS`], o.budgetBps);
  const SLIP_BPS = num(process.env[`${P}_SLIP_BPS`], o.slipBps);
  const HALT_USD8 =
    BigInt(num(process.env[`${P}_HALT_USD`], o.haltUsd)) * 100000000n;
  const HALT_BLOCKS = num(process.env[`${P}_HALT_BLOCKS`], o.haltBlocks);
  const MIN_USD = num(process.env[`${P}_MIN_USD`], o.minUsd);
  const LAND_BLOCKS = num(process.env[`${P}_LAND_BLOCKS`], o.landBlocks);
  // Only WETH has a balances entry the layer can measure today.
  const BASES = (process.env[`${P}_BASES`] ?? o.bases.join(","))
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s === "WETH");

  const statePath = (): string | null => {
    const dir = process.env.ERIS_AGENT_STATE_DIR;
    return dir ? join(dir, `${o.name}-sleeve.json`) : null;
  };
  let state: BetaState | null = null;
  function loadState(): BetaState {
    if (state) return state;
    try {
      const p = statePath();
      if (p) {
        const s = JSON.parse(readFileSync(p, "utf8")) as BetaState;
        if (s && s.positions && s.hist) {
          // Drop positions from an older on-disk shape: a missing field makes
          // BigInt(undefined) throw inside the lane's swallowed try/catch —
          // which would freeze the sleeve silently forever.
          for (const [b, pos] of Object.entries(s.positions)) {
            if (!pos || !pos.mode || !pos.baseEstWei || !pos.usdcInUnits) {
              delete s.positions[b];
            }
          }
          state = s;
          return s;
        }
      }
    } catch {
      /* fresh */
    }
    state = { positions: {}, hist: {}, lossUsd8: "0", haltUntilBlock: 0 };
    return state;
  }
  function saveState(s: BetaState): void {
    const p = statePath();
    if (!p) return;
    try {
      writeFileSync(p, JSON.stringify(s));
    } catch {
      /* keep in-memory copy */
    }
  }

  // Book a realized sleeve loss into the halt ledger; trips *_HALT_USD.
  function bookLoss(s: BetaState, blk: number, pnlUsd8: bigint): void {
    if (pnlUsd8 >= 0n) return;
    s.lossUsd8 = (BigInt(s.lossUsd8) - pnlUsd8).toString();
    if (BigInt(s.lossUsd8) >= HALT_USD8) {
      s.haltUntilBlock = blk + HALT_BLOCKS;
      s.lossUsd8 = "0";
    }
  }

  // One swap leaf on the venue quoting the best executable side price.
  // Returns the leaf and the price used (for expected-output estimates).
  function swapLeaf(
    obs: AgentObservation,
    base: string,
    side: "buy" | "sell",
    amountIn: bigint,
  ): { leaf: AgentAction; pxUsd8: bigint } | null {
    const view = marketViews(obs).find((v) => v.base === base);
    if (!view) return null;
    let best: { type: "swap" | "balancerSwap" | "curveSwap" } | null = null;
    let bestPx = side === "buy" ? Infinity : 0;
    for (const v of view.venues) {
      // Two-sided venues quote executable buy/sell prices; uniswap carries a
      // single mid — use it for either side (slippageBps covers it).
      const px = (side === "buy" ? v.buyPrice : v.sellPrice) ?? v.price;
      if (px === undefined) continue;
      if (side === "buy" ? px < bestPx : px > bestPx) {
        bestPx = px;
        best = { type: v.swapType };
      }
    }
    if (best === null) return null;
    return {
      leaf: {
        type: best.type,
        base,
        tokenIn: side === "buy" ? "USDC" : base,
        amountIn: amountIn.toString(),
        slippageBps: SLIP_BPS,
      } as AgentAction,
      pxUsd8: BigInt(Math.round(bestPx * 1e8)),
    };
  }

  // reservedUsdc = USDC already committed by in-flight sends and other lanes
  // (the taker pipeline nets it the same way before launch).
  return function laneAction(
    obs: AgentObservation,
    reservedUsdc: bigint,
  ): AgentAction | null {
    if (!ON || BASES.length === 0) return null;
    const s = loadState();
    const blk = Number(obs.blockNumber);
    const fairByBase = obs.fairPricesUsd ?? {
      WETH: obs.fairPriceUsdcPerWeth,
    };
    // Blocks until the next scoring boundary (epoch end, or the practice
    // period's day line — whichever comes first). Inside the landing window
    // the sleeve stops entering and dumps its inventory: a buy that lands
    // after the bell spends USDC without the base ever counting. Draining at
    // 2x the landing window leaves room for the miss timeout to fire and one
    // retry send to land — at exactly LAND_BLOCKS a failed sell would be
    // detected only after the boundary had already passed.
    const remaining = [obs.blocksRemaining, obs.dayBlocksRemaining]
      .filter((x): x is number => x !== undefined)
      .reduce((a, b) => Math.min(a, b), Infinity);
    const drain = remaining <= 2 * LAND_BLOCKS;
    let dirty = false;

    for (const base of BASES) {
      const fair = fairByBase[base];
      if (!(fair > 0)) continue;
      const px = BigInt(Math.round(fair * 1e8));
      const hist = (s.hist[base] ??= []);
      hist.push({ blk, px: px.toString() });
      while (hist.length > 0 && blk - hist[0].blk > ANCHOR_BLOCKS)
        hist.shift();
      dirty = true;

      const pos = s.positions[base];
      const units = baseUnits(obs, base);
      if (pos) {
        const est = BigInt(pos.baseEstWei);
        if (pos.mode === "pending") {
          const before = BigInt(pos.entryUnitsBeforeWei ?? "0");
          // Delta-based confirm like the exit path: absolute units would
          // absorb another lane's WETH into this sleeve's book.
          const gained = units - before;
          const confirmed =
            before > 0n ? gained >= est / 2n : units >= est / 2n;
          if (confirmed) {
            // Entry landed — confirm the sleeve's own inventory only
            // (capped at the sent estimate: any surplus belongs to another
            // lane that bought into the same window).
            pos.mode = "long";
            const own = before > 0n ? (gained < est ? gained : est) : units;
            pos.baseEstWei = own.toString();
            saveState(s);
            continue;
          }
          if (blk - pos.sentBlock <= LAND_BLOCKS) {
            saveState(s);
            continue;
          }
          // Missed send: the sleeve never owned the base — flat again,
          // and if the gate still holds it can re-enter below.
          delete s.positions[base];
        }
        if (!s.positions[base]) {
          // The pending send above just aged out — evaluate a fresh entry.
        } else if (pos.mode === "exiting") {
          const before = BigInt(pos.exitUnitsBeforeWei ?? "0");
          const sellAmt = BigInt(pos.exitSellWei ?? est);
          // Positions saved by an older shape have no send-time balance —
          // fall back to the units-vs-estimate check instead of waiting the
          // whole LAND_BLOCKS timeout for a confirm that can never fire.
          const confirmed =
            before > 0n ? before - units >= sellAmt / 2n : units < est / 2n;
          if (confirmed) {
            // Exit confirmed by the balance dropping since the send — settle
            // the sleeve's own units only.
            const out8 = (est * px) / 10n ** 18n;
            bookLoss(s, blk, out8 - BigInt(pos.usdcInUnits) * 100n);
            delete s.positions[base];
          } else if (blk - pos.sentBlock > LAND_BLOCKS) {
            pos.mode = "long"; // missed exit send -> retry on the next stop
          }
          saveState(s);
          continue;
        } else {
          // mode === "long".
          const before = BigInt(pos.entryUnitsBeforeWei ?? "0");
          if (units >= est) {
            // All sleeve units can still be present; any balance drop came
            // from other lanes' share of this shared wallet — re-baseline
            // it instead of reconciling the sleeve away. (Deleting on a
            // drop below before+est/2 killed live inventory and its
            // trailing stop whenever another lane sold its own WETH.)
            if (units - est !== before) {
              pos.entryUnitsBeforeWei = (units - est).toString();
            }
          } else {
            // units < est: the sleeve's own share shrank — externally
            // sold. Book the missing fraction at the current mark and keep
            // tracking the rest (before := 0: all remaining units are ours).
            const missing = est - units;
            const inUnits = (BigInt(pos.usdcInUnits) * missing) / est;
            const out8 = (missing * px) / 10n ** 18n;
            bookLoss(s, blk, out8 - inUnits * 100n);
            if (units === 0n) {
              delete s.positions[base];
              saveState(s);
              continue;
            }
            pos.baseEstWei = units.toString();
            pos.usdcInUnits = (BigInt(pos.usdcInUnits) - inUnits).toString();
            pos.entryUnitsBeforeWei = "0";
            saveState(s);
            // Fall through: the shrunken sleeve still needs this obs's peak
            // ratchet and stop check.
          }
          let peak = BigInt(pos.peakFairUsd8);
          if (px > peak) {
            peak = px;
            pos.peakFairUsd8 = px.toString();
          }
          if (drain || px <= stopPx(peak, STOP_BPS)) {
            const sell = est < units ? est : units;
            const r = swapLeaf(obs, base, "sell", sell);
            if (r) {
              pos.mode = "exiting";
              pos.sentBlock = blk;
              pos.exitSellWei = sell.toString();
              pos.exitUnitsBeforeWei = units.toString();
              saveState(s);
              return r.leaf;
            }
          }
          continue;
        }
      }

      if (blk < s.haltUntilBlock) continue;
      const anchor = anchorPx(
        hist.map((h) => ({ ts: BigInt(h.blk), px: BigInt(h.px) })),
        BigInt(blk),
        ANCHOR_BLOCKS,
        "start",
      );
      if (drain || gapMoveBps(px, anchor) < GAP_BPS) continue;
      const usdcFree = BigInt(obs.balances.usdcUnits || "0") - reservedUsdc;
      const budgeted = (usdcFree * BigInt(BUDGET_BPS)) / 10000n;
      const cap = BigInt(MAX_USD) * 1000000n;
      const sized = budgeted < cap ? budgeted : cap;
      if (sized < BigInt(MIN_USD) * 1000000n) continue;
      const r = swapLeaf(obs, base, "buy", sized);
      if (!r) continue;
      s.positions[base] = {
        mode: "pending",
        entryUnitsBeforeWei: units.toString(),
        entryFairUsd8: px.toString(),
        peakFairUsd8: px.toString(),
        // usdc 6-dec -> wei 18-dec is +12; the quote carries 8 more: 20.
        baseEstWei: ((sized * 10n ** 20n) / r.pxUsd8).toString(),
        usdcInUnits: sized.toString(),
        sentBlock: blk,
      };
      saveState(s);
      return r.leaf;
    }
    if (dirty) saveState(s);
    return null;
  };
}

// betaAction — the 6h-anchored regime sleeve (devnet ops: run-executor-beta.sh,
// 6h anchor / +50bps / 200bps trail / $2M cap on its own EOA; inside decide the
// cap reads BETA_MAX_USD and the budget reads BETA_BUDGET_BPS of free USDC).
export const betaAction = makeDriftLane({
  name: "beta",
  anchorBlocks: 10800, // 6h at the competition's 2s block cadence
  gapBps: 50,
  stopBps: 200,
  maxUsd: 1000000,
  budgetBps: 2000,
  slipBps: 150,
  haltUsd: 100000,
  haltBlocks: 10800,
  minUsd: 2000,
  landBlocks: 60,
  bases: ["WETH"],
});

// momentumAction — the fast gap sleeve (devnet ops: run-executor-momentum.sh,
// 300s anchor / +150bps / 75bps trail / $50k cap on its own EOA). In blocks:
// 300s = 150 blocks, 30s land = 15 blocks.
export const momentumAction = makeDriftLane({
  name: "momentum",
  anchorBlocks: 150,
  gapBps: 150,
  stopBps: 75,
  maxUsd: 50000,
  budgetBps: 2000,
  slipBps: 75,
  haltUsd: 2500,
  haltBlocks: 600,
  minUsd: 2000,
  landBlocks: 15,
  bases: ["WETH"],
});
