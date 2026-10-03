// Top up the agent EOA's native ETH above the gasRefill target (0.0036 ETH) so
// the every-3-blocks dust-refill loop in runtime/send.ts stops. Path: approve
// USDC -> uni-v3 exactInputSingle USDC->WETH ($160) -> WETH.withdraw(all).
// Token/router/quoter addresses are segment-specific — refresh after rotation.
// Gotcha this exists for: all of the agent's own swaps route through the
// ArbExecutor contract, so the EOA itself never holds a router allowance and
// the runtime's gasRefillSwap reverts until step 2's approve lands once.
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  parseUnits,
} from "viem";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as Hex);
const headers: Record<string, string> = {
  "CF-Access-Client-Id": process.env.CF_ACCESS_CLIENT_ID!,
  "CF-Access-Client-Secret": process.env.CF_ACCESS_CLIENT_SECRET!,
  ...JSON.parse(process.env.ERIS_RPC_HEADERS || "{}"),
};
const rpcUrl = "https://ascon-rpc.nyx.foundation/";
const chain = {
  id: 31337,
  name: "ascon",
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [rpcUrl] } },
} as const;
const transport = http(rpcUrl, { fetchOptions: { headers } });
const pc = createPublicClient({ chain, transport });
const wc = createWalletClient({ chain, transport, account });

const USDC = "0x04370d7F67549867eB93427B453FF5F6ceb0A27A" as Address;
const WETH = "0x4806ddDB48da9285EED230C907075861a50A75f4" as Address;
const ROUTER = "0x0f958dC97eabC0774006E45781dCbCEaCBCBdF2f" as Address;
const QUOTER = "0x9B7e0263A354329AA97eAc09A6843EC3191d93E8" as Address;

const erc20 = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
]);
const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut)",
]);
const routerAbi = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256)",
]);
const wethAbi = parseAbi(["function withdraw(uint256 amount)"]);

const fees = async () => {
  const base = (await pc.getBlock()).baseFeePerGas ?? 0n;
  const bid = base + 100_000_000n; // 0.1 gwei tip, same convention as the bot
  return { maxFeePerGas: bid, maxPriorityFeePerGas: bid };
};

async function main() {
  const usdcIn = parseUnits("160", 6);

  // 1. quote
  const quoted = await pc.readContract({
    address: QUOTER,
    abi: quoterAbi,
    functionName: "quoteExactInputSingle",
    args: [
      {
        tokenIn: USDC,
        tokenOut: WETH,
        amountIn: usdcIn,
        fee: 3000,
        sqrtPriceLimitX96: 0n,
      },
    ],
  });
  console.log("quoted WETH out:", Number(quoted) / 1e18);

  // 2. approve
  let h = await wc.writeContract({
    address: USDC,
    abi: erc20,
    functionName: "approve",
    args: [ROUTER, 2n ** 256n - 1n],
    ...(await fees()),
  });
  await pc.waitForTransactionReceipt({ hash: h });
  console.log("approved", h);

  // 3. swap
  const deadline = (await pc.getBlock()).timestamp + 120n;
  h = await wc.writeContract({
    address: ROUTER,
    abi: routerAbi,
    functionName: "exactInputSingle",
    args: [
      {
        tokenIn: USDC,
        tokenOut: WETH,
        fee: 3000,
        recipient: account.address,
        deadline,
        amountIn: usdcIn,
        amountOutMinimum: (quoted * 97n) / 100n,
        sqrtPriceLimitX96: 0n,
      },
    ],
    ...(await fees()),
  });
  const r = await pc.waitForTransactionReceipt({ hash: h });
  console.log("swapped", h, r.status);

  // 4. unwrap all WETH
  const wethBal = await pc.readContract({
    address: WETH,
    abi: erc20,
    functionName: "balanceOf",
    args: [account.address],
  });
  console.log("weth balance:", Number(wethBal) / 1e18);
  h = await wc.writeContract({
    address: WETH,
    abi: wethAbi,
    functionName: "withdraw",
    args: [wethBal],
    ...(await fees()),
  });
  await pc.waitForTransactionReceipt({ hash: h });
  console.log("unwrapped", h);
  console.log(
    "ETH now:",
    Number(await pc.getBalance({ address: account.address })) / 1e18,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
