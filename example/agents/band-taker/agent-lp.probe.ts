// Chain-free decide() probe for the LP/maker layer (LP_* envs). Reads
// STEPS_JSON — per-step overrides ({blockNumber, round, usdcUnits, wethWei,
// tick, poolPx, fair, positions}) on the same two-venue WETH template as
// agent-micro.probe.ts, extended with the uniswap pool's tick/tickSpacing and
// an LP position list. Prints decisions as JSON.
import { decide } from "./agent.js";
import type { AgentObservation } from "@eris/sdk";

const steps = JSON.parse(process.env.STEPS_JSON ?? "[{}]") as {
  blockNumber?: number;
  round?: number;
  usdcUnits?: string;
  wethWei?: string;
  tick?: number;
  poolPx?: number;
  fair?: number;
  stale?: boolean;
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

const out: unknown[] = [];
for (const [i, s] of steps.entries()) {
  const block = s.blockNumber ?? i + 1;
  const poolPx = s.poolPx ?? 3000;
  const fair = s.fair ?? 2990;
  const obs = {
    blockNumber: block,
    round: s.round ?? block,
    fairPriceUsdcPerWeth: fair,
    fairPricesUsd: { WETH: fair },
    protocols: {
      uniswap: {
        ...(s.stale
          ? { stale: { block: String(block - 1), error: "probe" } }
          : {}),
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
      wethWei: s.wethWei ?? (10n ** 18n + BigInt(block) * 13n).toString(),
      usdcUnits: s.usdcUnits ?? (5_000_000_000 + block * 7).toString(),
    },
    baseBalances: {},
    baseDecimals: { WETH: 18 },
    history: [{ round: block, poolPriceUsdcPerWeth: poolPx, fairPriceUsdcPerWeth: fair }],
    limits: {
      defaultPriorityFeePerGasWei: "100000000",
      maxPriorityFeePerGasWei: "5000000000",
    },
  } as unknown as AgentObservation;
  out.push(decide(obs));
}
console.log(JSON.stringify(out));
