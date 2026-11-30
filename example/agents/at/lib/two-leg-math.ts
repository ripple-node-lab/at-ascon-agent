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

export type SingleLegExactInput = {
  tokenInIsUsdc: boolean;
  amountIn: bigint;
  out: bigint | null;
  fair: number;
  baseDecimals: number;
  evMinUsd: number;
  gasUsd: number;
};

export type SingleLegExactResult = {
  ok: boolean;
  profitUsd: number;
  outputUsd: number;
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

export function singleLegExactDecision(
  input: SingleLegExactInput,
): SingleLegExactResult {
  const baseUnit = 10 ** input.baseDecimals;
  const amountIn = Number(input.amountIn);
  const out = input.out === null ? NaN : Number(input.out);
  const inputUsd = input.tokenInIsUsdc
    ? amountIn / 1_000_000
    : (amountIn / baseUnit) * input.fair;
  const outputUsd = input.tokenInIsUsdc
    ? (out / baseUnit) * input.fair
    : out / 1_000_000;
  const profitUsd = outputUsd - inputUsd;
  const requiredUsd = input.evMinUsd + input.gasUsd;
  return {
    ok:
      input.amountIn > 0n &&
      input.out !== null &&
      input.out > 0n &&
      Number.isInteger(input.baseDecimals) &&
      input.baseDecimals >= 0 &&
      Number.isFinite(baseUnit) &&
      baseUnit > 0 &&
      Number.isFinite(input.fair) &&
      input.fair > 0 &&
      Number.isFinite(amountIn) &&
      Number.isFinite(out) &&
      Number.isFinite(inputUsd) &&
      Number.isFinite(outputUsd) &&
      Number.isFinite(profitUsd) &&
      Number.isFinite(requiredUsd) &&
      profitUsd > 0 &&
      profitUsd >= requiredUsd,
    profitUsd,
    outputUsd,
  };
}

export function singleLegExactSlippageBps(
  profitUsd: number,
  gasUsd: number,
  outputUsd: number,
  capBps: number,
): number {
  if (
    !Number.isFinite(profitUsd) ||
    !Number.isFinite(gasUsd) ||
    !Number.isFinite(outputUsd) ||
    outputUsd <= 0
  ) {
    return 1;
  }
  const bps = Math.floor(((profitUsd - gasUsd) * 10_000) / outputUsd);
  return Math.max(1, Math.min(capBps, bps));
}
