export type TwoLegExactInput = {
  buyOut: bigint | null;
  sellOut: bigint | null;
  usdcIn: bigint;
  slippageBps: number;
  evMinUsd: number;
  gasUsd: number;
};

export type TwoLegExactResult = {
  ok: boolean;
  baseSell: bigint;
  profitUsd: number;
};

export function twoLegMinBuy(buyOut: bigint | null, slippageBps: number): bigint {
  if (
    buyOut === null ||
    buyOut <= 0n ||
    !Number.isFinite(slippageBps) ||
    slippageBps < 0 ||
    slippageBps > 10_000
  ) {
    return 0n;
  }
  const slippage = BigInt(Math.floor(slippageBps));
  return (buyOut * (10_000n - slippage)) / 10_000n;
}

export function twoLegExactDecision(input: TwoLegExactInput): TwoLegExactResult {
  const baseSell = twoLegMinBuy(input.buyOut, input.slippageBps);
  const profitUsd =
    input.sellOut === null
      ? 0
      : Number(input.sellOut - input.usdcIn) / 1_000_000;
  const requiredUsd = input.evMinUsd + input.gasUsd;
  return {
    ok:
      input.buyOut !== null &&
      input.sellOut !== null &&
      input.usdcIn > 0n &&
      baseSell > 0n &&
      Number.isFinite(profitUsd) &&
      Number.isFinite(requiredUsd) &&
      profitUsd > 0 &&
      profitUsd >= requiredUsd,
    baseSell,
    profitUsd,
  };
}
