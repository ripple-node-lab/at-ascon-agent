// Chain-free decide() probe for the BAND_SELL_MIN_FAIR_BPS sell floor.
// Builds a minimal two-venue WETH observation from FAIR_PX_USD / SELL_PX_USD /
// BUY_PX_USD env, calls decide(), prints the action as JSON. The strategy
// reads env knobs at module load, so each scenario needs a fresh process —
// the test file drives this probe via spawnSync with different env.
import { decide } from "./agent.js";
import type { AgentObservation } from "@eris/sdk";

const fair = Number(process.env.FAIR_PX_USD ?? "3000");
const sellPx = Number(process.env.SELL_PX_USD ?? "3030");
const buyPx = Number(process.env.BUY_PX_USD ?? "2900");
// Second sell venue — default under fair so it is the built-in floor-hit
// candidate; override to build clean-vs-floor pick-priority scenarios.
const curveSell = Number(process.env.CURVE_SELL_PX_USD ?? "2965");

// Two venues with a real cross-venue margin so the floor is what decides,
// not MIN_BPS: buy at the cheap uniswap pool, sell into the rich balancer
// quote. profitBps ~= (sellPx/buyPx - 1) * 1e4 stays well above 100.
const obs = {
  blockNumber: 1,
  round: 1,
  fairPricesUsd: fair > 0 ? { WETH: fair } : {},
  protocols: {
    uniswap: { pool: { priceUsdcPerWeth: buyPx, fee: 3000 } },
    balancer: {
      priceUsdcPerWeth: sellPx,
      sellPriceUsdcPerWeth: sellPx,
      buyPriceUsdcPerWeth: sellPx + 4,
      effectiveHalfSpreadBps: 20,
    },
    curve: {
      priceUsdcPerWeth: curveSell + 5,
      sellPriceUsdcPerWeth: curveSell,
      buyPriceUsdcPerWeth: curveSell + 10,
      effectiveHalfSpreadBps: 20,
    },
  },
  balances: {
    ethWei: "2000000000000000000",
    wethWei: process.env.WETH_WEI ?? "0",
    usdcUnits: process.env.USDC_UNITS ?? "5000000000",
  },
  baseBalances: {},
  baseDecimals: { WETH: 18 },
  limits: {
    defaultPriorityFeePerGasWei: "500000000",
    maxPriorityFeePerGasWei: "500000000",
  },
} as unknown as AgentObservation;

console.log(JSON.stringify(decide(obs)));
