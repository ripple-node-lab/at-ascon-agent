import assert from "node:assert/strict";
import test from "node:test";

import {
  observePegDiscounts,
  pegModule,
  resetPegModuleForTest,
} from "../example/agents/at/agent.js";

const USDC_SCALE = 10n ** 6n;
const USDC = (amount: number) => BigInt(amount) * USDC_SCALE;

type StableSeed = {
  balance?: bigint;
  decimals?: number;
  discountBps: number;
  marketQuoted?: boolean;
};

type PegArgs = {
  round?: number;
  usdc?: bigint;
  blocksRemaining?: number;
  stables?: Record<string, StableSeed>;
};

function observation(args: PegArgs = {}) {
  const stableSeeds = args.stables ?? { DAI: { discountBps: 4_000 } };
  const stables = Object.fromEntries(
    Object.entries(stableSeeds).map(([symbol, stable]) => [
      symbol,
      {
        token: symbol,
        decimals: stable.decimals ?? 18,
        balance: (stable.balance ?? 0n).toString(),
        priceUsdc: 1 - stable.discountBps / 10_000,
        marketQuoted: stable.marketQuoted ?? true,
      },
    ]),
  );
  return {
    kind: "observation",
    round: args.round ?? 10,
    blockNumber: "100",
    blocksRemaining: args.blocksRemaining ?? 100,
    enabledProtocols: [],
    fairPriceUsdcPerWeth: 3_000,
    balances: {
      ethWei: "0",
      wethWei: "0",
      usdcUnits: (args.usdc ?? USDC(100)).toString(),
      stables,
    },
    competition: {
      maxCompetitorPriorityFeeWei: "0",
      recentRevertRate: 0,
      recentSampleSize: 0,
    },
    limits: {
      defaultPriorityFeePerGasWei: "100000000",
      maxPriorityFeePerGasWei: "10000000000",
      defaultSlippageBps: 100,
    },
    inventory: { valueUsdc: 100, weth: 0, usdc: 100, eth: 0 },
    protocols: {},
    history: [],
  };
}

function decide(args: PegArgs = {}, revertSuppressed = false) {
  const signals: Record<string, number> = {};
  const out = pegModule(observation(args) as never, signals, revertSuppressed);
  return { out, signals };
}

function buyAmount(out: ReturnType<typeof decide>["out"]): bigint {
  assert.ok(out, "expected peg action");
  assert.equal(out.action.type, "stableSwap");
  assert.equal(out.action.tokenIn, "USDC");
  return BigInt(out.action.amountIn as string);
}

function priceMicros(discountBps: number): bigint {
  return BigInt(Math.round((1 - discountBps / 10_000) * 1_000_000));
}

function stableBalanceForValue(
  valueUsdcUnits: bigint,
  discountBps: number,
  decimals: number,
): bigint {
  return (valueUsdcUnits * 10n ** BigInt(decimals)) / priceMicros(discountBps);
}

function stableValueUsdcUnits(
  balance: bigint,
  discountBps: number,
  decimals: number,
): bigint {
  return (balance * priceMicros(discountBps)) / 10n ** BigInt(decimals);
}

test.beforeEach(() => resetPegModuleForTest());

test("the peg ramp guard blocks each widening discount after the first clip", () => {
  const discounts = [150, 400, 900, 2_000, 4_000];
  for (const [index, discountBps] of discounts.entries()) {
    const { out, signals } = decide({
      round: 10 + index,
      usdc: USDC(100),
      stables: { DAI: { discountBps } },
    });
    if (index === 0) {
      assert.equal(buyAmount(out), USDC(20));
      assert.equal(signals.pegRampGuard, undefined);
    } else if (index === 1) {
      assert.equal(out, null);
      assert.equal(signals.pegBuyPending, 1);
    } else {
      assert.equal(out, null);
      assert.equal(signals.pegRampGuard, 1);
    }
  }
});

test("a flat persistent depeg fills one clip and never exceeds the exposure cap", () => {
  const discountBps = 4_000;
  const decimals = 18;
  let usdc = USDC(100);
  let dai = 0n;
  const buys: bigint[] = [];

  for (let round = 0; round < 20; round++) {
    const { out, signals } = decide({
      round: 10 + round,
      usdc,
      stables: { DAI: { balance: dai, decimals, discountBps } },
    });
    if (out) {
      const amountIn = buyAmount(out);
      buys.push(amountIn);
      usdc -= amountIn;
      dai += (amountIn * 10n ** BigInt(decimals)) / priceMicros(discountBps);
    } else {
      assert.equal(signals.pegBuyPending ?? signals.pegCapped, 1);
    }

    const heldUsdcUnits = stableValueUsdcUnits(dai, discountBps, decimals);
    const totalUsdcUnits = usdc + heldUsdcUnits;
    assert.ok(heldUsdcUnits <= (totalUsdcUnits * 2_000n) / 10_000n);
  }

  assert.deepEqual(buys, [USDC(20)]);
});

test("a partial peg position tops up only to the remaining exposure cap", () => {
  const discountBps = 5_000;
  const decimals = 18;
  const { out } = decide({
    usdc: USDC(90),
    stables: {
      DAI: {
        balance: stableBalanceForValue(USDC(10), discountBps, decimals),
        decimals,
        discountBps,
      },
    },
  });
  assert.equal(buyAmount(out), USDC(10));
});

test("a peg position at its cap does not buy again", () => {
  const discountBps = 5_000;
  const { out, signals } = decide({
    usdc: USDC(80),
    stables: {
      DAI: {
        balance: stableBalanceForValue(USDC(20), discountBps, 18),
        discountBps,
      },
    },
  });
  assert.equal(out, null);
  assert.equal(signals.pegCapped, 1);
});

test("a narrowing discount is not blocked by the ramp guard", () => {
  const first = decide({
    round: 10,
    stables: { DAI: { discountBps: 4_000 } },
  });
  assert.ok(first.out);

  const narrowed = decide({
    round: 12,
    stables: { DAI: { discountBps: 3_500 } },
  });
  assert.ok(narrowed.out);
  assert.equal(narrowed.signals.pegRampGuard, undefined);
});

test("discount history advances when an earlier module skips peg", () => {
  const first = decide({
    round: 1,
    stables: { DAI: { discountBps: 200 } },
  });
  assert.ok(first.out);

  observePegDiscounts(
    observation({ round: 2, stables: { DAI: { discountBps: 140 } } }) as never,
  );

  const third = decide({
    round: 3,
    stables: { DAI: { discountBps: 160 } },
  });
  assert.equal(third.out, null);
  assert.equal(third.signals.pegRampGuard, 1);
});

test("a peg buy remains pending for one round with an unchanged balance", () => {
  const first = decide({
    round: 20,
    stables: { DAI: { discountBps: 4_000 } },
  });
  assert.equal(buyAmount(first.out), USDC(20));

  const pending = decide({
    round: 21,
    stables: { DAI: { discountBps: 4_000 } },
  });
  assert.equal(pending.out, null);
  assert.equal(pending.signals.pegBuyPending, 1);

  const available = decide({
    round: 22,
    stables: { DAI: { discountBps: 4_000 } },
  });
  assert.equal(buyAmount(available.out), USDC(20));
  assert.equal(available.signals.pegBuyPending, undefined);
});

test("a pending peg buy never blocks a re-peg sell", () => {
  const first = decide({
    round: 30,
    stables: { DAI: { discountBps: 4_000 } },
  });
  assert.ok(first.out);

  const balance = 10n * 10n ** 18n;
  const sell = decide({
    round: 31,
    usdc: 0n,
    stables: { DAI: { balance, discountBps: 5 } },
  });
  assert.ok(sell.out);
  assert.equal(sell.out.action.tokenIn, "DAI");
  assert.equal(sell.out.action.amountIn, balance.toString());
});

test("the breaker suppresses buys but does not suppress full re-peg sells above the cap", () => {
  const blockedBuy = decide(
    { stables: { DAI: { discountBps: 4_000 } } },
    true,
  );
  assert.equal(blockedBuy.out, null);

  const balance = 10n * 10n ** 18n;
  const sell = decide(
    {
      usdc: 0n,
      stables: { DAI: { balance, discountBps: 5 } },
    },
    true,
  );
  assert.ok(sell.out);
  assert.equal(sell.out.action.type, "stableSwap");
  assert.equal(sell.out.action.tokenIn, "DAI");
  assert.equal(sell.out.action.amountIn, balance.toString());
});

test("discounts below the buy threshold and decisions near the end do not buy", () => {
  const shallow = decide({
    stables: { DAI: { discountBps: 119 } },
  });
  assert.equal(shallow.out, null);

  resetPegModuleForTest();
  const late = decide({
    blocksRemaining: 19,
    stables: { DAI: { discountBps: 4_000 } },
  });
  assert.equal(late.out, null);
});

test("held value and cap sizing are correct for 18- and 6-decimal stables", () => {
  const discountBps = 5_000;
  for (const [symbol, decimals] of [["DAI", 18], ["USDT", 6]] as const) {
    resetPegModuleForTest();
    const { out } = decide({
      usdc: USDC(90),
      stables: {
        [symbol]: {
          balance: stableBalanceForValue(USDC(10), discountBps, decimals),
          decimals,
          discountBps,
        },
      },
    });
    assert.equal(buyAmount(out), USDC(10), `${decimals}-decimal stable`);
  }
});
