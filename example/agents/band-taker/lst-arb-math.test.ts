// Unit tests for lst-arb-math.ts — the sizing/floor formulas behind the LST
// mint -> pool-sell micro-arb leg in executor-runner.ts.
// Run: node --import tsx --test example/agents/band-taker/lst-arb-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  LST_ARB_DRIFT_SCALE,
  lstArbEdgeUsd8,
  lstArbMintOut,
  lstArbSellDx,
  lstArbWethFloor,
} from "./lst-arb-math.js";
import { WAD } from "./stable-math.js";

// Reference values from the live devnet (blocks ~36949-37156): vault rate
// 1.00428 WETH/LST, WETH fair feed $3,000, pool paying ~1.0054 WETH/LST.
const RATE = 1_004_280_759_303_512_800n; // 1.0042807593e18
const FAIR = 3_000n * 10n ** 8n;

test("lstArbMintOut: wethIn/rate floored, degenerate inputs", () => {
  // 1 WETH at rate 1.0042807593 -> 0.995737 LST (the rate-rounded model;
  // the eval uses the on-chain convertToShares, which differs by dust).
  assert.equal(lstArbMintOut(WAD, RATE), 995_737_487_486_585_339n);
  // rate = 1 -> 1:1.
  assert.equal(lstArbMintOut(WAD, WAD), WAD);
  // rate > 1 -> fewer shares than WETH in.
  assert.ok(lstArbMintOut(WAD, RATE) < WAD);
  // Rounding: 1 wei of WETH at this rate -> floor(1e18/1.0042807593) = 0.
  assert.equal(lstArbMintOut(1n, RATE), 0n);
  // Boundary +1 wei of mint resolution is exact, not a crash.
  assert.equal(lstArbMintOut(RATE, RATE), WAD);
  // Degenerate inputs.
  assert.equal(lstArbMintOut(0n, RATE), 0n);
  assert.equal(lstArbMintOut(WAD, 0n), 0n);
  assert.equal(lstArbMintOut(-1n, RATE), 0n);
});

test("lstArbSellDx: drift buffer trims the mint, dust stays ours", () => {
  const minted = 995_737_487_486_585_339n;
  // No buffer -> sell everything.
  assert.equal(lstArbSellDx(minted, 0n), minted);
  // 10 ppm -> 0.001% off: dust = floor toward zero, so dx <= minted*(1-ppm).
  const dx = lstArbSellDx(minted, 10n);
  assert.equal(dx, (minted * 999_990n) / LST_ARB_DRIFT_SCALE);
  assert.ok(dx < minted);
  // The dust covers ~10 rate ticks of 1e-6 each.
  const dust = minted - dx;
  assert.ok(dust >= (minted * 10n) / 1_000_000n - 1n);
  // Buffer larger than the scale would wrap negative — inputs are operator
  // knobs, so pin the contract: dx never exceeds minted for ppm <= scale.
  assert.ok(lstArbSellDx(minted, 1_000_000n) === 0n);
  // Degenerate: nothing minted -> nothing sold.
  assert.equal(lstArbSellDx(0n, 10n), 0n);
  assert.equal(lstArbSellDx(-1n, 10n), 0n);
  // Tiny mint under the buffer still floors to 0 rather than revert.
  assert.equal(lstArbSellDx(999n, 10n), 998n);
  // Negative buffer is meaningless — treated as no buffer, never exceeds
  // minted (a dx > minted would sell shares the executor does not hold and
  // revert every send).
  assert.equal(lstArbSellDx(minted, -1n), minted);
  assert.equal(lstArbSellDx(minted, -1_000_000n), minted);
});

test("lstArbEdgeUsd8: sell proceeds at fair minus cost basis, signed", () => {
  const notional = WAD * FAIR / WAD; // 1 WETH at fair = $3,000 in USD8
  // sellOut 1.0054 WETH at $3,000 -> +$16.2 USD8 gross vs 1 WETH basis.
  const sellOut = 1_005_400_000_000_000_000n;
  const edge = lstArbEdgeUsd8(sellOut, FAIR, notional);
  assert.equal(edge, (sellOut * FAIR) / WAD - notional);
  assert.ok(edge > 0n);
  // Under-water quote -> negative (the caller skips, does not fire).
  const under = lstArbEdgeUsd8(999_000_000_000_000_000n, FAIR, notional);
  assert.ok(under < 0n);
  // Exact breakeven -> 0.
  assert.equal(lstArbEdgeUsd8(WAD, FAIR, notional), 0n);
  // Zero fair -> edge = -notional (caller early-outs on the feed gate anyway).
  assert.equal(lstArbEdgeUsd8(sellOut, 0n, notional), -notional);
});

test("lstArbWethFloor: ceil usd8 -> weth at fair, dust rounds up", () => {
  // $1.50 at $3,000/WETH -> 0.0005 ETH exactly.
  assert.equal(lstArbWethFloor(150_000_000n, FAIR), 500_000_000_000_000n);
  // Non-divisible inputs must ceil, not truncate — the floor is the leg's
  // profit guarantee and dust must never undercut it.
  assert.equal(lstArbWethFloor(150_000_001n, FAIR), 500_000_003_333_334n);
  // Smallest unit: $1e-8 -> ceil(1e18/3e11) = 3,333,334 wei.
  assert.equal(lstArbWethFloor(1n, FAIR), 3_333_334n);
  // floorUsd8 = 0 -> 0 (the probe estimate carries a zero floor).
  assert.equal(lstArbWethFloor(0n, FAIR), 0n);
  // wethFair = 0 -> 0 instead of a divide-by-zero throw; the eval's feed gate
  // rejects the block before this value would be used.
  assert.equal(lstArbWethFloor(150_000_000n, 0n), 0n);
  assert.equal(lstArbWethFloor(-1n, FAIR), 0n);
  // Alternate scale sanity: $0.01 at $3,000 -> ~3.3 GWEI, ceil.
  assert.equal(
    lstArbWethFloor(1_000_000n, FAIR),
    (1_000_000n * WAD + FAIR - 1n) / FAIR,
  );
});
