import assert from "node:assert/strict";
import test from "node:test";

import { competitiveBid } from "../example/agents/at/agent.js";

function obs(competitorWei: string, defaultWei = "100000000") {
  return {
    competition: { maxCompetitorPriorityFeeWei: competitorWei, recentRevertRate: 0 },
    limits: {
      defaultPriorityFeePerGasWei: defaultWei,
      maxPriorityFeePerGasWei: "1000000000000000000",
    },
  } as never;
}

test("uncontested blocks use a half-gwei floor instead of a one-gwei donation", () => {
  const signals: Record<string, number> = {};
  const bid = competitiveBid(obs("0"), 100, 3000, signals);
  assert.equal(bid, 500_000_000n);
  assert.equal(signals.competitorMaxGwei, 0);
});

test("a large competitor still receives the twenty percent ordering margin", () => {
  const bid = competitiveBid(obs("5000000000"), 100, 3000, {});
  assert.equal(bid, 6_000_000_000n);
});

test("the half-gwei safety margin still dominates around one gwei", () => {
  const bid = competitiveBid(obs("1000000000"), 100, 3000, {});
  assert.equal(bid, 1_500_000_000n);
});

test("the low-competition margin still strictly outbids a small observed competitor", () => {
  const bid = competitiveBid(obs("180000000"), 100, 3000, {});
  assert.equal(bid, 680_000_000n);
});

test("stressed revert blocks use the larger sixty percent margin", () => {
  const o = obs("1000000000") as {
    competition: { maxCompetitorPriorityFeeWei: string; recentRevertRate: number };
  };
  o.competition.recentRevertRate = 0.5;
  const bid = competitiveBid(o as never, 100, 3000, {});
  assert.equal(bid, 1_600_000_000n);
});

test("profit ceilings still cap otherwise aggressive bids", () => {
  // 0.01 USD of profit over 400k gas at $3000/ETH is far below one gwei.
  const bid = competitiveBid(obs("1000000000"), 0.01, 3000, {});
  assert.ok(bid < 1_200_000_000n);
});
