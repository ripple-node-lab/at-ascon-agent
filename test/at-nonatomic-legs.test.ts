import assert from "node:assert/strict";
import test from "node:test";
import {
  singleLegExactDecision,
  singleLegExactSlippageBps,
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
  wethUnits?: string;
  enabledProtocols?: string[];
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
    enabledProtocols: options.enabledProtocols ?? ["uniswap", "balancer"],
    balances: {
      ethWei: "0",
      wethWei: options.wethUnits ?? "0",
      usdcUnits: options.usdcUnits ?? "1000000000000",
    },
    baseDecimals: { WETH: 18 },
    protocols: {
      uniswap: {
        pool: { priceUsdcPerWeth: cheap, fee: 3_000 },
      },
      ...(options.enabledProtocols?.includes("balancer") === false
        ? {}
        : {
            balancer: {
              priceUsdcPerWeth: rich,
              sellPriceUsdcPerWeth: rich,
              buyPriceUsdcPerWeth: rich,
              effectiveHalfSpreadBps: 30,
            },
          }),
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

function singleLegQuoteClient(
  quoteOut: (amountIn: bigint) => bigint,
  quotedSizes: bigint[] = [],
): Record<string, unknown> {
  return {
    async readContract({ functionName, args }: {
      functionName: string;
      args?: readonly unknown[];
    }) {
      if (functionName !== "quoteExactInputSingle") {
        throw new Error(`unexpected quote ${functionName}`);
      }
      const quote = args?.[0] as { amountIn: bigint };
      quotedSizes.push(quote.amountIn);
      return [quoteOut(quote.amountIn), 0n, 0, 0n];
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

test("single-leg exact math converts both directions across 6, 18, and 8 base decimals", () => {
  for (const baseDecimals of [6, 18, 8]) {
    const baseUnit = 10n ** BigInt(baseDecimals);
    const buy = singleLegExactDecision({
      tokenInIsUsdc: true,
      amountIn: 2_000_000n,
      out: 3n * baseUnit,
      fair: 1,
      baseDecimals,
      evMinUsd: 0,
      gasUsd: 0,
    });
    assert.deepEqual(buy, { ok: true, profitUsd: 1, outputUsd: 3 });

    const sell = singleLegExactDecision({
      tokenInIsUsdc: false,
      amountIn: 3n * baseUnit,
      out: 4_000_000n,
      fair: 1,
      baseDecimals,
      evMinUsd: 0,
      gasUsd: 0,
    });
    assert.deepEqual(sell, { ok: true, profitUsd: 1, outputUsd: 4 });
  }
});

test("single-leg exact slippage is bounded by quoted profit and output", () => {
  assert.equal(singleLegExactSlippageBps(57, 1, 4_271, 75), 75);
  assert.equal(singleLegExactSlippageBps(56.7, 1, 17_499, 75), 31);
  assert.equal(singleLegExactSlippageBps(53.7, 0.5, 7_780, 75), 68);

  for (const outputUsd of [Number.NaN, Number.POSITIVE_INFINITY, 0]) {
    assert.equal(singleLegExactSlippageBps(57, 1, outputUsd, 75), 1);
  }
  assert.equal(singleLegExactSlippageBps(Number.NaN, 1, 100, 75), 1);
  assert.equal(
    singleLegExactSlippageBps(57, Number.POSITIVE_INFINITY, 100, 75),
    1,
  );
  assert.equal(singleLegExactSlippageBps(1, 1, 100, 75), 1);
  assert.equal(singleLegExactSlippageBps(0, 1, 100, 75), 1);
});

test("single-leg exact math rejects null or non-positive quotes and impact below fair", () => {
  const input = {
    tokenInIsUsdc: true,
    amountIn: 100_000_000n,
    fair: 1_000,
    baseDecimals: 18,
    evMinUsd: 0,
    gasUsd: 0,
  };
  assert.equal(singleLegExactDecision({ ...input, out: null }).ok, false);
  assert.equal(singleLegExactDecision({ ...input, out: 0n }).ok, false);
  assert.equal(
    singleLegExactDecision({
      ...input,
      out: 50n * 10n ** 15n,
    }).ok,
    false,
  );
});

test("single-leg exact math includes gas at the EV threshold boundary", () => {
  const input = {
    tokenInIsUsdc: false,
    amountIn: 1_000_000_000_000_000_000n,
    out: 1_005_000_000n,
    fair: 1_000,
    baseDecimals: 18,
    evMinUsd: 2,
  };
  assert.equal(singleLegExactDecision({ ...input, gasUsd: 3 }).ok, true);
  assert.equal(singleLegExactDecision({ ...input, gasUsd: 3.01 }).ok, false);
});

test("single-leg exact math rejects non-finite valuation inputs", () => {
  const result = singleLegExactDecision({
    tokenInIsUsdc: true,
    amountIn: 1_000_000n,
    out: 10n ** 18n,
    fair: Number.POSITIVE_INFINITY,
    baseDecimals: 18,
    evMinUsd: 0,
    gasUsd: 0,
  });
  assert.equal(result.ok, false);
});

test("default and unknown two-leg modes disable the bundle and single-leg fallback", async () => {
  for (const mode of [undefined, "unsupported"]) {
    const agent = await loadAgent(mode, "0");
    const ctx = context();
    const action = await agent.decide(observation() as never, ctx.value);
    assert.notEqual(action?.type, "bundle");
    assert.ok(!["swap", "balancerSwap", "curveSwap"].includes(String(action?.type)));
    const startup = ctx.events.find((event) => event.reason?.startsWith("non-atomic modes:"));
    assert.match(startup?.reason ?? "", /two-leg=off single-leg=off/);
  }
});

test("ASCON_SINGLE_LEG parses unset, off, spot, exact, and unknown module-load modes", async () => {
  const cases: Array<[string | undefined, string]> = [
    [undefined, "exact"],
    ["0", "off"],
    ["off", "off"],
    ["garbage", "off"],
    ["1", "spot"],
    ["spot", "spot"],
    ["exact", "exact"],
  ];
  const obs = observation({
    cheap: 1_000,
    rich: 1_000,
    enabledProtocols: ["uniswap"],
  });
  for (const [envMode, expected] of cases) {
    const agent = await loadAgent(undefined, envMode);
    const ctx = context();
    await agent.decide(obs as never, ctx.value);
    const startup = ctx.events.find((event) =>
      event.reason?.startsWith("non-atomic modes:"),
    );
    assert.match(startup?.reason ?? "", new RegExp(`single-leg=${expected}$`));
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

test("single-leg off disables the fallback and spot preserves the legacy path", async () => {
  const obs = observation({ fair: 1_200, cheap: 1_000, rich: 1_000 });
  const disabled = await loadAgent(undefined, "0");
  const disabledCtx = context();
  const defaultAction = await disabled.decide(obs as never, disabledCtx.value);
  assert.ok(!["swap", "balancerSwap", "curveSwap"].includes(String(defaultAction?.type)));

  const enabled = await loadAgent(undefined, "1");
  const enabledCtx = context();
  const action = await enabled.decide(obs as never, enabledCtx.value);
  assert.ok(["swap", "balancerSwap", "curveSwap"].includes(String(action?.type)));
  assert.equal(action?.slippageBps, 75);
});

test("exact single-leg mode halves an impact-rejected size and emits the first profitable size", async () => {
  const agent = await loadAgent(undefined, "exact");
  const quotedSizes: bigint[] = [];
  const ctx = context(singleLegQuoteClient((amountIn) => {
    if (amountIn === 2n * 10n ** 18n) return 1_900_000_000n;
    if (amountIn === 10n ** 18n) return 1_060_000_000n;
    return 0n;
  }, quotedSizes));
  const obs = observation({
    fair: 1_000,
    cheap: 1_200,
    rich: 1_200,
    wethUnits: (8n * 10n ** 18n).toString(),
    enabledProtocols: ["uniswap"],
  });
  const action = await agent.decide(obs as never, ctx.value);
  assert.equal(quotedSizes[0], 2n * 10n ** 18n);
  assert.equal(quotedSizes[1], quotedSizes[0] / 2n);
  assert.equal(action?.type, "swap");
  assert.equal(action?.amountIn, quotedSizes[1].toString());
  const event = lastActionEvent(ctx.events);
  assert.equal(event?.signals?.singleLegExactProfitUsd, 60);
  assert.match(event?.reason ?? "", / exact$/);
});

test("exact single-leg slippage matches the accepted quote's edge", async () => {
  const agent = await loadAgent(undefined, "exact");
  const fullSize = 20n * 10n ** 18n;
  const halfSize = 10n * 10n ** 18n;
  const ctx = context(singleLegQuoteClient((amountIn) => {
    if (amountIn === fullSize) return 19_000_000_000n;
    if (amountIn === halfSize) return 10_060_000_000n;
    return 0n;
  }));
  const obs = observation({
    fair: 1_000,
    cheap: 1_200,
    rich: 1_200,
    wethUnits: (80n * 10n ** 18n).toString(),
    enabledProtocols: ["uniswap"],
  });
  const action = await agent.decide(obs as never, ctx.value);
  assert.equal(action?.type, "swap");
  assert.equal(action?.amountIn, halfSize.toString());
  assert.ok(Number(action?.slippageBps) < 75);

  const event = lastActionEvent(ctx.events);
  const outputUsd = 10_060;
  const bid = BigInt(String(action?.maxPriorityFeePerGasWei));
  const gasUsd = (Number(400_000n * bid) / 1e18) * 1_000;
  const expectedSlippageBps = singleLegExactSlippageBps(
    event?.signals?.singleLegExactProfitUsd ?? Number.NaN,
    gasUsd,
    outputUsd,
    75,
  );
  assert.equal(action?.slippageBps, expectedSlippageBps);
  assert.equal(event?.signals?.singleLegExactSlippageBps, expectedSlippageBps);
});

test("exact single-leg mode rejects all sizes and falls through without a swap", async () => {
  const agent = await loadAgent(undefined, "exact");
  const ctx = context(singleLegQuoteClient((amountIn) =>
    (amountIn * 1_000n) / 10n ** 12n,
  ));
  const obs = observation({
    fair: 1_000,
    cheap: 1_200,
    rich: 1_200,
    wethUnits: (8n * 10n ** 18n).toString(),
    enabledProtocols: ["uniswap"],
  });
  const action = await agent.decide(obs as never, ctx.value);
  assert.ok(!["swap", "balancerSwap", "curveSwap"].includes(String(action?.type)));
  assert.equal(lastActionEvent(ctx.events)?.signals?.singleLegExactReject, 1);
});
