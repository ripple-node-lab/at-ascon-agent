// executor-runner.ts — atomic cross-venue arbitrage runner for contracts/ArbExecutor.sol.
//
// Model (mirrors the tokui-arb mechanism): per block, quote USDC -> base on venue A and
// base -> USDC on venue B at real size for every ordered venue pair; if the best pair
// nets >= BAND_MIN_PROFIT_USD, build [approve, swap, approve, swap] calls and submit ONE
// ArbExecutor.execute tx. The executor pulls principal from the owner EOA, runs the calls,
// asserts after - before >= minProfit, and sweeps every touched token back to the EOA —
// a losing fill reverts atomically and costs only gas.
//
//   npx tsx example/agents/band-taker/executor-runner.ts [--deploy] [--dry-run] [--once]
//
// Env:
//   AGENT_PRIVATE_KEY      required. EOA that owns the executor and supplies USDC.
//   RPC_URL                default https://ascon-rpc.nyx.foundation/
//   ERIS_RPC_HEADERS       JSON object merged into RPC headers (same as sdk/src/chain.ts;
//                          carries e.g. {"X-ASCON-Key": "..."} for the gateway).
//   CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET — Cloudflare Access service token,
//                          same convention as sdk/src/chain.ts.
//   ARB_EXECUTOR_ADDRESS   deployed ArbExecutor (not needed with --deploy, which prints it).
//   ARB_VENUES             JSON override of the whole segment config below (venues rotate
//                          between segments — the operator redeploys contracts).
//   BAND_MAX_USDC          principal per round trip, default 10000. The effective
//                          principal is min(this, the owner's USDC balance) per block.
//   BAND_MIN_PROFIT_USD    net-of-gas profit floor in USDC, default 10.
//   ARB_ETH_USD            integer USD price used to cost gas against profit, default 3000.
//   ARB_APPROVAL_ROUNDS    USDC allowance granted to the executor = BAND_MAX_USDC times
//                          this, default 10 — bounded instead of maxUint256 so a leaked
//                          owner key can only pull the trading budget, not the wallet.
//   ARB_SLIPPAGE_BPS       discount applied to the buy leg's minOut, default 300.
//   ARB_TOP_K              contenders net-ranked by (quote - gas) per block, default 3.
//   ARB_FEE_CAP_WEI        participant fee cap, default 5000000000 (5 gwei).
//   ARB_PRIORITY_BID_WEI   priority bid, default 5000000000 (the cap — land first).
//   ARB_POLL_MS            block poll interval, default 500.
//   ARB_DEADLINE_SECS      swap deadline offset, default 60.
//   ARB_LOG_PATH           JSONL decision log, default executor-runner.jsonl.
//
// Sign convention (sdk/src/feeRule.ts): maxFeePerGas = maxPriorityFeePerGas =
// min(cap, baseFee + bid). On this devnet baseFee = 0, so both fields = 5 gwei.
//
// Known caveat: if this runner shares the key with the live band-taker bot, the two
// senders race on the nonce (see runtime/send.ts). Run on a separate funded key or
// while the other bot is stopped.
//
// Verified on the live devnet (read-only eth_call, block 139551):
//   uniswap = real v3 swapRouter/quoterV2 (exactInputSingle, quoteExactInputSingle)
//   curve   = twocrypto-ng pools, exchange/get_dy take uint256 indices, coins=[USDC,base]
//   balancer= real v2 Vault.swap + Queries.querySwap, GIVEN_IN

import {
  createPublicClient,
  createWalletClient,
  decodeFunctionResult,
  encodeFunctionData,
  http,
  parseAbi,
  parseUnits,
  zeroAddress,
} from "viem";
import type { Address, Hex, PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { appendFileSync, readFileSync } from "node:fs";

const executorAbi = parseAbi([
  "function execute((address target, bytes data)[] calls, address pullToken, uint256 pullAmount, address profitToken, uint256 minProfit, address[] sweepTokens)",
]);
const erc20Abi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
]);
const quoterV2Abi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);
const swapRouterAbi = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
]);
// twocrypto-ng: indices are uint256 (not the int128 of stableswap-ng).
const curveTwocryptoAbi = parseAbi([
  "function get_dy(uint256 i, uint256 j, uint256 dx) view returns (uint256)",
  "function exchange(uint256 i, uint256 j, uint256 dx, uint256 min_dy)",
]);
const balancerVaultAbi = parseAbi([
  "function swap((bytes32 poolId, uint8 kind, address assetIn, address assetOut, uint256 amount, bytes userData) singleSwap, (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds, uint256 limit, uint256 deadline) payable returns (uint256 amountCalculated)",
]);
const balancerQueriesAbi = parseAbi([
  "function querySwap((bytes32 poolId, uint8 kind, address assetIn, address assetOut, uint256 amount, bytes userData) singleSwap, (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds) returns (uint256)",
]);

interface Call {
  target: Address;
  data: Hex;
}

type Venue =
  | {
      id: string;
      kind: "uniswapV3";
      router: Address;
      quoter: Address;
      fee: number;
    }
  | {
      id: string;
      kind: "curveTwocrypto";
      pool: Address;
      usdcIndex: number;
      baseIndex: number;
    }
  | {
      id: string;
      kind: "balancerV2";
      vault: Address;
      queries: Address;
      poolId: Hex;
    };

interface ArbMarket {
  base: string;
  baseToken: Address;
  venues: Venue[];
}

interface SegmentConfig {
  usdc: Address;
  markets: ArbMarket[];
}

// Current devnet segment. All venues verified read-only on-chain; curve index order
// from coins() ([USDC, base] on both pools).
const DEFAULT_SEGMENT: SegmentConfig = {
  usdc: "0x04370d7F67549867eB93427B453FF5F6ceb0A27A",
  markets: [
    {
      base: "WETH",
      baseToken: "0x4806ddDB48da9285EED230C907075861a50A75f4",
      venues: [
        {
          id: "uniswap-weth",
          kind: "uniswapV3",
          router: "0x0f958dC97eabC0774006E45781dCbCEaCBCBdF2f",
          quoter: "0x9B7e0263A354329AA97eAc09A6843EC3191d93E8",
          fee: 3000,
        },
        {
          id: "curve-weth",
          kind: "curveTwocrypto",
          pool: "0x6339E9CeFeE6fFeef31A385d9f21E943C2BE5dAA",
          usdcIndex: 0,
          baseIndex: 1,
        },
        {
          id: "balancer-weth",
          kind: "balancerV2",
          vault: "0x648Bff5787113E9930b9d033A65F0522b52486Bd",
          queries: "0x16fBf19Bb2429D2D93CB22646A7401E0D67b15eE",
          poolId:
            "0x238a6a17807cfd8a5ccb231e43f8cc446ecb679d000200000000000000000000",
        },
      ],
    },
    {
      base: "WBTC",
      baseToken: "0x1645E05b9061D79D47f208D1f3A6E8DA20800e07",
      venues: [
        {
          id: "uniswap-wbtc",
          kind: "uniswapV3",
          router: "0x0f958dC97eabC0774006E45781dCbCEaCBCBdF2f",
          quoter: "0x9B7e0263A354329AA97eAc09A6843EC3191d93E8",
          fee: 3000,
        },
        {
          id: "curve-wbtc",
          kind: "curveTwocrypto",
          pool: "0x4C82Ef3334b24Fe9a3e94fa957fC9281780eD7A5",
          usdcIndex: 0,
          baseIndex: 1,
        },
        {
          id: "balancer-wbtc",
          kind: "balancerV2",
          vault: "0x648Bff5787113E9930b9d033A65F0522b52486Bd",
          queries: "0x16fBf19Bb2429D2D93CB22646A7401E0D67b15eE",
          poolId:
            "0xba3a907b7b11b7758c70f742ef3a175afe69bcda000200000000000000000001",
        },
      ],
    },
  ],
};

const BPS = 10_000n;

function envStr(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== "") return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`missing env ${name}`);
}

function applySlippage(amount: bigint, bps: bigint): bigint {
  return (amount * (BPS - bps)) / BPS;
}

// ---- venue adapters -------------------------------------------------------

async function quote(
  pc: PublicClient,
  venue: Venue,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): Promise<bigint> {
  if (venue.kind === "uniswapV3") {
    const data = encodeFunctionData({
      abi: quoterV2Abi,
      functionName: "quoteExactInputSingle",
      args: [
        {
          tokenIn,
          tokenOut,
          amountIn,
          fee: venue.fee,
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
    const result = await pc.call({ to: venue.quoter, data });
    const [amountOut] = decodeFunctionResult({
      abi: quoterV2Abi,
      functionName: "quoteExactInputSingle",
      data: result.data ?? "0x",
    });
    return amountOut;
  }
  if (venue.kind === "curveTwocrypto") {
    const buying = tokenIn === segment.usdc;
    return pc.readContract({
      address: venue.pool,
      abi: curveTwocryptoAbi,
      functionName: "get_dy",
      args: [
        BigInt(buying ? venue.usdcIndex : venue.baseIndex),
        BigInt(buying ? venue.baseIndex : venue.usdcIndex),
        amountIn,
      ],
    });
  }
  const data = encodeFunctionData({
    abi: balancerQueriesAbi,
    functionName: "querySwap",
    args: [
      {
        poolId: venue.poolId,
        kind: 0, // GIVEN_IN
        assetIn: tokenIn,
        assetOut: tokenOut,
        amount: amountIn,
        userData: "0x",
      },
      {
        sender: zeroAddress,
        fromInternalBalance: false,
        recipient: zeroAddress,
        toInternalBalance: false,
      },
    ],
  });
  const result = await pc.call({ to: venue.queries, data });
  return decodeFunctionResult({
    abi: balancerQueriesAbi,
    functionName: "querySwap",
    data: result.data ?? "0x",
  });
}

// approve + swap pair for one leg. Approvals are exact-amount; any leftover
// allowance is harmless because the executor holds zero balance between txs.
function legCalls(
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
    const buying = tokenIn === segment.usdc;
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

function approveCall(token: Address, spender: Address, amount: bigint): Call {
  return {
    target: token,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [spender, amount],
    }),
  };
}

// ---- runner ---------------------------------------------------------------

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const ONCE = args.includes("--once");
const DEPLOY = args.includes("--deploy");

const rpcUrl = envStr("RPC_URL", "https://ascon-rpc.nyx.foundation/");
const segment: SegmentConfig = process.env.ARB_VENUES
  ? (JSON.parse(process.env.ARB_VENUES) as SegmentConfig)
  : DEFAULT_SEGMENT;
const usdcCap = parseUnits(envStr("BAND_MAX_USDC", "10000"), 6);
const minProfit = parseUnits(envStr("BAND_MIN_PROFIT_USD", "10"), 6);
const ethUsd = BigInt(envStr("ARB_ETH_USD", "3000"));
const approvalRounds = BigInt(envStr("ARB_APPROVAL_ROUNDS", "10"));
const topK = Number(envStr("ARB_TOP_K", "3"));
const slippageBps = BigInt(envStr("ARB_SLIPPAGE_BPS", "300"));
const feeCap = BigInt(envStr("ARB_FEE_CAP_WEI", "5000000000"));
const priorityBid = BigInt(envStr("ARB_PRIORITY_BID_WEI", "5000000000"));
const pollMs = Number(envStr("ARB_POLL_MS", "500"));
const deadlineSecs = BigInt(envStr("ARB_DEADLINE_SECS", "60"));
const logPath = envStr("ARB_LOG_PATH", "executor-runner.jsonl");

function logLine(record: Record<string, unknown>): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...record });
  appendFileSync(logPath, `${line}\n`);
  console.log(line);
}

function feeFields(baseFee: bigint | null): {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
} {
  const bid = (baseFee ?? 0n) + priorityBid;
  const fee = bid <= feeCap ? bid : feeCap;
  return { maxFeePerGas: fee, maxPriorityFeePerGas: fee };
}

async function main(): Promise<void> {
  const account = privateKeyToAccount(envStr("AGENT_PRIVATE_KEY") as Hex);
  const headers: Record<string, string> = {};
  const cfId = process.env.CF_ACCESS_CLIENT_ID;
  const cfSecret = process.env.CF_ACCESS_CLIENT_SECRET;
  if (cfId && cfSecret) {
    headers["CF-Access-Client-Id"] = cfId;
    headers["CF-Access-Client-Secret"] = cfSecret;
  }
  if (process.env.ERIS_RPC_HEADERS) {
    try {
      Object.assign(headers, JSON.parse(process.env.ERIS_RPC_HEADERS));
    } catch {
      // malformed ERIS_RPC_HEADERS is ignored, same as sdk/src/chain.ts
    }
  }
  const transport = http(rpcUrl, {
    timeout: 60_000,
    retryCount: 2,
    fetchOptions: Object.keys(headers).length ? { headers } : undefined,
  });
  const chain = {
    id: 31337,
    name: "ascon-devnet",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  } as const;
  const pc = createPublicClient({ chain, transport });
  const wc = createWalletClient({ chain, transport, account });

  if (DEPLOY) {
    const artifact = JSON.parse(
      readFileSync("out/ArbExecutor.sol/ArbExecutor.json", "utf8"),
    ) as { bytecode: { object: Hex } };
    const hash = await wc.deployContract({
      abi: executorAbi,
      bytecode: artifact.bytecode.object,
      ...feeFields((await pc.getBlock()).baseFeePerGas),
    });
    const receipt = await pc.waitForTransactionReceipt({ hash });
    console.log(`ARB_EXECUTOR_ADDRESS=${receipt.contractAddress}`);
    return;
  }

  const executor = envStr("ARB_EXECUTOR_ADDRESS") as Address;

  // One-time funding approval: the executor pulls principal via transferFrom.
  if (!DRY_RUN) {
    const allowance = await pc.readContract({
      address: segment.usdc,
      abi: erc20Abi,
      functionName: "allowance",
      args: [account.address, executor],
    });
    if (allowance < usdcCap * approvalRounds) {
      const hash = await wc.writeContract({
        address: segment.usdc,
        abi: erc20Abi,
        functionName: "approve",
        args: [executor, usdcCap * approvalRounds],
        ...feeFields((await pc.getBlock()).baseFeePerGas),
      });
      await pc.waitForTransactionReceipt({ hash });
      logLine({ event: "approve", executor, tx: hash });
    }
  }

  async function evaluate(blockNumber: bigint): Promise<void> {
    const block = await pc.getBlock({ blockNumber });
    const deadline = block.timestamp + deadlineSecs;
    // Trade the smaller of the configured cap and what the owner can actually pull.
    const ownerUsdc = await pc.readContract({
      address: segment.usdc,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [account.address],
    });
    const usdcIn = ownerUsdc < usdcCap ? ownerUsdc : usdcCap;
    if (usdcIn < minProfit) {
      logLine({
        event: "skip",
        block: blockNumber.toString(),
        reason: "owner-usdc-below-min-profit",
        ownerUsdc: ownerUsdc.toString(),
      });
      return;
    }
    interface Candidate {
      market: ArbMarket;
      buy: Venue;
      sell: Venue;
      baseOut: bigint;
      sellIn: bigint;
      usdcBack: bigint;
      profit: bigint;
    }
    const candidates: Candidate[] = [];
    for (const market of segment.markets) {
      for (const buy of market.venues) {
        for (const sell of market.venues) {
          if (buy === sell) continue;
          try {
            const baseOut = await quote(
              pc,
              buy,
              segment.usdc,
              market.baseToken,
              usdcIn,
            );
            // The sell leg executes at minBaseOut, not the raw quote — that amount
            // is guaranteed on hand even if the buy fills at its slippage floor.
            // Dust above it goes home via sweepTokens as base, not USDC.
            const sellIn = applySlippage(baseOut, slippageBps);
            const usdcBack = await quote(
              pc,
              sell,
              market.baseToken,
              segment.usdc,
              sellIn,
            );
            candidates.push({
              market,
              buy,
              sell,
              baseOut,
              sellIn,
              usdcBack,
              profit: usdcBack - usdcIn,
            });
          } catch (err) {
            logLine({
              event: "quote-error",
              block: blockNumber.toString(),
              base: market.base,
              buy: buy.id,
              sell: sell.id,
              error: String(err).slice(0, 300),
            });
          }
        }
      }
    }
    candidates.sort((a, b) => (a.profit > b.profit ? -1 : 1));
    for (const c of candidates.slice(0, 6)) {
      logLine({
        event: "quote",
        block: blockNumber.toString(),
        base: c.market.base,
        buy: c.buy.id,
        sell: c.sell.id,
        baseOut: c.baseOut.toString(),
        usdcBack: c.usdcBack.toString(),
        profitUnits: c.profit.toString(),
      });
    }

    // Rank contenders by NET profit, not gross: venue pairs cost different gas, and the
    // tx fee is paid in ETH which the contract's token-delta assert cannot see. Gas is
    // data-independent for this fixed call shape, so estimate once per contender on the
    // gross-floor build, then rebuild with the net-aware floor (minProfit + gasUsdc) and
    // simulate — a fill that cannot cover gas+floor then reverts atomically instead of
    // landing a net loss.
    const contenders = candidates
      .filter((c) => c.profit >= minProfit)
      .slice(0, topK);
    if (contenders.length === 0) {
      const best = candidates[0];
      logLine({
        event: "skip",
        block: blockNumber.toString(),
        best: best
          ? `${best.market.base} ${best.buy.id}->${best.sell.id} ${best.profit}`
          : "none",
      });
      return;
    }
    const { maxFeePerGas } = feeFields(block.baseFeePerGas);
    const buildPlan = (c: Candidate, floor: bigint) => {
      const calls: Call[] = [
        ...legCalls(
          c.buy,
          segment.usdc,
          c.market.baseToken,
          usdcIn,
          c.sellIn,
          executor,
          deadline,
        ),
        ...legCalls(
          c.sell,
          c.market.baseToken,
          segment.usdc,
          c.sellIn,
          usdcIn + floor, // sell leg itself must return principal + floor
          executor,
          deadline,
        ),
      ];
      return {
        executeArgs: [
          calls,
          segment.usdc,
          usdcIn,
          segment.usdc,
          floor,
          [c.market.baseToken],
        ] as const,
      };
    };
    const annotateFunding = async (
      event: string,
      c: Candidate,
      err: unknown,
    ): Promise<void> => {
      // On a fresh --dry-run the one-time funding approve has not happened, so the
      // pull reverts here; surface the would-be trade with the cause attached.
      const allowance = await pc.readContract({
        address: segment.usdc,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account.address, executor],
      });
      const pullWouldFail = allowance < usdcIn;
      logLine({
        event: DRY_RUN && pullWouldFail ? "dry-run" : event,
        block: blockNumber.toString(),
        base: c.market.base,
        buy: c.buy.id,
        sell: c.sell.id,
        profitUnits: c.profit.toString(),
        pullWouldFail: pullWouldFail || undefined,
        allowanceUnits: allowance.toString(),
        ownerUsdcUnits: ownerUsdc.toString(),
        hint: pullWouldFail
          ? "executor USDC allowance below principal — run once without --dry-run to approve"
          : undefined,
        error: String(err).slice(0, 300),
      });
    };
    interface Plan {
      c: Candidate;
      data: Hex;
      gas: bigint;
      net: bigint;
    }
    const plans: Plan[] = [];
    for (const c of contenders) {
      const probe = encodeFunctionData({
        abi: executorAbi,
        functionName: "execute",
        args: buildPlan(c, minProfit).executeArgs,
      });
      let gas: bigint;
      try {
        gas =
          ((await pc.estimateGas({
            account: account.address,
            to: executor,
            data: probe,
          })) *
            130n) /
          100n;
      } catch (err) {
        await annotateFunding("simulate-fail", c, err);
        continue;
      }
      // rules §2.6 per-transaction gas budget, same ceiling as runtime/send.ts.
      if (gas > 30_000_000n) {
        logLine({
          event: "gas-over-budget",
          block: blockNumber.toString(),
          base: c.market.base,
          gas: gas.toString(),
        });
        continue;
      }
      // fee * gas * $/ETH -> USDC units
      const gasUsdc = (gas * maxFeePerGas * ethUsd * 1_000_000n) / 10n ** 18n;
      const net = c.profit - gasUsdc;
      if (net < minProfit) {
        logLine({
          event: "skip-net",
          block: blockNumber.toString(),
          base: c.market.base,
          buy: c.buy.id,
          sell: c.sell.id,
          grossUnits: c.profit.toString(),
          gasUsdc: gasUsdc.toString(),
          netUnits: net.toString(),
        });
        continue;
      }
      const plan = buildPlan(c, minProfit + gasUsdc);
      const data = encodeFunctionData({
        abi: executorAbi,
        functionName: "execute",
        args: plan.executeArgs,
      });
      try {
        await pc.simulateContract({
          account,
          address: executor,
          abi: executorAbi,
          functionName: "execute",
          args: plan.executeArgs,
        });
      } catch (err) {
        await annotateFunding("simulate-fail", c, err);
        continue;
      }
      plans.push({ c, data, gas, net });
    }
    plans.sort((a, b) => (a.net > b.net ? -1 : 1));
    const best = plans[0];
    if (!best) {
      logLine({
        event: "skip",
        block: blockNumber.toString(),
        reason: "no-net-positive-plan",
      });
      return;
    }
    if (DRY_RUN) {
      logLine({
        event: "dry-run",
        block: blockNumber.toString(),
        base: best.c.market.base,
        buy: best.c.buy.id,
        sell: best.c.sell.id,
        profitUnits: best.c.profit.toString(),
        gasUsdc: (best.c.profit - best.net).toString(),
        netUnits: best.net.toString(),
      });
      return;
    }

    const hash = await wc.sendTransaction({
      to: executor,
      data: best.data,
      gas: best.gas,
      ...feeFields(block.baseFeePerGas),
    });
    logLine({
      event: "sent",
      block: blockNumber.toString(),
      base: best.c.market.base,
      buy: best.c.buy.id,
      sell: best.c.sell.id,
      profitUnits: best.c.profit.toString(),
      netUnits: best.net.toString(),
      tx: hash,
    });
    const receipt = await pc.waitForTransactionReceipt({ hash });
    logLine({
      event: receipt.status === "success" ? "landed" : "reverted",
      tx: hash,
      gasUsed: receipt.gasUsed.toString(),
    });
  }

  if (ONCE) {
    await evaluate(await pc.getBlockNumber());
    return;
  }

  let last = 0n;
  for (;;) {
    try {
      const n = await pc.getBlockNumber();
      if (n > last) {
        last = n;
        await evaluate(n);
      } else {
        await new Promise((r) => setTimeout(r, pollMs));
      }
    } catch (err) {
      logLine({ event: "loop-error", error: String(err).slice(0, 300) });
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
