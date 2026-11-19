// agent-yield.test.ts — node:test coverage for the idle-balance yield layer:
// env parsing, the per-asset floor/keep math, withdraw-on-deficit capping
// (supplied balance, pool liquidity), the fuel reserve, Recovery-Mode SP
// suppression, and the dust guards. Run:
//   npx tsx --test example/agents/band-taker/agent-yield.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  yieldConfigFromEnv,
  yieldEvaluate,
  type YieldConfig,
  type YieldEvalInput,
  type YieldPlan,
} from "./agent-yield.js";

const U = 1_000_000n; // 1 USDC (6dp)
const W = 1_000_000_000_000_000_000n; // 1 WETH / 1 eUSD (18dp)

const CFG: YieldConfig = {
  aaveEnabled: true,
  spEnabled: true,
  aaveMinUsdcUnits: 5000n * U,
  aaveMinWethWei: W / 2n,
  aaveStepUsdcUnits: 1n, // 1n = below the dust guards -> legacy behaviour
  aaveStepWethWei: 1n,
  spMinEusdWei: 5000n * W,
};

const INPUT: YieldEvalInput = {
  wethAvailWei: 2n * W,
  usdcAvailUnits: 10_000n * U,
  eusdAvailWei: 10_000n * W,
  wethReserveWei: 0n,
};

const leaves = (p: YieldPlan) => (p.kind === "plan" ? p.leaves : []);

// ---- env parsing -------------------------------------------------------------

test("env: both lanes OFF by default, floors at spec defaults", () => {
  const c = yieldConfigFromEnv({});
  assert.equal(c.aaveEnabled, false);
  assert.equal(c.spEnabled, false);
  assert.equal(c.aaveMinUsdcUnits, 5000n * U);
  assert.equal(c.aaveMinWethWei, W / 2n);
  assert.equal(c.aaveStepUsdcUnits, 1000n * U);
  assert.equal(c.aaveStepWethWei, W / 2n);
  assert.equal(c.spMinEusdWei, 5000n * W);
});

test("env: opt-in flags, integer wei vs decimal parsing, garbage falls back", () => {
  const c = yieldConfigFromEnv({
    YIELD_AAVE: "1",
    YIELD_SP: "1",
    YIELD_AAVE_MIN_USD: "1234.5",
    YIELD_AAVE_MIN_WETH_WEI: "250000000000000000", // integer = raw wei
    YIELD_SP_MIN_EUSD: "10.25",
  });
  assert.equal(c.aaveEnabled, true);
  assert.equal(c.spEnabled, true);
  assert.equal(c.aaveMinUsdcUnits, 12345n * 100_000n); // 1234.5 USDC
  assert.equal(c.aaveMinWethWei, 250_000_000_000_000_000n);
  assert.equal(c.spMinEusdWei, 1025n * W / 100n);

  const g = yieldConfigFromEnv({
    YIELD_AAVE: "yes", // only "1" enables
    YIELD_SP: "",
    YIELD_AAVE_MIN_USD: "abc",
    YIELD_AAVE_MIN_WETH_WEI: "0.75", // decimal = ETH
    YIELD_SP_MIN_EUSD: "-5",
  });
  assert.equal(g.aaveEnabled, false);
  assert.equal(g.spEnabled, false);
  assert.equal(g.aaveMinUsdcUnits, 0n); // garbage parses to 0
  assert.equal(g.aaveMinWethWei, 750_000_000_000_000_000n);
  assert.equal(g.spMinEusdWei, 0n);

  const s = yieldConfigFromEnv({
    YIELD_AAVE_STEP_USD: "250.5",
    YIELD_AAVE_STEP_WETH_WEI: "0.25",
  });
  assert.equal(s.aaveStepUsdcUnits, 250_500_000n);
  assert.equal(s.aaveStepWethWei, 250_000_000_000_000_000n);
});

// ---- aave supply -------------------------------------------------------------

test("aave: supplies the excess above the floor, both assets", () => {
  const p = yieldEvaluate({ ...INPUT }, CFG);
  const l = leaves(p);
  assert.equal(l.length, 3); // USDC + WETH supplies + eUSD SP deposit
  const usdc = l.find((x) => x.type === "aaveSupply" && x.asset === "USDC");
  const weth = l.find((x) => x.type === "aaveSupply" && x.asset === "WETH");
  assert.deepEqual(usdc, {
    type: "aaveSupply",
    asset: "USDC",
    amount: (5000n * U).toString(),
  });
  assert.deepEqual(weth, {
    type: "aaveSupply",
    asset: "WETH",
    amount: (3n * W / 2n).toString(),
  });
});

test("aave: balance at exactly the floor supplies nothing", () => {
  const p = yieldEvaluate(
    { ...INPUT, usdcAvailUnits: 5000n * U, wethAvailWei: W / 2n, eusdAvailWei: 0n },
    CFG,
  );
  assert.equal(p.kind, "noop");
});

test("aave: dust excess below the guard supplies nothing", () => {
  const p = yieldEvaluate(
    {
      ...INPUT,
      usdcAvailUnits: 5000n * U + U / 2n, // excess 0.5 USDC < 1 USDC dust
      wethAvailWei: W / 2n + W / 2000n, // excess 0.0005 WETH < 0.001 dust
      eusdAvailWei: 0n,
    },
    CFG,
  );
  assert.equal(p.kind, "noop");
});

test("aave: disabled lane emits nothing even with balances", () => {
  const p = yieldEvaluate(INPUT, { ...CFG, aaveEnabled: false, spEnabled: false });
  assert.equal(p.kind, "noop");
});

test("venues absent from the observation emit no leaves for that venue", () => {
  // aaveAvailable=false: no aaveSupply/aaveWithdraw even with full
  // balances — a disabled action type would get a merged bundle rejected.
  const noAave = yieldEvaluate({ ...INPUT, aaveAvailable: false }, CFG);
  assert.deepEqual(leaves(noAave), [
    { type: "liquityProvideToSP", amountEusdWei: (5000n * W).toString() },
  ]);
  const noLiq = yieldEvaluate({ ...INPUT, liquityAvailable: false }, CFG);
  assert.equal(
    leaves(noLiq).every(
      (x) => x.type === "aaveSupply" || x.type === "aaveWithdraw",
    ),
    true,
  );
  const neither = yieldEvaluate(
    { ...INPUT, aaveAvailable: false, liquityAvailable: false },
    CFG,
  );
  assert.equal(neither.kind, "noop");
});

// ---- aave withdraw -----------------------------------------------------------

test("aave: deficit below floor withdraws the shortfall from supplied", () => {
  const p = yieldEvaluate(
    {
      ...INPUT,
      usdcAvailUnits: 2000n * U, // deficit 3000 USDC
      aaveSuppliedUsdcUnits: 8000n * U,
      wethAvailWei: W / 2n, // at floor: nothing on the WETH leg
      eusdAvailWei: 0n,
    },
    CFG,
  );
  assert.deepEqual(leaves(p), [
    { type: "aaveWithdraw", asset: "USDC", amount: (3000n * U).toString() },
  ]);
});

test("aave: withdraw is capped by the supplied balance", () => {
  const p = yieldEvaluate(
    {
      ...INPUT,
      usdcAvailUnits: 0n,
      aaveSuppliedUsdcUnits: 1000n * U,
      wethAvailWei: W / 2n,
      eusdAvailWei: 0n,
    },
    CFG,
  );
  assert.deepEqual(leaves(p), [
    { type: "aaveWithdraw", asset: "USDC", amount: (1000n * U).toString() },
  ]);
});

test("aave: withdraw is capped by observed pool liquidity", () => {
  const p = yieldEvaluate(
    {
      ...INPUT,
      usdcAvailUnits: 0n,
      aaveSuppliedUsdcUnits: 9000n * U,
      aavePoolLiquidityUsdc: 500n * U,
      wethAvailWei: W / 2n,
      eusdAvailWei: 0n,
    },
    CFG,
  );
  assert.deepEqual(leaves(p), [
    { type: "aaveWithdraw", asset: "USDC", amount: (500n * U).toString() },
  ]);
});

test("aave: nothing supplied and below floor emits no withdraw", () => {
  const p = yieldEvaluate(
    { ...INPUT, usdcAvailUnits: 0n, wethAvailWei: W / 2n, eusdAvailWei: 0n },
    CFG,
  );
  assert.equal(p.kind, "noop");
});

// ---- fuel reserve ------------------------------------------------------------

test("aave: WETH supply respects the fuel reserve on top of the floor", () => {
  const p = yieldEvaluate(
    { ...INPUT, wethAvailWei: W, wethReserveWei: W / 5n, eusdAvailWei: 0n },
    CFG,
  );
  // keep = 0.5 + 0.2 = 0.7 WETH; excess = 0.3 WETH.
  assert.deepEqual(leaves(p), [
    { type: "aaveSupply", asset: "USDC", amount: (5000n * U).toString() },
    { type: "aaveSupply", asset: "WETH", amount: (3n * W / 10n).toString() },
  ]);
});

test("aave: reserve shortfall triggers a WETH withdraw", () => {
  const p = yieldEvaluate(
    {
      ...INPUT,
      usdcAvailUnits: 0n,
      aaveSuppliedUsdcUnits: 0n,
      wethAvailWei: W / 2n, // at floor but under floor+reserve
      wethReserveWei: W / 2n,
      aaveSuppliedWethWei: 2n * W,
      eusdAvailWei: 0n,
    },
    CFG,
  );
  assert.deepEqual(leaves(p), [
    { type: "aaveWithdraw", asset: "WETH", amount: (W / 2n).toString() },
  ]);
});

// ---- hysteresis (dead band around the floor) -----------------------------------

const STEP_CFG: YieldConfig = {
  ...CFG,
  aaveStepUsdcUnits: 1000n * U, // $1,000 dead band
  aaveStepWethWei: W / 4n, // 0.25 WETH
};

test("aave step: sub-band excess and deficit emit nothing", () => {
  // Wallet oscillating $800 around the floor: neither direction fires.
  const over = yieldEvaluate(
    {
      ...INPUT,
      usdcAvailUnits: 5000n * U + 800n * U, // excess $800 < $1000 band
      wethAvailWei: W / 2n + W / 10n, // excess 0.1 WETH < 0.25 band
      eusdAvailWei: 0n,
    },
    STEP_CFG,
  );
  assert.equal(over.kind, "noop");

  const under = yieldEvaluate(
    {
      ...INPUT,
      usdcAvailUnits: 5000n * U - 800n * U, // deficit $800 < $1000 band
      aaveSuppliedUsdcUnits: 9000n * U,
      wethAvailWei: W / 2n - W / 10n,
      aaveSuppliedWethWei: 2n * W,
      eusdAvailWei: 0n,
    },
    STEP_CFG,
  );
  assert.equal(under.kind, "noop");
});

test("aave step: over-band deficit still withdraws a sub-band clamped amount", () => {
  // Deficit $1,500 >= band, but only $500 supplied: pull the $500 anyway.
  const p = yieldEvaluate(
    {
      ...INPUT,
      usdcAvailUnits: 5000n * U - 1500n * U,
      aaveSuppliedUsdcUnits: 500n * U,
      wethAvailWei: W / 2n,
      eusdAvailWei: 0n,
    },
    STEP_CFG,
  );
  assert.deepEqual(leaves(p), [
    { type: "aaveWithdraw", asset: "USDC", amount: (500n * U).toString() },
  ]);
});

test("aave step: over-band excess supplies and over-band deficit withdraws", () => {
  const over = yieldEvaluate(
    {
      ...INPUT,
      usdcAvailUnits: 5000n * U + 1500n * U, // excess $1,500 >= band
      wethAvailWei: W / 2n, // WETH exactly at floor
      eusdAvailWei: 0n,
    },
    STEP_CFG,
  );
  assert.deepEqual(leaves(over), [
    { type: "aaveSupply", asset: "USDC", amount: (1500n * U).toString() },
  ]);

  const under = yieldEvaluate(
    {
      ...INPUT,
      usdcAvailUnits: 5000n * U - 1500n * U,
      aaveSuppliedUsdcUnits: 9000n * U,
      wethAvailWei: W / 2n - W / 2n, // 0: deficit 0.5 >= 0.25 band
      aaveSuppliedWethWei: 2n * W,
      eusdAvailWei: 0n,
    },
    STEP_CFG,
  );
  assert.deepEqual(leaves(under), [
    { type: "aaveWithdraw", asset: "USDC", amount: (1500n * U).toString() },
    { type: "aaveWithdraw", asset: "WETH", amount: (W / 2n).toString() },
  ]);
});

// ---- stability pool ----------------------------------------------------------

test("sp: deposits the excess eUSD above the floor", () => {
  const p = yieldEvaluate({ ...INPUT, usdcAvailUnits: 0n, wethAvailWei: 0n }, CFG);
  assert.deepEqual(leaves(p), [
    { type: "liquityProvideToSP", amountEusdWei: (5000n * W).toString() },
  ]);
});

test("sp: Recovery Mode suppresses all SP actions", () => {
  const p = yieldEvaluate(
    {
      ...INPUT,
      usdcAvailUnits: 0n,
      wethAvailWei: 0n,
      recoveryMode: true,
      spDepositEusdWei: 9000n * W,
    },
    CFG,
  );
  // eUSD is 10k over a 5k floor and 9k sits in the SP — neither a deposit
  // nor a withdraw may fire.
  assert.equal(p.kind, "noop");
});

test("sp: deficit below floor withdraws from the deposit", () => {
  const p = yieldEvaluate(
    {
      ...INPUT,
      usdcAvailUnits: 0n,
      wethAvailWei: 0n,
      eusdAvailWei: 1000n * W,
      spDepositEusdWei: 20_000n * W,
    },
    CFG,
  );
  assert.deepEqual(leaves(p), [
    { type: "liquityWithdrawFromSP", amountEusdWei: (4000n * W).toString() },
  ]);
});

test("sp: withdraw is capped by the deposit; no deposit = no withdraw", () => {
  const capped = yieldEvaluate(
    {
      ...INPUT,
      usdcAvailUnits: 0n,
      wethAvailWei: 0n,
      eusdAvailWei: 0n,
      spDepositEusdWei: 500n * W,
    },
    CFG,
  );
  assert.deepEqual(leaves(capped), [
    { type: "liquityWithdrawFromSP", amountEusdWei: (500n * W).toString() },
  ]);
  const none = yieldEvaluate(
    { ...INPUT, usdcAvailUnits: 0n, wethAvailWei: 0n, eusdAvailWei: 0n },
    CFG,
  );
  assert.equal(none.kind, "noop");
});
