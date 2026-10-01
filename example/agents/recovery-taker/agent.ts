// recovery-taker: measurement instrument for the deterministic price-gap recovery edge.
//
// Stress events draw a trapezoid on fair price: wethMult = 1 − m·e(t), e ramps 0→1 over
// rampBlocks, holds, then decays toward 1−recoverFrac over decayBlocks. Reference agents only
// SELL during the ramp (defense) — nobody buys the dislocation into the recovery. This agent
// does exactly that: detect the drop, confirm the hold (flat fair), buy WETH at the cheapest
// venue, and sell once the decay completes (fair plateaus again), with a hard time-stop and a
// second-drawdown stop-out.
//
// Deliberately minimal: one position at a time, spot only (no leverage), no defense modules.
// GMX long sizing is a noted follow-up.
//
// env:
//   RT_DROP_BPS         trigger: cumulative fair drop within the lookback (bps, default 800)
//   RT_LOOKBACK         blocks the drop may span (default 5)
//   RT_FLAT_BPS         |Δfair|/fair threshold that counts a block as flat (bps, default 50)
//   RT_FLAT_BLOCKS      consecutive flat blocks to confirm hold-entry / decay-end (default 2)
//   RT_RISE_BPS         per-block rise that marks the decay underway (bps, default 50)
//   RT_RECOVER_MIN_FRAC cumulative recovery (fraction of the observed drop) that also marks decay (default 0.4)
//   RT_ARM_TTL          blocks a detected drop stays armed before reset (default 10)
//   RT_TIME_STOP        hard exit this many blocks after entry (default 25)
//   RT_PENDING_GRACE    extra blocks to wait for a late-landing entry buy before abandoning
//                       the position state (default 10)
//   RT_STOP_BPS         exit if fair falls this far below entry fair (bps, default 500)
//   RT_BALANCE_BPS      share of the USDC balance committed per entry (bps, default 2500)
//   RT_SLIPPAGE_BPS     slippage guard on both legs (default 150)
import type { AgentAction, AgentContext, AgentObservation } from "@eris/sdk";
import { marketViews } from "../lib/markets.js";

export const config = { intervalMs: 2000 };

const DROP_BPS = numEnv("RT_DROP_BPS", 800);
const LOOKBACK = numEnv("RT_LOOKBACK", 5);
const FLAT_BPS = numEnv("RT_FLAT_BPS", 50);
const FLAT_BLOCKS = numEnv("RT_FLAT_BLOCKS", 2);
const RISE_BPS = numEnv("RT_RISE_BPS", 50);
const RECOVER_MIN_FRAC = numEnv("RT_RECOVER_MIN_FRAC", 0.4);
const ARM_TTL = numEnv("RT_ARM_TTL", 10);
const TIME_STOP = numEnv("RT_TIME_STOP", 25);
const PENDING_GRACE = numEnv("RT_PENDING_GRACE", 10);
const STOP_BPS = numEnv("RT_STOP_BPS", 500);
const BALANCE_BPS = BigInt(numEnv("RT_BALANCE_BPS", 2500));
const SLIPPAGE_BPS = numEnv("RT_SLIPPAGE_BPS", 150);

type State = "IDLE" | "ARMED" | "HOLDING";

// One position at a time; the fair ring holds the last LOOKBACK+1 readings (drop denominator).
let state: State = "IDLE";
const ring: number[] = [];
let prevFair = 0;
let armedAt = 0;
let dropRefFair = 0; // window max the drop was measured from
let flatN = 0;
let riseN = 0;
let sawDecayRise = false;
let entryRound = 0;
let entryFair = 0;
let entryFloorWei = 0n; // WETH balance at entry — the exit sells only what the entry added
let entryUsdcIn = 0n;
let lastSeenBlock = "";

export function decide(
  obs: AgentObservation,
  ctx: AgentContext,
): AgentAction | Record<string, unknown> | null {
  try {
    const fair = obs.fairPricesUsd?.WETH ?? obs.fairPriceUsdcPerWeth;
    if (!(fair > 0)) return { type: "noop", reason: "rt: no fair" };
    // intervalMs ticks can fire again before a new block — repeated ticks must not count
    // as new flat/rise blocks or re-fire the same entry/exit decision.
    if (obs.blockNumber === lastSeenBlock) {
      return { type: "noop", reason: "rt: same observation" };
    }
    lastSeenBlock = obs.blockNumber;
    const round = obs.round;
    const dBps = prevFair > 0 ? ((fair - prevFair) / prevFair) * 10_000 : 0;
    const isFlat = Math.abs(dBps) < FLAT_BPS;
    const isRise = dBps > RISE_BPS;

    if (state === "IDLE") {
      ring.push(fair);
      if (ring.length > LOOKBACK + 1) ring.splice(0, ring.length - LOOKBACK - 1);
      const ref = Math.max(...ring);
      const dropBps = ((ref - fair) / ref) * 10_000;
      if (dropBps >= DROP_BPS) {
        state = "ARMED";
        armedAt = round;
        dropRefFair = ref;
        flatN = isFlat ? 1 : 0;
        ctx.log({
          round,
          reason: "rt ARMED",
          signals: { fair, dropBps: round2(dropBps) },
        });
      }
    } else if (state === "ARMED") {
      // A drop that keeps falling stays armed (the flat check simply never matures); one that
      // drifts back up past the trigger without holding is disarmed on the TTL.
      ring.push(fair);
      if (ring.length > LOOKBACK + 1) ring.splice(0, ring.length - LOOKBACK - 1);
      flatN = isFlat ? flatN + 1 : 0;
      if (flatN >= FLAT_BLOCKS) {
        const action = enter(obs, ctx, fair, round);
        if (action) {
          state = "HOLDING";
          entryRound = round;
          entryFair = fair;
          riseN = 0;
          flatN = 0;
          sawDecayRise = false;
          ring.length = 0; // stale pre-drop highs must not retrigger after the exit
          prevFair = fair;
          return action;
        }
        // could not build a buy (no venue/size) — disarm rather than retry late
        state = "IDLE";
        ring.length = 0;
      } else if (round - armedAt > ARM_TTL) {
        ctx.log({ round, reason: "rt DISARM ttl", signals: { fair } });
        state = "IDLE";
        ring.length = 0;
      }
    } else {
      // HOLDING
      flatN = isFlat ? flatN + 1 : 0;
      riseN = isRise ? riseN + 1 : 0;
      if (riseN >= FLAT_BLOCKS) sawDecayRise = true;
      const dropSz = dropRefFair - entryFair;
      const recoveredEnough =
        dropSz > 0 && fair >= entryFair + RECOVER_MIN_FRAC * dropSz;
      let why: string | null = null;
      if (fair < entryFair * (1 - STOP_BPS / 10_000)) why = "drawdown";
      else if ((sawDecayRise || recoveredEnough) && flatN >= FLAT_BLOCKS)
        why = "decay-end";
      else if (round - entryRound >= TIME_STOP) why = "time-stop";
      if (why) {
        const action = exit(obs, ctx, fair, round, why);
        ring.length = 0;
        if (action) {
          state = "IDLE";
          prevFair = fair;
          return action;
        }
        // Nothing to sell yet — the entry buy may still be in flight. Hold a bounded grace
        // window so a late-landing position is still exited instead of stranded, then close
        // out the state.
        if (round - entryRound >= TIME_STOP + PENDING_GRACE) {
          state = "IDLE";
          ctx.log({
            round,
            reason: `rt EXIT-SKIP ${why}`,
            signals: { fair },
          });
        }
      }
    }

    prevFair = fair;
    return {
      type: "noop",
      reason: `rt s=${state} f=${round2(fair)} dBps=${round2(dBps)} flat=${flatN}`,
    };
  } catch (error) {
    return { type: "noop", reason: `rt error: ${error}` };
  }
}

// Buy WETH on the cheapest venue quote (two-sided buyPx when present, else mid/(1-fee)).
function enter(
  obs: AgentObservation,
  ctx: AgentContext,
  fair: number,
  round: number,
): Record<string, unknown> | null {
  const usdcBal = BigInt(obs.balances.usdcUnits || "0");
  const usdcIn = (usdcBal * BALANCE_BPS) / 10_000n;
  if (usdcIn <= 0n) return null;
  const buy = cheapestBuy(obs);
  if (!buy) return null;
  entryFloorWei = BigInt(
    obs.balances.wethWei ?? obs.baseBalances?.WETH ?? "0",
  );
  entryUsdcIn = usdcIn;
  ctx.log({
    round,
    reason: "rt ENTER",
    signals: { fair, venueBuyPx: round2(buy.px) },
    state: { venue: buy.swapType, usdcIn: usdcIn.toString() },
  });
  return {
    type: buy.swapType,
    tokenIn: "USDC",
    amountIn: usdcIn.toString(),
    slippageBps: SLIPPAGE_BPS,
    maxPriorityFeePerGasWei: obs.limits.defaultPriorityFeePerGasWei,
  };
}

// Sell the WETH the entry added (balance over the entry snapshot) on the best bid.
function exit(
  obs: AgentObservation,
  ctx: AgentContext,
  fair: number,
  round: number,
  why: string,
): Record<string, unknown> | null {
  const held = BigInt(obs.balances.wethWei ?? obs.baseBalances?.WETH ?? "0");
  const baseIn = held > entryFloorWei ? held - entryFloorWei : 0n;
  if (baseIn <= 0n) return null;
  const sell = bestSell(obs);
  if (!sell) return null;
  ctx.log({
    round,
    reason: `rt EXIT ${why}`,
    signals: { fair, heldBlocks: round - entryRound, sellPx: round2(sell.px) },
    state: {
      venue: sell.swapType,
      baseIn: baseIn.toString(),
      entryFair,
      entryUsdcIn: entryUsdcIn.toString(),
    },
  });
  return {
    type: sell.swapType,
    tokenIn: "WETH",
    amountIn: baseIn.toString(),
    slippageBps: SLIPPAGE_BPS,
    maxPriorityFeePerGasWei: obs.limits.defaultPriorityFeePerGasWei,
  };
}

type Quote = { swapType: string; px: number };

// Executable price to BUY base at each venue: two-sided buyPx when the observation carries it,
// else mid/(1-fee) (the same convention band-taker uses).
function buyQuotes(obs: AgentObservation): Quote[] {
  const view = marketViews(obs).find((v) => v.base === "WETH");
  if (!view) return [];
  const out: Quote[] = [];
  for (const v of view.venues) {
    if (typeof v.buyPrice === "number" && v.buyPrice > 0) {
      out.push({ swapType: v.swapType, px: v.buyPrice });
    } else if (v.price > 0 && v.feeBps > 0) {
      out.push({ swapType: v.swapType, px: v.price / (1 - v.feeBps / 10_000) });
    }
  }
  return out;
}

function sellQuotes(obs: AgentObservation): Quote[] {
  const view = marketViews(obs).find((v) => v.base === "WETH");
  if (!view) return [];
  const out: Quote[] = [];
  for (const v of view.venues) {
    if (typeof v.sellPrice === "number" && v.sellPrice > 0) {
      out.push({ swapType: v.swapType, px: v.sellPrice });
    } else if (v.price > 0 && v.feeBps > 0) {
      out.push({ swapType: v.swapType, px: v.price * (1 - v.feeBps / 10_000) });
    }
  }
  return out;
}

function cheapestBuy(obs: AgentObservation): Quote | null {
  let best: Quote | null = null;
  for (const q of buyQuotes(obs)) if (!best || q.px < best.px) best = q;
  return best;
}

function bestSell(obs: AgentObservation): Quote | null {
  let best: Quote | null = null;
  for (const q of sellQuotes(obs)) if (!best || q.px > best.px) best = q;
  return best;
}

function numEnv(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}
