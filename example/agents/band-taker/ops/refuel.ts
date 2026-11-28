// Refuel the agent EOA's native ETH at zero gas cost — the committed copy of
// the ops-box watchdog's refuel.mts so the recovery path survives the box
// losing state. Every send signs maxFeePerGas=maxPriorityFeePerGas=0: valid
// and free on the baseFee=0 devnet (and simply unmineable if baseFee ever
// turns on, so it can never burn inventory as fees).
//
// Source chain, cheapest first, stopping as soon as ETH >= REFUEL_TARGET_WEI:
//   1. WETH.withdraw(min(balance, deficit))       — no allowance, no counterparty
//   2. redemptionHelper.redeem(eusdIn)            — pays NATIVE ETH, needs an
//      eUSD grant; fee bound from stable-math redeemMaxFeeWad
//   3. USDC -> WETH (uni-v3) -> withdraw          — needs a USDC grant on the
//      router (the EOA holds none by default — see topup-eth.ts)
//   4. LST -> WETH (lstPool.exchange) -> withdraw — the vault's own withdraw
//      path is QUEUED (withdrawalDelayBlocks), so the pool is the only
//      instant LST exit; slippage is fine — this is a rescue, not a trade
//   5. WBTC -> USDC (curve twocrypto) -> WETH     — no WBTC/WETH pool exists
//      on this segment (verified live: the uni quoter reverts), so WBTC
//      detours through USDC and reuses step 3's hop
//
// Addresses are segment-specific — refresh after rotation (same convention as
// topup-eth.ts). Env: AGENT_PRIVATE_KEY, CF_ACCESS_*, ERIS_RPC_HEADERS,
// REFUEL_TARGET_WEI (default 0.02 ETH = the runner's MIN_ETH_REFUEL_TARGET_WEI
// default), DRY_RUN=1 to plan without sending.
// Run from the repo root: node --import tsx example/agents/band-taker/ops/refuel.ts
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
} from "viem";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  redeemEthWei,
  redeemFeeWad,
  redeemMaxFeeWad,
  WAD,
} from "../stable-math.js";
import { sharedNonceAllocator } from "../nonce-alloc.js";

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
const sharedNonce = sharedNonceAllocator();

const DRY_RUN = process.env.DRY_RUN === "1";
// Dry-run accounting: planned ETH gains accumulate here so the final verdict
// reflects what the run WOULD reach, not the untouched chain balance.
let dryGain = 0n;
// Dry-run credit on USDC: the WBTC step's curve exchange mints USDC in the
// plan but can't touch the real balance read in `usdcToEth`. Only written
// under DRY_RUN, so real runs see a plain zero.
let dryUsdc = 0n;
const target = BigInt(process.env.REFUEL_TARGET_WEI ?? "20000000000000000");

const USDC = "0x04370d7F67549867eB93427B453FF5F6ceb0A27A" as Address;
const WETH = "0x4806ddDB48da9285EED230C907075861a50A75f4" as Address;
const WBTC = "0x1645E05b9061D79D47f208D1f3A6E8DA20800e07" as Address;
const ROUTER = "0x0f958dC97eabC0774006E45781dCbCEaCBCBdF2f" as Address;
const QUOTER = "0x9B7e0263A354329AA97eAc09A6843EC3191d93E8" as Address;
// Rotated 2026-10-08 (segment-env.md): the constants below match the live
// manifest — the previous set (eUSD pointed at the Liquity defaultPool,
// PRICE_FEED at collSurplusPool, pre-reset feeds/pools) is dead code or
// role-replaced and reverts on touch.
const EUSD = "0x1473b34f6feDBe32818Af2b61736F4dc347465e5" as Address;
const TROVE_MANAGER = "0x580a815b04ebfb9CC2d5840046d0b31f3BEc469d" as Address;
const PRICE_FEED = "0x1ea9Fa5faf998C144d86bd1436E433E5ebe3c348" as Address;
const REDEMPTION_HELPER =
  "0xd34B0AaE77a55F6F58AD76292Ff7B1Dd0C0226C8" as Address;
const LST_VAULT = "0x1917f4727A7Cc440B0AB2ac55A87c0Bd4A0C265c" as Address;
const LST_POOL = "0x31125021cdB3978C3d60e546Ad4C36c7BCDDA3E3" as Address;
// Fair-feed adapters (ops/contracts/FairFeedAdapter.sol): the segment's
// unified PriceFeed has no latestAnswer/latestRoundData, so these proxy
// deployments re-expose the AggregatorV3 surface per base.
const WETH_FEED = "0xac9839ca382fda9a7d0aa84f1a97e98345def33c" as Address;
const WBTC_FEED = "0x4abd96f80ebba1d633b91ad8f679f715439ca7e2" as Address;
const CURVE_WBTC_POOL =
  "0x9515781BA89F19875BC514838684ff48A0d8C872" as Address; // coins=[USDC,WBTC]
const REDEEM_MAX_ITER = 30n;
const FEE_TIER = 3000;

// Explicit gas limits on every send: bounds a revert without an estimateGas
// call, and the 0-gwei fee means even a burned limit costs nothing.
const GAS = {
  approve: 60_000n,
  withdraw: 45_000n,
  swap: 300_000n,
  redeem: 800_000n, // slow leg measured ~311k incl. the trove walk
  exchange: 400_000n, // stableswap-ng / twocrypto-ng exchange
} as const;
const ZERO_FEE = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n } as const;

const erc20 = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
]);
const erc20totalSupply = parseAbi([
  "function totalSupply() view returns (uint256)",
]);
const wethAbi = parseAbi(["function withdraw(uint256 amount)"]);
const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut)",
]);
const routerAbi = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256)",
]);
// stableswap-ng int128 indices (LST pool: WETH 0 / LST 1); the uint256
// selector reverts on these pools (verified on-chain).
const lstPoolAbi = parseAbi([
  "function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)",
  "function exchange(int128 i, int128 j, uint256 dx, uint256 min_dy)",
]);
// twocrypto-ng takes uint256 indices (curve-wbtc: USDC 0 / WBTC 1).
const curveTwocryptoAbi = parseAbi([
  "function get_dy(uint256 i, uint256 j, uint256 dx) view returns (uint256)",
  "function exchange(uint256 i, uint256 j, uint256 dx, uint256 min_dy)",
]);
const helperAbi = parseAbi([
  "function redeem(uint256 amount, uint256 maxFeePercentage, uint256 maxIterations) returns (uint256 redeemed, uint256 ethOut)",
  "function hintHelpers() view returns (address)",
]);
// The helper's own truncation oracle: the sorted list may absorb less than
// `amount` (a Trove left under MIN_NET_DEBT is skipped and the eUSD remainder
// is refunded). A view call, so the dry run can bound the leg's ETH gain on
// exactly what would redeem.
const hintHelpersAbi = parseAbi([
  "function getRedemptionHints(uint256 amount, uint256 price, uint256 maxIterations) view returns (address firstRedemptionHint, uint256 partialRedemptionHintNICR, uint256 truncatedAmount)",
]);
const troveManagerAbi = parseAbi([
  "function getRedemptionRateWithDecay() view returns (uint256)",
]);
// fetchPrice is nonpayable (writes lastGoodPrice) but returns the current
// USD-per-ETH 18dp price read-only via eth_call.
const priceFeedAbi = parseAbi(["function fetchPrice() returns (uint256)"]);
const feedAbi = parseAbi([
  "function latestAnswer() view returns (int256)",
]);
const lstVaultAbi = parseAbi([
  "function convertToAssets(uint256 shares) view returns (uint256)",
]);

async function send(opts: {
  address: Address;
  abi: readonly unknown[];
  functionName: string;
  args: readonly unknown[];
  gas: bigint;
}): Promise<Hex> {
  if (DRY_RUN) {
    console.log(
      "dry-run:",
      opts.functionName,
      JSON.stringify(opts.args, (_, v) =>
        typeof v === "bigint" ? v.toString() : v,
      ),
    );
    if (opts.functionName === "withdraw") {
      dryGain += opts.args[0] as bigint;
    }
    return "0x" as Hex;
  }
  let nonce: number | undefined;
  if (sharedNonce) {
    nonce = await sharedNonce.alloc(account.address, () =>
      pc.getTransactionCount({ address: account.address, blockTag: "pending" }),
    );
  }
  let hash: Hex;
  try {
    hash = await wc.writeContract({
      address: opts.address,
      abi: opts.abi as never,
      functionName: opts.functionName,
      args: opts.args as never,
      gas: opts.gas,
      ...(nonce !== undefined ? { nonce } : {}),
      ...ZERO_FEE,
    });
  } catch (err) {
    if (sharedNonce && nonce !== undefined) {
      try {
        await sharedNonce.release(account.address, nonce);
      } catch {}
    }
    throw err;
  }
  const rc = await pc.waitForTransactionReceipt({ hash });
  console.log(opts.functionName, hash, rc.status);
  if (rc.status !== "success") throw new Error(`${opts.functionName} reverted`);
  return hash;
}

const eth = async () =>
  (await pc.getBalance({ address: account.address })) + dryGain;
const balanceOf = (token: Address) =>
  pc.readContract({
    address: token,
    abi: erc20,
    functionName: "balanceOf",
    args: [account.address],
  });

// Approve `amount` only when the existing grant does not cover it — the
// slow-leg grants may already cover the helper/pool spenders.
async function ensureAllowance(
  token: Address,
  spender: Address,
  amount: bigint,
) {
  const allowance = await pc.readContract({
    address: token,
    abi: erc20,
    functionName: "allowance",
    args: [account.address, spender],
  });
  if (allowance >= amount) return;
  await send({
    address: token,
    abi: erc20,
    functionName: "approve",
    args: [spender, amount],
    gas: GAS.approve,
  });
}

async function unwrapWeth(amount: bigint) {
  if (amount <= 0n) return;
  await send({
    address: WETH,
    abi: wethAbi,
    functionName: "withdraw",
    args: [amount],
    gas: GAS.withdraw,
  });
}

// Swap `amountIn` of `tokenIn` to WETH on uni-v3 and unwrap it all.
async function swapToEth(tokenIn: Address, amountIn: bigint, minOut: bigint) {
  await ensureAllowance(tokenIn, ROUTER, amountIn);
  const deadline = (await pc.getBlock()).timestamp + 120n;
  await send({
    address: ROUTER,
    abi: routerAbi,
    functionName: "exactInputSingle",
    args: [
      {
        tokenIn,
        tokenOut: WETH,
        fee: FEE_TIER,
        recipient: account.address,
        deadline,
        amountIn,
        amountOutMinimum: minOut,
        sqrtPriceLimitX96: 0n,
      },
    ],
    gas: GAS.swap,
  });
  // Real runs unwrap the whole post-swap balance (dust included); dry-runs
  // credit the conservative min_out so the plan can't overstate the rescue.
  await unwrapWeth(DRY_RUN ? minOut : await balanceOf(WETH));
}

// Sell enough USDC to cover `deficitWei` of ETH (+5%), capped at balance.
// Extracted so the WBTC step can reuse it after converting to USDC.
async function usdcToEth(deficitWei: bigint) {
  const usdcBal = (await balanceOf(USDC)) + dryUsdc;
  if (usdcBal <= 0n) return;
  const priceWad = await pc.readContract({
    address: PRICE_FEED,
    abi: priceFeedAbi,
    functionName: "fetchPrice",
  });
  // USDC (6dp) for `d` wei of ETH: d * usdPerEth / 1e18 / 1e12, +5%.
  const needed = (deficitWei * priceWad * 105n) / (WAD * 1_000_000_000_000n * 100n);
  const usdcIn = usdcBal < needed ? usdcBal : needed;
  if (usdcIn <= 0n) return;
  const quoted = await pc.readContract({
    address: QUOTER,
    abi: quoterAbi,
    functionName: "quoteExactInputSingle",
    args: [
      {
        tokenIn: USDC,
        tokenOut: WETH,
        amountIn: usdcIn,
        fee: FEE_TIER,
        sqrtPriceLimitX96: 0n,
      },
    ],
  });
  console.log(
    "usdc->weth: balance",
    Number(usdcBal) / 1e6,
    "in",
    Number(usdcIn) / 1e6,
    "quoted WETH",
    Number(quoted) / 1e18,
  );
  await swapToEth(USDC, usdcIn, (quoted * 97n) / 100n);
}

// Each step is optional and fails soft: log and fall through to the next
// source rather than dying on the first broken leg.
async function step(name: string, fn: () => Promise<void>) {
  try {
    await fn();
  } catch (err) {
    console.log(`${name} failed:`, String(err).slice(0, 300));
  }
}

async function main() {
  const deficit = async () => {
    const d = target - (await eth());
    return d > 0n ? d : 0n;
  };
  console.log(
    "ETH:",
    Number(await eth()) / 1e18,
    "target:",
    Number(target) / 1e18,
  );

  // 1. WETH unwrap — the incident-proven path.
  await step("weth-withdraw", async () => {
    const d = await deficit();
    if (d <= 0n) return;
    const wethBal = await balanceOf(WETH);
    const amt = wethBal < d ? wethBal : d;
    console.log("step weth: balance", Number(wethBal) / 1e18, "unwrap", Number(amt) / 1e18);
    await unwrapWeth(amt);
  });

  // 2. eUSD redeem — pays native ETH directly, no second hop.
  await step("eusd-redeem", async () => {
    const d = await deficit();
    if (d <= 0n) return;
    const eusdBal = await balanceOf(EUSD);
    if (eusdBal <= 0n) return;
    const [rateWad, supply, priceWad] = await Promise.all([
      pc.readContract({
        address: TROVE_MANAGER,
        abi: troveManagerAbi,
        functionName: "getRedemptionRateWithDecay",
      }),
      pc.readContract({
        address: EUSD,
        abi: erc20totalSupply,
        functionName: "totalSupply",
      }),
      pc.readContract({
        address: PRICE_FEED,
        abi: priceFeedAbi,
        functionName: "fetchPrice",
      }),
    ]);
    // eUSD in for `d` ETH out: invert redeemEthWei, +5% for fee drift. A
    // saturated fee bound (100%) means redemption pays nothing — skip.
    const feeWad = redeemMaxFeeWad(rateWad, eusdBal, supply);
    if (feeWad >= WAD) return;
    const needed = (d * priceWad * 105n) / ((WAD - feeWad) * 100n);
    const eusdIn = eusdBal < needed ? eusdBal : needed;
    const maxFeeWad = redeemMaxFeeWad(rateWad, eusdIn, supply);
    // Truncation bound: the list may absorb less than `eusdIn`, refunding the
    // rest — ask the same hint the helper's _plan consults. `null` means the
    // read failed; then let the contract decide on-chain rather than guess.
    let truncated: bigint | null = null;
    try {
      const hintHelpers = await pc.readContract({
        address: REDEMPTION_HELPER,
        abi: helperAbi,
        functionName: "hintHelpers",
      });
      const [, , t] = await pc.readContract({
        address: hintHelpers,
        abi: hintHelpersAbi,
        functionName: "getRedemptionHints",
        args: [eusdIn, priceWad, REDEEM_MAX_ITER],
      });
      truncated = t;
    } catch {
      truncated = null;
    }
    if (truncated === 0n) {
      console.log("step eusd: nothing redeemable (truncated=0) — skipping");
      return;
    }
    console.log(
      "step eusd: balance",
      Number(eusdBal) / 1e18,
      "redeem",
      Number(eusdIn) / 1e18,
      "maxFeeWad",
      maxFeeWad.toString(),
      "truncated",
      truncated === null ? "unknown" : (Number(truncated) / 1e18).toString(),
    );
    await ensureAllowance(EUSD, REDEMPTION_HELPER, eusdIn);
    await send({
      address: REDEMPTION_HELPER,
      abi: helperAbi,
      functionName: "redeem",
      args: [eusdIn, maxFeeWad, REDEEM_MAX_ITER],
      gas: GAS.redeem,
    });
    if (DRY_RUN) {
      // Credit only what would actually redeem (the helper refunds the
      // unabsorbed rest, it doesn't spend it). Hint unreadable → fall back
      // to the requested amount as before.
      const redeemed =
        truncated === null || eusdIn < truncated ? eusdIn : truncated;
      dryGain += redeemEthWei(redeemed, redeemFeeWad(rateWad, redeemed, supply), priceWad);
    }
  });

  // 3. USDC -> WETH -> unwrap.
  await step("usdc-swap", async () => {
    const d = await deficit();
    if (d <= 0n) return;
    await usdcToEth(d);
  });

  // 4. LST -> WETH via the pool (vault withdraw is queued, not instant).
  await step("lst-exchange", async () => {
    const d = await deficit();
    if (d <= 0n) return;
    const lstBal = await balanceOf(LST_VAULT);
    if (lstBal <= 0n) return;
    // WETH per whole LST at the vault rate -> LST in for `d` ETH, +5%.
    const rateWad = await pc.readContract({
      address: LST_VAULT,
      abi: lstVaultAbi,
      functionName: "convertToAssets",
      args: [WAD],
    });
    if (rateWad <= 0n) return;
    const needed = (d * WAD * 105n) / (rateWad * 100n);
    const lstIn = lstBal < needed ? lstBal : needed;
    const dy = await pc.readContract({
      address: LST_POOL,
      abi: lstPoolAbi,
      functionName: "get_dy",
      args: [1n, 0n, lstIn],
    });
    console.log(
      "step lst: balance",
      Number(lstBal) / 1e18,
      "in",
      Number(lstIn) / 1e18,
      "dy WETH",
      Number(dy) / 1e18,
    );
    await ensureAllowance(LST_VAULT, LST_POOL, lstIn);
    await send({
      address: LST_POOL,
      abi: lstPoolAbi,
      functionName: "exchange",
      args: [1n, 0n, lstIn, (dy * 97n) / 100n],
      gas: GAS.exchange,
    });
    await unwrapWeth(DRY_RUN ? (dy * 97n) / 100n : await balanceOf(WETH));
  });

  // 5. WBTC -> USDC (curve twocrypto) -> WETH -> unwrap. No WBTC/WETH pool
  // exists on this segment (the uni quoter reverts), so WBTC converts to
  // USDC first and then runs the same uni hop.
  await step("wbtc-swap", async () => {
    const d = await deficit();
    if (d <= 0n) return;
    const wbtcBal = await balanceOf(WBTC);
    if (wbtcBal <= 0n) return;
    const [ethUsd8, wbtcUsd8] = await Promise.all([
      pc.readContract({
        address: WETH_FEED,
        abi: feedAbi,
        functionName: "latestAnswer",
      }),
      pc.readContract({
        address: WBTC_FEED,
        abi: feedAbi,
        functionName: "latestAnswer",
      }),
    ]);
    if (ethUsd8 <= 0n || wbtcUsd8 <= 0n) return;
    // WBTC (8dp) for `d` wei of ETH at fair prices, +5%: d * eUsd8 / bUsd8 / 1e10.
    const needed =
      (d * ethUsd8 * 105n) / (wbtcUsd8 * 10n ** 10n * 100n);
    const wbtcIn = wbtcBal < needed ? wbtcBal : needed;
    if (wbtcIn <= 0n) return;
    const dy = await pc.readContract({
      address: CURVE_WBTC_POOL,
      abi: curveTwocryptoAbi,
      functionName: "get_dy",
      args: [1n, 0n, wbtcIn],
    });
    console.log(
      "step wbtc: balance",
      Number(wbtcBal) / 1e8,
      "in",
      Number(wbtcIn) / 1e8,
      "dy USDC",
      Number(dy) / 1e6,
    );
    await ensureAllowance(WBTC, CURVE_WBTC_POOL, wbtcIn);
    await send({
      address: CURVE_WBTC_POOL,
      abi: curveTwocryptoAbi,
      functionName: "exchange",
      args: [1n, 0n, wbtcIn, (dy * 97n) / 100n],
      gas: GAS.exchange,
    });
    // The sale mints USDC the second hop will spend; the dry run can't see it
    // in the real balance, so credit the conservative min_dy it guaranteed.
    if (DRY_RUN) dryUsdc += (dy * 97n) / 100n;
    const d2 = await deficit();
    if (d2 > 0n) await usdcToEth(d2);
  });

  const finalEth = await eth();
  console.log(
    DRY_RUN ? "ETH planned:" : "ETH final:",
    Number(finalEth) / 1e18,
  );
  if (finalEth < target) {
    console.error(
      `${DRY_RUN ? "plan falls short of" : "still below"} target after all sources (${finalEth} < ${target} wei)`,
    );
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
