// Chain-free production-at LP probe. STEPS_JSON is a list of partial blocks;
// the venue prices are deliberately inside the taker EV floor so emitted
// non-noop actions come from the LP layer.
import { decide } from "../../example/agents/at/agent.js";
import type { AgentAction, AgentContext, AgentObservation } from "@eris/sdk";

const steps = JSON.parse(process.env.STEPS_JSON ?? "[{}]") as {
  blockNumber?: number;
  round?: number;
  usdcUnits?: string;
  wethWei?: string;
  tick?: number;
  poolPx?: number;
  fair?: number;
  positions?: {
    tokenId: string;
    tickLower: number;
    tickUpper: number;
    liquidity: string;
    owedWethWei?: string;
    owedUsdcUnits?: string;
    uncollectedWethWei?: string;
    uncollectedUsdcUnits?: string;
  }[];
}[];

const ctx = {
  address: "0x0000000000000000000000000000000000000001",
  publicClient: null,
  log: () => {},
} as unknown as AgentContext;

const out: unknown[] = [];
for (const [i, s] of steps.entries()) {
  const block = s.blockNumber ?? i + 1;
  const poolPx = s.poolPx ?? 3000;
  const fair = s.fair ?? 2990;
  const obs = {
    runId: process.env.PROBE_RUN_ID ?? "lp-probe",
    blockNumber: block,
    round: s.round ?? block,
    blocksRemaining: 300,
    fairPriceUsdcPerWeth: fair,
    fairPricesUsd: { WETH: fair },
    protocols: {
      uniswap: {
        pool: {
          pair: "WETH/USDC",
          fee: 3000,
          priceUsdcPerWeth: poolPx,
          tick: s.tick ?? -92220,
          tickSpacing: 60,
          liquidity: "1000000",
        },
        positions: (s.positions ?? []).map((p) => ({
          tokenId: p.tokenId,
          tickLower: p.tickLower,
          tickUpper: p.tickUpper,
          liquidity: p.liquidity,
          tokensOwedWethWei: p.owedWethWei ?? "0",
          tokensOwedUsdcUnits: p.owedUsdcUnits ?? "0",
          uncollectedFeesWethWei: p.uncollectedWethWei ?? "0",
          uncollectedFeesUsdcUnits: p.uncollectedUsdcUnits ?? "0",
          amountWethWei: "0",
          amountUsdcUnits: "0",
          valueUsdc: 0,
        })),
      },
      curve: {
        priceUsdcPerWeth: poolPx + 16,
        sellPriceUsdcPerWeth: poolPx + 21,
        buyPriceUsdcPerWeth: poolPx + 25,
        effectiveHalfSpreadBps: 20,
      },
    },
    balances: {
      ethWei: "2000000000000000000",
      wethWei: s.wethWei ?? (10n ** 18n).toString(),
      usdcUnits: s.usdcUnits ?? "5000000000",
    },
    baseBalances: {},
    baseDecimals: { WETH: 18 },
    history: [{ round: block, poolPriceUsdcPerWeth: poolPx, fairPriceUsdcPerWeth: fair }],
    limits: {
      defaultPriorityFeePerGasWei: "100000000",
      maxPriorityFeePerGasWei: "5000000000",
    },
  } as unknown as AgentObservation;
  out.push(await decide(obs, ctx) as AgentAction | null);
}
console.log(JSON.stringify(out));
