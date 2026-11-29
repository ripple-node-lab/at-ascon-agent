import assert from "node:assert/strict";
import test from "node:test";

process.env.ERIS_LOCAL_DEPLOY = "1";

const { redemptionModule, resetRedemptionModuleForTest } = await import("../example/agents/at/agent.js");

const EUSD = (n: number) => BigInt(n) * 10n ** 18n;
const USDC = (n: number) => BigInt(n) * 10n ** 6n;

function obs(args: { discountBps: number; price: number; usdc: bigint; defaultFeeWei?: string }) {
  return {
    kind: "observation",
    round: 100,
    blockNumber: "100",
    blocksRemaining: 100,
    enabledProtocols: [] as string[],
    fairPriceUsdcPerWeth: 3_000,
    balances: { ethWei: "0", wethWei: "0", usdcUnits: args.usdc.toString() },
    competition: { maxCompetitorPriorityFeeWei: "0", recentRevertRate: 0 },
    limits: {
      defaultPriorityFeePerGasWei: args.defaultFeeWei ?? "1",
      maxPriorityFeePerGasWei: "1000000000000000000",
    },
    protocols: {
      liquity: {
        marketQuoted: true,
        marketPriceUsdc: args.price,
        discountBps: args.discountBps,
        redemptionRateBps: 50,
        redemptionEdgeBps: args.discountBps - 50,
        eusdBalanceWei: "0",
        suggestedGasReserveWei: "0",
        poolReserves: { eusd: EUSD(100_000).toString(), usdc: USDC(100_000).toString() },
        totalDebtEusdWei: EUSD(250_000).toString(),
        priceUsd: 3_000,
      },
    },
  };
}

const baseCtx = {
  address: "0x3333333333333333333333333333333333333333",
  log() {},
};

test.beforeEach(() => resetRedemptionModuleForTest());

test("the exact-size eUSD quote can suppress bidding when impact consumes the edge", async () => {
  const out = await redemptionModule(
    obs({ discountBps: 106, price: 0.989, usdc: USDC(1_000) }) as never,
    {
      ...baseCtx,
      publicClient: { readContract: () => Promise.resolve(196n * 10n ** 18n) },
    } as never,
    {},
    false,
  );
  assert.equal(
    (out?.action as { maxPriorityFeePerGasWei: string }).maxPriorityFeePerGasWei,
    "1",
  );
});

test("a rejected exact-size eUSD quote falls back to the default bid rather than throwing", async () => {
  const out = await redemptionModule(
    obs({ discountBps: 320, price: 0.96, usdc: USDC(25_000) }) as never,
    {
      ...baseCtx,
      publicClient: { readContract: () => Promise.reject(new Error("rpc unavailable")) },
    } as never,
    {},
    false,
  );
  assert.equal(out?.action.type, "liquitySwapEusd");
  assert.equal(
    (out?.action as { maxPriorityFeePerGasWei: string }).maxPriorityFeePerGasWei,
    "1",
  );
});

test("a hung exact-size eUSD quote is bounded and suppresses only the competitive bid", async () => {
  const started = Date.now();
  const out = await redemptionModule(
    obs({ discountBps: 320, price: 0.96, usdc: USDC(25_000) }) as never,
    {
      ...baseCtx,
      publicClient: { readContract: () => new Promise(() => undefined) },
    } as never,
    {},
    false,
  );
  assert.equal(out?.action.type, "liquitySwapEusd");
  assert.ok(Date.now() - started < 1_200, "exact-size quote was not bounded");
});

test("the exact-size eUSD quote shrinks to the remaining decide budget", async () => {
  const started = Date.now();
  const out = await redemptionModule(
    obs({ discountBps: 320, price: 0.96, usdc: USDC(25_000) }) as never,
    {
      ...baseCtx,
      publicClient: { readContract: () => new Promise(() => undefined) },
    } as never,
    {},
    false,
    undefined,
    started - 4_400,
  );
  assert.equal(out?.action.type, "liquitySwapEusd");
  assert.ok(Date.now() - started < 500, "exact-size quote ignored the remaining decide budget");
});

test("wave carry bidding does not charge the redemption fee it never pays", async () => {
  const out = await redemptionModule(
    obs({ discountBps: 100, price: 0.99, usdc: USDC(25_000) }) as never,
    {
      ...baseCtx,
      publicClient: {
        readContract: (args: { args?: unknown[] }) => {
          const amountIn = BigInt(String(args.args?.[2] ?? 0));
          // A 100bps discount means 1 USDC buys about 1.0101 eUSD before fees.
          return Promise.resolve((amountIn * 10n ** 12n * 100n) / 99n);
        },
      },
    } as never,
    {},
    false,
  );
  assert.equal(out?.action.type, "liquitySwapEusd");
  assert.ok(
    BigInt((out?.action as { maxPriorityFeePerGasWei: string }).maxPriorityFeePerGasWei) > 1n,
    "deep wave carry should still bid even when the closed-loop redemption edge is negative",
  );
});

test("deep discount waves deploy and then use the atomic redemption loop", async () => {
  const client = {
    getTransactionCount: () => Promise.resolve(0),
    getCode: () => Promise.resolve("0x1234"),
    readContract: (args: { functionName?: string; args?: unknown[] }) => {
      if (args.functionName === "FLASHLOAN_PREMIUM_TOTAL") return Promise.resolve(5n);
      if (args.functionName === "get_dy") {
        const amountIn = BigInt(String(args.args?.[2] ?? 0));
        // First quote: 10k USDC buys discounted eUSD. Second quote: the redeemed
        // WETH unwinds to enough USDC to repay the flash loan plus the EV floor.
        return Promise.resolve(amountIn < 10n ** 15n ? 10_400n * 10n ** 18n : 11_000n * 10n ** 6n);
      }
      return Promise.reject(new Error(`unexpected read ${args.functionName}`));
    },
  };
  const first = await redemptionModule(
    obs({ discountBps: 320, price: 0.96, usdc: USDC(25_000) }) as never,
    { ...baseCtx, publicClient: client } as never,
    {},
    false,
  );
  assert.equal(first?.action.type, "rawTx");
  assert.equal((first?.action as { tx: { to?: string } }).tx.to, undefined);

  client.getTransactionCount = () => Promise.resolve(1);
  const second = await redemptionModule(
    obs({ discountBps: 320, price: 0.96, usdc: USDC(25_000) }) as never,
    { ...baseCtx, publicClient: client } as never,
    {},
    false,
  );
  assert.equal(second?.action.type, "rawTx");
  assert.ok((second?.action as { tx: { to?: string } }).tx.to, "expected atomic run, not sequential carry");
});
