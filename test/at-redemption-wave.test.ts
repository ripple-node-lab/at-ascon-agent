import assert from "node:assert/strict";
import test from "node:test";

import {
  redemptionModule,
  resetRedemptionModuleForTest,
} from "../example/agents/at/agent.js";

const EUSD = (n: number) => BigInt(n) * 10n ** 18n;
const USDC = (n: number) => BigInt(n) * 10n ** 6n;

function obs(args: {
  round: number;
  discountBps: number;
  price: number;
  eusd?: bigint;
  redemptionRateBps?: number;
  redemptionEdgeBps?: number;
  blocksRemaining?: number;
  usdc?: bigint;
  competitorFeeWei?: string;
  defaultFeeWei?: string;
}) {
  return {
    kind: "observation",
    round: args.round,
    blockNumber: String(args.round),
    blocksRemaining: args.blocksRemaining ?? 100,
    enabledProtocols: [] as string[],
    fairPriceUsdcPerWeth: 3_000,
    balances: {
      ethWei: "0",
      wethWei: "0",
      usdcUnits: (args.usdc ?? USDC(25_000)).toString(),
    },
    competition: { maxCompetitorPriorityFeeWei: args.competitorFeeWei ?? "0", recentRevertRate: 0 },
    limits: {
      defaultPriorityFeePerGasWei: args.defaultFeeWei ?? "100000000",
      maxPriorityFeePerGasWei: "1000000000000000000",
    },
    protocols: {
      liquity: {
        marketQuoted: true,
        marketPriceUsdc: args.price,
        discountBps: args.discountBps,
        redemptionRateBps: args.redemptionRateBps ?? 50,
        redemptionEdgeBps: args.redemptionEdgeBps ?? args.discountBps - 50,
        eusdBalanceWei: (args.eusd ?? 0n).toString(),
        suggestedGasReserveWei: "0",
        poolReserves: {
          eusd: EUSD(100_000).toString(),
          usdc: USDC(100_000).toString(),
        },
        totalDebtEusdWei: EUSD(250_000).toString(),
        priceUsd: 3_000,
      },
    },
  };
}

const ctx = {
  address: "0x3333333333333333333333333333333333333333",
  publicClient: undefined,
  log() {},
};

async function decide(o: ReturnType<typeof obs>) {
  return redemptionModule(o as never, ctx as never, {}, false);
}

test.beforeEach(() => resetRedemptionModuleForTest());

test("wave carry buys a deep eUSD discount even when instant redemption edge is negative", async () => {
  const out = await decide(obs({ round: 100, discountBps: 100, price: 0.99 }));
  assert.equal(out?.action.type, "liquitySwapEusd");
  assert.equal(out?.action.tokenIn, "USDC");
  assert.equal(out?.action.amountIn, USDC(5_000).toString());
  assert.match(out?.reason ?? "", /carry eUSD through buyback/);
});

test("liquidation-earned eUSD does not block topping up the wave carry", async () => {
  const out = await decide(
    obs({ round: 100, discountBps: 100, price: 0.99, eusd: EUSD(500) }),
  );
  assert.equal(out?.action.type, "liquitySwapEusd");
  assert.equal(out?.action.tokenIn, "USDC");
  assert.equal(out?.action.amountIn, USDC(4_604).toString());
});

test("deeper discounts scale the carry toward forty percent of available USDC", async () => {
  const out = await decide(obs({ round: 100, discountBps: 320, price: 0.96 }));
  assert.equal(out?.action.type, "liquitySwapEusd");
  assert.equal(out?.action.amountIn, USDC(10_000).toString());
  assert.ok(
    BigInt((out?.action as { maxPriorityFeePerGasWei: string }).maxPriorityFeePerGasWei) >= 500_000_000n,
    "deep discounted buys should compete for ordering instead of using the near-zero default tip",
  );
});

test("a thin wave carry with no closed-loop edge keeps the default priority floor", async () => {
  const out = await decide(obs({ round: 100, discountBps: 100, price: 0.99 }));
  assert.equal(out?.action.type, "liquitySwapEusd");
  assert.equal(
    (out?.action as { maxPriorityFeePerGasWei: string }).maxPriorityFeePerGasWei,
    "100000000",
  );
});



test("positive-edge carry bids follow the competitor instead of staying at the floor", async () => {
  const out = await decide(
    obs({ round: 100, discountBps: 320, price: 0.96, competitorFeeWei: "1000000000" }),
  );
  const fee = BigInt((out?.action as { maxPriorityFeePerGasWei: string }).maxPriorityFeePerGasWei);
  assert.ok(fee >= 1_000_000_000n, "must not deliberately surrender ordering to the observed competitor");
});

test("the carry bid is capped by expected profit when the edge is small", async () => {
  const out = await decide(
    obs({ round: 100, discountBps: 106, price: 0.989, usdc: USDC(1_000), defaultFeeWei: "1" }),
  );
  const fee = BigInt((out?.action as { maxPriorityFeePerGasWei: string }).maxPriorityFeePerGasWei);
  assert.ok(fee < 100_000_000n, `small edge overpaid priority fee: ${fee}`);
});



test("an eUSD position already at the wave cap does not emit an unaffordable duplicate buy", async () => {
  const first = await decide(obs({ round: 100, discountBps: 320, price: 0.96 }));
  assert.equal(first?.action.tokenIn, "USDC");
  const out = await decide(
    obs({ round: 101, discountBps: 320, price: 0.96, eusd: EUSD(11_000) }),
  );
  assert.equal(out, null);
});

test("free-USDC depletion after filled buys suppresses further top-ups (anvil regression)", async () => {
  const first = await decide(obs({ round: 100, discountBps: 700, price: 0.93 }));
  assert.equal(first?.action.tokenIn, "USDC");
  const out = await decide(
    obs({
      round: 101,
      discountBps: 550,
      price: 0.9449,
      eusd: EUSD(7_370),
      usdc: USDC(1_692),
    }),
  );
  assert.equal(out, null);
});

test("a still-rising premium resets the stall count and extends the carry", async () => {
  const first = await decide(obs({ round: 100, discountBps: 100, price: 0.99 }));
  assert.equal(first?.action.tokenIn, "USDC");
  const held = EUSD(5_000);
  assert.equal(await decide(obs({ round: 110, discountBps: -100, price: 1.01, eusd: held })), null);
  assert.equal(await decide(obs({ round: 111, discountBps: -100, price: 1.01, eusd: held })), null);
  assert.equal(await decide(obs({ round: 112, discountBps: -200, price: 1.02, eusd: held })), null);
  assert.equal(await decide(obs({ round: 113, discountBps: -200, price: 1.02, eusd: held })), null);
  const exit = await decide(obs({ round: 114, discountBps: -200, price: 1.02, eusd: held }));
  assert.equal(exit?.action.type, "liquitySwapEusd");
  assert.equal(exit?.action.tokenIn, "EUSD");
});

test("shallow discount without redemption edge still does not open a naked carry", async () => {
  const out = await decide(obs({ round: 100, discountBps: 50, price: 0.995 }));
  assert.equal(out, null);
});

test("wave entry is not opened too close to the epoch end", async () => {
  const out = await decide(
    obs({ round: 100, discountBps: 100, price: 0.99, blocksRemaining: 20 }),
  );
  assert.equal(out, null);
});

test("carry rides the first premium blocks and sells after the premium stalls", async () => {
  const first = await decide(obs({ round: 100, discountBps: 100, price: 0.99 }));
  assert.equal(first?.action.tokenIn, "USDC");
  const held = EUSD(5_000);
  assert.equal(
    await decide(obs({ round: 110, discountBps: -200, price: 1.02, eusd: held })),
    null,
  );
  assert.equal(
    await decide(obs({ round: 111, discountBps: -200, price: 1.02, eusd: held })),
    null,
  );
  const exit = await decide(
    obs({ round: 112, discountBps: -200, price: 1.02, eusd: held }),
  );
  assert.equal(exit?.action.type, "liquitySwapEusd");
  assert.equal(exit?.action.tokenIn, "EUSD");
  assert.match(exit?.reason ?? "", /premium/);
  const afterExit = await decide(
    obs({
      round: 113,
      discountBps: 50,
      price: 0.995,
      eusd: held,
      redemptionEdgeBps: 100,
    }),
  );
  assert.equal(afterExit?.action.type, "liquityRedeem");
});

test("deepening the same wave does not extend its hold horizon indefinitely", async () => {
  const first = await decide(obs({ round: 100, discountBps: 100, price: 0.99 }));
  assert.equal(first?.action.tokenIn, "USDC");
  await decide(obs({ round: 110, discountBps: 300, price: 0.97, eusd: EUSD(5_000) }));
  const stillHeld = await decide(
    obs({
      round: 145,
      discountBps: 50,
      price: 0.995,
      eusd: EUSD(5_000),
      redemptionEdgeBps: 100,
    }),
  );
  assert.equal(stillHeld?.action.type, "liquityRedeem");
});

test("terminal boundary overrides wave riding and exits the premium immediately", async () => {
  const first = await decide(obs({ round: 100, discountBps: 100, price: 0.99 }));
  assert.equal(first?.action.tokenIn, "USDC");
  const exit = await decide(
    obs({
      round: 101,
      discountBps: -200,
      price: 1.02,
      eusd: EUSD(5_000),
      blocksRemaining: 4,
    }),
  );
  assert.equal(exit?.action.type, "liquitySwapEusd");
  assert.equal(exit?.action.tokenIn, "EUSD");
});

test("active wave suppresses instant redemption but expiry restores it", async () => {
  const first = await decide(obs({ round: 100, discountBps: 100, price: 0.99 }));
  assert.equal(first?.action.tokenIn, "USDC");
  const held = EUSD(5_000);
  const heldOut = await decide(
    obs({
      round: 105,
      discountBps: 50,
      price: 0.995,
      eusd: held,
      redemptionEdgeBps: 100,
    }),
  );
  assert.equal(heldOut, null);
  const expired = await decide(
    obs({
      round: 145,
      discountBps: 50,
      price: 0.995,
      eusd: held,
      redemptionEdgeBps: 100,
    }),
  );
  assert.equal(expired?.action.type, "liquityRedeem");
});

function venueViews() {
  return [
    {
      base: "WETH",
      fair: 3_000,
      baseBalanceWei: "0",
      baseDecimals: 18,
      venues: [
        { protocol: "uniswap", swapType: "swap", price: 3_000, feeBps: 30 },
        {
          protocol: "balancer",
          swapType: "balancerSwap",
          price: 3_060,
          feeBps: 30,
          sellPrice: 3_050,
          buyPrice: 3_070,
        },
        {
          protocol: "curve",
          swapType: "curveSwap",
          price: 3_040,
          feeBps: 30,
          sellPrice: 3_030,
          buyPrice: 3_050,
        },
      ],
    },
  ];
}

async function unwindAfterRedemption(views?: unknown) {
  const firstObs = obs({
    round: 100,
    discountBps: 20,
    price: 0.998,
    eusd: EUSD(1_000),
    redemptionEdgeBps: 200,
  });
  const first = await redemptionModule(firstObs as never, ctx as never, {}, false, views as never);
  assert.equal(first?.action.type, "liquityRedeem");
  const secondObs = obs({
    round: 101,
    discountBps: 20,
    price: 0.998,
    eusd: 0n,
    redemptionEdgeBps: 200,
  });
  secondObs.balances.wethWei = (2n * 10n ** 18n).toString();
  return redemptionModule(secondObs as never, ctx as never, {}, false, views as never);
}

test("redemption unwind sells into the best executable balancer bid", async () => {
  const out = await unwindAfterRedemption(venueViews());
  assert.equal(out?.action.type, "balancerSwap");
  assert.equal(out?.action.tokenIn, "WETH");
});

test("redemption unwind chooses curve when its executable bid is best", async () => {
  const views = venueViews();
  views[0].venues[1].sellPrice = 3_010;
  views[0].venues[2].sellPrice = 3_045;
  const out = await unwindAfterRedemption(views);
  assert.equal(out?.action.type, "curveSwap");
});

test("redemption unwind keeps uniswap when its fee-adjusted bid is best", async () => {
  const views = venueViews();
  views[0].venues[1].sellPrice = 2_980;
  views[0].venues[2].sellPrice = 2_970;
  const out = await unwindAfterRedemption(views);
  assert.equal(out?.action.type, "swap");
});

test("redemption unwind preserves the legacy uniswap fallback without market views", async () => {
  const firstObs = obs({
    round: 100,
    discountBps: 20,
    price: 0.998,
    eusd: EUSD(1_000),
    redemptionEdgeBps: 200,
  });
  firstObs.enabledProtocols = ["uniswap"];
  const first = await redemptionModule(firstObs as never, ctx as never, {}, false);
  assert.equal(first?.action.type, "liquityRedeem");
  const secondObs = obs({
    round: 101,
    discountBps: 20,
    price: 0.998,
    eusd: 0n,
    redemptionEdgeBps: 200,
  });
  secondObs.enabledProtocols = ["uniswap"];
  secondObs.balances.wethWei = (2n * 10n ** 18n).toString();
  const out = await redemptionModule(secondObs as never, ctx as never, {}, false);
  assert.equal(out?.action.type, "swap");
});


test("redemption unwind falls back to uniswap when market views omit WETH", async () => {
  const firstObs = obs({
    round: 100,
    discountBps: 20,
    price: 0.998,
    eusd: EUSD(1_000),
    redemptionEdgeBps: 200,
  });
  firstObs.enabledProtocols = ["uniswap"];
  const first = await redemptionModule(firstObs as never, ctx as never, {}, false, []);
  assert.equal(first?.action.type, "liquityRedeem");
  const secondObs = obs({
    round: 101,
    discountBps: 20,
    price: 0.998,
    eusd: 0n,
    redemptionEdgeBps: 200,
  });
  secondObs.enabledProtocols = ["uniswap"];
  secondObs.balances.wethWei = (2n * 10n ** 18n).toString();
  const out = await redemptionModule(secondObs as never, ctx as never, {}, false, []);
  assert.equal(out?.action.type, "swap");
});

test("redemption unwind does not duplicate while the first send is in flight", async () => {
  const first = await unwindAfterRedemption(venueViews());
  assert.equal(first?.action.type, "balancerSwap");
  const retryObs = obs({
    round: 102,
    discountBps: 20,
    price: 0.998,
    eusd: 0n,
    redemptionEdgeBps: 200,
  });
  retryObs.balances.wethWei = (2n * 10n ** 18n).toString();
  const out = await redemptionModule(retryObs as never, ctx as never, {}, false, venueViews() as never);
  assert.equal(out, null);
});

test("a reverted redemption unwind retries after the grace window with wider slippage", async () => {
  const first = await unwindAfterRedemption(venueViews());
  assert.equal(first?.action.type, "balancerSwap");
  assert.equal(first?.action.slippageBps, 100);
  const retryObs = obs({
    round: 103,
    discountBps: 20,
    price: 0.998,
    eusd: 0n,
    redemptionEdgeBps: 200,
  });
  retryObs.balances.wethWei = (2n * 10n ** 18n).toString();
  const out = await redemptionModule(retryObs as never, ctx as never, {}, false, venueViews() as never);
  assert.equal(out?.action.type, "balancerSwap");
  assert.equal(out?.action.slippageBps, 250);
});

test("a successful redemption unwind is reconciled from the actual WETH decline", async () => {
  const first = await unwindAfterRedemption(venueViews());
  assert.equal(first?.action.type, "balancerSwap");
  const amount = BigInt((first?.action as { amountIn: string }).amountIn);
  const doneObs = obs({
    round: 102,
    discountBps: 20,
    price: 0.998,
    eusd: 0n,
    redemptionEdgeBps: 200,
  });
  doneObs.balances.wethWei = (2n * 10n ** 18n - amount).toString();
  const out = await redemptionModule(doneObs as never, ctx as never, {}, false, venueViews() as never);
  assert.equal(out, null);
  const laterObs = obs({
    round: 104,
    discountBps: 20,
    price: 0.998,
    eusd: 0n,
    redemptionEdgeBps: 200,
  });
  laterObs.balances.wethWei = (2n * 10n ** 18n - amount).toString();
  assert.equal(await redemptionModule(laterObs as never, ctx as never, {}, false, venueViews() as never), null);
});

test("repeated unwind reverts escalate slippage only to the configured cap", async () => {
  const first = await unwindAfterRedemption(venueViews());
  assert.equal(first?.action.slippageBps, 100);
  const expected = [250, 400, 500, 500];
  for (const [i, slippage] of expected.entries()) {
    const retryObs = obs({
      round: 103 + i * 2,
      discountBps: 20,
      price: 0.998,
      eusd: 0n,
      redemptionEdgeBps: 200,
    });
    retryObs.balances.wethWei = (2n * 10n ** 18n).toString();
    const out = await redemptionModule(retryObs as never, ctx as never, {}, false, venueViews() as never);
    assert.equal(out?.action.type, "balancerSwap");
    assert.equal(out?.action.slippageBps, slippage);
  }
});

test("a reconciled success resets the retry slippage ladder", async () => {
  const first = await unwindAfterRedemption(venueViews());
  assert.equal(first?.action.type, "balancerSwap");
  const amount = BigInt((first?.action as { amountIn: string }).amountIn);
  const successObs = obs({
    round: 102,
    discountBps: 20,
    price: 0.998,
    eusd: 0n,
    redemptionEdgeBps: 200,
  });
  successObs.balances.wethWei = (2n * 10n ** 18n - amount).toString();
  assert.equal(await redemptionModule(successObs as never, ctx as never, {}, false, venueViews() as never), null);

  const secondRedemptionObs = obs({
    round: 103,
    discountBps: 20,
    price: 0.998,
    eusd: EUSD(1_000),
    redemptionEdgeBps: 200,
  });
  secondRedemptionObs.balances.wethWei = (2n * 10n ** 18n - amount).toString();
  const redeem = await redemptionModule(secondRedemptionObs as never, ctx as never, {}, false, venueViews() as never);
  assert.equal(redeem?.action.type, "liquityRedeem");

  const secondUnwindObs = obs({
    round: 104,
    discountBps: 20,
    price: 0.998,
    eusd: 0n,
    redemptionEdgeBps: 200,
  });
  secondUnwindObs.balances.wethWei = (2n * 10n ** 18n).toString();
  const out = await redemptionModule(secondUnwindObs as never, ctx as never, {}, false, venueViews() as never);
  assert.equal(out?.action.type, "balancerSwap");
  assert.equal(out?.action.slippageBps, 100);
});
