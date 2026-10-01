// band-taker-filter: band-taker plus a minimal adverse-selection filter.
//
// Identical caps and sizing to example/agents/band-taker/agent.ts
// (BAND_MAX_USDC 2000, 0.1-base probe, <=25% balance, MIN_BPS 60). The one added rule:
//
//   PERSISTENCE FILTER — a (base, buyVenue -> sellVenue) pair must be observable above
//   MIN_BPS for >= 2 consecutive blocks before the agent enters it.
//   Each call recomputes every candidate pair; a pair's streak increments while it stays
//   above threshold and resets to 0 the first observation it is absent. Only pairs with
//   streak >= MIN_OBSERVATIONS are eligible to trade; among eligible pairs the best
//   profitBps wins, as before.
//
// Rationale: ~43-45% of band-taker's round trips lose to whipsaw — bands that appear for a
// single observation and revert before/at fill. Requiring the band to survive one extra
// observation skips single-tick spikes at the cost of entering one observation later on
// real persistent bands.
//
// env:
//   BAND_MIN_BPS   minimum executable round-trip profit to trade (bps, default 60)
//   BAND_MAX_USDC  max USDC notional per round trip (default 2000)
import type { AgentAction, AgentObservation } from "@eris/sdk";
import { marketViews } from "../lib/markets.js";

export const config = { intervalMs: 2000 };

const MIN_BPS = intEnv("BAND_MIN_BPS", 60);
const MAX_USDC_UNITS = BigInt(intEnv("BAND_MAX_USDC", 2000)) * 1_000_000n;
const BALANCE_BPS = 2500n; // never commit more than 25% of the USDC balance
const SLIPPAGE_BPS = 75;
const PROBE_BASE_FRACTION = 0.1;
const MIN_OBSERVATIONS = 2;

// Lowest observed balance per base ≈ the endowment basket (never sold intentionally). If a
// strategy worker is respawned mid-run the floor re-seeds from the then-current balance, which
// leaves prior leftovers parked but still stops new accumulation.
const baseFloor: Record<string, bigint> = {};

// Consecutive-observation streak per band identity (base|buyVenue>sellVenue).
const pairStreak: Record<string, number> = {};
let lastSeenBlock = "";

export function decide(
  obs: AgentObservation,
): AgentAction | Record<string, unknown> | null {
  try {
    const fee = obs.limits.defaultPriorityFeePerGasWei;
    // intervalMs ticks can fire again before a new block — a repeated tick must not count as
    // a second observation, or a one-block band reaches the persistence streak and the same
    // bundle is submitted twice.
    if (obs.blockNumber === lastSeenBlock) {
      return { type: "noop", reason: "same observation" };
    }
    lastSeenBlock = obs.blockNumber;
    type Pick = {
      base: string;
      decimals: number;
      baseBalanceWei: string;
      buy: { swapType: string; buyPx: number };
      sell: { swapType: string; sellPx: number };
      profitBps: number;
      key: string;
    };
    const candidates: Pick[] = [];
    const views = marketViews(obs);
    for (const view of views) {
      const bal = BigInt(view.baseBalanceWei);
      const floor = baseFloor[view.base];
      if (floor === undefined || bal < floor) baseFloor[view.base] = bal;
    }
    for (const view of views) {
      const quotes: { swapType: string; buyPx: number; sellPx: number }[] = [];
      for (const v of view.venues) {
        if (
          typeof v.sellPrice === "number" &&
          v.sellPrice > 0 &&
          typeof v.buyPrice === "number" &&
          v.buyPrice > 0
        ) {
          quotes.push({ swapType: v.swapType, buyPx: v.buyPrice, sellPx: v.sellPrice });
        } else if (v.price > 0 && v.feeBps > 0) {
          const f = v.feeBps / 10_000;
          quotes.push({
            swapType: v.swapType,
            buyPx: v.price / (1 - f),
            sellPx: v.price * (1 - f),
          });
        }
      }
      if (quotes.length < 2) continue;
      for (const buy of quotes) {
        for (const sell of quotes) {
          if (buy.swapType === sell.swapType) continue;
          const profitBps = (sell.sellPx / buy.buyPx - 1) * 10_000;
          if (profitBps > MIN_BPS) {
            candidates.push({
              base: view.base,
              decimals: view.baseDecimals,
              baseBalanceWei: view.baseBalanceWei,
              buy,
              sell,
              profitBps,
              key: `${view.base}|${buy.swapType}>${sell.swapType}`,
            });
          }
        }
      }
    }
    // Update streaks: candidates observed this call increment; all other keys reset.
    const seen = new Set<string>();
    for (const c of candidates) {
      pairStreak[c.key] = (pairStreak[c.key] ?? 0) + 1;
      seen.add(c.key);
    }
    for (const k of Object.keys(pairStreak)) {
      if (!seen.has(k)) pairStreak[k] = 0;
    }
    let pick: Pick | null = null;
    for (const c of candidates) {
      if ((pairStreak[c.key] ?? 0) < MIN_OBSERVATIONS) continue;
      if (pick === null || c.profitBps > pick.profitBps) pick = c;
    }
    if (pick === null) {
      return {
        type: "noop",
        reason:
          candidates.length > 0
            ? `band above ${MIN_BPS}bps but not yet persistent (${candidates.length} candidate, max streak ${Math.max(...candidates.map((c) => pairStreak[c.key] ?? 0))})`
            : `no band above ${MIN_BPS}bps`,
      };
    }
    const usdcBal = BigInt(obs.balances.usdcUnits || "0");
    const probeUnits = BigInt(
      Math.max(1, Math.round(pick.buy.buyPx * PROBE_BASE_FRACTION * 1_000_000)),
    );
    const usdcIn = [usdcBal * BALANCE_BPS / 10_000n, MAX_USDC_UNITS, probeUnits].reduce(
      (a, b) => (a < b ? a : b),
    );
    const baseScale = 10n ** BigInt(pick.decimals);
    const pxScaled = BigInt(Math.max(1, Math.round(pick.buy.buyPx * 100)));
    const boughtBase = (usdcIn * 100n * baseScale) / (pxScaled * 1_000_000n);
    const floor = baseFloor[pick.base] ?? 0n;
    const held = BigInt(pick.baseBalanceWei);
    const residual = held > floor ? held - floor : 0n;
    // Sell leg stays inside the same 0.1-base probe the sell quote was measured at — excess
    // residual waits for the next bundle rather than facing impact the check never priced.
    const probeBase = baseScale / 10n;
    const swept = (boughtBase * 98n) / 100n + residual;
    const baseIn = swept < probeBase ? swept : probeBase;
    if (usdcIn <= 0n || baseIn <= 0n) {
      return { type: "noop", reason: "computed size zero" };
    }
    const withBase = (a: Record<string, unknown>): Record<string, unknown> =>
      pick.base === "WETH" ? a : { ...a, base: pick.base };
    const bundle = {
      type: "bundle",
      actions: [
        withBase({
          type: pick.buy.swapType,
          tokenIn: "USDC",
          amountIn: usdcIn.toString(),
          slippageBps: SLIPPAGE_BPS,
        }),
        withBase({
          type: pick.sell.swapType,
          tokenIn: pick.base,
          amountIn: baseIn.toString(),
          slippageBps: SLIPPAGE_BPS,
        }),
      ],
      maxPriorityFeePerGasWei: fee,
    };
    return bundle;
  } catch (error) {
    return { type: "noop", reason: `error: ${error}` };
  }
}

function intEnv(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isInteger(v) && v > 0 ? v : fallback;
}
