// gmx-watch.ts — read-only capacity monitor for the GMX ETH_USD perp venue.
//
// The venue's reserve caps are enforced per side against the collateral-token
// pool (MarketUtils.validateOpenInterestReserve), and on this devnet one flow
// account fills both sides of the book at the cap — every increase since has
// cancelled with InsufficientReserve. This watcher exists to notice if that
// changes: it samples the DataStore per block and reports (a) either side's
// reserve headroom opening past a threshold, (b) the flow account's position
// decreasing, (c) the mock oracle deviating from the fair feed past a threshold.
//
// Read-only: every call is an eth_call pinned to the sampled block; nothing here
// ever signs or sends a transaction. All USD values are usd8 (USD * 1e8).
//
// Env (all optional unless noted):
//   GMX_WATCH               "1" enables, default "0" — OFF unless asked for.
//   GMX_WATCH_ADDRS         JSON override of the contract set below (venues and
//                           feeds rotate between operator segments), e.g.
//                           {"dataStore":"0x..","market":"0x..",...}.
//   GMX_WATCH_MIN_FREE_USD  headroom threshold per side in USD, default 50000.
//   GMX_WATCH_DEVIATION_BPS mark-vs-fair alert threshold in bps, default 25.
//   GMX_WATCH_FLOW_ACCOUNT  the account whose positions are tracked,
//                           default the observed flow account below.
//   GMX_WATCH_FLOW_DROP_USD flow-position drop epsilon in USD, default 1000 —
//                           above price-drift noise for the tracked sizes;
//                           capacity-relevant closes are far larger.
//
// Event shape (emitted per triggered sample, edge-triggered):
//   { event: "gmx-watch", block, reasons: [...], fairUsd8, mockUsd8, devBps,
//     longOiUsd8, longCapUsd8, longFreeUsd8, shortOiUsd8, shortCapUsd8,
//     shortFreeUsd8, flowLongTokens, flowLongUsd8, flowShortUsd8,
//     fundingPerHourBpsE6, fundingModeled }

import { encodeAbiParameters, keccak256, parseAbi } from "viem";
import type { Address, Hex, PublicClient } from "viem";
import {
  amountToUsd8,
  deviationBps,
  fundingPerHourBpsE6,
  gmxPriceToUsd8,
  reserveCapUsd8,
  usd1e30ToUsd8,
  watchReasons,
  watchThresholds,
  type WatchReason,
  type WatchState,
  type WatchThresholdSpec,
} from "./gmx-watch-math.js";

// ---- DataStore key derivation (Keys.sol conventions) ------------------------

const hashString = (s: string): Hex =>
  keccak256(encodeAbiParameters([{ type: "string" }], [s]));

const OPEN_INTEREST = hashString("OPEN_INTEREST");
const OPEN_INTEREST_IN_TOKENS = hashString("OPEN_INTEREST_IN_TOKENS");
const POOL_AMOUNT = hashString("POOL_AMOUNT");
const OPEN_INTEREST_RESERVE_FACTOR = hashString("OPEN_INTEREST_RESERVE_FACTOR");
const SAVED_FUNDING_FACTOR_PER_SECOND = hashString(
  "SAVED_FUNDING_FACTOR_PER_SECOND",
);
// Configured model rate: >0 means the deployment models funding at all, so a
// zero saved rate is "balanced book" rather than "no funding model".
const FUNDING_INCREASE_FACTOR_PER_SECOND = hashString(
  "FUNDING_INCREASE_FACTOR_PER_SECOND",
);

// Keys.openInterestKey / openInterestInTokensKey: (market, collateral, isLong).
const key3 = (base: Hex, market: Address, token: Address, isLong: boolean): Hex =>
  keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "address" },
        { type: "address" },
        { type: "bool" },
      ],
      [base, market, token, isLong],
    ),
  );
const key2Bool = (base: Hex, market: Address, isLong: boolean): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "address" }, { type: "bool" }],
      [base, market, isLong],
    ),
  );
const key2 = (base: Hex, market: Address, token: Address): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "address" }, { type: "address" }],
      [base, market, token],
    ),
  );
const key1 = (base: Hex, market: Address): Hex =>
  keccak256(
    encodeAbiParameters([{ type: "bytes32" }, { type: "address" }], [
      base,
      market,
    ]),
  );

const dsAbi = parseAbi([
  "function getUint(bytes32 key) view returns (uint256)",
  "function getInt(bytes32 key) view returns (int256)",
]);
const mockProviderAbi = parseAbi([
  "function prices(address token) view returns (uint256 min, uint256 max, bool set)",
]);
const feedAbi = parseAbi([
  "function latestAnswer() view returns (int256)",
]);

const positionTupleComponents = [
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
// The nested tuple return is declared structurally (parseAbi can't inline it).
const readerPositionsAbi = [
  {
    type: "function",
    name: "getAccountPositions",
    stateMutability: "view",
    inputs: [
      { name: "dataStore", type: "address" },
      { name: "account", type: "address" },
      { name: "start", type: "uint256" },
      { name: "end", type: "uint256" },
    ],
    outputs: [{ type: "tuple[]", components: positionTupleComponents }],
  },
] as const;

// Positions are read in pages of this size; a full page triggers the next.
const POSITIONS_PAGE = 50n;

// ---- config ----------------------------------------------------------------

export interface GmxWatchAddrs {
  dataStore: Address;
  reader: Address;
  market: Address;
  indexToken: Address; // WETH — what longs are denominated in
  indexDecimals: number;
  longToken: Address; // pool token backing longs (WETH here)
  longDecimals: number;
  shortToken: Address; // pool token backing shorts (USDC)
  shortDecimals: number;
  mockOracle: Address; // MockOracleProvider the keeper reads
  feed: Address; // AggregatorV3 fair feed for the index token
  flowAccount: Address; // account whose positions are tracked
}

export const DEFAULT_GMX_WATCH_ADDRS: GmxWatchAddrs = {
  dataStore: "0xbA0F2E2Cfc4B4b8c3711A4bE3a41AEfB5F1628b8",
  reader: "0xf7Df97313a987cE2951C7F7BE71f28Ad665EdC3C",
  market: "0xa6bA738f27c1c05f591794aAc13836Fa6c10D0Fd",
  indexToken: "0x4806ddDB48da9285EED230C907075861a50A75f4",
  indexDecimals: 18,
  longToken: "0x4806ddDB48da9285EED230C907075861a50A75f4",
  longDecimals: 18,
  shortToken: "0x04370d7F67549867eB93427B453FF5F6ceb0A27A",
  shortDecimals: 6,
  mockOracle: "0x3b8dC14c68cD8670DE5E4fa7Ae604701CAC5495c",
  feed: "0x5db74f07708fad92eccf761a4b8bd4d1d8b0fc79",
  flowAccount: "0xc2F93dd0f3c06e1cCa2b3148c1fD7aD61DdDADcD",
};

export interface GmxWatchEvent {
  reasons: WatchReason[];
  state: WatchState;
  fairUsd8: bigint;
  mockUsd8: bigint;
  fundingPerHourBpsE6: bigint;
  // Whether the deployment models funding (increaseFactorPerSecond > 0) —
  // distinguishes "balanced book" from "no funding model" on a zero rate.
  fundingModeled: boolean;
  // Flow sizes in raw USD*1e8 for the event body (long shown in USD terms too,
  // using the block's mark — the trigger tracks tokens, this is for humans).
  flowLongUsd8: bigint;
  flowShortUsd8: bigint;
}

export interface GmxWatcher {
  // Reads the venue at `blockNumber`; returns an event when any trigger fired
  // (first call always returns one with reason "init"), null otherwise.
  sample(blockNumber: bigint): Promise<GmxWatchEvent | null>;
}

export function createGmxWatcher(
  pc: PublicClient,
  addrs: GmxWatchAddrs,
  spec: WatchThresholdSpec,
): GmxWatcher {
  let prev: WatchState | null = null;

  async function sample(blockNumber: bigint): Promise<GmxWatchEvent | null> {
    const at = { blockNumber } as const;
    const a = addrs;
    const [
      oiTokLongL,
      oiTokLongS,
      oiUsdShortL,
      oiUsdShortS,
      poolLong,
      poolShort,
      factorLong,
      factorShort,
      savedFunding,
      fairRaw,
      mockIndex,
      mockLong,
      mockShort,
      fundingIncrease,
      firstPositionsPage,
    ] = await Promise.all([
      // Longs reserve index-token open interest * index price; shorts reserve
      // USD open interest. Both sums span the two collateral-keyed cells.
      pc.readContract({
        address: a.dataStore,
        abi: dsAbi,
        functionName: "getUint",
        args: [key3(OPEN_INTEREST_IN_TOKENS, a.market, a.longToken, true)],
        ...at,
      }),
      pc.readContract({
        address: a.dataStore,
        abi: dsAbi,
        functionName: "getUint",
        args: [key3(OPEN_INTEREST_IN_TOKENS, a.market, a.shortToken, true)],
        ...at,
      }),
      pc.readContract({
        address: a.dataStore,
        abi: dsAbi,
        functionName: "getUint",
        args: [key3(OPEN_INTEREST, a.market, a.longToken, false)],
        ...at,
      }),
      pc.readContract({
        address: a.dataStore,
        abi: dsAbi,
        functionName: "getUint",
        args: [key3(OPEN_INTEREST, a.market, a.shortToken, false)],
        ...at,
      }),
      pc.readContract({
        address: a.dataStore,
        abi: dsAbi,
        functionName: "getUint",
        args: [key2(POOL_AMOUNT, a.market, a.longToken)],
        ...at,
      }),
      pc.readContract({
        address: a.dataStore,
        abi: dsAbi,
        functionName: "getUint",
        args: [key2(POOL_AMOUNT, a.market, a.shortToken)],
        ...at,
      }),
      pc.readContract({
        address: a.dataStore,
        abi: dsAbi,
        functionName: "getUint",
        args: [key2Bool(OPEN_INTEREST_RESERVE_FACTOR, a.market, true)],
        ...at,
      }),
      pc.readContract({
        address: a.dataStore,
        abi: dsAbi,
        functionName: "getUint",
        args: [key2Bool(OPEN_INTEREST_RESERVE_FACTOR, a.market, false)],
        ...at,
      }),
      pc.readContract({
        address: a.dataStore,
        abi: dsAbi,
        functionName: "getInt",
        args: [key1(SAVED_FUNDING_FACTOR_PER_SECOND, a.market)],
        ...at,
      }),
      pc.readContract({
        address: a.feed,
        abi: feedAbi,
        functionName: "latestAnswer",
        ...at,
      }),
      pc.readContract({
        address: a.mockOracle,
        abi: mockProviderAbi,
        functionName: "prices",
        args: [a.indexToken],
        ...at,
      }),
      pc.readContract({
        address: a.mockOracle,
        abi: mockProviderAbi,
        functionName: "prices",
        args: [a.longToken],
        ...at,
      }),
      pc.readContract({
        address: a.mockOracle,
        abi: mockProviderAbi,
        functionName: "prices",
        args: [a.shortToken],
        ...at,
      }),
      pc.readContract({
        address: a.dataStore,
        abi: dsAbi,
        functionName: "getUint",
        args: [key1(FUNDING_INCREASE_FACTOR_PER_SECOND, a.market)],
        ...at,
      }),
      pc.readContract({
        address: a.reader,
        abi: readerPositionsAbi,
        functionName: "getAccountPositions",
        args: [a.dataStore, a.flowAccount, 0n, POSITIONS_PAGE],
        ...at,
      }),
    ]);

    // Positions page until a short page — a tracked-market position beyond the
    // first page would otherwise read as zero and mask real decreases.
    const positions = [...firstPositionsPage];
    for (
      let start = POSITIONS_PAGE;
      positions.length === Number(start);
      start += POSITIONS_PAGE
    ) {
      const page = await pc.readContract({
        address: a.reader,
        abi: readerPositionsAbi,
        functionName: "getAccountPositions",
        args: [a.dataStore, a.flowAccount, start, start + POSITIONS_PAGE],
        ...at,
      });
      positions.push(...page);
      if (page.length < Number(POSITIONS_PAGE)) break;
    }

    const fairUsd8 = fairRaw;
    // The keeper feeds min=max per token; use max for reserved-longs (the
    // contract's bound) and min for each pool token's value (its bound),
    // matching validateOpenInterestReserve's getPoolUsdWithoutPnl(...,
    // maximize=false). indexToken and longToken coincide on this market but
    // are priced separately so ADDRS can track a market where they differ.
    const indexMaxUsd8 = gmxPriceToUsd8(mockIndex[1], a.indexDecimals);
    const longMinUsd8 = gmxPriceToUsd8(mockLong[0], a.longDecimals);
    const shortMinUsd8 = gmxPriceToUsd8(mockShort[0], a.shortDecimals);

    const longOiTokens = oiTokLongL + oiTokLongS;
    const shortOiUsd8 = usd1e30ToUsd8(oiUsdShortL + oiUsdShortS);
    const longOiUsd8 = amountToUsd8(longOiTokens, a.indexDecimals, indexMaxUsd8);
    const poolLongUsd8 = amountToUsd8(poolLong, a.longDecimals, longMinUsd8);
    const poolShortUsd8 = amountToUsd8(poolShort, a.shortDecimals, shortMinUsd8);

    const longCapUsd8 = reserveCapUsd8(poolLongUsd8, factorLong);
    const shortCapUsd8 = reserveCapUsd8(poolShortUsd8, factorShort);
    const state: WatchState = {
      long: {
        oiUsd8: longOiUsd8,
        capUsd8: longCapUsd8,
        freeUsd8: longCapUsd8 - longOiUsd8,
      },
      short: {
        oiUsd8: shortOiUsd8,
        capUsd8: shortCapUsd8,
        freeUsd8: shortCapUsd8 - shortOiUsd8,
      },
      markDevBps: deviationBps(indexMaxUsd8, fairUsd8),
      flowLongTokens: 0n,
      flowShortUsd8: 0n,
    };

    // Flow account: per-side size in the price-stable unit for triggers, plus a
    // USD rendering for the payload.
    let flowLongUsd8 = 0n;
    let flowShortUsd8 = 0n;
    for (const pos of positions) {
      if (pos.numbers.sizeInUsd === 0n) continue;
      if (pos.addresses.market.toLowerCase() !== a.market.toLowerCase()) continue;
      if (pos.flags.isLong) {
        state.flowLongTokens += pos.numbers.sizeInTokens;
        flowLongUsd8 += usd1e30ToUsd8(pos.numbers.sizeInUsd);
      } else {
        state.flowShortUsd8 += usd1e30ToUsd8(pos.numbers.sizeInUsd);
        flowShortUsd8 += usd1e30ToUsd8(pos.numbers.sizeInUsd);
      }
    }

    // Recompute per-sample thresholds at the block's live index price so the
    // long-side USD epsilon tracks the market; the spec's indexUsd8 is only
    // the fallback when the oracle price is dead.
    const th = watchThresholds({
      ...spec,
      indexUsd8: indexMaxUsd8 > 0n ? indexMaxUsd8 : spec.indexUsd8,
    });
    const reasons = watchReasons(prev, state, th);
    prev = state;
    if (reasons.length === 0) return null;
    return {
      reasons,
      state,
      fairUsd8,
      mockUsd8: indexMaxUsd8,
      fundingPerHourBpsE6: fundingPerHourBpsE6(savedFunding),
      fundingModeled: fundingIncrease > 0n,
      flowLongUsd8,
      flowShortUsd8,
    };
  }

  return { sample };
}
