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
    readContract({ functionName, args }: { functionName?: string; args: readonly string[] }) {
      if (functionName === "getUserAccountData") started.push(args[0]);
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

const liquidatableAccount = [0n, 1_000_000_000_000n, 0n, 0n, 0n, (98n * 10n ** 18n) / 100n];

function actionableObs() {
  return {
    round: 10,
    blocksRemaining: 100,
    fairPriceUsdcPerWeth: 3_000,
    balances: { ethWei: "0", wethWei: "0", usdcUnits: (10_000n * 10n ** 6n).toString() },
    competition: { maxCompetitorPriorityFeeWei: "0", recentRevertRate: 0 },
    limits: {
      defaultPriorityFeePerGasWei: "1",
      maxPriorityFeePerGasWei: "1000000000000000000",
    },
  };
}

function liquidationClient(args: { allowance: bigint; simulate: boolean; bothLiquidatable?: boolean }) {
  let simulations = 0;
  let allowanceReads = 0;
  return {
    client: {
      readContract({ functionName, args: callArgs }: { functionName?: string; args?: readonly string[] }) {
        if (functionName === "getUserAccountData") {
          const first = callArgs?.[0]?.endsWith("0001");
          return Promise.resolve(first || args.bothLiquidatable ? liquidatableAccount : healthyAccount);
        }
        if (functionName === "allowance") {
          allowanceReads++;
          return Promise.resolve(args.allowance);
        }
        return Promise.reject(new Error(`unexpected read ${functionName}`));
      },
      simulateContract() {
        simulations++;
        return args.simulate
          ? Promise.resolve({ result: undefined })
          : Promise.reject(new Error("liquidation would revert"));
      },
    },
    simulations: () => simulations,
    allowanceReads: () => allowanceReads,
  };
}

test("approved liquidation candidates are dry-run before sending", async () => {
  const usdcBal = 10_000n * 10n ** 6n;
  const { client, simulations } = liquidationClient({ allowance: usdcBal, simulate: true });
  const out = await liquidationModule(actionableObs() as never, { ...ctx, publicClient: client } as never, {});
  assert.equal(out?.action.type, "rawBundle");
  assert.equal((out?.action as { txs: unknown[] }).txs.length, 1, "approved liquidation must not repay the approve cost");
  assert.equal(simulations(), 1);
});

test("a failed liquidation dry-run suppresses the reverting send", async () => {
  const usdcBal = 10_000n * 10n ** 6n;
  const { client, simulations } = liquidationClient({ allowance: usdcBal, simulate: false });
  const out = await liquidationModule(actionableObs() as never, { ...ctx, publicClient: client } as never, {});
  assert.equal(out, null);
  assert.equal(simulations(), 1);
});

test("the first unapproved liquidation still carries its approve in the bundle", async () => {
  const { client, simulations } = liquidationClient({ allowance: 0n, simulate: false });
  const out = await liquidationModule(actionableObs() as never, { ...ctx, publicClient: client } as never, {});
  assert.equal(out?.action.type, "rawBundle");
  assert.equal((out?.action as { txs: unknown[] }).txs.length, 2, "first liquidation must carry the approve");
  assert.equal(simulations(), 0);
});

test("multiple liquidation candidates share one allowance read per decide", async () => {
  const usdcBal = 10_000n * 10n ** 6n;
  const { client, simulations, allowanceReads } = liquidationClient({
    allowance: usdcBal,
    simulate: false,
    bothLiquidatable: true,
  });
  const out = await liquidationModule(actionableObs() as never, { ...ctx, publicClient: client } as never, {});
  assert.equal(out, null);
  assert.equal(simulations(), 2);
  assert.equal(allowanceReads(), 1);
});

