// agent-beta.ts — the drift-gated beta sleeve as a decide()-integrated lane.
//
// On the practice devnet this runs as a second momentum-lane process on a
// dedicated EOA (ops/run-executor-beta.sh). On production there are no lane
// EOAs — the submission is one agent on one EOA — so the same gate lives
// here, inside decide(): hold base while the lookback-window drift is
// positive, flatten back to USDC when the trail breaks. Reuses
// momentum-math's pure anchors: "start" = px at the window's edge, i.e.
// signed drift (the "min" anchor fires on a bounce off the window low —
// a bounce is not drift).
//
// Emits at most one plain swap per decide and only when the taker, LP,
// yield, launch and discovery layers all passed — a passive sleeve must
// never displace a harvestable edge. Sizing is relative (BETA_BUDGET_BPS
// of the wallet's free USDC, capped at BETA_MAX_USD) so the same defaults
// stay sane on any endowment scale. State persists to
// $ERIS_AGENT_STATE_DIR/beta-sleeve.json across restarts.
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
const BETA_ON = process.env.BETA_LANE_ENABLED !== "0";
// The window is block-counted (obs carries no wall-clock seconds): 6h at
// the competition's 2s block cadence.
const ANCHOR_BLOCKS = num(process.env.BETA_ANCHOR_BLOCKS, 10800);
const GAP_BPS = BigInt(num(process.env.BETA_GAP_BPS, 50));
const STOP_BPS = BigInt(num(process.env.BETA_STOP_BPS, 200));
const MAX_USD = num(process.env.BETA_MAX_USD, 1000000);
const BUDGET_BPS = num(process.env.BETA_BUDGET_BPS, 2000);
const SLIP_BPS = num(process.env.BETA_SLIP_BPS, 150);
const HALT_USD8 = BigInt(num(process.env.BETA_HALT_USD, 100000)) * 100000000n;
const HALT_BLOCKS = num(process.env.BETA_HALT_BLOCKS, 10800);
const MIN_USD = num(process.env.BETA_MIN_USD, 2000);
// A send older than this without a matching balance change counts as
// missed — the runner lanes' in-flight discipline made decide-side.
const LAND_BLOCKS = num(process.env.BETA_LAND_BLOCKS, 60);
// Only WETH has a balances entry the layer can measure today.
const BASES = (process.env.BETA_BASES ?? "WETH")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s === "WETH");

type BetaPos = {
  // pending: an entry send is out, awaiting the base balance to confirm.
  // long: confirmed sleeve inventory (baseEstWei expected units).
  // exiting: an exit send is out, awaiting the balance drop.
  mode: "pending" | "long" | "exiting";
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

const statePath = (): string | null => {
  const dir = process.env.ERIS_AGENT_STATE_DIR;
  return dir ? join(dir, "beta-sleeve.json") : null;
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

const baseUnits = (obs: AgentObservation, base: string): bigint =>
  base === "WETH" ? BigInt(obs.balances.wethWei || "0") : 0n;

// Book a realized sleeve loss into the halt ledger; trips BETA_HALT_USD.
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
    // single mid — use it for either side (the leaf's slippageBps covers it).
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
      tokenOut: side === "buy" ? base : "USDC",
      amountIn: amountIn.toString(),
      slippageBps: SLIP_BPS,
    } as AgentAction,
    pxUsd8: BigInt(Math.round(bestPx * 1e8)),
  };
}

// reservedUsdc = USDC already committed by in-flight sends and other lanes
// (the taker pipeline nets it the same way before launch).
export function betaAction(
  obs: AgentObservation,
  reservedUsdc: bigint,
): AgentAction | null {
  if (!BETA_ON || BASES.length === 0) return null;
  const s = loadState();
  const blk = Number(obs.blockNumber);
  const fairByBase = obs.fairPricesUsd ?? {
    WETH: obs.fairPriceUsdcPerWeth,
  };
  let dirty = false;

  for (const base of BASES) {
    const fair = fairByBase[base];
    if (!(fair > 0)) continue;
    const px = BigInt(Math.round(fair * 1e8));
    const hist = (s.hist[base] ??= []);
    hist.push({ blk, px: px.toString() });
    while (hist.length > 0 && blk - hist[0].blk > ANCHOR_BLOCKS) hist.shift();
    dirty = true;

    const pos = s.positions[base];
    const units = baseUnits(obs, base);
    if (pos) {
      const est = BigInt(pos.baseEstWei);
      if (pos.mode === "pending") {
        if (units >= est / 2n) {
          // Entry landed — confirm the sleeve's inventory.
          pos.mode = "long";
          pos.baseEstWei = units.toString();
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
        if (units < est / 2n) {
          // Externally-sold: reconcile as an exit at the current fair mark.
          const out8 = (est * px) / 10n ** 18n;
          bookLoss(s, blk, out8 - BigInt(pos.usdcInUnits) * 100n);
          delete s.positions[base];
          saveState(s);
          continue;
        }
        let peak = BigInt(pos.peakFairUsd8);
        if (px > peak) {
          peak = px;
          pos.peakFairUsd8 = px.toString();
        }
        if (px <= stopPx(peak, STOP_BPS)) {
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
    if (gapMoveBps(px, anchor) < GAP_BPS) continue;
    const usdcFree = BigInt(obs.balances.usdcUnits || "0") - reservedUsdc;
    const budgeted = (usdcFree * BigInt(BUDGET_BPS)) / 10000n;
    const cap = BigInt(MAX_USD) * 1000000n;
    const sized = budgeted < cap ? budgeted : cap;
    if (sized < BigInt(MIN_USD) * 1000000n) continue;
    const r = swapLeaf(obs, base, "buy", sized);
    if (!r) continue;
    s.positions[base] = {
      mode: "pending",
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
}
