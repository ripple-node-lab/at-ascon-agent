// One-off: sell the stranded WBTC back to USDC on the deepest venue.
// Quotes curve get_dy and balancer querySwap, picks the better, sells with minOut floor.
import { createPublicClient, createWalletClient, http, parseAbi, encodeFunctionData } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const rpc = process.env.RPC_URL ?? "https://ascon-rpc.nyx.foundation/";
// Accepts both the ASCON_* session secrets and the executor-runner's env names
// (AGENT_PRIVATE_KEY / CF_ACCESS_* / ERIS_RPC_HEADERS) so the runner environment
// can run a cleanup unchanged.
const headers: Record<string, string> = {};
const rpcKey = process.env.ASCON_RPC_KEY;
if (rpcKey) headers["X-ASCON-Key"] = rpcKey;
const cfId = process.env.ASCON_CF_ACCESS_CLIENT_ID ?? process.env.CF_ACCESS_CLIENT_ID;
const cfSecret = process.env.ASCON_CF_ACCESS_CLIENT_SECRET ?? process.env.CF_ACCESS_CLIENT_SECRET;
if (cfId) headers["CF-Access-Client-Id"] = cfId;
if (cfSecret) headers["CF-Access-Client-Secret"] = cfSecret;
if (process.env.ERIS_RPC_HEADERS) {
  try {
    Object.assign(headers, JSON.parse(process.env.ERIS_RPC_HEADERS));
  } catch {
    // malformed ERIS_RPC_HEADERS is ignored, same as executor-runner.ts / sdk/src/chain.ts
  }
}
const chain = { id: 31337, name: "ascon", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } } as const;
const transport = http(rpc, { timeout: 60_000, fetchOptions: Object.keys(headers).length ? { headers } : undefined, methods: { exclude: ["eth_fillTransaction"] } });
const account = privateKeyToAccount((process.env.ASCON_AT_AGENT_PRIVATE_KEY ?? process.env.AGENT_PRIVATE_KEY) as `0x${string}`);
const pc = createPublicClient({ chain, transport });
const wc = createWalletClient({ chain, transport, account });

const USDC = "0x04370d7F67549867eB93427B453FF5F6ceb0A27A" as const;
const WBTC = "0x1645E05b9061D79D47f208D1f3A6E8DA20800e07" as const;
const CURVE = "0x4C82Ef3334b24Fe9a3e94fa957fC9281780eD7A5" as const; // curve WBTC/USDC
const VAULT = "0x648Bff5787113E9930b9d033A65F0522b52486Bd" as const; // balancer vault
const QUERIES = "0x16fBf19Bb2429D2D93CB22646A7401E0D67b15eE" as const; // balancer queries — querySwap lives here, not on the vault
const WBTC_POOL_ID = "0xba3a907b7b11b7758c70f742ef3a175afe69bcda000200000000000000000001" as const;

const erc20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const curve = parseAbi(["function get_dy(uint256 i, uint256 j, uint256 dx) view returns (uint256)", "function exchange(uint256 i, uint256 j, uint256 dx, uint256 min_dy)"]);
const balQ = parseAbi(["function querySwap((bytes32 poolId, uint8 kind, address assetIn, address assetOut, uint256 amount, bytes userData), (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds) returns (uint256)"]);
const balSwap = parseAbi(["function swap((bytes32 poolId, uint8 kind, address assetIn, address assetOut, uint256 amount, bytes userData) singleSwap, (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds, uint256 limit, uint256 deadline) returns (uint256)"]);

async function main() {
const wbtcBal = (await pc.readContract({ address: WBTC, abi: erc20, functionName: "balanceOf", args: [account.address] })) as bigint;
console.log("WBTC held:", Number(wbtcBal) / 1e8);
if (wbtcBal === 0n) { console.log("nothing to flatten"); process.exit(0); }

// sell in up to 2 chunks if balance is big
const chunks: bigint[] = wbtcBal > 15_000_000n ? [wbtcBal / 2n, wbtcBal - wbtcBal / 2n] : [wbtcBal];

for (const amt of chunks) {
  // quote curve: WBTC index 1 -> USDC index 0
  const dy = (await pc.readContract({ address: CURVE, abi: curve, functionName: "get_dy", args: [1n, 0n, amt] }).catch(() => 0n)) as bigint;
  console.log(`curve quote ${Number(amt) / 1e8} WBTC -> ${Number(dy) / 1e6} USDC`);

  // quote balancer via eth_call (querySwap reverts when called directly is expected; simulate)
  let balOut = 0n;
  try {
    const res = await pc.call({
      to: QUERIES,
      data: encodeFunctionData({ abi: balQ, functionName: "querySwap", args: [{ poolId: WBTC_POOL_ID, kind: 0, assetIn: WBTC, assetOut: USDC, amount: amt, userData: "0x" }, { sender: account.address, fromInternalBalance: false, recipient: account.address, toInternalBalance: false }] }) as any,
    });
    if (res.data && res.data !== "0x") balOut = BigInt(res.data);
  } catch { /* query failed */ }
  console.log(`balancer quote ${Number(amt) / 1e8} WBTC -> ${Number(balOut) / 1e6} USDC`);

  const useCurve = dy >= balOut;
  const quote = useCurve ? dy : balOut;
  if (quote === 0n) { console.log("no quote — abort chunk"); continue; }
  const minOut = (quote * 9700n) / 10000n; // 3% slippage floor

  const spender = useCurve ? CURVE : VAULT;
  const ahash = await wc.writeContract({ address: WBTC, abi: erc20, functionName: "approve", args: [spender, amt], maxFeePerGas: 5_000_000_000n, maxPriorityFeePerGas: 5_000_000_000n });
  await pc.waitForTransactionReceipt({ hash: ahash });

  const gasFields = { maxFeePerGas: 5_000_000_000n, maxPriorityFeePerGas: 5_000_000_000n };
  const deadline = (await pc.getBlock()).timestamp + 120n;
  const hash = useCurve
    ? await wc.writeContract({ address: CURVE, abi: curve, functionName: "exchange", args: [1n, 0n, amt, minOut], ...gasFields })
    : await wc.writeContract({ address: VAULT, abi: balSwap, functionName: "swap", args: [{ poolId: WBTC_POOL_ID, kind: 0, assetIn: WBTC, assetOut: USDC, amount: amt, userData: "0x" }, { sender: account.address, fromInternalBalance: false, recipient: account.address, toInternalBalance: false }, minOut, deadline], ...gasFields });
  const rcpt = await pc.waitForTransactionReceipt({ hash });
  console.log("sell tx", hash, rcpt.status);
}
const usdcBal = (await pc.readContract({ address: USDC, abi: erc20, functionName: "balanceOf", args: [account.address] })) as bigint;
const wbtcAfter = (await pc.readContract({ address: WBTC, abi: erc20, functionName: "balanceOf", args: [account.address] })) as bigint;
console.log(`final: USDC ${Number(usdcBal) / 1e6}  WBTC ${Number(wbtcAfter) / 1e8}`);

}
main().catch(e=>{console.error(e);process.exit(1)})
