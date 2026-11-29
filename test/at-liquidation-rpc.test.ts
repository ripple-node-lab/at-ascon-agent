import assert from "node:assert/strict";
import test from "node:test";

process.env.ERIS_LIQUIDATION_VICTIMS = [
  "0x2000000000000000000000000000000000000001",
  "0x2000000000000000000000000000000000000002",
].join(",");

const { liquidationModule } = await import("../example/agents/at/agent.js");

function obs() {
  return {
    round: 10,
    blocksRemaining: 100,
    balances: { usdcUnits: (10_000n * 10n ** 6n).toString() },
  };
}

const ctx = {
  address: "0x3333333333333333333333333333333333333333",
  log() {},
};

const healthyAccount = [0n, 0n, 0n, 0n, 0n, 2n * 10n ** 18n];

test("liquidation victim account reads run in parallel", async () => {
  const started: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const publicClient = {
    readContract({ args }: { args: readonly string[] }) {
      started.push(args[0]);
      return gate.then(() => healthyAccount);
    },
  };
  const pending = liquidationModule(obs() as never, { ...ctx, publicClient } as never, {});
  for (let i = 0; i < 20 && started.length < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(started.length, 2, "sequential reads would not start both victims yet");
  release();
  assert.equal(await pending, null);
});

test("hung liquidation account reads are bounded", async () => {
  const publicClient = {
    readContract: () => new Promise(() => {}),
  };
  const started = Date.now();
  const out = await liquidationModule(obs() as never, { ...ctx, publicClient } as never, {});
  assert.equal(out, null);
  assert.ok(Date.now() - started < 1_200, "liquidation account reads were not bounded");
});


test("a rejected liquidation account read skips that victim without throwing", async () => {
  const publicClient = {
    readContract: () => Promise.reject(new Error("rpc unavailable")),
  };
  const out = await liquidationModule(
    {
      round: 1,
      blocksRemaining: 100,
      balances: { usdcUnits: "10000000000" },
      prices: { wethUsd: 3000 },
      limits: { defaultPriorityFeePerGasWei: "1" },
      competition: { maxCompetitorPriorityFeeWei: "0" },
    } as never,
    { publicClient, log: () => undefined } as never,
    {},
  );
  assert.equal(out, null);
});
