// Unit tests for gmx-lane.ts — the order-tx calldata encoding and the
// basis-capture gate (cost model, headroom, size and collateral bounds).
// Run: node --import tsx --test example/agents/band-taker/gmx-lane.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import {
  buildCancelTx,
  buildDecreaseTx,
  buildIncreaseTx,
  DEFAULT_GMX_LANE_ADDRS,
  DEFAULT_GMX_LANE_KNOBS,
  GMX_EXEC_FEE_WEI,
  gmxCancelDecision,
  gmxOrderKeyFromReceipt,
  GMX_ORDER_CREATED_TOPIC,
  ORDER_TYPE,
  planGmxOrder,
  readGmxVenue,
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
  // createOrder: orderType sits at body word 10 (see decrease test layout).
  const incBody = calls[2].slice(10);
  assert.equal(
    BigInt("0x" + incBody.slice(64 * 10, 64 * 11)),
    2n, // MarketIncrease
  );
});

test("ORDER_TYPE matches the GMX enum (sdk gmx.ts: Increase=2, Decrease=4)", () => {
  assert.equal(ORDER_TYPE.MarketSwap, 0);
  assert.equal(ORDER_TYPE.MarketIncrease, 2);
  assert.equal(ORDER_TYPE.MarketDecrease, 4);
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

test("buildDecreaseTx: collateralDeltaAmount reaches the encoded params", () => {
  const tx = buildDecreaseTx({
    owner: OWNER,
    addrs: A,
    sizeDeltaUsd: USD30(U8(5_000)),
    collateralDeltaAmount: 3_000_000_000n, // 3k USDC withdrawn on partial close
    acceptablePrice: 3_000n * 10n ** 12n,
    isLong: true,
  });
  const calls = decodeFunctionData({
    abi: parseAbi(["function multicall(bytes[])"]),
    data: tx.data,
  }).args[0] as `0x${string}`[];
  // createOrder call #2: strip the 4-byte selector; body words:
  //   w0 = params-tuple ptr → params at w1. The numbers tuple is all-static
  //   so it is inlined in the head: w1 = addresses ptr, w2 = sizeDeltaUsd,
  //   w3 = initialCollateralDeltaAmount, ..., w10 = orderType.
  const body = calls[1].slice(10);
  const word = (i: number) => BigInt("0x" + body.slice(64 * i, 64 * (i + 1)));
  assert.equal(word(3), 3_000_000_000n);
  assert.equal(word(10), 4n); // orderType = MarketDecrease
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

test("planGmxOrder: mark below fair → long plan, acceptablePrice = fair - cost", () => {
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
  // long acceptablePrice = fair * (1 - costBps): a fill above fair-cost is
  // a guaranteed loss, so the bound sits BELOW fair, not above it.
  const fairGmx = fairUsd8 * 10n ** 4n;
  const expected = (fairGmx * (10_000n - p.costBps)) / 10_000n;
  assert.equal(p.acceptablePrice, expected);
  assert.ok(p.acceptablePrice < fairGmx);
});

test("planGmxOrder: tiny gap where the flat fee dominates is gated out", () => {
  // 20bps gap: under the round-trip fee the edge can't cover delay+safety at
  // all → edge-under-delay.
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
  // 25bps: round-trip size needed (~$2.5M) > maxOrder $25k → fee-dominates.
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

test("planGmxOrder: deep gap → short plan, acceptablePrice bound above fair", () => {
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
  // short acceptablePrice = fair * (1 + costBps): a fill below fair+cost
  // cannot clear the round trip.
  const fairGmx = fairUsd8 * 10n ** 4n; // 1e8 usd8 → gmx 1e12
  const expected = (fairGmx * (10_000n + p.costBps)) / 10_000n;
  assert.equal(p.acceptablePrice, expected);
  assert.ok(p.acceptablePrice > fairGmx);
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

// ---- readGmxVenue: oracle provider resolution -------------------------------
//
// The pinned mockOracle can go stale two ways: the contract dies (reads fail)
// or it survives with frozen prices (reads succeed against a provider the
// keeper no longer uses). readGmxVenue resolves the provider via the
// DataStore's ORACLE_PROVIDER_FOR_TOKEN entry on every read, so both cases
// recover without a code change. These tests drive that path with a stub
// PublicClient.

const LIVE_PROVIDER = "0x1111111111111111111111111111111111111111" as Address;
const DEAD_PROVIDER = "0x2222222222222222222222222222222222222222" as Address;

interface StubOpts {
  pinnedFails?: boolean;
  resolvedAddress?: Address | "revert";
  pricesByProvider?: Record<string, bigint>;
}

function stubClient(a: typeof A, opts: StubOpts): {
  pc: PublicClient;
  seen: string[];
} {
  const seen: string[] = [];
  const pc = {
    readContract: async (args: {
      address: Address;
      functionName: string;
      args?: readonly unknown[];
    }) => {
      seen.push(`${args.functionName}@${args.address.toLowerCase()}`);
      if (args.functionName === "getUint" || args.functionName === "getInt") {
        return 0n;
      }
      if (args.functionName === "getAddress") {
        if (opts.resolvedAddress === "revert") throw new Error("revert");
        return opts.resolvedAddress ?? LIVE_PROVIDER;
      }
      if (args.functionName === "prices") {
        const addr = args.address.toLowerCase();
        if (addr === a.mockOracle.toLowerCase() && opts.pinnedFails) {
          throw new Error("execution reverted");
        }
        const px = opts.pricesByProvider?.[addr] ?? 3_000n * 10n ** 12n;
        return [px, px, true] as const;
      }
      if (args.functionName === "latestAnswer") return 3_000_00000000n;
      if (args.functionName === "totalSupply") return 1_000_000n * 10n ** 18n;
      throw new Error(`unexpected call ${args.functionName}`);
    },
  } as unknown as PublicClient;
  return { pc, seen };
}

const LANE_A = {
  ...A,
  mockOracle: DEAD_PROVIDER,
  oracle: A.oracle ?? ("0x3333333333333333333333333333333333333333" as Address),
};

test("readGmxVenue: pinned mockOracle dead → resolved provider answers", async () => {
  const { pc, seen } = stubClient(LANE_A, { pinnedFails: true });
  const v = await readGmxVenue(pc, LANE_A, 100n);
  assert.equal(v.markUsd8, U8(3_000));
  // prices() went to the resolved provider, not the pinned one.
  assert.ok(
    seen.some((s) => s === `prices@${LIVE_PROVIDER}`),
    `expected prices read on ${LIVE_PROVIDER}, got: ${seen.join(", ")}`,
  );
  assert.ok(!seen.some((s) => s.includes(DEAD_PROVIDER)));
});

test("readGmxVenue: pinned still answers but keeper moved → resolved wins", async () => {
  // Silent rotation: the stale provider keeps returning frozen prices.
  const { pc, seen } = stubClient(LANE_A, {
    pricesByProvider: {
      [DEAD_PROVIDER]: 2_000n * 10n ** 12n,
      [LIVE_PROVIDER]: 3_100n * 10n ** 12n,
    },
  });
  const v = await readGmxVenue(pc, LANE_A, 100n);
  assert.equal(v.markUsd8, U8(3_100)); // resolved, not the frozen 2,000
  assert.ok(!seen.some((s) => s.includes(DEAD_PROVIDER)));
});

test("readGmxVenue: resolution revert → falls back to pinned mockOracle", async () => {
  const { pc, seen } = stubClient(LANE_A, {
    resolvedAddress: "revert",
    pricesByProvider: { [DEAD_PROVIDER]: 2_500n * 10n ** 12n },
  });
  const v = await readGmxVenue(pc, LANE_A, 100n);
  assert.equal(v.markUsd8, U8(2_500));
  assert.ok(seen.some((s) => s === `prices@${DEAD_PROVIDER}`));
});

// Regression suite for the transposed-hex default: these tests pin the real
// devnet EventEmitter address, so a wrong literal in
// DEFAULT_GMX_LANE_ADDRS.eventEmitter fails here instead of silently
// skipping every cancel. The first bug shipped BECAUSE no test passed a
// deployed-address receipt through gmxOrderKeyFromReceipt.
const DEPLOYED_EMITTER = "0x7c6f8b352b4f6844ddbda01adbee825ec6c94649";
const KEY1 =
  "0xdfdf67e8aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;
const KEY2 =
  "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as const;

function orderCreatedLog(address: string, key: Hex) {
  return {
    address,
    topics: [
      "0x0000000000000000000000000000000000000000000000000000000000000000",
      GMX_ORDER_CREATED_TOPIC,
      key,
    ] as const,
  };
}

test("gmxOrderKeyFromReceipt: deployed EventEmitter address extracts the key", () => {
  assert.equal(
    gmxOrderKeyFromReceipt([orderCreatedLog(DEPLOYED_EMITTER, KEY1)], A.eventEmitter),
    KEY1,
  );
});

test("gmxOrderKeyFromReceipt: case-insensitive emitter match", () => {
  // On-chain receipt carries the checksummed casing; defaults/tests may
  // differ in case — the compare must be case-insensitive both ways.
  const checksummed = "0x7c6F8b352B4f6844DdbdA01AdBEE825ec6C94649";
  assert.equal(
    gmxOrderKeyFromReceipt([orderCreatedLog(checksummed, KEY1)], A.eventEmitter),
    KEY1,
  );
  assert.equal(
    gmxOrderKeyFromReceipt(
      [orderCreatedLog(DEPLOYED_EMITTER, KEY1)],
      checksummed as Address,
    ),
    KEY1,
  );
});

test("gmxOrderKeyFromReceipt: wrong emitter is skipped", () => {
  assert.equal(
    gmxOrderKeyFromReceipt(
      [orderCreatedLog("0x000000000000000000000000000000000000dead", KEY1)],
      A.eventEmitter,
    ),
    null,
  );
});

test("gmxOrderKeyFromReceipt: empty logs and no OrderCreated → null", () => {
  assert.equal(gmxOrderKeyFromReceipt([], A.eventEmitter), null);
  const otherTopic =
    "0x1111111111111111111111111111111111111111111111111111111111111111" as const;
  assert.equal(
    gmxOrderKeyFromReceipt(
      [
        {
          address: DEPLOYED_EMITTER,
          topics: [
            "0x0000000000000000000000000000000000000000000000000000000000000000",
            otherTopic,
            KEY1,
          ] as const,
        },
      ],
      A.eventEmitter,
    ),
    null,
  );
});

test("gmxOrderKeyFromReceipt: OrderCreated at wrong topic position → null", () => {
  // The keeper indexes orders by topics[1]==OrderCreated + key at topics[2].
  // A log with the topic at position 0 (no key slot) must not be picked up.
  const mispositioned = {
    address: DEPLOYED_EMITTER,
    topics: [GMX_ORDER_CREATED_TOPIC, KEY1] as const,
  };
  assert.equal(
    gmxOrderKeyFromReceipt([mispositioned], A.eventEmitter),
    null,
  );
});

test("gmxOrderKeyFromReceipt: OrderCreated without topics[2] → null", () => {
  const noKey = {
    address: DEPLOYED_EMITTER,
    topics: [
      "0x0000000000000000000000000000000000000000000000000000000000000000",
      GMX_ORDER_CREATED_TOPIC,
    ] as const,
  };
  assert.equal(gmxOrderKeyFromReceipt([noKey], A.eventEmitter), null);
});

test("gmxOrderKeyFromReceipt: finds the key among unrelated logs", () => {
  const noise = {
    address: "0x000000000000000000000000000000000000beef",
    topics: [
      "0x2222222222222222222222222222222222222222222222222222222222222222",
      "0x3333333333333333333333333333333333333333333333333333333333333333",
      KEY2,
    ] as const,
  };
  const after = {
    address: DEPLOYED_EMITTER,
    topics: [
      "0x4444444444444444444444444444444444444444444444444444444444444444",
      "0x5555555555555555555555555555555555555555555555555555555555555555",
      KEY2,
    ] as const,
  };
  assert.equal(
    gmxOrderKeyFromReceipt(
      [noise, orderCreatedLog(DEPLOYED_EMITTER, KEY1), after],
      A.eventEmitter,
    ),
    KEY1,
  );
});

test("gmxOrderKeyFromReceipt: multiple OrderCreated logs → first key wins", () => {
  assert.equal(
    gmxOrderKeyFromReceipt(
      [
        orderCreatedLog(DEPLOYED_EMITTER, KEY1),
        orderCreatedLog(DEPLOYED_EMITTER, KEY2),
      ],
      A.eventEmitter,
    ),
    KEY1,
  );
});

test("buildCancelTx: cancelOrder(key) to ExchangeRouter, zero value", () => {
  const tx = buildCancelTx({ addrs: A, key: KEY1 });
  assert.equal(tx.to, A.exchangeRouter);
  assert.equal(tx.value, 0n);
  const decoded = decodeFunctionData({
    abi: parseAbi(["function cancelOrder(bytes32)"]),
    data: tx.data,
  });
  assert.equal(decoded.functionName, "cancelOrder");
  assert.equal(decoded.args[0], KEY1);
});

// gmxCancelDecision: the whole skip/cancel surface the runner logs.
test("gmxCancelDecision: null receipt → skip no-receipt", () => {
  assert.deepEqual(gmxCancelDecision(null, A.eventEmitter), {
    kind: "skip",
    reason: "no-receipt",
  });
});

test("gmxCancelDecision: receipt without OrderCreated → skip no-order-created-log", () => {
  // Reverted create: receipt exists but the emitter logged nothing.
  assert.deepEqual(gmxCancelDecision({ logs: [] }, A.eventEmitter), {
    kind: "skip",
    reason: "no-order-created-log",
  });
  // Wrong-emitter OrderCreated (e.g. a different venue's event in the same tx).
  assert.deepEqual(
    gmxCancelDecision(
      { logs: [orderCreatedLog("0x000000000000000000000000000000000000dead", KEY1)] },
      A.eventEmitter,
    ),
    { kind: "skip", reason: "no-order-created-log" },
  );
});

test("gmxCancelDecision: receipt with OrderCreated → cancel with the key", () => {
  assert.deepEqual(
    gmxCancelDecision(
      { logs: [orderCreatedLog(DEPLOYED_EMITTER, KEY1)] },
      A.eventEmitter,
    ),
    { kind: "cancel", key: KEY1 },
  );
});

test("gmxCancelDecision: OrderCreated topic misplaced → still skip, not cancel", () => {
  const mispositioned = {
    address: DEPLOYED_EMITTER,
    topics: [GMX_ORDER_CREATED_TOPIC, KEY1] as const,
  };
  assert.deepEqual(
    gmxCancelDecision({ logs: [mispositioned] }, A.eventEmitter),
    { kind: "skip", reason: "no-order-created-log" },
  );
});
