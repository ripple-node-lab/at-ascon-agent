// Deploy AtomicRedeem standalone with explicit gas — kept for segments where the
// runner's --deploy-redeem path isn't wired; both now share DEPLOY_GAS_LIMIT
// (../deploy-gas.ts). Constructor args are the *segment-specific* contract set —
// refresh them from the live manifest / DEFAULT_STABLE after each rotation.
import { createPublicClient, createWalletClient, http } from "viem";
import { readFileSync } from "node:fs";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { DEPLOY_GAS_LIMIT } from "../deploy-gas.js";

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

const artifact = JSON.parse(
  readFileSync("out/AtomicRedeem.sol/AtomicRedeem.json", "utf8"),
) as { abi: readonly unknown[]; bytecode: { object: Hex } };

const base = (await pc.getBlock()).baseFeePerGas ?? 0n;
const bid = base + 100_000_000n;

const hash = await wc.deployContract({
  abi: artifact.abi,
  bytecode: artifact.bytecode.object,
  args: [
    "0x2978556fFBF5946f3A6e08174FCB29939206157F" as Address, // aavePool
    "0x5FD31a558e0A3c51fE1F18F5F2045bcEFda04d25" as Address, // eusdPool
    1n, // usdcIndex on eusdPool
    0n, // eusdIndex on eusdPool
    "0x6339E9CeFeE6fFeef31A385d9f21E943C2BE5dAA" as Address, // unwind WETH/USDC twocrypto pool
    1n, // baseIndex (WETH)
    0n, // usdcIndex
    "0xa441111Ee25043d92130a8E7A3CdB37C94E5Ebf9" as Address, // redemptionHelper
    "0xdF2Fa95A51060FF34a9464B8E1A004Bd3fbb3845" as Address, // eusd
    "0x04370d7F67549867eB93427B453FF5F6ceb0A27A" as Address, // usdc
    "0x4806ddDB48da9285EED230C907075861a50A75f4" as Address, // weth
  ],
  gas: DEPLOY_GAS_LIMIT,
  maxFeePerGas: bid,
  maxPriorityFeePerGas: bid,
});
const receipt = await pc.waitForTransactionReceipt({ hash });
console.log("status:", receipt.status);
console.log("ATOMIC_REDEEM_ADDRESS=" + receipt.contractAddress);
console.log("gasUsed:", receipt.gasUsed.toString());
