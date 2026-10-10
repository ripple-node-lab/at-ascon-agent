// Unit tests for gmx-lane.ts — the order-tx calldata encoding and the
// basis-capture gate (cost model, headroom, size and collateral bounds).
// Run: node --import tsx --test example/agents/band-taker/gmx-lane.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, parseAbi } from "viem";
import {
  buildDecreaseTx,
  buildIncreaseTx,
  DEFAULT_GMX_LANE_ADDRS,
  DEFAULT_GMX_LANE_KNOBS,
  GMX_EXEC_FEE_WEI,
  planGmxOrder,
  type GmxVenueState,
} from "./gmx-lane.js";

const OWNER = "0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba" as const;
const A = DEFAULT_GMX_LANE_ADDRS;
const U8 = (usd: number) => BigInt(Math.round(usd)) * 100_000_000n;
const USD30 = (usd8: bigint) => usd8 * 10n ** 22n;

// A venue state mirroring the live segment: pool ~1.5k WETH + 4.25M USDC,
// caps ~$2.3M/$2.1M, OI ~$0.9M/side.
function venue(over: Partial<GmxVenueState> = {}): GmxVenueState {
  const fairUsd8 = U8(3_076);
  return {
    longOiUsd8: U8(910_000),
    longCapUsd8: U8(2_296_000),
    longFreeUsd8: U8(2_296_000 - 910_000),
    shortOiUsd8: U8(908_600),
    shortCapUsd8: U8(2_124_900),
    shortFreeUsd8: U8(2_124_900 - 908_600),
    markUsd8: fairUsd8,
    fairUsd8,
    markDevBps: 0n,
    poolLongUsd8: U8(4_590_000),
    poolShortUsd8: U8(4_249_801),
    gmSupply: 8_990_552n * 10n ** 18n,
    gmNavUsd8: 98_000_000n,
    blockNumber: 90_000n,
    ...over,
  };
}

test("buildIncreaseTx: multicall = sendWnt + sendTokens + createOrder, value=execFee", () => {
  const tx = buildIncreaseTx({
    owner: OWNER,
    addrs: A,
    sizeDeltaUsd: USD30(U8(20_000)),
    collateralAmount: 10_000_000_000n, // 10k USDC
    acceptablePrice: 3_100n * 10n ** 12n,
    isLong: true,
  });
  assert.equal(tx.to, A.exchangeRouter);
  assert.equal(tx.value, GMX_EXEC_FEE_WEI);
  const outer = decodeFunctionData({
    abi: parseAbi(["function multicall(bytes[])"]),
    data: tx.data,
  });
  const calls = outer.args[0] as `0x${string}`[];
  assert.equal(calls.length, 3);
  assert.ok(calls[0].startsWith("0x7d39aaf1")); // sendWnt
  assert.ok(calls[1].startsWith("0xe6d66ac8")); // sendTokens
  assert.ok(calls[2].startsWith("0xf59c48eb")); // createOrder
  // sendWnt carries only the exec fee (USDC collateral goes via sendTokens).
  const lc = (x: unknown) => String(x).toLowerCase();
  const sendWnt = decodeFunctionData({
    abi: parseAbi(["function sendWnt(address,uint256)"]),
    data: calls[0],
  });
  assert.equal(lc(sendWnt.args[0]), A.orderVault);
  assert.equal(sendWnt.args[1], GMX_EXEC_FEE_WEI);
  const sendTokens = decodeFunctionData({
    abi: parseAbi(["function sendTokens(address,address,uint256)"]),
    data: calls[1],
  });
  assert.equal(lc(sendTokens.args[0]), A.shortToken);
  assert.equal(lc(sendTokens.args[1]), A.orderVault);
  assert.equal(sendTokens.args[2], 10_000_000_000n);
});

test("buildDecreaseTx: no collateral leg, MarketDecrease params", () => {
  const tx = buildDecreaseTx({
    owner: OWNER,
    addrs: A,
    sizeDeltaUsd: USD30(U8(5_000)),
    collateralDeltaAmount: 0n,
    acceptablePrice: 3_000n * 10n ** 12n,
    isLong: false,
  });
  assert.equal(tx.value, GMX_EXEC_FEE_WEI);
  const calls = decodeFunctionData({
    abi: parseAbi(["function multicall(bytes[])"]),
    data: tx.data,
  }).args[0] as `0x${string}`[];
  assert.equal(calls.length, 2);
  assert.ok(calls[0].startsWith("0x7d39aaf1"));
  assert.ok(calls[1].startsWith("0xf59c48eb"));
});

test("planGmxOrder: mark==fair → no edge", () => {
  const r = planGmxOrder({
    v: venue(),
    indexDecimals: 18,
    usdcBalance: 100_000_000_000n,
    ourLongUsd8: 0n,
    ourShortUsd8: 0n,
  });
  assert.equal(r.plan, null);
  assert.equal(r.reason, "no-mark-fair-gap");
});

test("planGmxOrder: mark below fair → long plan, acceptablePrice above fair", () => {
  const fairUsd8 = U8(3_076);
  const markUsd8 = (fairUsd8 * 9_880n) / 10_000n; // -120bps lag (fast rally)
  const r = planGmxOrder({
    v: venue({ markUsd8, markDevBps: 120n }),
    indexDecimals: 18,
    usdcBalance: 500_000_000_000n,
    ourLongUsd8: 0n,
    ourShortUsd8: 0n,
  });
  assert.ok(r.plan, r.reason);
  const p = r.plan!;
  assert.equal(p.isLong, true);
  // long acceptablePrice = fair * (1 + acceptBps)
  const fairGmx = fairUsd8 * 10n ** 4n;
  const expected = (fairGmx * (10_000n + DEFAULT_GMX_LANE_KNOBS.acceptBps)) / 10_000n;
  assert.equal(p.acceptablePrice, expected);
});

test("planGmxOrder: tiny gap where the flat fee dominates is gated out", () => {
  // 20bps gap: the size needed for the $25 fee to fit under edge-delay-safety
  // exceeds the per-order cap → fee-dominates.
  const fairUsd8 = U8(3_076);
  const r = planGmxOrder({
    v: venue({ markUsd8: (fairUsd8 * 9_980n) / 10_000n, markDevBps: 20n }),
    indexDecimals: 18,
    usdcBalance: 100_000_000_000n,
    ourLongUsd8: 0n,
    ourShortUsd8: 0n,
  });
  assert.equal(r.plan, null);
  assert.equal(r.reason, "edge-under-delay");
});

test("planGmxOrder: edge that only just clears non-fee cost at huge size is gated", () => {
  // 25bps: size needed (~$1.25M) > maxOrder $25k → fee-dominates.
  const fairUsd8 = U8(3_076);
  const r = planGmxOrder({
    v: venue({ markUsd8: (fairUsd8 * 9_975n) / 10_000n, markDevBps: 25n }),
    indexDecimals: 18,
    usdcBalance: 1_000_000_000_000n,
    ourLongUsd8: 0n,
    ourShortUsd8: 0n,
  });
  assert.equal(r.plan, null);
  assert.equal(r.reason, "fee-dominates");
});

test("planGmxOrder: deep gap → short plan, acceptablePrice bound below fair", () => {
  const fairUsd8 = U8(3_076);
  const markUsd8 = (fairUsd8 * 10_120n) / 10_000n; // +120bps above fair (dump)
  const r = planGmxOrder({
    v: venue({ markUsd8, markDevBps: 120n }),
    indexDecimals: 18,
    usdcBalance: 500_000_000_000n, // 500k USDC
    ourLongUsd8: 0n,
    ourShortUsd8: 0n,
  });
  assert.ok(r.plan, r.reason);
  const p = r.plan!;
  assert.equal(p.isLong, false);
  assert.ok(p.sizeUsd8 >= DEFAULT_GMX_LANE_KNOBS.minOrderUsd8);
  assert.ok(p.sizeUsd8 <= DEFAULT_GMX_LANE_KNOBS.maxOrderUsd8);
  // short acceptablePrice = fair * (1 - acceptBps)
  const fairGmx = fairUsd8 * 10n ** 4n; // 1e8 usd8 → gmx 1e12
  const expected = (fairGmx * (10_000n - DEFAULT_GMX_LANE_KNOBS.acceptBps)) / 10_000n;
  assert.equal(p.acceptablePrice, expected);
  // collateral = size / leverage, in USDC units
  assert.equal(p.collateralAmount, p.sizeUsd8 / DEFAULT_GMX_LANE_KNOBS.maxLeverage / 100n);
});

test("planGmxOrder: reserve headroom gate", () => {
  const fairUsd8 = U8(3_076);
  const r = planGmxOrder({
    // long side nearly full: free < size + 2% margin
    v: venue({
      markUsd8: (fairUsd8 * 9_880n) / 10_000n,
      markDevBps: 120n,
      longFreeUsd8: U8(5_000),
    }),
    indexDecimals: 18,
    usdcBalance: 500_000_000_000n,
    ourLongUsd8: 0n,
    ourShortUsd8: 0n,
  });
  assert.equal(r.plan, null);
  assert.equal(r.reason, "insufficient-reserve-headroom");
});

test("planGmxOrder: position cap and usdc balance gates", () => {
  const fairUsd8 = U8(3_076);
  const v = venue({ markUsd8: (fairUsd8 * 10_120n) / 10_000n, markDevBps: 120n });
  const capped = planGmxOrder({
    v,
    indexDecimals: 18,
    usdcBalance: 500_000_000_000n,
    ourLongUsd8: 0n,
    ourShortUsd8: 60_000n * 100_000_000n, // already over the 50k cap
  });
  assert.equal(capped.plan, null);
  assert.equal(capped.reason, "position-cap");
  const broke = planGmxOrder({
    v,
    indexDecimals: 18,
    usdcBalance: 1_000_000_000n, // 1k USDC — below size/2 collateral
    ourLongUsd8: 0n,
    ourShortUsd8: 0n,
  });
  assert.equal(broke.plan, null);
  assert.equal(broke.reason, "insufficient-usdc");
});
