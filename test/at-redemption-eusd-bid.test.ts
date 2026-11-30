import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.ERIS_LOCAL_DEPLOY = "1";

const { redemptionModule, resetRedemptionModuleForTest } = await import("../example/agents/at/agent.js");
const { LIQUITY } = await import("@eris/sdk/constants.js");
const ATOMIC_HELPER = LIQUITY?.redemptionHelper ?? "0x0000000000000000000000000000000000000000";

const EUSD = (n: number) => BigInt(n) * 10n ** 18n;
const USDC = (n: number) => BigInt(n) * 10n ** 6n;

function obs(args: { discountBps: number; price: number; usdc: bigint; defaultFeeWei?: string }) {
  return {
    kind: "observation",
    runId: "redemption-test",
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

test("the exact-size eUSD quote is skipped once the decide is already late", async () => {
  const started = Date.now();
  let reads = 0;
  const out = await redemptionModule(
    obs({ discountBps: 320, price: 0.96, usdc: USDC(25_000) }) as never,
    {
      ...baseCtx,
      publicClient: {
        readContract: () => {
          reads++;
          return new Promise(() => undefined);
        },
      },
    } as never,
    {},
    false,
    undefined,
    started - 4_400,
  );
  assert.equal(out?.action.type, "liquitySwapEusd");
  assert.equal(reads, 0, "late decide must skip the ordering-only quote");
  assert.ok(Date.now() - started < 500, "late decide still waited on RPC");
});

test("a live exact-size eUSD quote is capped by the remaining decide budget", async () => {
  const started = Date.now();
  let reads = 0;
  const out = await redemptionModule(
    obs({ discountBps: 320, price: 0.96, usdc: USDC(25_000) }) as never,
    {
      ...baseCtx,
      publicClient: {
        readContract: () => {
          reads++;
          return new Promise(() => undefined);
        },
      },
    } as never,
    {},
    false,
    undefined,
    started - 3_450,
  );
  assert.equal(out?.action.type, "liquitySwapEusd");
  assert.equal(reads, 1, "non-late decide should still attempt the quote");
  assert.ok(Date.now() - started < 1_400, "exact-size quote ignored the shrinking budget");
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
      if (args.functionName === "owner") return Promise.resolve(baseCtx.address);
      if (args.functionName === "helper") return Promise.resolve(ATOMIC_HELPER);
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
  const secondSignals: Record<string, number> = {};
  const second = await redemptionModule(
    obs({ discountBps: 320, price: 0.96, usdc: USDC(25_000) }) as never,
    { ...baseCtx, publicClient: client } as never,
    secondSignals,
    false,
  );
  assert.equal(secondSignals.redWave, 1, "test input must exercise the discount-wave path");
  assert.equal(second?.action.type, "rawTx");
  assert.ok((second?.action as { tx: { to?: string } }).tx.to, "expected atomic run, not sequential carry");
});

test("atomic redemption retries at half size when the capped size misses the EV floor", async () => {
  const client = {
    getTransactionCount: () => Promise.resolve(0),
    getCode: () => Promise.resolve("0x1234"),
    readContract: (args: { functionName?: string; args?: unknown[] }) => {
      if (args.functionName === "FLASHLOAN_PREMIUM_TOTAL") return Promise.resolve(5n);
      if (args.functionName === "owner") return Promise.resolve(baseCtx.address);
      if (args.functionName === "helper") return Promise.resolve(ATOMIC_HELPER);
      if (args.functionName === "get_dy") {
        const amountIn = BigInt(String(args.args?.[2] ?? 0));
        if (amountIn < 10n ** 15n) {
          // Stableswap quote: flash USDC (6dp) to eUSD (18dp) at the wave discount.
          return Promise.resolve((amountIn * 10n ** 12n * 104n) / 100n);
        }
        // Unwind quote: the full-size loop repays less than amount+premium+$50,
        // while the half-size loop clears that floor.
        return Promise.resolve(amountIn > 2n * 10n ** 18n ? 10_040n * 10n ** 6n : 5_100n * 10n ** 6n);
      }
      return Promise.reject(new Error(`unexpected read ${args.functionName}`));
    },
  };
  const input = () => obs({ discountBps: 320, price: 0.96, usdc: USDC(25_000) }) as never;
  const first = await redemptionModule(input(), { ...baseCtx, publicClient: client } as never, {}, false);
  assert.equal(first?.action.type, "rawTx");
  client.getTransactionCount = () => Promise.resolve(1);
  const second = await redemptionModule(input(), { ...baseCtx, publicClient: client } as never, {}, false);
  assert.equal(second?.action.type, "rawTx");
  assert.match(second?.reason ?? "", /flash 5000 USDC/);
});

test("atomic half-size retry stops once the decide budget is consumed", async () => {
  let stableQuotes = 0;
  let unwindQuotes = 0;
  let fakeNow = 5_000;
  const client = {
    getTransactionCount: () => Promise.resolve(0),
    getCode: () => Promise.resolve("0x1234"),
    readContract: (args: { functionName?: string; args?: unknown[] }) => {
      if (args.functionName === "FLASHLOAN_PREMIUM_TOTAL") return Promise.resolve(5n);
      if (args.functionName === "owner") return Promise.resolve(baseCtx.address);
      if (args.functionName === "helper") return Promise.resolve(ATOMIC_HELPER);
      if (args.functionName === "get_dy") {
        const amountIn = BigInt(String(args.args?.[2] ?? 0));
        if (amountIn < 10n ** 15n) {
          stableQuotes++;
          return Promise.resolve((amountIn * 10n ** 12n * 104n) / 100n);
        }
        unwindQuotes++;
        // Completing the full-size profitability quote consumes the decide budget.
        // The half-size candidate must not add another RPC after that point.
        fakeNow += 300;
        return Promise.resolve(10_040n * 10n ** 6n);
      }
      return Promise.reject(new Error(`unexpected read ${args.functionName}`));
    },
  };
  const input = () => obs({ discountBps: 320, price: 0.96, usdc: USDC(25_000) }) as never;
  const first = await redemptionModule(input(), { ...baseCtx, publicClient: client } as never, {}, false);
  assert.equal(first?.action.type, "rawTx");
  client.getTransactionCount = () => Promise.resolve(1);
  const second = await redemptionModule(input(), { ...baseCtx, publicClient: client } as never, {}, false);
  assert.equal(second?.action.type, "rawTx");

  const realNow = Date.now;
  Date.now = () => fakeNow;
  try {
    stableQuotes = 0;
    unwindQuotes = 0;
    fakeNow = 5_000;
    const out = await redemptionModule(
      input(),
      { ...baseCtx, publicClient: client } as never,
      {},
      false,
      undefined,
      1_000,
    );
    assert.equal(out?.action.type, "liquitySwapEusd");
    assert.equal(stableQuotes, 1, "full-size buy quote should run exactly once");
    assert.equal(unwindQuotes, 1, "full-size unwind quote should run exactly once");
  } finally {
    Date.now = realNow;
  }
});

test("atomic deployment state survives a module reset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "at-atomic-state-"));
  process.env.ERIS_AGENT_STATE_DIR = dir;
  try {
    resetRedemptionModuleForTest();
    const client = {
      getTransactionCount: () => Promise.resolve(0),
      getCode: () => Promise.resolve("0x1234"),
      readContract: (args: { functionName?: string; args?: unknown[] }) => {
        if (args.functionName === "FLASHLOAN_PREMIUM_TOTAL") return Promise.resolve(5n);
        if (args.functionName === "owner") return Promise.resolve(baseCtx.address);
        if (args.functionName === "helper") return Promise.resolve(ATOMIC_HELPER);
        if (args.functionName === "get_dy") {
          const amountIn = BigInt(String(args.args?.[2] ?? 0));
          return Promise.resolve(amountIn < 10n ** 15n ? 10_400n * 10n ** 18n : 11_000n * 10n ** 6n);
        }
        return Promise.reject(new Error(`unexpected read ${args.functionName}`));
      },
    };
    const input = () => obs({ discountBps: 320, price: 0.96, usdc: USDC(25_000) }) as never;
    const first = await redemptionModule(input(), { ...baseCtx, publicClient: client } as never, {}, false);
    assert.equal((first?.action as { tx: { to?: string } }).tx.to, undefined);
    client.getTransactionCount = () => Promise.resolve(1);
    const discovered = await redemptionModule(input(), { ...baseCtx, publicClient: client } as never, {}, false);
    assert.equal(discovered?.action.type, "rawTx");

    resetRedemptionModuleForTest();
    const second = await redemptionModule(input(), { ...baseCtx, publicClient: client } as never, {}, false);
    assert.equal(second?.action.type, "rawTx");
    assert.ok(
      (second?.action as { tx: { to?: string } }).tx.to,
      "restarted module should rediscover the persisted deploy instead of deploying again",
    );

    resetRedemptionModuleForTest();
    client.getTransactionCount = () => Promise.resolve(0);
    const nextEpochInput = () => ({
      ...(input() as unknown as Record<string, unknown>),
      runId: "next-epoch",
    }) as never;
    const nextEpoch = await redemptionModule(nextEpochInput(), { ...baseCtx, publicClient: client } as never, {}, false);
    assert.equal(
      (nextEpoch?.action as { tx: { to?: string } }).tx.to,
      undefined,
      "a prior epoch's persisted address must not be restored after the chain resets",
    );
  } finally {
    delete process.env.ERIS_AGENT_STATE_DIR;
    rmSync(dir, { recursive: true, force: true });
    resetRedemptionModuleForTest();
  }
});

test("stale persisted atomic state is discarded before redeploying", async () => {
  const dir = mkdtempSync(join(tmpdir(), "at-atomic-stale-"));
  process.env.ERIS_AGENT_STATE_DIR = dir;
  try {
    resetRedemptionModuleForTest();
    const client = {
      getTransactionCount: () => Promise.resolve(0),
      getCode: () => Promise.resolve("0x1234"),
      readContract: (args: { functionName?: string }) => {
        if (args.functionName === "FLASHLOAN_PREMIUM_TOTAL") return Promise.resolve(5n);
        if (args.functionName === "owner") return Promise.resolve(baseCtx.address);
        if (args.functionName === "helper") return Promise.resolve(ATOMIC_HELPER);
        return Promise.resolve(0n);
      },
    };
    const input = () => obs({ discountBps: 320, price: 0.96, usdc: USDC(25_000) }) as never;
    const first = await redemptionModule(input(), { ...baseCtx, publicClient: client } as never, {}, false);
    assert.equal((first?.action as { tx: { to?: string } }).tx.to, undefined);
    client.getTransactionCount = () => Promise.resolve(1);
    await redemptionModule(input(), { ...baseCtx, publicClient: client } as never, {}, false);

    resetRedemptionModuleForTest();
    client.getCode = () => Promise.resolve("0x");
    const second = await redemptionModule(input(), { ...baseCtx, publicClient: client } as never, {}, false);
    assert.equal(second?.action.type, "rawTx");
    assert.equal(
      (second?.action as { tx: { to?: string } }).tx.to,
      undefined,
      "an address without code on the current chain must be discarded and redeployed",
    );
  } finally {
    delete process.env.ERIS_AGENT_STATE_DIR;
    rmSync(dir, { recursive: true, force: true });
    resetRedemptionModuleForTest();
  }
});

test("a persisted non-AtomicRedeem contract is discarded before redeploying", async () => {
  const dir = mkdtempSync(join(tmpdir(), "at-atomic-wrong-"));
  process.env.ERIS_AGENT_STATE_DIR = dir;
  try {
    resetRedemptionModuleForTest();
    const client = {
      getTransactionCount: () => Promise.resolve(0),
      getCode: () => Promise.resolve("0x1234"),
      readContract: (args: { functionName?: string }) => {
        if (args.functionName === "FLASHLOAN_PREMIUM_TOTAL") return Promise.resolve(5n);
        if (args.functionName === "owner") return Promise.resolve(baseCtx.address);
        if (args.functionName === "helper") return Promise.resolve(ATOMIC_HELPER);
        return Promise.resolve(0n);
      },
    };
    const input = () => obs({ discountBps: 320, price: 0.96, usdc: USDC(25_000) }) as never;
    const first = await redemptionModule(input(), { ...baseCtx, publicClient: client } as never, {}, false);
    assert.equal((first?.action as { tx: { to?: string } }).tx.to, undefined);
    client.getTransactionCount = () => Promise.resolve(1);
    await redemptionModule(input(), { ...baseCtx, publicClient: client } as never, {}, false);

    resetRedemptionModuleForTest();
    client.readContract = ((args: { functionName?: string }) => {
      if (args.functionName === "owner") return Promise.resolve(baseCtx.address);
      if (args.functionName === "helper") return Promise.reject(new Error("not an AtomicRedeem contract"));
      return Promise.resolve(0n);
    }) as typeof client.readContract;
    const second = await redemptionModule(input(), { ...baseCtx, publicClient: client } as never, {}, false);
    assert.equal(second?.action.type, "rawTx");
    assert.equal(
      (second?.action as { tx: { to?: string } }).tx.to,
      undefined,
      "a same-owner contract without the AtomicRedeem helper must not be reused",
    );
  } finally {
    delete process.env.ERIS_AGENT_STATE_DIR;
    rmSync(dir, { recursive: true, force: true });
    resetRedemptionModuleForTest();
  }
});

