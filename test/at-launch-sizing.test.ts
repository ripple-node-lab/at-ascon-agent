import assert from "node:assert/strict";
import test from "node:test";

import {
  allocateLaunchSizes,
  bestLaunchSize,
  launchFutureWeights,
  launchProfitFor,
} from "../example/agents/at/agent.js";

function postFirstBuyState(seedUsdc: number, firstWaveUsd: number) {
  const x = seedUsdc + firstWaveUsd;
  const y = (seedUsdc * seedUsdc) / (seedUsdc + firstWaveUsd * 0.997);
  return {
    priceUsdcPerToken: x / y,
    liquidity: 0n,
    usdcReserveUnits: BigInt(Math.round(x * 1e6)),
    tokenReserveUnits: BigInt(Math.round(y * 1e18)),
  };
}

test("launch front-run sizing chooses a large positive-EV size on a representative wave", () => {
  // $50k seeded pool after a 0.5x-wave first block ($1,050 / block over the 23.8-block mean).
  const sized = bestLaunchSize(postFirstBuyState(50_000, 1_050), 1_050, 12_000);
  assert.equal(sized.sizeUsd, 12_000);
  assert.ok(sized.expectedUsd > 4_000, `expected positive EV, got ${sized.expectedUsd}`);
});

test("launch front-run sizing stays positive when capital limits the clip", () => {
  const sized = bestLaunchSize(postFirstBuyState(50_000, 1_050), 1_050, 500);
  assert.equal(sized.sizeUsd, 500);
  assert.ok(sized.expectedUsd > 300, `expected positive EV, got ${sized.expectedUsd}`);
});

test("launch front-run sizing returns zero without wave flow or budget", () => {
  const state = postFirstBuyState(50_000, 1_050);
  assert.deepEqual(bestLaunchSize(state, 0, 12_000), { sizeUsd: 0, expectedUsd: 0 });
  assert.deepEqual(bestLaunchSize(state, 1_050, 0), { sizeUsd: 0, expectedUsd: 0 });
});


test("launch future-wave weights cover lengths 1..75 exactly once", () => {
  const weights = launchFutureWeights();
  assert.equal(weights.length, 75);
  assert.equal(weights[0], 0.04);
  assert.ok(Math.abs(weights[1] - 0.96 * 0.04) < 1e-15);
  assert.ok(Math.abs(weights.at(-1)! - 0.96 ** 74) < 1e-15);
  assert.ok(Math.abs(weights.reduce((a, b) => a + b, 0) - 1) < 1e-12);
});

test("launch profit is negative if the wave stops immediately and grows with follow-on buys", () => {
  const state = postFirstBuyState(50_000, 1_050);
  const x = Number(state.usdcReserveUnits) / 1e6;
  const y = Number(state.tokenReserveUnits) / 1e18;
  const immediate = launchProfitFor(x, y, 1_050, 1_000, 0, 3);
  const oneMore = launchProfitFor(x, y, 1_050, 1_000, 1, 3);
  const tenMore = launchProfitFor(x, y, 1_050, 1_000, 10, 3);
  assert.ok(immediate < 0, `immediate stop should lose fees/impact, got ${immediate}`);
  assert.ok(oneMore > immediate, "one follow-on buy should improve the round trip");
  assert.ok(tenMore > oneMore, "ten follow-on buys should improve the round trip");
});

test("launch profit increases with wave size and hidden ceiling", () => {
  const state = postFirstBuyState(50_000, 1_050);
  const x = Number(state.usdcReserveUnits) / 1e6;
  const y = Number(state.tokenReserveUnits) / 1e18;
  assert.ok(
    launchProfitFor(x, y, 2_000, 1_000, 10, 3) >
      launchProfitFor(x, y, 500, 1_000, 10, 3),
    "larger follow-on wave buys should be worth more",
  );
  assert.ok(
    launchProfitFor(x, y, 1_050, 1_000, 10, 4) >
      launchProfitFor(x, y, 1_050, 1_000, 10, 1.5),
    "a higher hidden ceiling should be worth more",
  );
});

test("launch sizing subtracts round-trip cost once, not once per ceiling sample", () => {
  const state = postFirstBuyState(50_000, 1_050);
  const gross = bestLaunchSize(state, 1_050, 12_000, 0);
  const net = bestLaunchSize(state, 1_050, 12_000, 1_000);
  assert.equal(net.sizeUsd, gross.sizeUsd);
  assert.ok(Math.abs(net.expectedUsd - (gross.expectedUsd - 1_000)) < 1e-9);
});

test("launch sizing rejects malformed reserves and sub-step budgets", () => {
  const state = postFirstBuyState(50_000, 1_050);
  assert.deepEqual(bestLaunchSize(state, 1_050, 499), { sizeUsd: 0, expectedUsd: 0 });
  assert.deepEqual(
    bestLaunchSize({ ...state, usdcReserveUnits: 0n }, 1_050, 12_000),
    { sizeUsd: 0, expectedUsd: 0 },
  );
  assert.deepEqual(
    bestLaunchSize({ ...state, tokenReserveUnits: 0n }, 1_050, 12_000),
    { sizeUsd: 0, expectedUsd: 0 },
  );
});

test("launch allocation shifts scarce capital away from a thin wave", () => {
  const deep = { state: postFirstBuyState(80_000, 3_000), waveUsd: 3_000 };
  const thin = { state: postFirstBuyState(55_000, 800), waveUsd: 800 };
  const allocated = allocateLaunchSizes([deep, thin], 10_000, 80);
  assert.equal(allocated.length, 2);
  assert.ok(allocated[0].sizeUsd > allocated[1].sizeUsd, JSON.stringify(allocated));
  assert.equal(allocated[0].sizeUsd + allocated[1].sizeUsd <= 10_000, true);
  assert.ok(allocated[0].expectedUsd > 25);
});

test("launch allocation leaves budget unused when marginal EV is negative", () => {
  const shallow = { state: postFirstBuyState(20_000, 500), waveUsd: 500 };
  const allocated = allocateLaunchSizes([shallow], 25_000, 80);
  assert.ok(allocated[0].sizeUsd < 25_000, JSON.stringify(allocated));
});

test("launch allocation can reject every below-floor candidate", () => {
  const impossible = { state: postFirstBuyState(20_000, 10), waveUsd: 10 };
  assert.deepEqual(allocateLaunchSizes([impossible], 10_000, 80), [
    { sizeUsd: 0, expectedUsd: 0 },
  ]);
  assert.deepEqual(allocateLaunchSizes([], 10_000, 80), []);
});

test("launch allocation uses the high-EV candidate once, not every equal split", () => {
  const strong = { state: postFirstBuyState(80_000, 3_000), waveUsd: 3_000 };
  const weak = { state: postFirstBuyState(20_000, 500), waveUsd: 500 };
  const joint = allocateLaunchSizes([strong, weak], 12_000, 80);
  const equalStrong = bestLaunchSize(strong.state, strong.waveUsd, 6_000, 80);
  assert.ok(joint[0].sizeUsd >= equalStrong.sizeUsd, JSON.stringify({ joint, equalStrong }));
});
