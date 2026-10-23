// gmx-lane.ts — plan builder + gate for a GMX perp lane in the band-taker runner.
//
// Why this exists: the 2026-10-03 venue probe (reports/2026-10-03-gmx-venue-probe.md)
// found the ETH_USD market fully reserved by one flow account — every order, down to
// $500, cancelled with InsufficientReserve. The current segment re-measures it:
// reserve caps ~$2.3M/side vs ~$0.9M OI, 299/300 orders executed in the first
// ~300 blocks of venue activity, position fees/impact/borrow all zero, and the
// only cost is the flat keeper execution fee. The venue is open again, so the
// monitor-only verdict no longer holds; this module is the taker half.
//
// What the lane trades: the flow account pushes OI toward balance against the
// mock oracle (= the fair feed, ≤1 block of lag during fast moves). The only
// taker edge with positive expected value at this deployment is *basis capture*:
// when the fair feed deviates from the venue's execution price — the keeper-supplied
// mock price at execute time — in a fast regime move, a perp order fills at a mark
// that is behind the real market by up to ~0.4%. There is no persistent stale mark:
// between moves mock == fair exactly, so the lane gates on a measured deviation
// sampled the same block, not on a standing assumption.
//
// Costs carried in the gate:
//   - execution fee: flat ETH send with the order (EXEC_FEE_WEI below; the excess
//     over keeper gas is refunded on execute, and the whole fee is refunded on
//     cancel — a cancelled attempt costs only the create-tx gas). A round trip
//     (open + close) carries it twice; the gate prices both legs.
//   - keeper delay: ~1-2 blocks between create and execute; priced as bps of
//     notional via the block's measured |mark-fair| drift rather than assumed.
//   - safety margin on top (GMX_LANE_EDGE_BPS).
//
// Hard gates before any order is even priced:
//   - the side's reserve headroom must fit the order (openInterest + size <=
//     poolUsd * reserveFactor) with GMX_LANE_HEADROOM_BPS to spare — the only
//     revert risk that costs a real fee loop.
//   - acceptablePrice is always set (sdk defaults are loose maxUint/0 — no
//     protection): the bound is fair ∓ the full round-trip cost, so a fill
//     only lands while execution still nets positive against fair — when the
//     mock catches up before the keeper executes, the basis is gone and the
//     order must not fill (a fill at fair still costs the keeper fee).
//
// Collateral: USDC only for v1 (we hold USDC inventory; WETH collateral doubles
// the sendWnt leg and competes with gas ETH). Leverage is capped by
// GMX_LANE_MAX_LEVERAGE (size <= collateral * leverage) and GMX_LANE_MAX_ORDER_USD.
//
// Env:
//   GMX_LANE                 "1" enables live sends: plans become real
//                            createOrder multicalls and positions are closed
//                            on basis-realized / deviation-flip / max-hold.
//   GMX_LANE_OBSERVE         runner observe switch, default "0" — logs the
//                            gate's plans without ever signing.
//   GMX_LANE_ADDRS           JSON override of the contract/token set
//                            (venues rotate per segment), keys of GmxLaneAddrs.
//   GMX_LANE_EDGE_BPS        net-edge floor over measured cost, default 15.
//   GMX_LANE_HEADROOM_BPS    free-reserve margin required, default 200 (2%).
//   GMX_LANE_MAX_ORDER_USD   per-order notional cap, default 25000. ~$25k is
//                            where a 0.4% lag capture (~$100) clears the ~$50
//                            round-trip fee with margin; below it dominates.
//   GMX_LANE_MIN_ORDER_USD   notional floor, default 8000 (round-trip <~60bps).
//   GMX_LANE_MAX_LEVERAGE    size/collateral cap, default 2 (basis-arb's own).
//   GMX_LANE_MAX_POSITION_USD cap on our net position on a side, default 50000.
//   GMX_LANE_DELAY_BPS     flat drift cost charged for the 1-2 block keeper
//                            delay, default 8 — the gap a fill must outlive;
//                            priced separately from the measured gap itself.
//
// Event the runner logs when a plan passes the gate (observe mode):
//   { event: "gmx-plan", block, isLong, sizeUsd, collateralUsd, edgeBps,
//     costBps, freeSideUsd, markDevBps, fundingPerHourBpsE6 }

import {
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  parseAbi,
  toBytes,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";

// ---- addresses (segment 2026-10-08; override via GMX_LANE_ADDRS) -------------

export interface GmxLaneAddrs {
  router: Address; // Router — sendTokens pulls collateral through this, not the ExchangeRouter
  exchangeRouter: Address;
  eventEmitter: Address; // EventEmitter — OrderCreated topics[2] carries the order key
  orderVault: Address;
  dataStore: Address;
  reader: Address;
  market: Address; // ETH_USD GM token + market key
  indexToken: Address; // WETH
  indexDecimals: number;
  longToken: Address; // WETH
  longDecimals: number;
  shortToken: Address; // USDC
  shortDecimals: number;
  mockOracle: Address; // oracleProviderForToken(Oracle, indexToken)
  oracle?: Address; // Oracle contract — only used to re-resolve mockOracle
  feed: Address; // AggregatorV3 fair feed for the index token
}

export const DEFAULT_GMX_LANE_ADDRS: GmxLaneAddrs = {
  router: "0xd9109d6891fC320F8D49E7887453F11efB504306",
  exchangeRouter: "0xcd907e3c54d2f2824c3dc22516ff0c7a6b171e64",
  eventEmitter: "0x7c6f8b352b4f6844ddbda01adbee825ec6c94649",
  orderVault: "0x463254070d3f1618286767dca64c8e9336cba776",
  dataStore: "0xf51a10a191ba0b1857478f905be65a9d2dd12696",
  reader: "0x4116c64494b4c359ee3209f6c8acde257432f9b6",
  market: "0x20b275813a9048be8b29a8dc73fcd9edc7b2a10f",
  indexToken: "0x4806dddb48da9285eed230c907075861a50a75f4",
  indexDecimals: 18,
  longToken: "0x4806dddb48da9285eed230c907075861a50a75f4",
  longDecimals: 18,
  shortToken: "0x04370d7f67549867eb93427b453ff5f6ceb0a27a",
  shortDecimals: 6,
  mockOracle: "0x3b8dC14c68cD8670DE5E4fa7Ae604701CAC5495c",
  oracle: "0xFe7B33310992e658D7791758839D3460F85187Ef",
  feed: "0xac9839ca382fda9a7d0aa84f1a97e98345def33c",
};

// The execution fee an order must carry. SDK pins 0.03 ETH (sdk gmx.ts
// EXECUTION_FEE); the flow account currently sends 0.00762 and the keeper
// refunds the excess either way, so carrying the larger constant is safe.
export const GMX_EXEC_FEE_WEI = 30_000_000_000_000_000n; // 0.03 ETH

// ---- venue read ------------------------------------------------------------

const hashString = (s: string): Hex =>
  keccak256(encodeAbiParameters([{ type: "string" }], [s]));
const OI = hashString("OPEN_INTEREST");
const OIT = hashString("OPEN_INTEREST_IN_TOKENS");
const PA = hashString("POOL_AMOUNT");
const RF = hashString("OPEN_INTEREST_RESERVE_FACTOR");
const OPT = hashString("ORACLE_PROVIDER_FOR_TOKEN");
const k3 = (b: Hex, m: Address, t: Address, l: boolean): Hex =>
  keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "address" },
        { type: "address" },
        { type: "bool" },
      ],
      [b, m, t, l],
    ),
  );
const k2 = (b: Hex, m: Address, t: Address): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "address" }, { type: "address" }],
      [b, m, t],
    ),
  );
const k2b = (b: Hex, m: Address, l: boolean): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "address" }, { type: "bool" }],
      [b, m, l],
    ),
  );

const dsAbi = parseAbi([
  "function getUint(bytes32 key) view returns (uint256)",
  "function getAddress(bytes32 key) view returns (address)",
]);
const mockAbi = parseAbi([
  "function prices(address token) view returns (uint256 min, uint256 max, bool set)",
]);
const feedAbi = parseAbi(["function latestAnswer() view returns (int256)"]);
const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
]);

// The mock oracle provider address rotates when venues are redeployed (each
// new segment gets a fresh provider while DataStore/market stay put). A pinned
// address can therefore go stale in two ways: the contract disappears (reads
// fail) or it survives with frozen prices (reads silently succeed on a
// provider the keeper no longer uses). Resolve the provider through the
// DataStore on every read — one extra call — so either kind of rotation is
// picked up automatically; a resolution failure falls back to `mockOracle`.
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

async function readMarkPrice(
  pc: PublicClient,
  a: GmxLaneAddrs,
  at: { blockNumber: bigint },
): Promise<readonly [bigint, bigint, boolean]> {
  let provider = a.mockOracle;
  if (a.oracle) {
    try {
      const resolved = await pc.readContract({
        address: a.dataStore,
        abi: dsAbi,
        functionName: "getAddress",
        args: [k2(OPT, a.oracle, a.indexToken)],
        ...at,
      });
      if (resolved !== ZERO_ADDRESS) provider = resolved;
    } catch {
      // keep the pinned provider
    }
  }
  return pc.readContract({
    address: provider,
    abi: mockAbi,
    functionName: "prices",
    args: [a.indexToken],
    ...at,
  });
}

// GMX prices: usd * 10^(30 - tokenDecimals).
const gmxPriceToUsd8 = (p: bigint, decimals: number): bigint =>
  p / 10n ** BigInt(30 - decimals - 8);

export interface GmxVenueState {
  // usd8 values
  longOiUsd8: bigint;
  longCapUsd8: bigint;
  longFreeUsd8: bigint;
  shortOiUsd8: bigint;
  shortCapUsd8: bigint;
  shortFreeUsd8: bigint;
  markUsd8: bigint; // mock max price — the bound the keeper executes against
  fairUsd8: bigint; // fair feed
  markDevBps: bigint; // |mark - fair| in bps; the lag signal
  poolLongUsd8: bigint;
  poolShortUsd8: bigint;
  gmSupply: bigint;
  // GM nav per token, usd8 per 1e18 GM — reads whether the LP token itself is
  // priced off the pool it redeems into (deposit/withdraw fees are 0 here).
  gmNavUsd8: bigint;
  blockNumber: bigint;
}

export async function readGmxVenue(
  pc: PublicClient,
  a: GmxLaneAddrs,
  blockNumber: bigint,
): Promise<GmxVenueState> {
  const at = { blockNumber } as const;
  const ds = { address: a.dataStore, abi: dsAbi } as const;
  const u = (key: Hex) =>
    pc.readContract({ ...ds, functionName: "getUint", args: [key], ...at });
  const [
    oiTokLongW,
    oiTokLongU,
    oiUsdShortW,
    oiUsdShortU,
    poolW,
    poolU,
    rfL,
    rfS,
    mark,
    fair,
    gmSupply,
  ] = await Promise.all([
    u(k3(OIT, a.market, a.longToken, true)),
    u(k3(OIT, a.market, a.shortToken, true)),
    u(k3(OI, a.market, a.longToken, false)),
    u(k3(OI, a.market, a.shortToken, false)),
    u(k2(PA, a.market, a.longToken)),
    u(k2(PA, a.market, a.shortToken)),
    u(k2b(RF, a.market, true)),
    u(k2b(RF, a.market, false)),
    readMarkPrice(pc, a, at),
    pc.readContract({
      address: a.feed,
      abi: feedAbi,
      functionName: "latestAnswer",
      ...at,
    }),
    pc.readContract({
      address: a.market,
      abi: erc20Abi,
      functionName: "totalSupply",
      ...at,
    }),
  ]);
  const markUsd8 = gmxPriceToUsd8(mark[1], a.indexDecimals);
  const fairUsd8 = BigInt(fair);
  const amountUsd8 = (amt: bigint, dec: number, pxUsd8: bigint): bigint =>
    (amt * pxUsd8) / 10n ** BigInt(dec);
  const longOiUsd8 = amountUsd8(
    oiTokLongW + oiTokLongU,
    a.indexDecimals,
    markUsd8,
  );
  const shortOiUsd8 = (oiUsdShortW + oiUsdShortU) / 10n ** 22n; // 1e30 -> 1e8
  const poolLongUsd8 = amountUsd8(poolW, a.longDecimals, markUsd8);
  const poolShortUsd8 = amountUsd8(poolU, a.shortDecimals, 100_000_000n);
  const longCapUsd8 = (poolLongUsd8 * rfL) / 10n ** 30n;
  const shortCapUsd8 = (poolShortUsd8 * rfS) / 10n ** 30n;
  const dev =
    markUsd8 > fairUsd8
      ? ((markUsd8 - fairUsd8) * 10_000n) / fairUsd8
      : ((fairUsd8 - markUsd8) * 10_000n) / fairUsd8;
  const poolTotal = poolLongUsd8 + poolShortUsd8;
  return {
    longOiUsd8,
    longCapUsd8,
    longFreeUsd8: longCapUsd8 - longOiUsd8,
    shortOiUsd8,
    shortCapUsd8,
    shortFreeUsd8: shortCapUsd8 - shortOiUsd8,
    markUsd8,
    fairUsd8,
    markDevBps: dev,
    poolLongUsd8,
    poolShortUsd8,
    gmSupply,
    gmNavUsd8: gmSupply > 0n ? (poolTotal * 10n ** 18n) / gmSupply : 0n,
    blockNumber,
  };
}

// ---- order calldata ---------------------------------------------------------

const erAbi = parseAbi([
  "function multicall(bytes[] data)",
  "function sendWnt(address receiver, uint256 amount)",
  "function sendTokens(address token, address receiver, uint256 amount)",
  "function cancelOrder(bytes32 key)",
]);

// createOrder's params tuple is wide; declare it as JSON ABI once.
const createOrderAbi = [
  {
    type: "function",
    name: "createOrder",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          {
            name: "addresses",
            type: "tuple",
            components: [
              { name: "receiver", type: "address" },
              { name: "cancellationReceiver", type: "address" },
              { name: "callbackContract", type: "address" },
              { name: "uiFeeReceiver", type: "address" },
              { name: "market", type: "address" },
              { name: "initialCollateralToken", type: "address" },
              { name: "swapPath", type: "address[]" },
            ],
          },
          {
            name: "numbers",
            type: "tuple",
            components: [
              { name: "sizeDeltaUsd", type: "uint256" },
              { name: "initialCollateralDeltaAmount", type: "uint256" },
              { name: "triggerPrice", type: "uint256" },
              { name: "acceptablePrice", type: "uint256" },
              { name: "executionFee", type: "uint256" },
              { name: "callbackGasLimit", type: "uint256" },
              { name: "minOutputAmount", type: "uint256" },
              { name: "validFromTime", type: "uint256" },
            ],
          },
          { name: "orderType", type: "uint8" },
          { name: "decreasePositionSwapType", type: "uint8" },
          { name: "isLong", type: "bool" },
          { name: "shouldUnwrapNativeToken", type: "bool" },
          { name: "autoCancel", type: "bool" },
          { name: "referralCode", type: "bytes32" },
          { name: "dataList", type: "bytes32[]" },
        ],
      },
    ],
    outputs: [{ type: "bytes32" }],
  },
] as const;

// GMX Order.OrderType enum (same numbering as sdk/src/protocols/gmx.ts):
// 0 MarketSwap, 1 LimitSwap, 2 MarketIncrease, 3 LimitIncrease,
// 4 MarketDecrease, 5 LimitDecrease. Market orders only here.
export const ORDER_TYPE = {
  MarketSwap: 0,
  MarketIncrease: 2,
  MarketDecrease: 4,
} as const;

export interface BuiltOrderTx {
  to: Address;
  data: Hex;
  value: bigint;
}

// USDC-collateral increase: sendWnt(execFee) + sendTokens(collateral) +
// createOrder. sendTokens pulls via ERC20 transferFrom through the Router —
// the wallet must approve addrs.router for the collateral token first.
export function buildIncreaseTx(args: {
  owner: Address;
  addrs: GmxLaneAddrs;
  sizeDeltaUsd: bigint; // usd 1e30
  collateralAmount: bigint; // collateral token units
  acceptablePrice: bigint; // gmx price units (usd * 1e(30-dec))
  isLong: boolean;
  execFeeWei?: bigint;
}): BuiltOrderTx {
  const fee = args.execFeeWei ?? GMX_EXEC_FEE_WEI;
  const params = {
    addresses: {
      receiver: args.owner,
      cancellationReceiver: zeroAddress,
      callbackContract: zeroAddress,
      uiFeeReceiver: zeroAddress,
      market: args.addrs.market,
      initialCollateralToken: args.addrs.shortToken,
      swapPath: [] as Address[],
    },
    numbers: {
      sizeDeltaUsd: args.sizeDeltaUsd,
      initialCollateralDeltaAmount: args.collateralAmount,
      triggerPrice: 0n,
      acceptablePrice: args.acceptablePrice,
      executionFee: fee,
      callbackGasLimit: 0n,
      minOutputAmount: 0n,
      validFromTime: 0n,
    },
    orderType: ORDER_TYPE.MarketIncrease,
    decreasePositionSwapType: 0,
    isLong: args.isLong,
    shouldUnwrapNativeToken: false,
    autoCancel: false,
    referralCode: zeroHash,
    dataList: [] as Hex[],
  } as const;
  const enc = (functionName: "sendWnt" | "sendTokens" | "createOrder", a: readonly unknown[]) =>
    encodeFunctionData({ abi: functionName === "createOrder" ? createOrderAbi : erAbi, functionName, args: a as never });
  const calls: Hex[] = [
    enc("sendWnt", [args.addrs.orderVault, fee]),
    enc("sendTokens", [args.addrs.shortToken, args.addrs.orderVault, args.collateralAmount]),
    enc("createOrder", [params]),
  ];
  return {
    to: args.addrs.exchangeRouter,
    data: encodeFunctionData({ abi: erAbi, functionName: "multicall", args: [calls] }),
    value: fee,
  };
}

// Decrease (close): sendWnt(execFee) + createOrder, no collateral leg.
export function buildDecreaseTx(args: {
  owner: Address;
  addrs: GmxLaneAddrs;
  sizeDeltaUsd: bigint;
  collateralDeltaAmount: bigint;
  acceptablePrice: bigint;
  isLong: boolean;
  execFeeWei?: bigint;
}): BuiltOrderTx {
  const fee = args.execFeeWei ?? GMX_EXEC_FEE_WEI;
  const params = {
    addresses: {
      receiver: args.owner,
      cancellationReceiver: zeroAddress,
      callbackContract: zeroAddress,
      uiFeeReceiver: zeroAddress,
      market: args.addrs.market,
      initialCollateralToken: args.addrs.shortToken,
      swapPath: [] as Address[],
    },
    numbers: {
      sizeDeltaUsd: args.sizeDeltaUsd,
      initialCollateralDeltaAmount: args.collateralDeltaAmount,
      triggerPrice: 0n,
      acceptablePrice: args.acceptablePrice,
      executionFee: fee,
      callbackGasLimit: 0n,
      minOutputAmount: 0n,
      validFromTime: 0n,
    },
    orderType: ORDER_TYPE.MarketDecrease,
    decreasePositionSwapType: 0,
    isLong: args.isLong,
    shouldUnwrapNativeToken: false,
    autoCancel: false,
    referralCode: zeroHash,
    dataList: [] as Hex[],
  } as const;
  const calls: Hex[] = [
    encodeFunctionData({ abi: erAbi, functionName: "sendWnt", args: [args.addrs.orderVault, fee] }),
    encodeFunctionData({ abi: createOrderAbi, functionName: "createOrder", args: [params] }),
  ];
  return {
    to: args.addrs.exchangeRouter,
    data: encodeFunctionData({ abi: erAbi, functionName: "multicall", args: [calls] }),
    value: fee,
  };
}

// cancelOrder releases the collateral + exec fee an unexecuted create
// locked in the OrderVault — send it before re-gating a stale create or the
// locked orders stack up (the keeper only scans newly created orders).
export function buildCancelTx(args: {
  addrs: GmxLaneAddrs;
  key: Hex;
}): BuiltOrderTx {
  return {
    to: args.addrs.exchangeRouter,
    data: encodeFunctionData({
      abi: erAbi,
      functionName: "cancelOrder",
      args: [args.key],
    }),
    value: 0n,
  };
}

// The keeper finds orders the same way: EventEmitter logs with
// topics[1] == keccak256("OrderCreated") and the order key in topics[2].
// Pull our own create's key out of its receipt the same way.
export const GMX_ORDER_CREATED_TOPIC: Hex = keccak256(
  toBytes("OrderCreated"),
);
export function gmxOrderKeyFromReceipt(
  logs: readonly { address: string; topics: readonly Hex[] }[],
  eventEmitter: Address,
): Hex | null {
  for (const l of logs) {
    if (l.address.toLowerCase() !== eventEmitter.toLowerCase()) continue;
    if (l.topics[1]?.toLowerCase() !== GMX_ORDER_CREATED_TOPIC.toLowerCase())
      continue;
    if (l.topics[2]) return l.topics[2];
  }
  return null;
}

// One place decides whether a mined create/decrease tx has a cancellable
// order — the cancel path was once a silent early-return that hid a
// transposed eventEmitter literal, so the decision is a value the caller
// logs (gmx-cancel-skip) rather than a bare null.
export type GmxCancelDecision =
  | { kind: "cancel"; key: Hex }
  | { kind: "skip"; reason: "no-receipt" | "no-order-created-log" };

export function gmxCancelDecision(
  receipt: {
    logs: readonly { address: string; topics: readonly Hex[] }[];
  } | null,
  eventEmitter: Address,
): GmxCancelDecision {
  if (!receipt) return { kind: "skip", reason: "no-receipt" };
  const key = gmxOrderKeyFromReceipt(receipt.logs, eventEmitter);
  if (!key) return { kind: "skip", reason: "no-order-created-log" };
  return { kind: "cancel", key };
}

// ---- our positions (live mode) ----------------------------------------------

// Position key mirrors gmx-synthetics Position.getPositionKey: keccak256 of
// abi.encode(account, market, collateralToken, isLong).
export function gmxPositionKey(
  account: Address,
  market: Address,
  collateralToken: Address,
  isLong: boolean,
): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "address" },
        { type: "address" },
        { type: "address" },
        { type: "bool" },
      ],
      [account, market, collateralToken, isLong],
    ),
  );
}

// Reader.getPosition(dataStore, key) -> Position.Props. Only the fields the
// lane reads are named; the tuple shape must match the contract exactly.
const positionPropsComponents = [
  {
    name: "addresses",
    type: "tuple",
    components: [
      { name: "account", type: "address" },
      { name: "market", type: "address" },
      { name: "collateralToken", type: "address" },
    ],
  },
  {
    name: "numbers",
    type: "tuple",
    components: [
      { name: "sizeInUsd", type: "uint256" },
      { name: "sizeInTokens", type: "uint256" },
      { name: "collateralAmount", type: "uint256" },
      { name: "pendingImpactAmount", type: "int256" },
      { name: "borrowingFactor", type: "uint256" },
      { name: "fundingFeeAmountPerSize", type: "uint256" },
      { name: "longTokenClaimableFundingAmountPerSize", type: "uint256" },
      { name: "shortTokenClaimableFundingAmountPerSize", type: "uint256" },
      { name: "increasedAtTime", type: "uint256" },
      { name: "decreasedAtTime", type: "uint256" },
    ],
  },
  {
    name: "flags",
    type: "tuple",
    components: [{ name: "isLong", type: "bool" }],
  },
] as const;

const readerAbi = [
  {
    type: "function",
    name: "getPosition",
    stateMutability: "view",
    inputs: [
      { name: "dataStore", type: "address" },
      { name: "key", type: "bytes32" },
    ],
    outputs: [{ type: "tuple", components: positionPropsComponents }],
  },
] as const;

export interface GmxSidePosition {
  sizeInUsd: bigint; // usd 1e30
  sizeUsd8: bigint; // usd 1e8
  collateralAmount: bigint; // collateral token units (USDC 6dec here)
}

export interface GmxOurPositions {
  long: GmxSidePosition;
  short: GmxSidePosition;
}

const EMPTY_SIDE: GmxSidePosition = {
  sizeInUsd: 0n,
  sizeUsd8: 0n,
  collateralAmount: 0n,
};

// Reads both sides in two calls pinned to the sampled block. An empty slot
// returns zeroed numbers (no position open) — same convention as upstream's
// Reader.getPosition use in sdk/src/protocols/gmx.ts.
export async function readGmxOurPositions(
  pc: PublicClient,
  a: GmxLaneAddrs,
  owner: Address,
  blockNumber: bigint,
): Promise<GmxOurPositions> {
  const read = async (isLong: boolean): Promise<GmxSidePosition> => {
    const pos = (await pc.readContract({
      address: a.reader,
      abi: readerAbi,
      functionName: "getPosition",
      args: [
        a.dataStore,
        gmxPositionKey(owner, a.market, a.shortToken, isLong),
      ],
      blockNumber,
    })) as {
      numbers: { sizeInUsd: bigint; collateralAmount: bigint };
    };
    if (pos.numbers.sizeInUsd <= 0n) return EMPTY_SIDE;
    return {
      sizeInUsd: pos.numbers.sizeInUsd,
      sizeUsd8: pos.numbers.sizeInUsd / 10n ** 22n,
      collateralAmount: pos.numbers.collateralAmount,
    };
  };
  const [long, short] = await Promise.all([read(true), read(false)]);
  return { long, short };
}

// acceptablePrice bound for a decrease (close) order: a loose sanity clip
// around fair in the fill direction — the basis is already captured, the
// bound only rejects a fill wildly off the feed. Long close executes when
// index >= acceptable; short close when index <= acceptable.
export function decreaseAcceptablePrice(args: {
  fairUsd8: bigint;
  indexDecimals: number;
  isLong: boolean;
  slipBps: bigint;
}): bigint {
  const fairGmx = args.fairUsd8 * 10n ** BigInt(22 - args.indexDecimals);
  return args.isLong
    ? (fairGmx * (10_000n - args.slipBps)) / 10_000n
    : (fairGmx * (10_000n + args.slipBps)) / 10_000n;
}

// ---- the gate ----------------------------------------------------------------

export interface GmxLaneKnobs {
  edgeBps: bigint;
  headroomBps: bigint;
  maxOrderUsd8: bigint;
  minOrderUsd8: bigint;
  maxLeverage: bigint; // *1e0, e.g. 2n
  maxPositionUsd8: bigint;
  delayBps: bigint; // flat keeper-delay drift cost
  execFeeUsd8: bigint; // fee converted at the runner's ETH/USD mark
}

export const DEFAULT_GMX_LANE_KNOBS: GmxLaneKnobs = {
  edgeBps: 15n,
  headroomBps: 200n,
  maxOrderUsd8: 25_000n * 100_000_000n,
  minOrderUsd8: 8_000n * 100_000_000n,
  maxLeverage: 2n,
  maxPositionUsd8: 50_000n * 100_000_000n,
  delayBps: 8n,
  execFeeUsd8: 25n * 100_000_000n, // ~0.008 ETH @ $3.1k per order leg
};

export interface GmxPlan {
  isLong: boolean;
  sizeUsd8: bigint;
  collateralUsd8: bigint;
  edgeBps: bigint;
  costBps: bigint;
  freeSideUsd8: bigint;
  markDevBps: bigint;
  // acceptablePrice bound expressed against the fair feed net of the full
  // round-trip cost, gmx price units: a fill only lands while the measured
  // basis is still worth more than it costs to open AND close.
  acceptablePrice: bigint;
  sizeDeltaUsd: bigint; // usd 1e30
  collateralAmount: bigint; // USDC units
}

export interface GmxGateResult {
  plan: GmxPlan | null;
  reason: string;
}

// Direction of the basis capture: when mock < fair the mark lags below the
// real market (a fast rally) — an executed long fills at the stale low mark
// while the position is worth fair: buy the lag. Symmetric for mock > fair
// (fast dump): short the lag. When mark == fair there is no edge to price.
export function planGmxOrder(args: {
  v: GmxVenueState;
  indexDecimals: number; // the index token's decimals (WETH=18 here)
  knobs?: Partial<GmxLaneKnobs>;
  usdcBalance: bigint; // USDC units (6 dec)
  ourLongUsd8: bigint; // our current position sizes (usd8), from Reader
  ourShortUsd8: bigint;
}): GmxGateResult {
  const k = { ...DEFAULT_GMX_LANE_KNOBS, ...(args.knobs ?? {}) };
  const v = args.v;
  if (v.markUsd8 <= 0n || v.fairUsd8 <= 0n) return { plan: null, reason: "dead-oracle" };
  if (v.markDevBps === 0n) return { plan: null, reason: "no-mark-fair-gap" };

  const isLong = v.markUsd8 < v.fairUsd8; // buy the side priced below fair
  const freeSide = isLong ? v.longFreeUsd8 : v.shortFreeUsd8;
  const ourSide = isLong ? args.ourLongUsd8 : args.ourShortUsd8;

  // Cost model, all in bps of notional:
  //   fee = flat exec fee as bps of the order's size, counted twice — opening
  //         the position carries one exec fee and closing it carries another,
  //         so the basis must clear the round trip, not just the entry.
  //   delay = flat keeper-latency drift (GMX_LANE_DELAY_BPS): the fill lands
  //           1-2 blocks after create, at the mock price then — the measured
  //           gap must outlive it, which this fixed charge stands in for.
  //   edge = the measured |mark - fair| gap itself; a fill at the stale mark
  //          captures it when the lag persists into the execute block.
  const feeUsd8 = k.execFeeUsd8 * 2n; // open + close
  const feeAt = (sizeUsd8: bigint): bigint => (feeUsd8 * 10_000n) / sizeUsd8;
  const edgeBps = v.markDevBps;
  const costAt = (sizeUsd8: bigint): bigint => feeAt(sizeUsd8) + k.delayBps + k.edgeBps;

  // Reject a gap that cannot beat the non-fee costs at any size, then floor
  // the order where the flat fee still leaves net > 0: size >= fee/(edge-cost).
  const nonFeeBps = k.delayBps + k.edgeBps;
  if (edgeBps <= nonFeeBps) return { plan: null, reason: "edge-under-delay" };
  const sizeMin = (feeUsd8 * 10_000n) / (edgeBps - nonFeeBps);
  let sizeUsd8 = sizeMin * 2n; // 2x the fee-clearing floor
  if (sizeUsd8 < k.minOrderUsd8) sizeUsd8 = k.minOrderUsd8;
  if (sizeUsd8 > k.maxOrderUsd8) sizeUsd8 = k.maxOrderUsd8;
  if (sizeUsd8 < sizeMin) return { plan: null, reason: "fee-dominates" };

  // Headroom: order must fit reserve cap with margin.
  const headroomNeed = (sizeUsd8 * k.headroomBps) / 10_000n;
  if (freeSide < sizeUsd8 + headroomNeed)
    return { plan: null, reason: "insufficient-reserve-headroom" };

  // Position cap on our own book.
  if (ourSide + sizeUsd8 > k.maxPositionUsd8)
    return { plan: null, reason: "position-cap" };

  // Collateral: leverage cap and wallet balance.
  const collateralUsd8 = sizeUsd8 / k.maxLeverage;
  const collateralAmount = collateralUsd8 / 100n; // usd8 -> USDC 6dec (1e8->1e6)
  if (collateralAmount <= 0n) return { plan: null, reason: "dust-collateral" };
  if (collateralAmount > args.usdcBalance)
    return { plan: null, reason: "insufficient-usdc" };

  // acceptablePrice: fair net of the total round-trip cost, in the fill
  // direction. The keeper fills at the execute-block mock price; if the mock
  // has caught up to fair by then, the basis is gone — the bound rejects any
  // fill that would not still clear open+close cost (long: fill must stay
  // below fair-cost; short: above fair+cost).
  // gmx price = usd * 10^(30-dec); fairUsd8 is usd*1e8, so scale by 10^(22-dec).
  const fairGmx = v.fairUsd8 * 10n ** BigInt(22 - args.indexDecimals);
  const costBps = costAt(sizeUsd8);
  const acceptablePrice = isLong
    ? (fairGmx * (10_000n - costBps)) / 10_000n
    : (fairGmx * (10_000n + costBps)) / 10_000n;

  return {
    plan: {
      isLong,
      sizeUsd8,
      collateralUsd8,
      edgeBps,
      costBps,
      freeSideUsd8: freeSide,
      markDevBps: v.markDevBps,
      acceptablePrice,
      sizeDeltaUsd: sizeUsd8 * 10n ** 22n, // usd8 -> usd 1e30
      collateralAmount,
    },
    reason: "ok",
  };
}
