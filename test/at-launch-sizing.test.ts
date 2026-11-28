import assert from "node:assert/strict";
import test from "node:test";

import { bestLaunchSize } from "../example/agents/at/agent.js";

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
