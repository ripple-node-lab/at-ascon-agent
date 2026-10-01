// band-taker: harvests the *persistent executable* no-arb band that ascon-arb ignores.
//
// The coordinator's no_arb_persistent_warning (core/src/realtime/noArb.ts) fires when a
// fee/impact-inclusive cross-venue round trip stays above 50 bps for >=10 consecutive blocks.
// This agent replicates that same executable-profit check on the agent side — uniswap quoted as
// mid +/- pool fee, balancer/curve via their measured two-sided quotes — and takes the band at a
// capped size (probe-sized on purpose, to test whether the warning band is real at agent scale or
// only a quote illusion). The threshold sits above the monitor's 50bps warning floor; it does not
// gate on persistence, so it also clears transient >60bps bands before they could accumulate the
// 10 consecutive blocks the warning needs — that is the intended harvest mechanism.
//
// env:
//   BAND_MIN_BPS   minimum executable round-trip profit to trade (bps, default 60)
//   BAND_MAX_USDC  max USDC notional per round trip (default 2000)
//
// Sizing: the two-sided venue quotes this check consumes are probed at 0.1 base in the sdk
// readers (balancer PROBE_BASE_FRACTION / curve probeBaseAmount), so the round trip is further
// capped to that probe notional — a larger fill would face impact the check never priced.
// Sell leg: sweeps the leftover from previous bundles (balance minus the lowest balance seen
// per base, which approximates the endowment basket) so base inventory does not accumulate
// across trades and P&L stays a round-trip measure rather than terminal base drift.
import type { AgentAction, AgentObservation } from "@eris/sdk";
import { marketViews } from "../lib/markets.js";

export const config = { intervalMs: 2000 };

const MIN_BPS = intEnv("BAND_MIN_BPS", 60);
const MAX_USDC_UNITS = BigInt(intEnv("BAND_MAX_USDC", 2000)) * 1_000_000n;
const BALANCE_BPS = 2500n; // never commit more than 25% of the USDC balance
const SLIPPAGE_BPS = 75;
const PROBE_BASE_FRACTION = 0.1;

// Lowest observed balance per base ≈ the endowment basket (never sold intentionally). If a
// strategy worker is respawned mid-run the floor re-seeds from the then-current balance, which
// leaves prior leftovers parked but still stops new accumulation.
const baseFloor: Record<string, bigint> = {};
let lastSeenBlock = "";

export function decide(
  obs: AgentObservation,
): AgentAction | Record<string, unknown> | null {
  try {
    const fee = obs.limits.defaultPriorityFeePerGasWei;
    // intervalMs ticks can fire again before a new block — acting on the same observation
    // resubmits the identical bundle (dup submission bug).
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
    };
    let pick: Pick | null = null;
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
          if (profitBps > MIN_BPS && (pick === null || profitBps > pick.profitBps)) {
            pick = {
              base: view.base,
              decimals: view.baseDecimals,
              baseBalanceWei: view.baseBalanceWei,
              buy,
              sell,
              profitBps,
            };
          }
        }
      }
    }
    if (pick === null) {
      return { type: "noop", reason: `no band above ${MIN_BPS}bps` };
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
