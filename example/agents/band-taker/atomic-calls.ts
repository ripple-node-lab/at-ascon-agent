// atomic-calls.ts — the ArbExecutor call builders shared by the band-taker's
// two harvest paths: executor-runner.ts's pair/edge/LST lanes and the
// decide-side ATOMIC_BAND emit in agent.ts. Both build the same
// [approve, swap, ...] list the executor runs inside one transaction
// (pull -> calls -> profit assert -> sweep), so the venue encodings live
// here exactly once — a venue ABI fix lands in both paths together.
import { encodeFunctionData, parseAbi } from "viem";
import type { Address, Hex } from "viem";
import type { Venue } from "./segment-config.js";

export interface Call {
  target: Address;
  data: Hex;
}

// contracts/ArbExecutor.sol.
export const executorAbi = parseAbi([
  "function execute((address target, bytes data)[] calls, address pullToken, uint256 pullAmount, address profitToken, uint256 minProfit, address[] sweepTokens)",
]);
export const erc20Abi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
]);
export const swapRouterAbi = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
]);
// twocrypto-ng: indices are uint256 (not the int128 of stableswap-ng).
export const curveTwocryptoAbi = parseAbi([
  "function get_dy(uint256 i, uint256 j, uint256 dx) view returns (uint256)",
  "function exchange(uint256 i, uint256 j, uint256 dx, uint256 min_dy)",
]);
export const balancerVaultAbi = parseAbi([
  "function swap((bytes32 poolId, uint8 kind, address assetIn, address assetOut, uint256 amount, bytes userData) singleSwap, (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds, uint256 limit, uint256 deadline) payable returns (uint256 amountCalculated)",
]);

const BPS = 10_000n;

export function applySlippage(amount: bigint, bps: bigint): bigint {
  return (amount * (BPS - bps)) / BPS;
}

export function approveCall(
  token: Address,
  spender: Address,
  amount: bigint,
): Call {
  return {
    target: token,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [spender, amount],
    }),
  };
}

// approve + swap pair for one leg. Approvals are exact-amount; any leftover
// allowance is harmless because the executor holds zero balance between txs.
// `usdc` is the segment's quote token — the curve leg needs it to pick the
// exchange's i/j index order.
export function legCalls(
  usdc: Address,
  venue: Venue,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  minOut: bigint,
  executor: Address,
  deadline: bigint,
): Call[] {
  if (venue.kind === "uniswapV3") {
    return [
      approveCall(tokenIn, venue.router, amountIn),
      {
        target: venue.router,
        data: encodeFunctionData({
          abi: swapRouterAbi,
          functionName: "exactInputSingle",
          args: [
            {
              tokenIn,
              tokenOut,
              fee: venue.fee,
              recipient: executor,
              deadline,
              amountIn,
              amountOutMinimum: minOut,
              sqrtPriceLimitX96: 0n,
            },
          ],
        }),
      },
    ];
  }
  if (venue.kind === "curveTwocrypto") {
    const buying = tokenIn === usdc;
    return [
      approveCall(tokenIn, venue.pool, amountIn),
      {
        target: venue.pool,
        data: encodeFunctionData({
          abi: curveTwocryptoAbi,
          functionName: "exchange",
          args: [
            BigInt(buying ? venue.usdcIndex : venue.baseIndex),
            BigInt(buying ? venue.baseIndex : venue.usdcIndex),
            amountIn,
            minOut,
          ],
        }),
      },
    ];
  }
  return [
    approveCall(tokenIn, venue.vault, amountIn),
    {
      target: venue.vault,
      data: encodeFunctionData({
        abi: balancerVaultAbi,
        functionName: "swap",
        args: [
          {
            poolId: venue.poolId,
            kind: 0,
            assetIn: tokenIn,
            assetOut: tokenOut,
            amount: amountIn,
            userData: "0x",
          },
          {
            sender: executor,
            fromInternalBalance: false,
            recipient: executor,
            toInternalBalance: false,
          },
          minOut, // GIVEN_IN limit = min amount out
          deadline,
        ],
      }),
    },
  ];
}

// One execute() blob for the emitted rawTx: pull -> calls -> profit assert ->
// sweep. `executeArgs` mirrors the runner's arg tuples so both paths encode
// the same call shape.
export function encodeExecute(
  calls: Call[],
  pullToken: Address,
  pullAmount: bigint,
  profitToken: Address,
  minProfit: bigint,
  sweepTokens: Address[],
): Hex {
  return encodeFunctionData({
    abi: executorAbi,
    functionName: "execute",
    args: [calls, pullToken, pullAmount, profitToken, minProfit, sweepTokens],
  });
}
