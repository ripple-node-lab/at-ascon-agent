// executor-runner.ts — atomic cross-venue arbitrage runner for contracts/ArbExecutor.sol.
//
// Model (mirrors the tokui-arb mechanism): per block, quote USDC -> base on venue A and
// base -> USDC on venue B at real size for every ordered venue pair; if the best pair
// nets >= BAND_MIN_PROFIT_USD, build [approve, swap, approve, swap] calls and submit ONE
// ArbExecutor.execute tx. The executor pulls principal from the owner EOA, runs the calls,
// asserts after - before >= minProfit, and sweeps every touched token back to the EOA —
// a losing fill reverts atomically and costs only gas.
//
// A second strategy runs alongside the pair scan (EDGE_ENABLED != 0): the operator's
// AggregatorV3 fair feeds report the exact price the scorer marks each base at, so buying
// base below fair (or selling held base back at above fair) books instant mark-to-fair
// alpha with no exit leg — the alpha cross-venue pairs cannot see, since every venue can
// sit below fair at once. Per market per block it quotes one EDGE_LEG_USDC leg in both
// directions on every venue, floors the fill at principal+floor valued at fair (the
// contract's own minProfit assert makes a worse fill revert), and competes with the pair
// plans on net-of-gas — at most one tx per block.
//
// Pull allowances are bounded (pull cap * ARB_APPROVAL_ROUNDS) and spent per trade, so
// they eventually run out. When a block has no executable trade but a leg was blocked
// purely by allowance, the runner spends that block's single tx on a same-sized approve
// ("top-up") instead — the bounded grant is renewed and trades resume next block, rather
// than idling until a restart re-approves. A landed trade always wins the slot over a
// top-up.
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
//   ARB_APPROVAL_ROUNDS    pull allowance granted to the executor = pull cap times
//                          this, default 10 — bounded instead of maxUint256 so a leaked
//                          owner key can only pull the trading budget, not the wallet.
//                          Topped up at runtime when an allowance-blocked block would
//                          otherwise send nothing.
//   ARB_SLIPPAGE_BPS       discount applied to the buy leg's minOut, default 300.
//   ARB_FEE_CAP_WEI        participant fee cap, default 5000000000 (5 gwei).
//   ARB_PRIORITY_BID_WEI   priority bid, default 5000000000 (the cap — land first).
//   ARB_POLL_MS            block poll interval, default 500.
//   ARB_DEADLINE_SECS      swap deadline offset, default 60.
//   ARB_LOG_PATH           JSONL decision log, default executor-runner.jsonl.
//   EDGE_ENABLED           single-leg fair-edge strategy on, default 1 (0 disables).
//   EDGE_LEG_USDC          leg size in USDC, default 2000 — capped by the owner's USDC
//                          balance for buys and by its base balance (sized at fair) for
//                          sells.
//   EDGE_MIN_ALPHA_USD     net-of-gas alpha floor in USDC, default 4.
//   EDGE_MAX_BASE_USD      skip buys while the owner's base holding valued at fair
//                          exceeds this, default 15000 — bounds base accumulation in a
//                          persistent one-direction regime.
//   EDGE_FEEDS             JSON override of the fair feed map, e.g.
//                          {"WETH":"0x..","WBTC":"0x.."} (venues rotate between
//                          segments — so can feeds).
//   EDGE_FEED_STALE_SECS   skip a market's edge legs when its feed answer is <= 0 or
//                          its updatedAt lags the block timestamp by more than this,
//                          default 30 (the operator could freeze a feed).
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
//   feeds   = AggregatorV3-compatible fair feeds deployed block 175210, written every
//             block by the coordinator; latestAnswer == the manifest priceFeed fair
//             exactly (0.00bps on 35 samples, probe report blocks 176805-177145).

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
import {
  approveTargetBase,
  buyAllowedAtFair,
  buyEdgeUsd8,
  buyFloorBase,
  edgeBpsOf,
  feedIsStale,
  pullWouldFail,
  sellEdgeUsd8,
  sellFloorUsdc,
  sellLegSize,
  USD8_PER_USDC,
} from "./edge-math.js";

const executorAbi = parseAbi([
  "function execute((address target, bytes data)[] calls, address pullToken, uint256 pullAmount, address profitToken, uint256 minProfit, address[] sweepTokens)",
]);
const erc20Abi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function decimals() view returns (uint8)",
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
// AggregatorV3-compatible fair feeds (decimals 8, USD per whole base token).
const feedAbi = parseAbi([
  "function latestAnswer() view returns (int256)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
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

// Operator-deployed fair feeds (see header). latestAnswer/latestRoundData answer the
// scoring fair price directly, so a venue quote below it is immediately bookable alpha.
const DEFAULT_FEEDS: Record<string, Address> = {
  WETH: "0x5db74f07708fad92eccf761a4b8bd4d1d8b0fc79",
  WBTC: "0xeda771d61fc74ae0e9754dc3edfdeec2546aeb45",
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

function usd6Str(units: bigint): string {
  return (Number(units) / 1e6).toFixed(2);
}

function usd8Str(units: bigint): string {
  return (Number(units) / 1e8).toFixed(2);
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

// ---- plan types -----------------------------------------------------------

interface Candidate {
  market: ArbMarket;
  buy: Venue;
  sell: Venue;
  baseOut: bigint;
  sellIn: bigint;
  usdcBack: bigint;
  profit: bigint;
}

interface Plan {
  c: Candidate;
  data: Hex;
  gas: bigint;
  net: bigint;
}

// One quoted single leg against fair. amountIn/amountOut are in token units (USDC for a
// buy, base for a sell); fair is USD-8dec per whole base; scale = 10^baseDecimals;
// edgeUsd8 is the gross mark-to-fair edge of the quoted output over the priced input.
interface EdgeCand {
  market: ArbMarket;
  venue: Venue;
  direction: "buy" | "sell";
  amountIn: bigint;
  amountOut: bigint;
  fair: bigint;
  scale: bigint;
  notionalUsd8: bigint;
  edgeUsd8: bigint;
  edgeBps: bigint;
}

interface EdgePlan {
  e: EdgeCand;
  data: Hex;
  gas: bigint;
  gasUsdc: bigint;
  net: bigint; // USDC units
}

// A pull-token allowance that must be renewed before a quoted leg can execute. The
// runner sends at most one top-up per block, and only when no trade can land.
interface ApproveNeed {
  token: Address;
  amount: bigint;
  label: string; // "USDC" or the base symbol, for logging
  edgeUsd8: bigint; // gross edge of the best leg blocked on this token (ranking only)
}

// [approve, swap] for the leg plus an execute() arg list whose profit floor guarantees
// the landed fill is worth (at fair) at least the input's fair value + floorUsd8 — i.e.
// floorUsd8 = gas + EDGE_MIN_ALPHA makes a landed tx provably net-positive, and the
// contract assert reverts anything worse. Buy floors are base units, sell floors USDC.
function edgeExecuteArgs(
  e: EdgeCand,
  floorUsd8: bigint,
  executor: Address,
  deadline: bigint,
) {
  if (e.direction === "buy") {
    const floorBase = buyFloorBase(
      e.notionalUsd8,
      floorUsd8,
      e.scale,
      e.fair,
    );
    const calls = legCalls(
      e.venue,
      segment.usdc,
      e.market.baseToken,
      e.amountIn,
      floorBase, // swap minOut = the floor the contract asserts anyway
      executor,
      deadline,
    );
    return [
      calls,
      segment.usdc,
      e.amountIn,
      e.market.baseToken,
      floorBase,
      [e.market.baseToken],
    ] as const;
  }
  // usdcOut must cover the pulled base valued at fair plus the floor.
  const floorUsdc = sellFloorUsdc(e.amountIn, e.fair, floorUsd8, e.scale);
  const calls = legCalls(
    e.venue,
    e.market.baseToken,
    segment.usdc,
    e.amountIn,
    floorUsdc,
    executor,
    deadline,
  );
  return [
    calls,
    e.market.baseToken,
    e.amountIn,
    segment.usdc,
    floorUsdc,
    [segment.usdc],
  ] as const;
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
const slippageBps = BigInt(envStr("ARB_SLIPPAGE_BPS", "300"));
const feeCap = BigInt(envStr("ARB_FEE_CAP_WEI", "5000000000"));
const priorityBid = BigInt(envStr("ARB_PRIORITY_BID_WEI", "5000000000"));
const pollMs = Number(envStr("ARB_POLL_MS", "500"));
const deadlineSecs = BigInt(envStr("ARB_DEADLINE_SECS", "60"));
const logPath = envStr("ARB_LOG_PATH", "executor-runner.jsonl");
const edgeEnabled = envStr("EDGE_ENABLED", "1") !== "0";
const edgeLeg = parseUnits(envStr("EDGE_LEG_USDC", "2000"), 6);
const edgeMinAlpha = parseUnits(envStr("EDGE_MIN_ALPHA_USD", "4"), 6);
const edgeMaxBaseUsd8 = parseUnits(envStr("EDGE_MAX_BASE_USD", "15000"), 8);
const edgeStaleSecs = BigInt(envStr("EDGE_FEED_STALE_SECS", "30"));
const edgeFeeds: Record<string, Address> = process.env.EDGE_FEEDS
  ? (JSON.parse(process.env.EDGE_FEEDS) as Record<string, Address>)
  : DEFAULT_FEEDS;
const edgeMinAlphaUsd8 = edgeMinAlpha * USD8_PER_USDC;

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
  // The edge strategy buys with the same USDC allowance, so the bound covers the
  // larger of the pair principal and the edge leg. The same target is reused when
  // a runtime top-up renews an exhausted USDC grant.
  const usdcApproveTarget =
    (edgeEnabled && edgeLeg > usdcCap ? edgeLeg : usdcCap) * approvalRounds;
  if (!DRY_RUN) {
    const allowance = await pc.readContract({
      address: segment.usdc,
      abi: erc20Abi,
      functionName: "allowance",
      args: [account.address, executor],
    });
    if (allowance < usdcApproveTarget) {
      const hash = await wc.writeContract({
        address: segment.usdc,
        abi: erc20Abi,
        functionName: "approve",
        args: [executor, usdcApproveTarget],
        ...feeFields((await pc.getBlock()).baseFeePerGas),
      });
      await pc.waitForTransactionReceipt({ hash });
      logLine({ event: "approve", executor, tx: hash });
    }
  }

  // Base-token decimals for the edge leg's unit math (immutable per token; read once).
  const baseDecimals = new Map<string, bigint>();
  if (edgeEnabled) {
    for (const market of segment.markets) {
      if (!edgeFeeds[market.base]) continue;
      try {
        baseDecimals.set(
          market.base,
          BigInt(
            await pc.readContract({
              address: market.baseToken,
              abi: erc20Abi,
              functionName: "decimals",
            }),
          ),
        );
      } catch (err) {
        logLine({
          event: "edge-skip",
          base: market.base,
          reason: "decimals-error",
          error: String(err).slice(0, 300),
        });
      }
    }
  }

  // Edge sells pull base from the owner too — a bounded base allowance per market,
  // sized to EDGE_LEG_USDC * ARB_APPROVAL_ROUNDS worth of base at the current fair.
  if (!DRY_RUN && edgeEnabled) {
    for (const market of segment.markets) {
      const feed = edgeFeeds[market.base];
      const baseDec = baseDecimals.get(market.base);
      if (!feed || baseDec === undefined) continue;
      try {
        const fair = await pc.readContract({
          address: feed,
          abi: feedAbi,
          functionName: "latestAnswer",
        });
        if (fair <= 0n) {
          logLine({
            event: "edge-skip",
            base: market.base,
            reason: "approve-feed-nonpositive",
          });
          continue;
        }
        const scale = 10n ** baseDec;
        const target = approveTargetBase(
          edgeLeg * USD8_PER_USDC,
          approvalRounds,
          fair,
          scale,
        );
        const allowance = await pc.readContract({
          address: market.baseToken,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account.address, executor],
        });
        if (allowance < target) {
          const hash = await wc.writeContract({
            address: market.baseToken,
            abi: erc20Abi,
            functionName: "approve",
            args: [executor, target],
            ...feeFields((await pc.getBlock()).baseFeePerGas),
          });
          await pc.waitForTransactionReceipt({ hash });
          logLine({
            event: "edge-approve",
            base: market.base,
            baseToken: market.baseToken,
            amountUnits: target.toString(),
            tx: hash,
          });
        }
      } catch (err) {
        logLine({
          event: "edge-skip",
          base: market.base,
          reason: "approve-error",
          error: String(err).slice(0, 300),
        });
      }
    }
  }

  // Single-leg fair-edge scan: every market x venue x direction, ranked by net of gas.
  // Legs blocked only by pull allowance are collected into approveNeeds so an idle
  // block can renew the bounded grant (see evaluate()).
  async function evalEdgePlans(
    blockNumber: bigint,
    blockTs: bigint,
    deadline: bigint,
    ownerUsdc: bigint,
    maxFeePerGas: bigint,
    approveNeeds: Map<Address, ApproveNeed>,
  ): Promise<EdgePlan[]> {
    const plans: EdgePlan[] = [];
    if (!edgeEnabled) return plans;
    const noteApproveNeed = (need: ApproveNeed): void => {
      const prev = approveNeeds.get(need.token);
      if (!prev || need.edgeUsd8 > prev.edgeUsd8) {
        approveNeeds.set(need.token, need);
      }
    };
    const annotateEdge = async (
      e: EdgeCand,
      err: unknown,
    ): Promise<void> => {
      // Mirror the pair path: on --dry-run the funding approve may not exist yet, so
      // the executor's pull reverts — surface the would-be leg with the cause attached.
      const pullToken =
        e.direction === "buy" ? segment.usdc : e.market.baseToken;
      // The annotation read must not kill the eval loop: a failure here only means
      // the allowance is unknown, not that the primary error needs burying.
      let allowance: bigint | null = null;
      try {
        allowance = await pc.readContract({
          address: pullToken,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account.address, executor],
        });
      } catch {
        // fall through — log without the funding fields
      }
      const pullFails = pullWouldFail(allowance, e.amountIn);
      if (pullFails) {
        noteApproveNeed({
          token: pullToken,
          amount:
            pullToken === segment.usdc
              ? usdcApproveTarget
              : approveTargetBase(
                  edgeLeg * USD8_PER_USDC,
                  approvalRounds,
                  e.fair,
                  e.scale,
                ),
          label:
            pullToken === segment.usdc ? "USDC" : e.market.base,
          edgeUsd8: e.edgeUsd8,
        });
      }
      logLine({
        event: DRY_RUN && pullFails ? "edge-dry-run" : "edge-skip",
        block: blockNumber.toString(),
        base: e.market.base,
        venue: e.venue.id,
        direction: e.direction,
        reason: "simulate-fail",
        edgeBps: e.edgeBps.toString(),
        pullWouldFail: pullFails || undefined,
        allowanceUnits: allowance?.toString(),
        amountInUnits: e.amountIn.toString(),
        hint: pullFails
          ? "executor pull-token allowance below leg size — a live run renews it via approve-topup on an idle block"
          : undefined,
        error: String(err).slice(0, 300),
      });
    };
    for (const market of segment.markets) {
      const feed = edgeFeeds[market.base];
      const baseDec = baseDecimals.get(market.base);
      if (!feed || baseDec === undefined) continue;
      const scale = 10n ** baseDec;
      let fair: bigint;
      try {
        const [, answer, , updatedAt] = await pc.readContract({
          address: feed,
          abi: feedAbi,
          functionName: "latestRoundData",
        });
        if (feedIsStale(answer, updatedAt, blockTs, edgeStaleSecs)) {
          logLine({
            event: "edge-skip",
            block: blockNumber.toString(),
            base: market.base,
            reason: "feed-stale",
            answer: answer.toString(),
            updatedAt: updatedAt.toString(),
            blockTs: blockTs.toString(),
          });
          continue;
        }
        fair = answer;
      } catch (err) {
        logLine({
          event: "edge-skip",
          block: blockNumber.toString(),
          base: market.base,
          reason: "feed-error",
          error: String(err).slice(0, 300),
        });
        continue;
      }
      let ownerBase: bigint;
      try {
        ownerBase = await pc.readContract({
          address: market.baseToken,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [account.address],
        });
      } catch (err) {
        // One market's balance read failing must not discard plans built for
        // earlier markets this block.
        logLine({
          event: "edge-skip",
          block: blockNumber.toString(),
          base: market.base,
          reason: "balance-error",
          error: String(err).slice(0, 300),
        });
        continue;
      }
      // Inventory guard: buys pause while held base at fair exceeds EDGE_MAX_BASE_USD.
      const heldUsd8 = (ownerBase * fair) / scale;
      const buyAllowed = buyAllowedAtFair(
        ownerBase,
        fair,
        scale,
        edgeMaxBaseUsd8,
      );
      if (!buyAllowed) {
        logLine({
          event: "edge-skip",
          block: blockNumber.toString(),
          base: market.base,
          direction: "buy",
          reason: "inventory-cap",
          heldUsd: usd8Str(heldUsd8),
          capUsd: usd8Str(edgeMaxBaseUsd8),
        });
      }
      const buyIn = ownerUsdc < edgeLeg ? ownerUsdc : edgeLeg;
      const sellIn = sellLegSize(
        ownerBase,
        edgeLeg * USD8_PER_USDC,
        fair,
        scale,
      );
      const cands: EdgeCand[] = [];
      for (const venue of market.venues) {
        if (buyAllowed && buyIn > 0n) {
          try {
            const baseOut = await quote(
              pc,
              venue,
              segment.usdc,
              market.baseToken,
              buyIn,
            );
            const notionalUsd8 = buyIn * USD8_PER_USDC;
            const edgeUsd8 = buyEdgeUsd8(baseOut, fair, scale, notionalUsd8);
            const edgeBps = edgeBpsOf(edgeUsd8, notionalUsd8);
            const cand: EdgeCand = {
              market,
              venue,
              direction: "buy",
              amountIn: buyIn,
              amountOut: baseOut,
              fair,
              scale,
              notionalUsd8,
              edgeUsd8,
              edgeBps,
            };
            logLine({
              event: "edge-quote",
              block: blockNumber.toString(),
              base: market.base,
              venue: venue.id,
              direction: "buy",
              edgeBps: edgeBps.toString(),
              grossUsd: usd8Str(edgeUsd8),
            });
            if (edgeUsd8 >= edgeMinAlphaUsd8) cands.push(cand);
          } catch (err) {
            logLine({
              event: "edge-skip",
              block: blockNumber.toString(),
              base: market.base,
              venue: venue.id,
              direction: "buy",
              reason: "quote-error",
              error: String(err).slice(0, 300),
            });
          }
        }
        if (sellIn > 0n) {
          try {
            const usdcOut = await quote(
              pc,
              venue,
              market.baseToken,
              segment.usdc,
              sellIn,
            );
            const notionalUsd8 = (sellIn * fair) / scale;
            const edgeUsd8 = sellEdgeUsd8(usdcOut, notionalUsd8);
            const edgeBps = edgeBpsOf(edgeUsd8, notionalUsd8);
            const cand: EdgeCand = {
              market,
              venue,
              direction: "sell",
              amountIn: sellIn,
              amountOut: usdcOut,
              fair,
              scale,
              notionalUsd8,
              edgeUsd8,
              edgeBps,
            };
            logLine({
              event: "edge-quote",
              block: blockNumber.toString(),
              base: market.base,
              venue: venue.id,
              direction: "sell",
              edgeBps: edgeBps.toString(),
              grossUsd: usd8Str(edgeUsd8),
            });
            if (edgeUsd8 >= edgeMinAlphaUsd8) cands.push(cand);
          } catch (err) {
            logLine({
              event: "edge-skip",
              block: blockNumber.toString(),
              base: market.base,
              venue: venue.id,
              direction: "sell",
              reason: "quote-error",
              error: String(err).slice(0, 300),
            });
          }
        }
      }
      // Same two-phase gate as the pair scan: estimate gas on the breakeven floor,
      // then rebuild the execute args with the floor raised to gas + min alpha and
      // simulate — a fill that cannot cover both reverts atomically.
      for (const e of cands) {
        const probe = encodeFunctionData({
          abi: executorAbi,
          functionName: "execute",
          args: edgeExecuteArgs(e, 0n, executor, deadline),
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
          await annotateEdge(e, err);
          continue;
        }
        // rules §2.6 per-transaction gas budget, same ceiling as runtime/send.ts.
        if (gas > 30_000_000n) {
          logLine({
            event: "edge-skip",
            block: blockNumber.toString(),
            base: market.base,
            venue: e.venue.id,
            direction: e.direction,
            reason: "gas-over-budget",
            gas: gas.toString(),
          });
          continue;
        }
        const gasUsdc = (gas * maxFeePerGas * ethUsd * 1_000_000n) / 10n ** 18n;
        const netUsd8 = e.edgeUsd8 - gasUsdc * USD8_PER_USDC;
        if (netUsd8 < edgeMinAlphaUsd8) {
          logLine({
            event: "edge-skip",
            block: blockNumber.toString(),
            base: market.base,
            venue: e.venue.id,
            direction: e.direction,
            reason: "skip-net",
            edgeBps: e.edgeBps.toString(),
            grossUsd: usd8Str(e.edgeUsd8),
            gasUsd: usd8Str(gasUsdc * USD8_PER_USDC),
            netUsd: usd8Str(netUsd8),
          });
          continue;
        }
        const executeArgs = edgeExecuteArgs(
          e,
          gasUsdc * USD8_PER_USDC + edgeMinAlphaUsd8,
          executor,
          deadline,
        );
        try {
          await pc.simulateContract({
            account,
            address: executor,
            abi: executorAbi,
            functionName: "execute",
            args: executeArgs,
          });
        } catch (err) {
          await annotateEdge(e, err);
          continue;
        }
        plans.push({
          e,
          data: encodeFunctionData({
            abi: executorAbi,
            functionName: "execute",
            args: executeArgs,
          }),
          gas,
          gasUsdc,
          net: netUsd8 / USD8_PER_USDC,
        });
      }
    }
    plans.sort((a, b) => (a.net > b.net ? -1 : 1));
    if (plans.length === 0) {
      logLine({
        event: "edge-skip",
        block: blockNumber.toString(),
        reason: "no-plan",
      });
    }
    return plans;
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
    const { maxFeePerGas } = feeFields(block.baseFeePerGas);
    const pairPlans: Plan[] = [];
    // Legs blocked purely by pull allowance land here; an otherwise-idle block
    // spends its tx slot renewing the bounded grant.
    const approveNeeds = new Map<Address, ApproveNeed>();
    const noteApproveNeed = (need: ApproveNeed): void => {
      const prev = approveNeeds.get(need.token);
      if (!prev || need.edgeUsd8 > prev.edgeUsd8) {
        approveNeeds.set(need.token, need);
      }
    };
    if (usdcIn < minProfit) {
      logLine({
        event: "skip",
        block: blockNumber.toString(),
        reason: "owner-usdc-below-min-profit",
        ownerUsdc: ownerUsdc.toString(),
      });
    } else {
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
      const contenders = candidates.filter((c) => c.profit >= minProfit);
      if (contenders.length === 0) {
        const best = candidates[0];
        logLine({
          event: "skip",
          block: blockNumber.toString(),
          best: best
            ? `${best.market.base} ${best.buy.id}->${best.sell.id} ${best.profit}`
            : "none",
        });
      } else {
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
        // Same as the edge annotator: this secondary read must not abort the
        // remaining contenders and the edge scan on a transient RPC failure.
        let allowance: bigint | null = null;
        try {
          allowance = await pc.readContract({
            address: segment.usdc,
            abi: erc20Abi,
            functionName: "allowance",
            args: [account.address, executor],
          });
        } catch {
          // fall through — log without the funding fields
        }
        const pullFails = pullWouldFail(allowance, usdcIn);
        if (pullFails) {
          noteApproveNeed({
            token: segment.usdc,
            amount: usdcApproveTarget,
            label: "USDC",
            edgeUsd8: c.profit * USD8_PER_USDC,
          });
        }
        logLine({
          event: DRY_RUN && pullFails ? "dry-run" : event,
          block: blockNumber.toString(),
          base: c.market.base,
          buy: c.buy.id,
          sell: c.sell.id,
          profitUnits: c.profit.toString(),
          pullWouldFail: pullFails || undefined,
          allowanceUnits: allowance?.toString(),
          ownerUsdcUnits: ownerUsdc.toString(),
          hint: pullFails
            ? "executor USDC allowance below principal — a live run renews it via approve-topup on an idle block"
            : undefined,
          error: String(err).slice(0, 300),
        });
      };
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
        pairPlans.push({ c, data, gas, net });
      }
      pairPlans.sort((a, b) => (a.net > b.net ? -1 : 1));
      if (pairPlans.length === 0) {
        logLine({
          event: "skip",
          block: blockNumber.toString(),
          reason: "no-net-positive-plan",
        });
      }
    }
    }

    // Single-leg fair-edge scan runs alongside: same block, same executor, competing
    // on net-of-gas. Both sides log their own skips; at most one tx goes out.
    // An edge-side RPC failure must not discard pair plans already built this block.
    let edgePlans: EdgePlan[] = [];
    try {
      edgePlans = await evalEdgePlans(
        blockNumber,
        block.timestamp,
        deadline,
        ownerUsdc,
        maxFeePerGas,
        approveNeeds,
      );
    } catch (err) {
      logLine({
        event: "edge-skip",
        block: blockNumber.toString(),
        reason: "eval-error",
        error: String(err).slice(0, 300),
      });
    }
    type Ranked =
      | { kind: "pair"; net: bigint; plan: Plan }
      | { kind: "edge"; net: bigint; plan: EdgePlan };
    const ranked: Ranked[] = [
      ...pairPlans.map((plan): Ranked => ({ kind: "pair", net: plan.net, plan })),
      ...edgePlans.map((plan): Ranked => ({ kind: "edge", net: plan.net, plan })),
    ];
    ranked.sort((a, b) => (a.net > b.net ? -1 : 1));
    const top = ranked[0];
    if (!top) {
      // No executable trade this block: if a leg was blocked purely by pull
      // allowance, spend the slot renewing the bounded grant so the strategy
      // resumes next block instead of idling until a restart re-approves.
      const need = [...approveNeeds.values()].sort((a, b) =>
        a.edgeUsd8 > b.edgeUsd8 ? -1 : 1,
      )[0];
      if (!need) return;
      if (DRY_RUN) {
        logLine({
          event: "approve-topup",
          block: blockNumber.toString(),
          token: need.token,
          base: need.label,
          amountUnits: need.amount.toString(),
          dryRun: true,
        });
        return;
      }
      try {
        const hash = await wc.writeContract({
          address: need.token,
          abi: erc20Abi,
          functionName: "approve",
          args: [executor, need.amount],
          ...feeFields(block.baseFeePerGas),
        });
        const receipt = await pc.waitForTransactionReceipt({ hash });
        logLine({
          event: "approve-topup",
          block: blockNumber.toString(),
          token: need.token,
          base: need.label,
          amountUnits: need.amount.toString(),
          tx: hash,
          status: receipt.status,
        });
      } catch (err) {
        logLine({
          event: "approve-topup",
          block: blockNumber.toString(),
          token: need.token,
          base: need.label,
          amountUnits: need.amount.toString(),
          status: "send-error",
          error: String(err).slice(0, 300),
        });
      }
      return;
    }

    if (top.kind === "edge") {
      const best = top.plan;
      if (DRY_RUN) {
        logLine({
          event: "edge-dry-run",
          block: blockNumber.toString(),
          base: best.e.market.base,
          venue: best.e.venue.id,
          direction: best.e.direction,
          edgeBps: best.e.edgeBps.toString(),
          grossUsd: usd8Str(best.e.edgeUsd8),
          gasUsdc: best.gasUsdc.toString(),
          netUnits: best.net.toString(),
          netUsd: usd6Str(best.net),
        });
        return;
      }
      const edgeHash = await wc.sendTransaction({
        to: executor,
        data: best.data,
        gas: best.gas,
        ...feeFields(block.baseFeePerGas),
      });
      logLine({
        event: "edge-sent",
        block: blockNumber.toString(),
        base: best.e.market.base,
        venue: best.e.venue.id,
        direction: best.e.direction,
        edgeBps: best.e.edgeBps.toString(),
        netUnits: best.net.toString(),
        netUsd: usd6Str(best.net),
        tx: edgeHash,
      });
      const edgeReceipt = await pc.waitForTransactionReceipt({ hash: edgeHash });
      logLine({
        event:
          edgeReceipt.status === "success" ? "edge-landed" : "edge-reverted",
        tx: edgeHash,
        gasUsed: edgeReceipt.gasUsed.toString(),
      });
      return;
    }

    const best = top.plan;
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
