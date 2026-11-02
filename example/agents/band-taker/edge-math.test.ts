// Unit tests for edge-math.ts — the scalar sizing/floor formulas behind the
// single-leg fair-edge strategy. Run: node --import tsx --test example/agents/band-taker/edge-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  approveTargetBase,
  buyAllowedAtFair,
  buyEdgeUsd8,
  buyFloorBase,
  edgeBpsOf,
  edgeQuotePlausible,
  EDGE_IMPLAUSIBLE_DEFAULT_BPS,
  edgeBuyThrottleNext,
  feedIsStale,
  feedTier,
  degradedMarginOk,
  legNeedBase,
  pullWouldFail,
  mergeApproveNeed,
  chooseTopupNeed,
  type ApproveNeed,
  buyHeadroomUsdc,
  parseUsdcLadder,
  sellEdgeUsd8,
  sellFloorUsdc,
  sellLegSize,
  spikeAmountIns,
  throttledBuySizeUsdc,
  USD8_PER_USDC,
} from "./edge-math.js";

// Reference values: fair WETH $2,930 (18dp base), WBTC $60,500 (8dp base),
// leg $2,000 USDC, floor $6 (gas $2 + alpha $4).
const WETH_FAIR = 2930n * 10n ** 8n;
const WBTC_FAIR = 60_500n * 10n ** 8n;
const WETH_SCALE = 10n ** 18n;
const WBTC_SCALE = 10n ** 8n;
const LEG_USDC = 2000n * 10n ** 6n;
const LEG_USD8 = LEG_USDC * USD8_PER_USDC; // 200_000_000_000
const FLOOR_USD8 = 6n * 10n ** 8n;

test("buyEdgeUsd8: positive when venue prices below fair, negative above", () => {
  // 0.685 WETH out for $2,000: 0.685 * 2930 = $2,007.05 -> +$7.05 edge.
  const baseOut = 685n * 10n ** 15n;
  assert.equal(
    buyEdgeUsd8(baseOut, WETH_FAIR, WETH_SCALE, LEG_USD8),
    705_000_000n,
  );
  // Same output for $2,100 notional -> negative edge.
  assert.ok(
    buyEdgeUsd8(baseOut, WETH_FAIR, WETH_SCALE, 2100n * 10n ** 8n) < 0n,
  );
});

test("sellEdgeUsd8: positive when venue prices above fair", () => {
  const notionalUsd8 = (685n * 10n ** 15n * WETH_FAIR) / WETH_SCALE; // $2,007.05
  // Venue returns $2,020 -> +$12.95 edge.
  assert.equal(sellEdgeUsd8(2020n * 10n ** 6n, notionalUsd8), 1_295_000_000n);
  assert.ok(sellEdgeUsd8(2000n * 10n ** 6n, notionalUsd8) < 0n);
});

test("buyFloorBase: floor covers notional+floorUsd8 at fair", () => {
  const floor = buyFloorBase(LEG_USD8, FLOOR_USD8, WETH_SCALE, WETH_FAIR);
  // Ceiling rounding: for a 18dp base the covered value lands exactly on target
  // (the residue is << 1 base wei), never below it.
  const coveredUsd8 = (floor * WETH_FAIR) / WETH_SCALE;
  assert.equal(coveredUsd8, LEG_USD8 + FLOOR_USD8);
  // Zero floor = breakeven at fair: a +alpha quote still clears it.
  const breakeven = buyFloorBase(LEG_USD8, 0n, WETH_SCALE, WETH_FAIR);
  const baseOut = 685n * 10n ** 15n; // +$7.05 edge quote
  assert.ok(baseOut >= breakeven);
});

test("buyFloorBase: rounds UP when the division has a remainder", () => {
  const num = (LEG_USD8 + 1n) * WETH_SCALE; // non-exact division
  const floor = buyFloorBase(LEG_USD8, 1n, WETH_SCALE, WETH_FAIR);
  assert.equal(floor, num / WETH_FAIR + 1n);
  // Covered value is never below the required notional+floor.
  assert.ok((floor * WETH_FAIR) / WETH_SCALE >= LEG_USD8 + 1n);
});

test("sellFloorUsdc: floor covers base at fair plus floorUsd8", () => {
  const amountIn = 685n * 10n ** 15n; // 0.685 WETH
  const floor = sellFloorUsdc(amountIn, WETH_FAIR, FLOOR_USD8, WETH_SCALE);
  // 0.685 * 2930 + 6 = 2007.05 + 6 = 2013.05 USDC -> 2_013_050_000 units.
  assert.equal(floor, 2_013_050_000n);
  const coveredUsd8 = floor * USD8_PER_USDC;
  const baseUsd8 = (amountIn * WETH_FAIR) / WETH_SCALE;
  assert.ok(coveredUsd8 >= baseUsd8 + FLOOR_USD8); // ceiling: never under-covers
  assert.ok(coveredUsd8 - (baseUsd8 + FLOOR_USD8) < 10n ** 4n);
});

test("sellFloorUsdc: rounds UP when the division has a remainder", () => {
  // 0.03333 WBTC at $60,500 + $0.00000001 floor: numerator % denominator != 0.
  const floor = sellFloorUsdc(3_333_333n, WBTC_FAIR, 1n, WBTC_SCALE);
  const coveredUsd8 = floor * USD8_PER_USDC;
  const targetUsd8 = (3_333_333n * WBTC_FAIR) / WBTC_SCALE + 1n;
  assert.ok(coveredUsd8 >= targetUsd8);
  assert.ok(coveredUsd8 - targetUsd8 < 10n ** 4n);
});

test("floors work on 8-decimal bases (WBTC)", () => {
  // 0.03305785 WBTC at $60,500 = $1,999.9999; floor covers that + $6 (ceiling).
  const floor = sellFloorUsdc(3_305_785n, WBTC_FAIR, FLOOR_USD8, WBTC_SCALE);
  const coveredUsd8 = floor * USD8_PER_USDC;
  const targetUsd8 = (3_305_785n * WBTC_FAIR) / WBTC_SCALE + FLOOR_USD8;
  assert.ok(coveredUsd8 >= targetUsd8);
  assert.ok(coveredUsd8 - targetUsd8 < 10n ** 6n);
});

test("legNeedBase: leg sized in base units at fair", () => {
  // $2,000 at $2,930 -> 0.68259 WETH; at $60,500 -> 0.03305 WBTC.
  assert.equal(
    legNeedBase(LEG_USD8, WETH_FAIR, WETH_SCALE),
    682_593_856_655_290_102n,
  );
  assert.equal(legNeedBase(LEG_USD8, WBTC_FAIR, WBTC_SCALE), 3_305_785n);
});

test("sellLegSize: full leg when balance covers, capped otherwise", () => {
  const need = sellLegSize(10n ** 18n, LEG_USD8, WETH_FAIR, WETH_SCALE);
  // 2000 * 1e18 / 2930 ≈ 0.68259 WETH < 1 WETH balance -> full leg.
  assert.equal(need, (LEG_USD8 * WETH_SCALE) / WETH_FAIR);
  const dust = 10n ** 16n; // 0.01 WETH << need
  assert.equal(sellLegSize(dust, LEG_USD8, WETH_FAIR, WETH_SCALE), dust);
  assert.equal(sellLegSize(0n, LEG_USD8, WETH_FAIR, WETH_SCALE), 0n);
});

test("buyAllowedAtFair: boundary is inclusive at the cap", () => {
  const cap = 15_000n * 10n ** 8n;
  // WETH balance worth exactly $15,000 at fair -> allowed.
  const exact = (15_000n * 10n ** 8n * WETH_SCALE) / WETH_FAIR;
  assert.equal(buyAllowedAtFair(exact, WETH_FAIR, WETH_SCALE, cap), true);
  assert.equal(buyAllowedAtFair(exact + 1n, WETH_FAIR, WETH_SCALE, cap), true); // rounds down
  // Clearly over: 6 WETH * 2930 = $17,580.
  assert.equal(
    buyAllowedAtFair(6n * 10n ** 18n, WETH_FAIR, WETH_SCALE, cap),
    false,
  );
});

test("feedIsStale: nonpositive answer or old updatedAt is stale", () => {
  const ts = 1_000_000n;
  assert.equal(feedIsStale(0n, ts, ts, 30n), true);
  assert.equal(feedIsStale(-1n, ts, ts, 30n), true);
  assert.equal(feedIsStale(1n, ts, ts, 30n), false);
  assert.equal(feedIsStale(1n, ts - 30n, ts, 30n), false); // exactly at the bound is fresh
  assert.equal(feedIsStale(1n, ts - 31n, ts, 30n), true);
  assert.equal(feedIsStale(1n, ts + 5n, ts, 30n), false); // future updatedAt is fresh
});

test("approveTargetBase: bounded allowance = leg * rounds worth of base", () => {
  // $2,000 * 10 rounds = $20,000 of WETH at $2,930 ≈ 6.826 WETH.
  const target = approveTargetBase(LEG_USD8, 10n, WETH_FAIR, WETH_SCALE);
  assert.equal(target, (LEG_USD8 * 10n * WETH_SCALE) / WETH_FAIR);
  const usd8 = (target * WETH_FAIR) / WETH_SCALE;
  assert.ok(usd8 <= 20_000n * 10n ** 8n && usd8 > 19_000n * 10n ** 8n);
});

test("edgeBpsOf: bps of notional, truncates toward zero, guards zero notional", () => {
  assert.equal(edgeBpsOf(10n ** 8n, 100n * 10n ** 8n), 100n); // $1 on $100 = 100bps
  assert.equal(edgeBpsOf(-(10n ** 8n), 100n * 10n ** 8n), -100n);
  assert.equal(edgeBpsOf(1n, 0n), 0n);
  // Sub-bps and negative sub-bps truncate to 0.
  assert.equal(edgeBpsOf(99n, 1_000_000n), 0n);
  assert.equal(edgeBpsOf(-99n, 1_000_000n), 0n);
});

// ---- extra scenarios ---------------------------------------------------------

test("edge functions: zero outputs give full negative edge", () => {
  assert.equal(buyEdgeUsd8(0n, WETH_FAIR, WETH_SCALE, LEG_USD8), -LEG_USD8);
  assert.equal(sellEdgeUsd8(0n, LEG_USD8), -LEG_USD8);
});

test("buyAllowedAtFair: zero and dust balances always allow", () => {
  const cap = 15_000n * 10n ** 8n;
  assert.equal(buyAllowedAtFair(0n, WETH_FAIR, WETH_SCALE, cap), true);
  assert.equal(buyAllowedAtFair(1n, WETH_FAIR, WETH_SCALE, cap), true);
});

test("sellLegSize: need rounds to zero when fair dwarfs the leg", () => {
  const hugeFair = 10n ** 30n; // $1e22/base — need < 1 wei
  assert.equal(sellLegSize(10n ** 18n, LEG_USD8, hugeFair, WETH_SCALE), 0n);
});

test("feedIsStale: custom windows and boundary", () => {
  const ts = 1_000_000n;
  assert.equal(feedIsStale(1n, ts - 1n, ts, 0n), true); // zero window: any age stale
  assert.equal(feedIsStale(1n, ts, ts, 0n), false);
  assert.equal(feedIsStale(1n, ts - 60n, ts, 60n), false);
  assert.equal(feedIsStale(1n, ts - 61n, ts, 60n), true);
});

test("legNeedBase + sellLegSize on WBTC", () => {
  const need = legNeedBase(LEG_USD8, WBTC_FAIR, WBTC_SCALE); // 3_305_785 sat
  assert.equal(sellLegSize(10n * need, LEG_USD8, WBTC_FAIR, WBTC_SCALE), need);
  assert.equal(
    sellLegSize(need - 1n, LEG_USD8, WBTC_FAIR, WBTC_SCALE),
    need - 1n,
  );
});

test("approveTargetBase on 8-decimal WBTC", () => {
  // $20,000 of WBTC at $60,500 = 0.33057 WBTC = 33,057,851 sat.
  const target = approveTargetBase(LEG_USD8, 10n, WBTC_FAIR, WBTC_SCALE);
  assert.equal(target, 33_057_851n);
});

test("pullWouldFail: only a known-low allowance proves a pull revert", () => {
  const leg = 100n;
  assert.equal(pullWouldFail(null, leg), false);
  assert.equal(pullWouldFail(0n, leg), true);
  assert.equal(pullWouldFail(leg - 1n, leg), true);
  assert.equal(pullWouldFail(leg, leg), false);
  assert.equal(pullWouldFail(leg + 1n, leg), false);
});

const need = (token: string, edgeUsd8: bigint, amount = 0n): ApproveNeed => ({
  token: token as `0x${string}`,
  amount,
  label: token,
  edgeUsd8,
});

test("mergeApproveNeed: keeps the highest-edge need per token", () => {
  const needs = new Map<string, ApproveNeed>();
  mergeApproveNeed(needs, need("0xUSDC", 100n));
  mergeApproveNeed(needs, need("0xWETH", 50n, 10n));
  mergeApproveNeed(needs, need("0xUSDC", 80n)); // loses to existing 100
  assert.equal(needs.get("0xUSDC:")?.edgeUsd8, 100n);
  mergeApproveNeed(needs, need("0xUSDC", 120n, 5n)); // wins, replaces
  assert.equal(needs.get("0xUSDC:")?.edgeUsd8, 120n);
  assert.equal(needs.get("0xUSDC:")?.amount, 5n);
  assert.equal(needs.size, 2);
});

test("mergeApproveNeed: same token on different spenders stays separate", () => {
  const needs = new Map<string, ApproveNeed>();
  mergeApproveNeed(needs, {
    ...need("0xUSDC", 100n),
    spender: "0xPOOL" as `0x${string}`,
  });
  mergeApproveNeed(needs, need("0xUSDC", 50n)); // executor grant, distinct key
  assert.equal(needs.size, 2);
  assert.equal(needs.get("0xUSDC:0xPOOL")?.edgeUsd8, 100n);
  assert.equal(needs.get("0xUSDC:")?.edgeUsd8, 50n);
});

test("mergeApproveNeed: per-key replacement never crosses spenders", () => {
  // Three keys on one token: executor (unset), the pool, and the helper. A
  // losing candidate on one key must not clobber a winner on another, and a
  // winner replaces only inside its own key.
  const needs = new Map<string, ApproveNeed>();
  mergeApproveNeed(needs, need("0xUSDC", 40n, 1n)); // executor
  mergeApproveNeed(needs, {
    ...need("0xUSDC", 100n, 2n),
    spender: "0xPOOL" as `0x${string}`,
  });
  mergeApproveNeed(needs, {
    ...need("0xUSDC", 60n, 3n),
    spender: "0xHELPER" as `0x${string}`,
  });
  // Losers on each key are dropped inside their own key only.
  mergeApproveNeed(needs, need("0xUSDC", 10n, 9n));
  mergeApproveNeed(needs, {
    ...need("0xUSDC", 90n, 9n),
    spender: "0xPOOL" as `0x${string}`,
  });
  assert.equal(needs.size, 3);
  assert.equal(needs.get("0xUSDC:")?.edgeUsd8, 40n);
  assert.equal(needs.get("0xUSDC:0xPOOL")?.edgeUsd8, 100n);
  assert.equal(needs.get("0xUSDC:0xHELPER")?.edgeUsd8, 60n);
  // Winner on one key replaces within it, keeping the others intact.
  mergeApproveNeed(needs, need("0xUSDC", 70n, 7n));
  assert.equal(needs.get("0xUSDC:")?.amount, 7n);
  assert.equal(needs.get("0xUSDC:0xPOOL")?.edgeUsd8, 100n);
});

test("chooseTopupNeed: highest-edge blocked token; empty -> undefined", () => {
  assert.equal(chooseTopupNeed([]), undefined);
  const list = [
    need("0xUSDC", 60n),
    need("0xWETH", 200n),
    need("0xWBTC", 120n),
  ];
  assert.equal(chooseTopupNeed(list)?.token, "0xWETH");
  // Negative/zero edges never win over a positive one — ranking is by gross edge only.
  assert.equal(
    chooseTopupNeed([need("0xUSDC", 1n), need("0xWETH", 0n)])?.token,
    "0xUSDC",
  );
  // A spender-scoped need competes on equal footing — the runner then grants
  // approve(need.spender ?? executor, need.amount).
  const poolNeed = {
    ...need("0xUSDC", 300n),
    spender: "0xPOOL" as `0x${string}`,
  };
  const chosen = chooseTopupNeed([need("0xWETH", 200n), poolNeed]);
  assert.equal(chosen?.spender, "0xPOOL");
});

test("parseUsdcLadder: parses, clamps at max, drops non-positive", () => {
  const max = 12_000n * 10n ** 6n;
  // Default-shaped list passes through untouched.
  assert.deepEqual(parseUsdcLadder("6000,9000,12000", max), [
    6000n * 10n ** 6n,
    9000n * 10n ** 6n,
    12000n * 10n ** 6n,
  ]);
  // "capped at" means CLAMP, not drop: an over-max entry still probes at max.
  assert.deepEqual(parseUsdcLadder("15000", max), [12000n * 10n ** 6n]);
  // Mixed list: only the over-max entry clamps, order is preserved.
  assert.deepEqual(parseUsdcLadder("6000,15000,9000", max), [
    6000n * 10n ** 6n,
    12000n * 10n ** 6n,
    9000n * 10n ** 6n,
  ]);
  // Two entries clamping to the same max both survive here — spikeAmountIns
  // dedupes them at the cap stage.
  assert.deepEqual(parseUsdcLadder("13000,15000", max), [
    12000n * 10n ** 6n,
    12000n * 10n ** 6n,
  ]);
  // Exactly at max stays.
  assert.deepEqual(parseUsdcLadder("12000", max), [12000n * 10n ** 6n]);
  // Empty / whitespace / trailing-comma forms all collapse to no sizes.
  assert.deepEqual(parseUsdcLadder("", max), []);
  assert.deepEqual(parseUsdcLadder("   ", max), []);
  assert.deepEqual(parseUsdcLadder(",,,", max), []);
  // "0" and explicit zero entries disable the ladder.
  assert.deepEqual(parseUsdcLadder("0", max), []);
  assert.deepEqual(parseUsdcLadder("0,6000", max), [6000n * 10n ** 6n]);
  assert.deepEqual(parseUsdcLadder("-1", max), []);
  // Whitespace around entries is tolerated; empty slots are skipped.
  assert.deepEqual(parseUsdcLadder(" 6000 , , 9000 ", max), [
    6000n * 10n ** 6n,
    9000n * 10n ** 6n,
  ]);
  // Fractional USDC is representable.
  assert.deepEqual(parseUsdcLadder("0.5", max), [500_000n]);
  // A zero max clamps everything to zero -> dropped (feature off).
  assert.deepEqual(parseUsdcLadder("6000,9000", 0n), []);
  // Malformed entries fail fast, same as the other env size lists.
  assert.throws(() => parseUsdcLadder("6000,abc", max));
});

test("spikeAmountIns: ladder sizes cap at balance and must beat the base leg", () => {
  // Defaults: 6000/9000/12000 USDC over a 2000 USDC base leg, ample balance.
  const sizes = [6000n, 9000n, 12000n].map((s) => s * 10n ** 6n);
  const base = 2000n * 10n ** 6n;
  const buyCap = (s: bigint) =>
    s < 20_000n * 10n ** 6n ? s : 20_000n * 10n ** 6n;
  assert.deepEqual(spikeAmountIns(sizes, base, buyCap), sizes);
  // Balance caps the sizes — every entry clamps to what is pullable.
  const dustCap = (s: bigint) =>
    s < 7000n * 10n ** 6n ? s : 7000n * 10n ** 6n;
  assert.deepEqual(spikeAmountIns(sizes, base, dustCap), [
    6000n * 10n ** 6n,
    7000n * 10n ** 6n,
  ]);
  // Sizes that clamp at or below the quoted leg are not re-quoted.
  const brokeCap = () => 1500n * 10n ** 6n;
  assert.deepEqual(spikeAmountIns(sizes, base, brokeCap), []);
  // Two ladder entries collapsing to the same capped size emit one quote.
  const halfCap = (s: bigint) =>
    s < 5000n * 10n ** 6n ? s : 5000n * 10n ** 6n;
  assert.deepEqual(
    spikeAmountIns(
      [4000n, 6000n, 9000n].map((s) => s * 10n ** 6n),
      base,
      halfCap,
    ),
    [4000n * 10n ** 6n, 5000n * 10n ** 6n],
  );
  // A ladder entry smaller than the base leg is skipped (order preserved).
  assert.deepEqual(
    spikeAmountIns(
      [1000n, 6000n].map((s) => s * 10n ** 6n),
      base,
      buyCap,
    ),
    [6000n * 10n ** 6n],
  );
  // Sell-side cap: sellLegSize folds the USDC size into sleeve-limited base.
  const ownerBase = 4n * 10n ** 18n; // 4 WETH = $11,720 at fair
  const sellCap = (s: bigint) =>
    sellLegSize(ownerBase, s * USD8_PER_USDC, WETH_FAIR, WETH_SCALE);
  const sellBase = sellLegSize(ownerBase, LEG_USD8, WETH_FAIR, WETH_SCALE);
  const got = spikeAmountIns(sizes, sellBase, sellCap);
  assert.deepEqual(got, [
    (6000n * 10n ** 8n * WETH_SCALE) / WETH_FAIR,
    (9000n * 10n ** 8n * WETH_SCALE) / WETH_FAIR,
    ownerBase, // $12,000 > sleeve value -> capped at the whole sleeve
  ]);
  assert.ok(got.every((a) => a > sellBase));
  // Empty ladder -> nothing re-quoted (feature inert).
  assert.deepEqual(spikeAmountIns([], base, buyCap), []);
});

test("spikeAmountIns: boundary and ordering edge cases", () => {
  const passThrough = (s: bigint) => s;
  const base = 2000n * 10n ** 6n;
  // Sizes exactly at the base leg are NOT re-quoted (strictly-above rule).
  assert.deepEqual(spikeAmountIns([base], base, passThrough), []);
  assert.deepEqual(spikeAmountIns([base, base + 1n], base, passThrough), [
    base + 1n,
  ]);
  // Base leg of zero: every positive capped size qualifies.
  assert.deepEqual(
    spikeAmountIns([1000n * 10n ** 6n, 6000n * 10n ** 6n], 0n, passThrough),
    [1000n * 10n ** 6n, 6000n * 10n ** 6n],
  );
  // Base leg larger than every size -> nothing to add.
  assert.deepEqual(
    spikeAmountIns([1000n * 10n ** 6n, 1500n * 10n ** 6n], base, passThrough),
    [],
  );
  // Configured order is followed verbatim, not sorted.
  assert.deepEqual(
    spikeAmountIns(
      [9000n, 12000n, 6000n].map((s) => s * 10n ** 6n),
      base,
      passThrough,
    ),
    [9000n, 12000n, 6000n].map((s) => s * 10n ** 6n),
  );
  // Duplicated configured entries dedupe to one quote.
  assert.deepEqual(
    spikeAmountIns(
      [6000n, 6000n, 9000n].map((s) => s * 10n ** 6n),
      base,
      passThrough,
    ),
    [6000n, 9000n].map((s) => s * 10n ** 6n),
  );
  // A cap that returns zero kills every entry.
  assert.deepEqual(
    spikeAmountIns([6000n * 10n ** 6n], base, () => 0n),
    [],
  );
  // A cap between two entries keeps the smaller one raw and clamps the rest.
  const midCap = (s: bigint) => (s < 7500n * 10n ** 6n ? s : 7500n * 10n ** 6n);
  assert.deepEqual(
    spikeAmountIns(
      [6000n, 9000n, 12000n].map((s) => s * 10n ** 6n),
      base,
      midCap,
    ),
    [6000n, 7500n].map((s) => s * 10n ** 6n),
  );
  // Sell side with a sleeve too small to beat the base leg -> no re-quote.
  const sleeveBase = 1n * 10n ** 17n; // 0.1 WETH = $293 at fair
  const sellBase = sellLegSize(sleeveBase, LEG_USD8, WETH_FAIR, WETH_SCALE);
  assert.equal(sellBase, sleeveBase); // base leg itself is sleeve-capped
  const sellCap = (s: bigint) =>
    sellLegSize(sleeveBase, s * USD8_PER_USDC, WETH_FAIR, WETH_SCALE);
  assert.deepEqual(
    spikeAmountIns([6000n * 10n ** 6n, 12000n * 10n ** 6n], sellBase, sellCap),
    [],
  );
  // Sell side where the sleeve is smaller than every ladder size: all entries
  // clamp to the sleeve, dedupe to ONE sleeve-sized probe — still worth a
  // re-quote because it beats the base leg.
  const smallBase = 2n * 10n ** 18n; // 2 WETH = $5,860 < $6,000
  const smallSellBase = sellLegSize(smallBase, LEG_USD8, WETH_FAIR, WETH_SCALE);
  const smallSellCap = (s: bigint) =>
    sellLegSize(smallBase, s * USD8_PER_USDC, WETH_FAIR, WETH_SCALE);
  assert.deepEqual(
    spikeAmountIns(
      [6000n, 9000n, 12000n].map((s) => s * 10n ** 6n),
      smallSellBase,
      smallSellCap,
    ),
    [smallBase],
  );
  // Sell side with a mid-size sleeve: fits part of the ladder, clamps the rest.
  const midBase = 35n * 10n ** 17n; // 3.5 WETH = $10,255
  const midSellBase = sellLegSize(midBase, LEG_USD8, WETH_FAIR, WETH_SCALE);
  const midSellCap = (s: bigint) =>
    sellLegSize(midBase, s * USD8_PER_USDC, WETH_FAIR, WETH_SCALE);
  assert.deepEqual(
    spikeAmountIns(
      [6000n, 9000n, 12000n].map((s) => s * 10n ** 6n),
      midSellBase,
      midSellCap,
    ),
    [
      (6000n * 10n ** 8n * WETH_SCALE) / WETH_FAIR, // $6,000 = 2.048 WETH
      (9000n * 10n ** 8n * WETH_SCALE) / WETH_FAIR, // $9,000 = 3.072 WETH
      midBase, // $12,000 clamps to the sleeve
    ],
  );
});

// ---- drawdown-regime buy throttle -------------------------------------------
// The gate is a Schmitt trigger on the shared fair drawdown: arm at the
// trigger floor, hold until the drawdown recovers below the resume floor.

test("edgeBuyThrottleNext: boundary arms exactly at the trigger floor", () => {
  const TRIGGER = 150n;
  const RESUME = 60n;
  assert.equal(edgeBuyThrottleNext(false, 149n, TRIGGER, RESUME), false);
  assert.equal(edgeBuyThrottleNext(false, 150n, TRIGGER, RESUME), true);
  assert.equal(edgeBuyThrottleNext(false, 151n, TRIGGER, RESUME), true);
  // Zero/negative drawdown on a rising market never arms.
  assert.equal(edgeBuyThrottleNext(false, 0n, TRIGGER, RESUME), false);
});

test("edgeBuyThrottleNext: hysteresis holds through bounces, releases below resume", () => {
  const TRIGGER = 150n;
  const RESUME = 60n;
  // Arm on the crash, then walk a dead-cat bounce: any drawdown >= resume
  // keeps the gate closed — including the bounce top where stale-quote buys
  // are worst (dd 200 -> 80 would release a plain `dd >= trigger` check).
  let suppressed = edgeBuyThrottleNext(false, 400n, TRIGGER, RESUME);
  assert.equal(suppressed, true);
  for (const dd of [300n, 149n, 80n, 60n]) {
    suppressed = edgeBuyThrottleNext(suppressed, dd, TRIGGER, RESUME);
    assert.equal(suppressed, true, `dd ${dd} should still suppress`);
  }
  // Release only once the drawdown heals below the resume floor.
  suppressed = edgeBuyThrottleNext(suppressed, 59n, TRIGGER, RESUME);
  assert.equal(suppressed, false);
  // ...and a fresh dip past the trigger re-arms from scratch.
  suppressed = edgeBuyThrottleNext(suppressed, 150n, TRIGGER, RESUME);
  assert.equal(suppressed, true);
});

test("edgeBuyThrottleNext: resume boundary is inclusive-hold, exclusive-release", () => {
  const TRIGGER = 150n;
  const RESUME = 60n;
  // Exactly at resume still suppresses; one bp under releases.
  assert.equal(edgeBuyThrottleNext(true, 60n, TRIGGER, RESUME), true);
  assert.equal(edgeBuyThrottleNext(true, 59n, TRIGGER, RESUME), false);
  // A resume floor of 0 holds until the drawdown fully heals to the peak.
  assert.equal(edgeBuyThrottleNext(true, 1n, TRIGGER, 0n), true);
  assert.equal(edgeBuyThrottleNext(true, 0n, TRIGGER, 0n), false);
});

test("edgeBuyThrottleNext: trigger floor of 0 disables the gate outright", () => {
  // EDGE_BUY_DRAWDOWN_BPS=0 means the feature is off — no drawdown ever arms,
  // and a latched state (e.g. env flipped between restarts) clears.
  assert.equal(edgeBuyThrottleNext(false, 9000n, 0n, 60n), false);
  assert.equal(edgeBuyThrottleNext(true, 9000n, 0n, 60n), false);
  assert.equal(edgeBuyThrottleNext(true, 9000n, -1n, 60n), false);
});

test("throttledBuySizeUsdc: scale 0 -> skip size, bps -> shrunken leg", () => {
  const leg = 2000n * 10n ** 6n; // EDGE_LEG_USDC default
  assert.equal(throttledBuySizeUsdc(leg, 0n), 0n);
  assert.equal(throttledBuySizeUsdc(leg, 2500n), 500n * 10n ** 6n);
  assert.equal(throttledBuySizeUsdc(leg, 500n), 100n * 10n ** 6n);
  // Full scale returns the leg untouched (a clamped >10000 env ends here too).
  assert.equal(throttledBuySizeUsdc(leg, 10_000n), leg);
  // Rounds DOWN at wei precision — a dust-size leg can collapse to zero.
  assert.equal(throttledBuySizeUsdc(3n, 1n), 0n);
  assert.equal(throttledBuySizeUsdc(10_000n, 1n), 1n);
});

test("throttle + spike ladder: scaled buys keep the strictly-above-base rule", () => {
  // The runner scales the ladder entries before spikeAmountIns, so a throttled
  // spike buy probes ABOVE the throttled base leg — never re-grown to normal.
  const sizes = [6000n, 9000n, 12000n].map((s) => s * 10n ** 6n);
  const SCALE = 2500n;
  const scaledSizes = sizes.map((s) => throttledBuySizeUsdc(s, SCALE));
  assert.deepEqual(
    scaledSizes,
    [1500n, 2250n, 3000n].map((s) => s * 10n ** 6n),
  );
  const baseIn = throttledBuySizeUsdc(2000n * 10n ** 6n, SCALE); // 500 USDC
  const passThrough = (s: bigint) => s;
  assert.deepEqual(
    spikeAmountIns(scaledSizes, baseIn, passThrough),
    scaledSizes,
  );
  // Entries collapsing at/below the throttled base drop out — exercised
  // through the runner's cap() pattern: raw ladder size -> balance caps ->
  // throttledBuySizeUsdc, so the drop is on the SCALED size.
  const tiny = throttledBuySizeUsdc(2000n * 10n ** 6n, 2500n); // 500
  const scaleAll = (s: bigint) => throttledBuySizeUsdc(s, 2500n);
  const ladder = [1600n, 2400n, 12000n].map((s) => s * 10n ** 6n);
  assert.deepEqual(
    spikeAmountIns(ladder, tiny, scaleAll),
    [600n, 3000n].map((s) => s * 10n ** 6n), // 1600->400 drops; 2400->600; 12000->3000
  );
  // Balance-bound entries scale after the cap too: a ladder entry clamped to
  // the owner's full balance still throttles to scaleBps of it — it can never
  // spend more than the configured fraction inside the regime.
  const ownerCap = (s: bigint) => {
    const bound = s < 2000n * 10n ** 6n ? s : 2000n * 10n ** 6n;
    return throttledBuySizeUsdc(bound, 2500n);
  };
  assert.deepEqual(
    spikeAmountIns([12000n * 10n ** 6n], tiny, ownerCap),
    [], // caps to 2000 -> scales to 500 = the throttled base -> no probe
  );
  assert.deepEqual(
    spikeAmountIns([9000n * 10n ** 6n, 12000n * 10n ** 6n], tiny, ownerCap),
    [], // both clamp to the same balance -> same scaled size -> all dedupe to base
  );
  // Two scaled entries can dedupe to one probe — spikeAmountIns's own rule:
  // a +1-wei entry floors to the same scaled value as its neighbor.
  const dupes = [
    4000n * 10n ** 6n,
    4000n * 10n ** 6n + 1n,
    9000n * 10n ** 6n,
  ].map((s) => throttledBuySizeUsdc(s, 2500n)); // 1000, 1000, 2250
  assert.deepEqual(
    spikeAmountIns(dupes, tiny, passThrough),
    [1000n, 2250n].map((s) => s * 10n ** 6n),
  );
});

test("edgeBuyThrottleNext: incident-shaped walk — stair down, dead-cat, heal, re-arm", () => {
  const TRIGGER = 150n;
  const RESUME = 60n;
  // The 2026-10-04 tape compressed: a stair-step fall past trigger, a
  // dead-cat bounce that stays suppressed, a heal below resume, and a
  // second leg that re-arms. dd trail per block -> expected suppressed.
  const trail: Array<[bigint, boolean]> = [
    [40n, false], // chop — buys flow
    [149n, false], // right under the wire
    [150n, true], // arm on the stair
    [220n, true],
    [350n, true],
    [480n, true], // knife keeps falling
    [300n, true], // dead-cat top — where stale quotes bite
    [140n, true], // below trigger but still >= resume: hold
    [80n, true],
    [60n, true], // inclusive at the floor
    [59n, false], // healed — buys resume
    [35n, false],
    [90n, false], // re-dip below trigger stays open
    [155n, true], // second leg re-arms
  ];
  let suppressed = false;
  for (const [dd, want] of trail) {
    suppressed = edgeBuyThrottleNext(suppressed, dd, TRIGGER, RESUME);
    assert.equal(suppressed, want, `dd ${dd}: want ${want}`);
  }
});

test("edgeBuyThrottleNext: resume >= trigger degenerates to a plain threshold", () => {
  // The runner clamps EDGE_BUY_RESUME_BPS to [0, trigger]; with resume ==
  // trigger the pure function is already a plain `dd >= trigger` check —
  // every point below the floor releases, every point at/above arms.
  const T = 150n;
  for (const dd of [0n, 149n, 150n, 9000n]) {
    assert.equal(
      edgeBuyThrottleNext(false, dd, T, T),
      edgeBuyThrottleNext(true, dd, T, T),
      `dd ${dd}: suppressed state must not matter`,
    );
    assert.equal(edgeBuyThrottleNext(false, dd, T, T), dd >= T);
  }
  // Unclamped resume > trigger oscillates: a suppressed state at dd in
  // (trigger, resume) releases, and the next call at the same dd re-arms —
  // the env clamp exists precisely to forbid this band.
  assert.equal(edgeBuyThrottleNext(true, 170n, 150n, 200n), false);
  assert.equal(edgeBuyThrottleNext(false, 170n, 150n, 200n), true);
});

test("edgeBuyThrottleNext: zero and negative drawdown always release / never arm", () => {
  const TRIGGER = 150n;
  const RESUME = 60n;
  // Fair at or above the window high — dd <= 0 — clears suppression under
  // any resume floor (the `ddBps > 0` term) and never arms.
  assert.equal(edgeBuyThrottleNext(true, 0n, TRIGGER, RESUME), false);
  assert.equal(edgeBuyThrottleNext(true, -1n, TRIGGER, RESUME), false);
  assert.equal(edgeBuyThrottleNext(true, -9000n, TRIGGER, RESUME), false);
  assert.equal(edgeBuyThrottleNext(false, -9000n, TRIGGER, RESUME), false);
});

test("throttledBuySizeUsdc: extreme scales, zero leg, >10000 linearity", () => {
  const leg = 2000n * 10n ** 6n;
  // 1bps of a fat leg still floors to a non-trivial remainder.
  assert.equal(throttledBuySizeUsdc(12_000n * 10n ** 6n, 1n), 1_200_000n);
  assert.equal(throttledBuySizeUsdc(leg, 1n), 200_000n);
  // 9999bps truncates one unit short of the leg, not up.
  assert.equal(throttledBuySizeUsdc(leg, 9_999n), leg - 200_000n);
  // A zero-size leg stays zero at every scale.
  for (const s of [0n, 1n, 5_000n, 10_000n]) {
    assert.equal(throttledBuySizeUsdc(0n, s), 0n);
  }
  // The env parser clamps to 10_000; the math itself is linear — an
  // unclamped scaleBps would amplify. Pinned so a parser regression that
  // lets 10000+ through is loud here.
  assert.equal(throttledBuySizeUsdc(leg, 15_000n), 3000n * 10n ** 6n);
});

test("throttle + spike ladder: scale composes with min(entry, headroom, owner)", () => {
  const SCALE = 2500n;
  const headroomUsdc = 3000n * 10n ** 6n;
  const ownerUsdc = 5000n * 10n ** 6n;
  // The runner's converter: raw ladder entry -> min(entry, headroom, owner)
  // -> throttledBuySizeUsdc. Each of the three bounds gets a case where it
  // is the binding one.
  const cappedScale = (s: bigint) => {
    const bound = s < headroomUsdc ? s : headroomUsdc;
    const capped = bound < ownerUsdc ? bound : ownerUsdc;
    return throttledBuySizeUsdc(capped, SCALE);
  };
  // entry-bound: 1000 < 3000 < 5000 -> 1000 -> 250
  assert.equal(cappedScale(1000n * 10n ** 6n), 250n * 10n ** 6n);
  // headroom-bound: 12000 -> 3000 -> 750
  assert.equal(cappedScale(12_000n * 10n ** 6n), 750n * 10n ** 6n);
  // owner-bound: headroom 3000 < owner 5000 never lets owner bind here —
  // shrink owner to prove the ordering: entry 4000 -> min(4000,3000) =
  // 3000, then min(3000,2000) = 2000 -> 500.
  const tighterOwner = (s: bigint) => {
    const bound = s < headroomUsdc ? s : headroomUsdc;
    const capped = bound < 2000n * 10n ** 6n ? bound : 2000n * 10n ** 6n;
    return throttledBuySizeUsdc(capped, SCALE);
  };
  assert.equal(tighterOwner(4000n * 10n ** 6n), 500n * 10n ** 6n);
  // SCALE=0 collapses every entry to 0 — spikeAmountIns drops them all
  // (the runner takes the drawdown-buy-block path instead, but the math
  // guarantees nothing survives if the paths ever merge).
  const zero = (s: bigint) => throttledBuySizeUsdc(s, 0n);
  assert.deepEqual(
    spikeAmountIns(
      [6000n, 9000n].map((s) => s * 10n ** 6n),
      500n * 10n ** 6n,
      zero,
    ),
    [],
  );
});

test("buyHeadroomUsdc: scales the buy headroom by the armed quote's edge", () => {
  const headroomUsd8 = 10_000n * 10n ** 8n; // $10,000 of cap left
  // No edge -> the headroom converts straight to USDC units.
  assert.equal(buyHeadroomUsdc(headroomUsd8, 0n), 10_000n * 10n ** 6n);
  // 100bps of armed edge -> headroom / 1.01 (floored).
  assert.equal(buyHeadroomUsdc(headroomUsd8, 100n), 9_900_990_099n);
  // $7,728 of headroom at a 61bps armed quote -> ~$7,681 (fork-observed
  // legUsd 7681.17 with the live held amount).
  assert.equal(buyHeadroomUsdc(772_800_000_000n, 61n), 7_681_145_015n);
  // Monotonic in the armed edge: a fatter quote reserves more for output.
  const e60 = buyHeadroomUsdc(headroomUsd8, 60n);
  const e200 = buyHeadroomUsdc(headroomUsd8, 200n);
  const e1000 = buyHeadroomUsdc(headroomUsd8, 1000n);
  assert.ok(e60 > e200 && e200 > e1000);
  // 100% edge halves the input headroom; huge edge asymptotes to zero.
  assert.equal(buyHeadroomUsdc(headroomUsd8, 10_000n), 5_000n * 10n ** 6n);
  assert.equal(buyHeadroomUsdc(headroomUsd8, 1_000_000n), 99_009_900n);
  // No headroom -> zero (callers only arm while the cap has room).
  assert.equal(buyHeadroomUsdc(0n, 60n), 0n);
  // The cap composes with the balance bound the same way the runner folds it.
  const ownerUsdc = 5_000n * 10n ** 6n;
  const cap = (s: bigint) => {
    const h = buyHeadroomUsdc(headroomUsd8, 61n);
    const bound = s < h ? s : h;
    return bound < ownerUsdc ? bound : ownerUsdc;
  };
  assert.equal(cap(12_000n * 10n ** 6n), ownerUsdc); // balance is the bound
  assert.equal(cap(8_000n * 10n ** 6n), ownerUsdc);
  assert.equal(cap(4_000n * 10n ** 6n), 4_000n * 10n ** 6n); // under both
});

test("edge quote -> floor round-trip: a passing quote still clears the floor", () => {
  // Invariant the runner relies on: edge >= minAlpha implies quote >= floor when
  // floorUsd8 <= edge. Check both directions with non-trivial remainders.
  const floorUsd8 = 500_000_000n; // $5.00 — below both legs' quoted edges
  const notional = LEG_USD8;
  const baseOut = 687n * 10n ** 15n; // 0.687 WETH = $2,012.91 > notional + floor
  const edge = buyEdgeUsd8(baseOut, WETH_FAIR, WETH_SCALE, notional);
  assert.ok(edge >= floorUsd8);
  const floorBase = buyFloorBase(notional, floorUsd8, WETH_SCALE, WETH_FAIR);
  assert.ok(baseOut >= floorBase); // integer fill still satisfies the assert

  const usdcOut = 2013n * 10n ** 6n;
  const sellNotional = (685n * 10n ** 15n * WETH_FAIR) / WETH_SCALE;
  const sEdge = sellEdgeUsd8(usdcOut, sellNotional);
  const floorUsdc = sellFloorUsdc(
    685n * 10n ** 15n,
    WETH_FAIR,
    floorUsd8,
    WETH_SCALE,
  );
  assert.ok(sEdge >= floorUsd8);
  assert.ok(usdcOut >= floorUsdc);
});

// ---- executable-exit gate (phantom-edge fix) ---------------------------------
import { exitCovered, exitRequirementUsd8 } from "./edge-math.js";

test("exitRequirementUsd8: bps margin over cost+floor", () => {
  // $2,000 notional + $6 floor, no margin -> $2,006 required.
  const cost = LEG_USD8 + FLOOR_USD8;
  assert.equal(exitRequirementUsd8(cost, 0n), 200_600_000_000n);
  // +50bps margin -> $2,016.03.
  assert.equal(exitRequirementUsd8(cost, 50n), 201_603_000_000n);
  // Negative margin relaxes the bound (explicit opt-out semantics).
  assert.ok(exitRequirementUsd8(cost, -50n) < cost);
});

test("exitCovered: resale at/above the requirement passes", () => {
  const req = exitRequirementUsd8(LEG_USD8 + FLOOR_USD8, 0n);
  assert.equal(exitCovered(req, req), true); // boundary: exact cover passes
  assert.equal(exitCovered(req + 1n, req), true);
  assert.equal(exitCovered(req - 1n, req), false);
  assert.equal(exitCovered(0n, req), false); // no quote -> not covered
});

test("phantom regime: floor-true buys die at the exit gate", () => {
  // The incident shape, end to end: a pool sells WBTC 12% under fair -> the
  // buy quote books +edge at mark; the floor asserts cost+gas+alpha at
  // fair. But the best venue resale only pays 88% of fair — the fill can
  // never realize its mark. The gate rejects it.
  const notional = LEG_USD8;
  const gasUsd8 = 200_000_000n; // $2
  const floorUsd8 = gasUsd8 + 400_000_000n; // gas + $4 alpha
  // Buy $2,000 -> 0.037565 WBTC, marked at fair = $2,272.7 -> +$272.7 edge.
  const baseOut = 3_756_529n;
  const edge = buyEdgeUsd8(baseOut, WBTC_FAIR, WBTC_SCALE, notional);
  assert.equal(edge, 27_270_004_500n); // the phantom promise
  // Floor still passes at fill (the assert is honest — it just asserts a
  // value nobody pays).
  const floorBase = buyFloorBase(notional, floorUsd8, WBTC_SCALE, WBTC_FAIR);
  assert.ok(baseOut >= floorBase);
  // Realizable exit: best venue pays 88% of fair -> resale returns ~$2,000.
  const bestExitUsd8 = (baseOut * ((WBTC_FAIR * 88n) / 100n)) / WBTC_SCALE;
  const required = exitRequirementUsd8(notional + floorUsd8, 0n);
  assert.equal(bestExitUsd8, 199_997_603_960n); // ~$2,000 < required $2,006
  assert.equal(exitCovered(bestExitUsd8, required), false);
});

import { exitFairFloorUsd8 } from "./edge-math.js";

test("exitFairFloorUsd8: mark-relative floor on the bought base", () => {
  // floorBase worth $2,272.7 at fair; 500bps discount -> floor = 95% = $2,159.1,
  // which sits ABOVE the cost requirement ($2,006) so the fair floor binds.
  const floorBase = 3_756_529n;
  const fairValue = (floorBase * WBTC_FAIR) / WBTC_SCALE;
  const floor = exitFairFloorUsd8(floorBase, WBTC_FAIR, WBTC_SCALE, 500n);
  const required = exitRequirementUsd8(LEG_USD8 + FLOOR_USD8, 0n);
  assert.equal(floor, (fairValue * 9500n) / 10_000n);
  assert.ok(floor > required);
  // A resale that covers cost (90% of fair = $2,045 > $2,006) but misses the
  // fair floor (95%) is rejected only because the mark floor exists.
  const resale = (fairValue * 9000n) / 10_000n;
  assert.equal(exitCovered(resale, required), true);
  assert.equal(
    exitCovered(resale, floor > required ? floor : required),
    false,
  );
  // A resale at 96% of fair clears both.
  const okResale = (fairValue * 9600n) / 10_000n;
  assert.equal(
    exitCovered(okResale, floor > required ? floor : required),
    true,
  );
  // 0 / negative discount disables; >=10000bps clamps to a zero requirement.
  assert.equal(exitFairFloorUsd8(floorBase, WBTC_FAIR, WBTC_SCALE, 0n), 0n);
  assert.equal(exitFairFloorUsd8(floorBase, WBTC_FAIR, WBTC_SCALE, -1n), 0n);
  assert.equal(exitFairFloorUsd8(floorBase, WBTC_FAIR, WBTC_SCALE, 10000n), 0n);
  assert.equal(exitFairFloorUsd8(floorBase, WBTC_FAIR, WBTC_SCALE, 20000n), 0n);
});

test("exitFairFloorUsd8 on the EXPECTED fill binds in the phantom regime", () => {
  // FloorBase's fair value is the cost basis by construction, so a discounted
  // floor on floorBase is strictly weaker than cost cover and never binds —
  // the review finding this guards. The gate must instead size the floor to
  // the quoted fill: a venue 12% under fair quotes ~1.136x the floor fill, so
  // a 10%-discount fair floor on amountOut exceeds the cost requirement and
  // the broken-venue resale (which only repays cost) is rejected.
  const notional = LEG_USD8;
  const floorUsd8 = FLOOR_USD8;
  const floorBase = buyFloorBase(notional, floorUsd8, WBTC_SCALE, WBTC_FAIR);
  const amountOut = (floorBase * 11_361n) / 10_000n; // ~+13.6% over floor fill
  const required = exitRequirementUsd8(notional + floorUsd8, 0n);
  const floorOnFloorBase = exitFairFloorUsd8(
    floorBase,
    WBTC_FAIR,
    WBTC_SCALE,
    1000n,
  );
  const floorOnAmountOut = exitFairFloorUsd8(
    amountOut,
    WBTC_FAIR,
    WBTC_SCALE,
    1000n,
  );
  assert.ok(floorOnFloorBase < required); // never binds — the bug shape
  assert.ok(floorOnAmountOut > required); // binds on the expected fill
  // The resale of the floor fill at the broken venue repays ~cost: it passes
  // the plain cost cover but dies against the amountOut fair floor.
  const brokenResale = required - 1n; // just under cost
  assert.equal(exitCovered(brokenResale, required), false);
  const costCoverResale = required + 1n;
  assert.equal(exitCovered(costCoverResale, required), true);
  assert.equal(exitCovered(costCoverResale, floorOnAmountOut), false);
});

test("exitFairFloorUsd8: exact boundary, monotonicity, and edge cases", () => {
  const baseOut = 4_200_001n;
  const fairValue = (baseOut * WBTC_FAIR) / WBTC_SCALE;
  const floor = exitFairFloorUsd8(baseOut, WBTC_FAIR, WBTC_SCALE, 3000n);
  assert.equal(floor, (fairValue * 7000n) / 10_000n);
  // Boundary: a resale exactly at the floor passes (same semantics as
  // exitCovered — the bound is inclusive).
  assert.equal(exitCovered(floor, floor), true);
  assert.equal(exitCovered(floor - 1n, floor), false);
  // Monotone in the discount: a bigger tolerated discount lowers the floor.
  const floors = [100n, 500n, 1000n, 3000n, 5000n, 9000n].map((d) =>
    exitFairFloorUsd8(baseOut, WBTC_FAIR, WBTC_SCALE, d),
  );
  for (let i = 1; i < floors.length; i++) assert.ok(floors[i] < floors[i - 1]);
  // Monotone in the fill size: bigger amountOut demands more resale.
  assert.ok(
    exitFairFloorUsd8(baseOut * 2n, WBTC_FAIR, WBTC_SCALE, 3000n) >
      exitFairFloorUsd8(baseOut, WBTC_FAIR, WBTC_SCALE, 3000n),
  );
  // Zero fill -> zero requirement; a 1-unit fill never overflows and rounds
  // DOWN (favoring the gate, never inflating the requirement).
  assert.equal(exitFairFloorUsd8(0n, WBTC_FAIR, WBTC_SCALE, 3000n), 0n);
  const unit = exitFairFloorUsd8(1n, WBTC_FAIR, WBTC_SCALE, 3000n);
  assert.ok(unit <= (WBTC_FAIR * 7000n) / 10_000n);
  assert.ok(unit >= 0n);
});

test("exit gate composition: deep phantom regime kills buys, honest arbs pass", () => {
  // The live devnet shape: every venue quotes ~87% under fair (divBps ~8700).
  // A buy there returns ~7.7x the floor fill, so even a 3000bps fair floor on
  // amountOut dwarfs the resale the venue repays (~cost) — the buy is skipped.
  const notional = LEG_USD8;
  const floorUsd8 = FLOOR_USD8;
  const floorBase = buyFloorBase(notional, floorUsd8, WBTC_SCALE, WBTC_FAIR);
  const required = exitRequirementUsd8(notional + floorUsd8, 0n);
  // Deep-phantom quote: venue at 13% of fair -> amountOut ~7.6x floorBase.
  const phantomOut = (floorBase * 76_000n) / 10_000n;
  const fairFloor = exitFairFloorUsd8(
    phantomOut,
    WBTC_FAIR,
    WBTC_SCALE,
    3000n,
  );
  const resale = required + 10n; // the venue repays a hair over cost
  const eff = fairFloor > required ? fairFloor : required;
  assert.equal(exitCovered(resale, required), true); // old gate: fires
  assert.equal(exitCovered(resale, eff), false); // new gate: skipped
  // Honest arb: buy at a venue ~4% under fair (amountOut ~1.05x floorBase);
  // the resale venue pays 101% of fair — covers cost AND the fair floor.
  const honestOut = (floorBase * 10_500n) / 10_000n;
  const honestFloor = exitFairFloorUsd8(
    honestOut,
    WBTC_FAIR,
    WBTC_SCALE,
    3000n,
  );
  const honestResale = (floorBase * ((WBTC_FAIR * 10_100n) / 10_000n)) /
    WBTC_SCALE;
  assert.ok(honestResale > required); // cost cover: prerequisite
  assert.ok(honestResale > honestFloor); // fair cover: the new bound
  assert.equal(
    exitCovered(
      honestResale,
      honestFloor > required ? honestFloor : required,
    ),
    true,
  );
  // Half-size shrink of the phantom quote is still far under water.
  const shrunkOut = phantomOut / 2n;
  const shrunkFloor = exitFairFloorUsd8(
    shrunkOut,
    WBTC_FAIR,
    WBTC_SCALE,
    3000n,
  );
  const shrunkRequired = exitRequirementUsd8(
    notional / 2n + floorUsd8,
    0n,
  );
  const shrunkResale = shrunkRequired + 1n;
  assert.equal(
    exitCovered(
      shrunkResale,
      shrunkFloor > shrunkRequired ? shrunkFloor : shrunkRequired,
    ),
    false,
  );
});

test("exit gate composition: the fair floor can bind beyond cost cover", () => {
  // A venue 8% under fair quoting ~1.09x floorBase; a resale repaying 103% of
  // cost clears the cost cover AND the 3000bps fair floor (70% of amountOut
  // ~76% of cost) — the buy is allowed.
  const notional = LEG_USD8;
  const floorBase = buyFloorBase(notional, FLOOR_USD8, WBTC_SCALE, WBTC_FAIR);
  const amountOut = (floorBase * 10_870n) / 10_000n;
  const required = exitRequirementUsd8(notional + FLOOR_USD8, 0n);
  const fairFloor = exitFairFloorUsd8(
    amountOut,
    WBTC_FAIR,
    WBTC_SCALE,
    3000n,
  );
  const resale = (required * 103n) / 100n;
  assert.ok(fairFloor < resale);
  assert.equal(
    exitCovered(resale, fairFloor > required ? fairFloor : required),
    true,
  );
  // The same resale under a tight 500bps floor (95% of amountOut ~103.3% of
  // cost) now exceeds the resale — the tighter bound bites where the loose
  // one and the cost cover both passed.
  const tightFloor = exitFairFloorUsd8(
    amountOut,
    WBTC_FAIR,
    WBTC_SCALE,
    500n,
  );
  assert.ok(tightFloor > resale);
  assert.equal(
    exitCovered(resale, tightFloor > required ? tightFloor : required),
    false,
  );
});

test("honest regime: real cross-venue edge clears the exit gate", () => {
  // Same buy on the cheap venue; but a second venue pays above fair — the
  // round trip the pair arb already trusts. The gate accepts.
  const notional = LEG_USD8;
  const gasUsd8 = 200_000_000n;
  const floorUsd8 = gasUsd8 + 400_000_000n;
  const bestExitUsd8 = 2_080n * 10n ** 8n; // resale covers cost+gas+alpha
  const required = exitRequirementUsd8(notional + floorUsd8, 0n);
  assert.equal(exitCovered(bestExitUsd8, required), true);
});

test("exit gate boundary: a resale equal to cost+gas+alpha passes", () => {
  // Degenerate zero-margin arb still executes — the gate bounds loss, not profit.
  const required = exitRequirementUsd8(200_600_000_000n, 0n);
  assert.equal(exitCovered(200_600_000_000n, required), true);
});

test("feedTier: fresh feed is tier 0", () => {
  assert.equal(feedTier(100n, 1000n, 1030n, 30n, 120n), 0);
  // Future updatedAt counts as fresh (head read against older block).
  assert.equal(feedTier(100n, 1030n, 1000n, 30n, 120n), 0);
});

test("feedTier: stale-within-degraded band is tier 1", () => {
  assert.equal(feedTier(100n, 1000n, 1090n, 30n, 120n), 1);
  // Boundary: lag == degradedSecs is still usable.
  assert.equal(feedTier(100n, 1000n, 1120n, 30n, 120n), 1);
});

test("feedTier: beyond degraded band is tier 2", () => {
  assert.equal(feedTier(100n, 1000n, 1121n, 30n, 120n), 2);
});

test("feedTier: degradedSecs=0 disables the band", () => {
  assert.equal(feedTier(100n, 1000n, 1090n, 30n, 0n), 2);
});

test("feedTier: nonpositive answer is always tier 2 regardless of band", () => {
  assert.equal(feedTier(0n, 1000n, 1030n, 30n, 120n), 2);
  assert.equal(feedTier(-1n, 1000n, 1030n, 30n, 120n), 2);
});

test("degradedMarginOk: net must clear floor * multBps/10000", () => {
  const floor = 10_000_000n; // $10 usdc6
  assert.equal(degradedMarginOk(15_000_000n, floor, 15_000n), true);
  assert.equal(degradedMarginOk(14_999_999n, floor, 15_000n), false);
  // multBps=10000 (1.0x) reduces to the plain floor.
  assert.equal(degradedMarginOk(10_000_000n, floor, 10_000n), true);
});

test("feedTier: lag at exactly staleSecs stays fresh", () => {
  // feedIsStale uses strict >, so lag == staleSecs is still tier 0.
  assert.equal(feedTier(100n, 1000n, 1030n, 30n, 120n), 0);
  // lag = staleSecs + 1 is the first degraded sample.
  assert.equal(feedTier(100n, 1000n, 1031n, 30n, 120n), 1);
});

test("feedTier: monotone over the whole lag range", () => {
  // Sweep every lag and assert the tier transitions land exactly on the two
  // bounds — catches off-by-one in either comparison.
  const seen: number[] = [];
  for (let lag = 0n; lag <= 200n; lag++) {
    const t = feedTier(100n, 1000n, 1000n + lag, 30n, 120n);
    if (seen.length === 0 || seen[seen.length - 1] !== t) seen.push(t);
    const want = lag <= 30n ? 0 : lag <= 120n ? 1 : 2;
    assert.equal(t, want, `lag ${lag}`);
  }
  assert.deepEqual(seen, [0, 1, 2]);
});

test("feedTier: far-future updatedAt never degrades", () => {
  assert.equal(feedTier(100n, 999_999n, 1000n, 30n, 120n), 0);
});

test("feedTier: misconfigured bounds degenerate safely", () => {
  // degradedSecs < staleSecs: band is unreachable — anything past stale is
  // also past degraded, so stale samples go straight to blocked.
  assert.equal(feedTier(100n, 1000n, 1061n, 60n, 30n), 2);
  // degradedSecs == staleSecs: empty band, same as disabled.
  assert.equal(feedTier(100n, 1000n, 1031n, 30n, 30n), 2);
  // staleSecs = 0 with a degraded bound: any nonzero lag is degraded.
  assert.equal(feedTier(100n, 1000n, 1001n, 0n, 120n), 1);
  // Never-updated feed far in the past: blocked, not degraded.
  assert.equal(feedTier(100n, 0n, 200n, 30n, 120n), 2);
});

test("feedTier: degraded flag never rescues a dead answer", () => {
  // Nonpositive answers are tier 2 even when the timestamp is fresh — a dead
  // feed is dead, the band is about staleness only.
  for (const lag of [0n, 15n, 60n, 119n]) {
    assert.equal(feedTier(0n, 1000n, 1000n + lag, 30n, 120n), 2, `lag ${lag}`);
  }
});

test("degradedMarginOk: boundary and degenerate multipliers", () => {
  const floor = 10_000_000n; // $10 usdc6
  // 1.5x boundary both sides.
  assert.equal(degradedMarginOk(14_999_999n, floor, 15_000n), false);
  assert.equal(degradedMarginOk(15_000_000n, floor, 15_000n), true);
  // 2x multiplier.
  assert.equal(degradedMarginOk(19_999_999n, floor, 20_000n), false);
  assert.equal(degradedMarginOk(20_000_000n, floor, 20_000n), true);
  // Mult < 1.0x would loosen the floor — allowed arithmetically, documented.
  assert.equal(degradedMarginOk(5_000_000n, floor, 5_000n), true);
  // multBps = 0: floor collapses to 0 — any nonnegative net passes.
  assert.equal(degradedMarginOk(0n, floor, 0n), true);
  // Zero floor: any nonnegative net passes at any multiplier.
  assert.equal(degradedMarginOk(1n, 0n, 15_000n), true);
});

test("degradedMarginOk: negative net never passes, even with zero floor", () => {
  assert.equal(degradedMarginOk(-1n, 0n, 15_000n), false);
  assert.equal(degradedMarginOk(-1n, 0n, 0n), false);
  assert.equal(degradedMarginOk(-5_000_000n, 10_000_000n, 15_000n), false);
});

test("degradedMarginOk: large bigint operands stay exact", () => {
  // No float path — verify at 1e30 scale where Number would lose precision.
  const floor = 10n ** 30n;
  assert.equal(degradedMarginOk((floor * 15_000n) / 10_000n, floor, 15_000n), true);
  assert.equal(
    degradedMarginOk((floor * 15_000n) / 10_000n - 1n, floor, 15_000n),
    false,
  );
});

// ---- edgeQuotePlausible -----------------------------------------------------
// The devnet phantom-edge incident: uniswap/curve WETH sells quoted ~+99%
// (edgeBps ~9,950) vs a ~1x real fill — every send landed at cost while the
// div ledger booked the full phantom edge. The cap rejects such quotes before
// they can reach a candidate list, the venuePx series, or the spike ladder.

test("edgeQuotePlausible: boundary — edge at exactly the cap passes", () => {
  assert.equal(edgeQuotePlausible(5_000n, 5_000n), true);
  assert.equal(edgeQuotePlausible(5_001n, 5_000n), false);
});

test("edgeQuotePlausible: realistic edges always pass a 5000bps cap", () => {
  for (const bps of [0n, 5n, 60n, 300n, 1_000n, 4_999n]) {
    assert.equal(edgeQuotePlausible(bps, 5_000n), true);
  }
});

test("edgeQuotePlausible: phantom-scale edges rejected at a 5000bps cap", () => {
  // The observed devnet quotes sat around +99% (9,950 bps).
  for (const bps of [5_001n, 9_000n, 9_950n, 10_000n, 50_000n]) {
    assert.equal(edgeQuotePlausible(bps, 5_000n), false);
  }
});

test("edgeQuotePlausible: cap <= 0 disables the guard entirely", () => {
  assert.equal(edgeQuotePlausible(9_950n, 0n), true);
  assert.equal(edgeQuotePlausible(9_950n, -1n), true);
});

test("edgeQuotePlausible: negative edge always passes (not the guard's job)", () => {
  assert.equal(edgeQuotePlausible(-5_000n, 5_000n), true);
  assert.equal(edgeQuotePlausible(-1n, 1n), true);
});

test("edgeQuotePlausible: the shipped default cap is 1000bps", () => {
  // Pins the runner's EDGE_IMPLAUSIBLE_BPS default so a silent bump (which
  // would reopen the phantom-quote lane) fails here, not on chain.
  assert.equal(EDGE_IMPLAUSIBLE_DEFAULT_BPS, 1_000n);
});

test("edgeQuotePlausible: shipped default cap rejects the mid-range phantoms", () => {
  // Post-merge halts happened on ~23-47% quoted edges that passed the 5000bps
  // cap: ~2,300-4,700bps. All are rejected at the shipped default.
  for (const bps of [1_001n, 2_300n, 3_000n, 4_700n]) {
    assert.equal(edgeQuotePlausible(bps, EDGE_IMPLAUSIBLE_DEFAULT_BPS), false);
  }
  // Realistic thin-venue edges stay open under the same cap.
  for (const bps of [0n, 25n, 60n, 150n, 500n, 999n, 1_000n]) {
    assert.equal(edgeQuotePlausible(bps, EDGE_IMPLAUSIBLE_DEFAULT_BPS), true);
  }
});

test("edgeQuotePlausible: composes with edgeBpsOf on the observed phantom case", () => {
  // 20,664 USD expected edge on 20,766 USD notional -> ~9,950 bps -> rejected.
  const edgeBps = edgeBpsOf(20_664n * USD8_PER_USDC, 20_766n * USD8_PER_USDC);
  assert.equal(edgeQuotePlausible(edgeBps, 5_000n), false);
  // The same notional with a real 60bps spread stays tradeable.
  const realEdge = (20_766n * USD8_PER_USDC * 60n) / 10_000n;
  const realBps = edgeBpsOf(realEdge, 20_766n * USD8_PER_USDC);
  assert.equal(edgeQuotePlausible(realBps, 5_000n), true);
});

test("edgeQuotePlausible: tightened cap composes with edgeBpsOf on post-merge phantoms", () => {
  // Post-merge halts: $900-1,900 "profit" quoted on a ~$4,000 leg -> ~2,250-4,750
  // bps — passed the 5000bps cap, must fail the 1000bps one.
  for (const edgeUsd8 of [900n * USD8_PER_USDC, 1_300n * USD8_PER_USDC, 1_900n * USD8_PER_USDC]) {
    const bps = edgeBpsOf(edgeUsd8, 4_000n * USD8_PER_USDC);
    assert.equal(edgeQuotePlausible(bps, EDGE_IMPLAUSIBLE_DEFAULT_BPS), false);
  }
  // The same leg quoting a real 0.6% edge stays open.
  const realEdge = (4_000n * USD8_PER_USDC * 60n) / 10_000n;
  assert.equal(edgeQuotePlausible(edgeBpsOf(realEdge, 4_000n * USD8_PER_USDC), EDGE_IMPLAUSIBLE_DEFAULT_BPS), true);
});

test("edgeQuotePlausible: cap of 1 only blocks strictly-positive edges", () => {
  assert.equal(edgeQuotePlausible(0n, 1n), true);
  assert.equal(edgeQuotePlausible(1n, 1n), true);
  assert.equal(edgeQuotePlausible(2n, 1n), false);
});

test("edgeQuotePlausible: cap larger than the quote always passes", () => {
  assert.equal(edgeQuotePlausible(9_950n, 50_000n), true);
  assert.equal(edgeQuotePlausible(9_950n, 9_951n), true);
});

test("edgeQuotePlausible: extreme magnitudes behave", () => {
  const huge = 1n << 40n; // ~1.1 trillion bps — far past any real markup.
  assert.equal(edgeQuotePlausible(huge, 1_000n), false);
  assert.equal(edgeQuotePlausible(-huge, 1_000n), true); // deeply negative is not implausible
  assert.equal(edgeQuotePlausible(1n, huge), true); // giant cap never rejects
});

test("edgeQuotePlausible: decision is monotone in the cap", () => {
  // If a cap rejects a quote, every tighter cap rejects it; if a cap accepts,
  // every looser cap accepts it.
  const bps = 2_300n;
  assert.equal(edgeQuotePlausible(bps, 1_000n), false);
  assert.equal(edgeQuotePlausible(bps, 500n), false);
  assert.equal(edgeQuotePlausible(bps, 5_000n), true);
  assert.equal(edgeQuotePlausible(bps, 50_000n), true);
});
