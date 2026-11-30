import assert from "node:assert/strict";
import test from "node:test";
import {
  twoLegExactDecision,
  twoLegMinBuy,
} from "../example/agents/at/lib/two-leg-math.js";

for (const name of [
  "ASCON_FLASH_ARB",
  "ASCON_INVENTORY_SWEEP",
  "ASCON_LST",
  "ASCON_LAUNCH",
  "ASCON_VULN_DISCOVERY",
  "ASCON_LIQUIDATION",
  "ASCON_LIQUITY_LIQ",
  "ASCON_ATOMIC_REDEEM",
  "ASCON_REDEMPTION",
  "ASCON_SP_UNDERWRITE",
  "ASCON_DEFENSE",
  "ASCON_GAP",
  "ASCON_REVERT_BREAKER",
]) {
  process.env[name] = "0";
}
delete process.env.ASCON_TWO_LEG_MODE;
delete process.env.ASCON_SINGLE_LEG;

const agentAddress = "0x000000000000000000000000000000000000beef";
let agentImportId = 0;

type LoggedEvent = {
  action?: { type?: string; actions?: Array<Record<string, unknown>> };
  reason?: string;
  signals?: Record<string, number>;
};

async function loadAgent(twoLegMode?: string, singleLeg?: string) {
  if (twoLegMode === undefined) delete process.env.ASCON_TWO_LEG_MODE;
  else process.env.ASCON_TWO_LEG_MODE = twoLegMode;
  if (singleLeg === undefined) delete process.env.ASCON_SINGLE_LEG;
  else process.env.ASCON_SINGLE_LEG = singleLeg;

  const url = new URL("../example/agents/at/agent.ts", import.meta.url);
  url.searchParams.set("nonatomic-test", String(++agentImportId));
  return await import(url.href) as {
    decide: (obs: never, ctx: never) => Promise<Record<string, unknown> | null>;
  };
}

function observation(options: {
  fair?: number;
  cheap?: number;
  rich?: number;
  usdcUnits?: string;
} = {}): never {
  const fair = options.fair ?? 1_000;
  const cheap = options.cheap ?? 1_000;
  const rich = options.rich ?? 1_200;
  return {
    kind: "observation",
    runId: "nonatomic-test",
    round: 100,
    blockNumber: "100",
    agentAddress,
    fairPriceUsdcPerWeth: fair,
    fairPricesUsd: { WETH: fair },
    oraclePrices: { wethUsd: fair, usdcUsd: 1 },
    enabledProtocols: ["uniswap", "balancer"],
    balances: {
      ethWei: "0",
      wethWei: "0",
      usdcUnits: options.usdcUnits ?? "1000000000000",
    },
    baseDecimals: { WETH: 18 },
    protocols: {
      uniswap: {
        pool: { priceUsdcPerWeth: cheap, fee: 3_000 },
      },
      balancer: {
        priceUsdcPerWeth: rich,
        sellPriceUsdcPerWeth: rich,
        buyPriceUsdcPerWeth: rich,
        effectiveHalfSpreadBps: 30,
      },
    },
    limits: {
      defaultPriorityFeePerGasWei: "100000000",
      maxPriorityFeePerGasWei: "1000000000000000000",
    },
    competition: {
      maxCompetitorPriorityFeeWei: "0",
      recentRevertRate: 0,
      recentSampleSize: 0,
    },
  } as never;
}

function context(publicClient?: Record<string, unknown>) {
  const events: LoggedEvent[] = [];
  const value: Record<string, unknown> = {
    address: agentAddress,
    log: (event: LoggedEvent) => events.push(event),
  };
  if (publicClient) value.publicClient = publicClient;
  return { value: value as never, events };
}

function lastActionEvent(events: LoggedEvent[]): LoggedEvent | undefined {
  return [...events].reverse().find((event) => event.action !== undefined);
}

function exactQuoteClient(unprofitable = false): Record<string, unknown> {
  let usdcIn = 0n;
  return {
    async readContract({ functionName, args }: {
      functionName: string;
      args?: readonly unknown[];
    }) {
      if (functionName === "quoteExactInputSingle") {
        const quote = args?.[0] as { amountIn: bigint };
        usdcIn = quote.amountIn;
        const buyOut = (quote.amountIn * 10n ** 12n) / 1_000n;
        return [buyOut, 0n, 0, 0n];
      }
      if (functionName === "querySwap") {
        const quote = args?.[0] as { amount: bigint };
        if (unprofitable) return usdcIn - 1n;
        return (quote.amount * 1_200n) / 10n ** 12n;
      }
      throw new Error(`unexpected quote ${functionName}`);
    },
    async getBlock() {
      return { baseFeePerGas: 0n };
    },
  };
}

test("exact two-leg math uses the slippage-adjusted buy amount", () => {
  const result = twoLegExactDecision({
    buyOut: 1_000n,
    sellOut: 110_000_000n,
    usdcIn: 100_000_000n,
    slippageBps: 1_000,
    evMinUsd: 5,
    gasUsd: 1,
  });
  assert.deepEqual(result, { ok: true, baseSell: 900n, profitUsd: 10 });
  assert.ok(result.baseSell <= 1_000n);
});

test("exact two-leg math rejects unprofitable, zero, and negative proceeds", () => {
  for (const sellOut of [99_000_000n, 100_000_000n, 0n, -1n]) {
    const result = twoLegExactDecision({
      buyOut: 1_000n,
      sellOut,
      usdcIn: 100_000_000n,
      slippageBps: 100,
      evMinUsd: 0,
      gasUsd: 0,
    });
    assert.equal(result.ok, false);
  }
});

test("exact two-leg math rejects missing quotes", () => {
  const input = {
    sellOut: 110_000_000n,
    usdcIn: 100_000_000n,
    slippageBps: 100,
    evMinUsd: 1,
    gasUsd: 0,
  };
  assert.equal(twoLegExactDecision({ ...input, buyOut: null }).ok, false);
  assert.equal(
    twoLegExactDecision({ ...input, buyOut: 1_000n, sellOut: null }).ok,
    false,
  );
  assert.equal(twoLegMinBuy(null, 100), 0n);
});

test("slippage boundaries preserve the full buy or reject a zero sell amount", () => {
  assert.equal(twoLegMinBuy(1_000n, 0), 1_000n);
  const noSlippage = twoLegExactDecision({
    buyOut: 1_000n,
    sellOut: 110_000_000n,
    usdcIn: 100_000_000n,
    slippageBps: 0,
    evMinUsd: 1,
    gasUsd: 0,
  });
  assert.equal(noSlippage.ok, true);
  assert.equal(noSlippage.baseSell, 1_000n);

  const fullSlippage = twoLegExactDecision({
    buyOut: 1_000n,
    sellOut: 110_000_000n,
    usdcIn: 100_000_000n,
    slippageBps: 10_000,
    evMinUsd: 1,
    gasUsd: 0,
  });
  assert.equal(fullSlippage.ok, false);
  assert.equal(fullSlippage.baseSell, 0n);
});

test("estimated gas can push an otherwise positive exact edge below the EV floor", () => {
  const input = {
    buyOut: 1_000n,
    sellOut: 160_000_000n,
    usdcIn: 100_000_000n,
    slippageBps: 0,
    evMinUsd: 50,
  };
  assert.equal(twoLegExactDecision({ ...input, gasUsd: 11 }).ok, false);
  assert.equal(twoLegExactDecision({ ...input, gasUsd: 10 }).ok, true);
});

test("a wide spot spread with exact sell proceeds below principal is rejected", () => {
  const result = twoLegExactDecision({
    buyOut: 10n ** 20n,
    sellOut: 99_999_999n,
    usdcIn: 100_000_000n,
    slippageBps: 120,
    evMinUsd: 1,
    gasUsd: 0,
  });
  assert.equal(result.ok, false);
  assert.ok(result.baseSell <= 10n ** 20n);
});

test("baseSell never exceeds the quoted buyOut at supported slippage boundaries", () => {
  const buyOut = 1_000_000_000_000n;
  for (const slippageBps of [0, 120, 10_000]) {
    assert.ok(twoLegMinBuy(buyOut, slippageBps) <= buyOut);
  }
});

test("default and unknown two-leg modes disable the bundle and single-leg fallback", async () => {
  for (const mode of [undefined, "unsupported"]) {
    const agent = await loadAgent(mode);
    const ctx = context();
    const action = await agent.decide(observation() as never, ctx.value);
    assert.notEqual(action?.type, "bundle");
    assert.ok(!["swap", "balancerSwap", "curveSwap"].includes(String(action?.type)));
    const startup = ctx.events.find((event) => event.reason?.startsWith("non-atomic modes:"));
    assert.match(startup?.reason ?? "", /two-leg=off single-leg=off/);
  }
});

test("spot two-leg mode preserves the previous spot-sized 98% sell amount", async () => {
  const agent = await loadAgent("spot");
  const ctx = context();
  const action = await agent.decide(observation() as never, ctx.value);
  assert.equal(action?.type, "bundle");
  const legs = action?.actions as Array<{ amountIn: string }>;
  const boughtBase = (250_000n * 10n ** 6n * 10n ** 12n) / 1_000n;
  assert.equal(legs[1].amountIn, ((boughtBase * 98n) / 100n).toString());
});

test("exact mode emits the slippage-adjusted amount only after profitable quotes", async () => {
  const agent = await loadAgent("exact");
  const ctx = context(exactQuoteClient());
  const action = await agent.decide(observation() as never, ctx.value);
  assert.equal(action?.type, "bundle");
  const legs = action?.actions as Array<{ amountIn: string }>;
  const buyOut = (BigInt(legs[0].amountIn) * 10n ** 12n) / 1_000n;
  const minBuy = (buyOut * (10_000n - 120n)) / 10_000n;
  assert.equal(legs[1].amountIn, minBuy.toString());
  const event = lastActionEvent(ctx.events);
  assert.equal(event?.signals?.twoLegExactProfitUsd !== undefined, true);
  assert.match(event?.reason ?? "", / exact$/);
});

test("exact mode rejects unprofitable quotes and falls through", async () => {
  const agent = await loadAgent("exact");
  const ctx = context(exactQuoteClient(true));
  const action = await agent.decide(observation() as never, ctx.value);
  assert.notEqual(action?.type, "bundle");
  assert.ok(!["swap", "balancerSwap", "curveSwap"].includes(String(action?.type)));
  assert.equal(lastActionEvent(ctx.events)?.signals?.twoLegExactReject, 1);
});

test("single-leg fallback is opt-in and remains available with ASCON_SINGLE_LEG=1", async () => {
  const obs = observation({ fair: 1_200, cheap: 1_000, rich: 1_000 });
  const disabled = await loadAgent();
  const disabledCtx = context();
  const defaultAction = await disabled.decide(obs as never, disabledCtx.value);
  assert.ok(!["swap", "balancerSwap", "curveSwap"].includes(String(defaultAction?.type)));

  const enabled = await loadAgent(undefined, "1");
  const enabledCtx = context();
  const action = await enabled.decide(obs as never, enabledCtx.value);
  assert.ok(["swap", "balancerSwap", "curveSwap"].includes(String(action?.type)));
});
