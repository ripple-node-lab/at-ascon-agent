// Chain-free decide() probe for the MICRO_ARB_* thin-band tier. Reads
// STEPS_JSON — per-step overrides ({blockNumber, round, usdcUnits, wethWei,
// buyPx, sellPx, fair}) on a two-venue WETH template whose default spread sits
// at ~40bps: above MICRO_ARB_MIN_BPS (30) but below BAND_MIN_BPS (probe env
// sets it to 100). Same template convention as agent-pending.probe.ts; the
// balances vary per step so expired pending sends read as "moved" (ambiguous
// evidence — never a miss) and the pair does not mute. Prints decisions as
// JSON.
import { decide } from "./agent.js";
import type { AgentObservation } from "@eris/sdk";

const steps = JSON.parse(process.env.STEPS_JSON ?? "[{}]") as {
  blockNumber?: number;
  round?: number;
  usdcUnits?: string;
  wethWei?: string;
  buyPx?: number;
  sellPx?: number;
  fair?: number;
}[];

const out: unknown[] = [];
for (const [i, s] of steps.entries()) {
  const block = s.blockNumber ?? i + 1;
  const buyPx = s.buyPx ?? 3000;
  const sellPx = s.sellPx ?? 3021;
  const obs = {
    blockNumber: block,
    round: s.round ?? block,
    // fair 2990 default: sell 3021 clears the live BAND_SELL_MIN_FAIR_BPS=100
    // floor (3021/2990 ≈ +104bps) while the pair spread stays ~40bps.
    fairPricesUsd: { WETH: s.fair ?? 2990 },
    protocols: {
      // uniswap mid + 30bps fee => buyPx ≈ buyPx * 1.003.
      uniswap: { pool: { priceUsdcPerWeth: buyPx, fee: 3000 } },
      curve: {
        priceUsdcPerWeth: sellPx - 5,
        sellPriceUsdcPerWeth: sellPx,
        buyPriceUsdcPerWeth: sellPx + 4,
        effectiveHalfSpreadBps: 20,
      },
    },
    balances: {
      ethWei: "2000000000000000000",
      // Per-block balance drift: expired reservations judge "moved" (neither
      // miss nor reset), keeping the pair unmuted across the probe window.
      wethWei: s.wethWei ?? (block * 13).toString(),
      usdcUnits: s.usdcUnits ?? (5_000_000_000 + block * 7).toString(),
    },
    baseBalances: {},
    baseDecimals: { WETH: 18 },
    limits: {
      defaultPriorityFeePerGasWei: "100000000",
      maxPriorityFeePerGasWei: "5000000000",
    },
  } as unknown as AgentObservation;
  out.push(decide(obs));
}
console.log(JSON.stringify(out));
