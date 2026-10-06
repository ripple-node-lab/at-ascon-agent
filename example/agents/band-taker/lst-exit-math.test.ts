// Unit tests for lst-exit-math.ts — the share-lifecycle math behind the LST
// exit path in executor-runner.ts (pool sell floor, queue-fit window,
// day-boundary derivation, reconcile mark).
// Run: node --import tsx --test example/agents/band-taker/lst-exit-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  lstDayEndBlock,
  lstExitFloorWei,
  lstExitMinDyWei,
  lstExitNetUsd8,
  lstQueueDue,
  lstQueueFits,
  lstShareExitPxWad,
  lstShareMarkWad,
} from "./lst-exit-math.js";
import { WAD } from "./stable-math.js";

// Reference values from the live devnet (run 2026-10-05T13-03-18-334Z):
// vault rate ~1.0043 WETH/LST, pool exit ~24bps under rate, WETH ~$3,000.
const RATE = 1_004_294_772_710_036_200n; // 1.0042947727e18
const FAIR = 3_000n * 10n ** 8n;
const SHARES = 10_142_759_162_917_470_000n; // ~10.14 LST
const SHARE_ASSETS = 10_186_330_106_637_349_260n; // ~10.19 WETH

test("lstExitFloorWei: vault-rate value minus the discount cap", () => {
  // 15bps under ~10.186 WETH.
  assert.equal(
    lstExitFloorWei(SHARE_ASSETS, 15n),
    10_171_050_611_477_393_236n,
  );
  // 0bps -> full vault value.
  assert.equal(lstExitFloorWei(SHARE_ASSETS, 0n), SHARE_ASSETS);
  // 100% cap degenerates to zero (would accept any fill) — refused.
  assert.equal(lstExitFloorWei(SHARE_ASSETS, 10_000n), 0n);
  assert.equal(lstExitFloorWei(0n, 15n), 0n);
  assert.equal(lstExitFloorWei(SHARE_ASSETS, -1n), 0n);
});

test("lstExitMinDyWei: slipped offer wins, floor is the hard bound", () => {
  const floor = lstExitFloorWei(SHARE_ASSETS, 15n); // ~10.171 WETH
  // Strong offer (10.30 WETH) tightened by 10bps stays above the floor.
  assert.equal(
    lstExitMinDyWei(10_300_000_000_000_000_000n, floor, 10n),
    10_289_700_000_000_000_000n,
  );
  // Offer near the floor slips under it -> floor (the hard bound).
  const near = 10_176_000_000_000_000_000n;
  assert.equal(lstExitMinDyWei(near, floor, 10n), floor);
  // deep-discount offer -> floor too.
  assert.equal(lstExitMinDyWei(9n * WAD, floor, 10n), floor);
  // offer 0 -> 0 (callers gate on the offer, not on a degenerate min).
  assert.equal(lstExitMinDyWei(0n, floor, 10n), 0n);
});

test("lstExitNetUsd8: offer over floor at fair, minus gas", () => {
  const floor = lstExitFloorWei(SHARE_ASSETS, 15n);
  const offer = 10_176_000_000_000_000_000n; // ~10bps under rate, above floor
  const gasUsd8 = 500_000n; // $0.005
  const net = lstExitNetUsd8(offer, floor, FAIR, gasUsd8);
  // (10.176 - 10.171) WETH * $3000 - $0.005 ≈ $14.9.
  assert.ok(net > 10n * 10n ** 8n && net < 20n * 10n ** 8n, net.toString());
  // offer under floor -> negative net (never sells).
  assert.ok(
    lstExitNetUsd8(9n * WAD, floor, FAIR, 0n) < 0n,
  );
  // degenerate inputs.
  assert.equal(lstExitNetUsd8(0n, floor, FAIR, 5n), -5n);
  assert.equal(lstExitNetUsd8(offer, floor, 0n, 5n), -5n);
});

test("lstShareExitPxWad: full-size exit spread per share", () => {
  const exit = 10_058_719_892_077_983_167n;
  const px = lstShareExitPxWad(exit, SHARES);
  // ~0.9917 WETH/share — the realized exit price, below the marginal quote.
  assert.ok(px > 990_000_000_000_000_000n && px < 995_000_000_000_000_000n, px.toString());
  assert.equal(lstShareExitPxWad(exit, 0n), 0n);
  assert.equal(lstShareExitPxWad(0n, SHARES), 0n);
});

test("lstQueueFits: block + wait <= horizon, scorer's bound", () => {
  // wait 35, horizon 1000, block 900 -> 935 <= 1000 fits with margin 60.
  assert.equal(lstQueueFits(35n, 60n, 900n, 1000n), true);
  // margin makes the action stricter than the mark: margin 66 fails.
  assert.equal(lstQueueFits(35n, 66n, 900n, 1000n), false);
  // no horizon -> never fits (queue path stays off without a day grid).
  assert.equal(lstQueueFits(35n, 0n, 900n, 0n), false);
  // exactly at the bound is reachable, matching the scorer's <=.
  assert.equal(lstQueueFits(100n, 0n, 900n, 1000n), true);
});

test("lstQueueDue: inside the window, not before, not after", () => {
  // wait 35, margin 48, lead 64, horizon 1000.
  // window opens at 1000 - 35 - 48 - 64 = 853, latest safe at 1000-35-48 = 917.
  assert.equal(lstQueueDue(35n, 48n, 64n, 852n, 1000n), false); // too early
  assert.equal(lstQueueDue(35n, 48n, 64n, 853n, 1000n), true); // window opens
  assert.equal(lstQueueDue(35n, 48n, 64n, 917n, 1000n), true); // latest safe
  assert.equal(lstQueueDue(35n, 48n, 64n, 918n, 1000n), false); // past it
  // griefing: drain estimate grew — the window shifts with it, uncached.
  assert.equal(lstQueueDue(100n, 48n, 64n, 900n, 1000n), false);
  assert.equal(lstQueueDue(100n, 48n, 64n, 788n, 1000n), true);
});

test("lstDayEndBlock: wall-clock day grid -> block", () => {
  // startedAt 2026-10-05T13:03:44.422Z, 24h days, 2s blocks. Block 44612 at
  // 13:04:00 -> day 1 ends at 13:03:44 next day = ceil(86384.4/2) = 43193
  // blocks ahead -> 87805.
  const startedAtMs = Date.parse("2026-10-05T13:03:44.422Z");
  const end = lstDayEndBlock(44612n, 1_791_205_440n, startedAtMs, 24, 2);
  assert.equal(end, 87_805n);
  // Just after the day-1 cut the grid rolls to day 2 — the same 43193-block
  // remainder (the grid instant is fixed; the fractional part carries over).
  const end2 = lstDayEndBlock(87_806n, 1_791_291_840n, startedAtMs, 24, 2);
  assert.equal(end2, 130_999n);
  // no day grid -> 0.
  assert.equal(lstDayEndBlock(100n, 1_791_291_840n, startedAtMs, 0, 2), 0n);
  assert.equal(lstDayEndBlock(100n, 1_791_291_840n, startedAtMs, 24, 0), 0n);
});

test("lstShareMarkWad: rate while queue can drain, pool-exit otherwise", () => {
  // Queue fits (wait 35, horizon 1000, block 100) -> vault rate.
  assert.equal(
    lstShareMarkWad({
      shares: SHARES,
      shareAssetsWei: SHARE_ASSETS,
      rateWad: RATE,
      exitWei: 9n * WAD,
      waitBlocks: 35n,
      block: 100n,
      horizon: 1000n,
    }),
    RATE,
  );
  // Congested past horizon -> full-size pool exit per share.
  const px = lstShareMarkWad({
    shares: SHARES,
    shareAssetsWei: SHARE_ASSETS,
    rateWad: RATE,
    exitWei: 10_058_719_892_077_983_167n,
    waitBlocks: 2000n,
    block: 100n,
    horizon: 1000n,
  });
  assert.ok(px !== undefined && px < RATE && px > 990n * 10n ** 15n);
  // Wait estimate failed (read error) -> treated as unfittable, pool-exit.
  const px2 = lstShareMarkWad({
    shares: SHARES,
    shareAssetsWei: SHARE_ASSETS,
    rateWad: RATE,
    exitWei: 10_058_719_892_077_983_167n,
    waitBlocks: undefined,
    block: 100n,
    horizon: 1000n,
  });
  assert.ok(px2 !== undefined && px2 < RATE);
  // Pool premium over the rate with a fittable queue -> max() marks the
  // pool-exit px, matching the scorer's realizable-value rule.
  const premium = lstShareMarkWad({
    shares: SHARES,
    shareAssetsWei: SHARE_ASSETS,
    rateWad: RATE,
    exitWei: SHARE_ASSETS + 50_000_000_000_000_000n, // offer above vault rate
    waitBlocks: 35n,
    block: 100n,
    horizon: 1000n,
  });
  assert.ok(premium !== undefined && premium > RATE, premium?.toString());
  // Both exit and wait missing -> unpriced, not invented.
  assert.equal(
    lstShareMarkWad({
      shares: SHARES,
      shareAssetsWei: SHARE_ASSETS,
      rateWad: RATE,
      exitWei: undefined,
      waitBlocks: undefined,
      block: 100n,
      horizon: 1000n,
    }),
    undefined,
  );
  // No shares -> unpriced.
  assert.equal(
    lstShareMarkWad({
      shares: 0n,
      shareAssetsWei: 0n,
      rateWad: RATE,
      exitWei: undefined,
      waitBlocks: undefined,
      block: 100n,
      horizon: 1000n,
    }),
    undefined,
  );
});
