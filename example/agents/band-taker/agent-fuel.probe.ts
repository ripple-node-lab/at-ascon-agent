// Chain-free decide() probe for the in-bundle fuel guard (AGENT_FUEL_*).
// Same STEPS_JSON driver as agent-pending.probe.ts, plus ethWei/wethWei
// overrides — the observation already carries both balances, so the guard
// adds zero RPC reads and can be exercised entirely off-chain. Prints the
// decision array as JSON.
import { decide } from "./agent.js";
import type { AgentObservation } from "@eris/sdk";

const steps = JSON.parse(process.env.STEPS_JSON ?? "[{}]") as {
  blockNumber?: number;
  round?: number;
  usdcUnits?: string;
  ethWei?: string;
  wethWei?: string;
  buyPx?: number;
  sellPx?: number;
  fair?: number;
}[];

const out: unknown[] = [];
for (const [i, s] of steps.entries()) {
  const sellPx = s.sellPx ?? 3030;
  const buyPx = s.buyPx ?? 2900;
  const obs = {
    blockNumber: s.blockNumber ?? i + 1,
    round: s.round ?? s.blockNumber ?? i + 1,
    fairPricesUsd: { WETH: s.fair ?? 3000 },
    protocols: {
      uniswap: { pool: { priceUsdcPerWeth: buyPx, fee: 3000 } },
      balancer: {
        priceUsdcPerWeth: sellPx,
        sellPriceUsdcPerWeth: sellPx,
        buyPriceUsdcPerWeth: sellPx + 4,
        effectiveHalfSpreadBps: 20,
      },
      curve: {
        priceUsdcPerWeth: 2970,
        sellPriceUsdcPerWeth: 2965,
        buyPriceUsdcPerWeth: 2975,
        effectiveHalfSpreadBps: 20,
      },
    },
    balances: {
      ethWei: s.ethWei ?? "2000000000000000000",
      wethWei: s.wethWei ?? "0",
      usdcUnits: s.usdcUnits ?? "5000000000",
    },
    baseBalances: {},
    baseDecimals: { WETH: 18 },
    limits: {
      defaultPriorityFeePerGasWei: "500000000",
      maxPriorityFeePerGasWei: "500000000",
    },
  } as unknown as AgentObservation;
  out.push(decide(obs));
}
console.log(JSON.stringify(out));
