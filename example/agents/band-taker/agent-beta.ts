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
// The sleeve's loss ledger and trailing stop make a base pick a one-way
// bet; only WETH has a balances entry the layer can measure today.
const BASES = (process.env.BETA_BASES ?? "WETH")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s === "WETH");

type BetaPos = {
  mode: "flat" | "long";
  entryFairUsd8: string;
  peakFairUsd8: string;
  baseUnits: string;
  usdcInUnits: string;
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

// One swap leaf on the venue quoting the best executable side price.
function swapLeaf(
  obs: AgentObservation,
  base: string,
  side: "buy" | "sell",
  amountIn: bigint,
): AgentAction | null {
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
    type: best.type,
    base,
    tokenIn: side === "buy" ? "USDC" : base,
    tokenOut: side === "buy" ? base : "USDC",
    amountIn: amountIn.toString(),
    slippageBps: SLIP_BPS,
  } as AgentAction;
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
    if (pos && pos.mode === "long") {
      let peak = BigInt(pos.peakFairUsd8);
      if (px > peak) {
        peak = px;
        pos.peakFairUsd8 = px.toString();
      }
      const units = baseUnits(obs, base);
      if (units > 0n && px <= stopPx(peak, STOP_BPS)) {
        const leaf = swapLeaf(obs, base, "sell", units);
        if (leaf) {
          // Book the estimate at the trail price; the ledger settles when the
          // balance moves — a missed send is re-judged next decide, the same
          // discipline as the runner lanes.
          const estOut8 = (units * px) / 10n ** 18n;
          const pnl = estOut8 - BigInt(pos.usdcInUnits) * 100n;
          if (pnl < 0n) {
            s.lossUsd8 = (BigInt(s.lossUsd8) - pnl).toString();
            if (BigInt(s.lossUsd8) >= HALT_USD8) {
              s.haltUntilBlock = blk + HALT_BLOCKS;
              s.lossUsd8 = "0";
            }
          }
          delete s.positions[base];
          saveState(s);
          return leaf;
        }
      }
      continue;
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
    const leaf = swapLeaf(obs, base, "buy", sized);
    if (!leaf) continue;
    s.positions[base] = {
      mode: "long",
      entryFairUsd8: px.toString(),
      peakFairUsd8: px.toString(),
      baseUnits: "0", // filled by the next obs once the buy lands
      usdcInUnits: sized.toString(),
    };
    saveState(s);
    return leaf;
  }
  if (dirty) saveState(s);
  return null;
}
