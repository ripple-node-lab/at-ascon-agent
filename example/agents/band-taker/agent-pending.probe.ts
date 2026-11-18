// Chain-free decide() probe for in-flight spend reservations and failure
// suppression. Reads STEPS_JSON — an array of per-step obs overrides
// ({blockNumber, round, usdcUnits, wethWei, buyPx, sellPx}) applied on top of
// the same two-venue WETH template as agent-sell-floor.probe.ts — and calls
// decide() once per step in a single process so the module-level pending
// ledger persists across calls. Prints the decision array as JSON.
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
  eusdWei?: string;
  spDepositWei?: string;
  recoveryMode?: boolean;
  aaveSuppliedUsdc?: string;
  aavePoolLiqUsdc?: string;
  aaveSuppliedWeth?: string;
  aavePoolLiqWeth?: string;
  aaveStale?: boolean;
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
      liquity: {
        eusdBalanceWei: s.eusdWei ?? "0",
        spDepositEusdWei: s.spDepositWei ?? "0",
        recoveryMode: s.recoveryMode ?? false,
      },
      aave: {
        ...(s.aaveStale ? { stale: { block: "0", error: "probe" } } : {}),
        healthFactor: "0",
        totalCollateralBase: "0",
        totalDebtBase: "0",
        availableBorrowsBase: "0",
        supplied:
          s.aaveSuppliedUsdc || s.aaveSuppliedWeth
            ? {
                ...(s.aaveSuppliedUsdc
                  ? { USDC: s.aaveSuppliedUsdc }
                  : {}),
                ...(s.aaveSuppliedWeth
                  ? { WETH: s.aaveSuppliedWeth }
                  : {}),
              }
            : undefined,
        poolLiquidity:
          s.aavePoolLiqUsdc || s.aavePoolLiqWeth
            ? {
                ...(s.aavePoolLiqUsdc
                  ? { USDC: s.aavePoolLiqUsdc }
                  : {}),
                ...(s.aavePoolLiqWeth
                  ? { WETH: s.aavePoolLiqWeth }
                  : {}),
              }
            : undefined,
      },
    },
    balances: {
      ethWei: "2000000000000000000",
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
