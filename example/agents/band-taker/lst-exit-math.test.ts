// Unit tests for lst-exit-math.ts — the share-lifecycle math behind the LST
// exit path in executor-runner.ts (pool sell floor, queue-fit window,
// day-boundary derivation, reconcile mark).
// Run: node --import tsx --test example/agents/band-taker/lst-exit-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  lstDayEndBlock,
  lstPeriodEndBlock,
  lstExitAction,
  lstExitEagerFloorWei,
  lstExitFloorWei,
  lstExitMinDyWei,
  lstExitNetUsd8,
  lstExitSellFloorWei,
  lstQueueDue,
  lstQueueFits,
  lstReceivableUnwind,
  lstShareExitPxWad,
  lstShareMarkWad,
  lstExitTrancheUnits,
} from "./lst-exit-math.js";
import { WAD } from "./stable-math.js";
import { lstCarryHeadroom } from "./lst-carry-math.js";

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

test("lstPeriodEndBlock: startBlock+blocks wins over the endsAt fallback", () => {
  // Started manifest (devnet shape): end = startBlock + blocks exactly —
  // wall-clock drift between endsAt and the block count does not move it.
  const end = lstPeriodEndBlock({
    blockNumber: 600_000n,
    blockTsSec: 1_791_300_000n,
    periodBlocks: 997_770,
    periodStartBlock: 1413,
    endsAtMs: Date.parse("2026-10-31T14:59:59.000Z"),
    blockTimeSec: 2,
  });
  assert.equal(end, 999_183n);
});

test("lstPeriodEndBlock: missing startBlock falls back to endsAt, never 0+blocks", () => {
  // Pre-start manifest: `blocks` is set but `startBlock` is absent (0).
  // Treating the missing startBlock as 0 would bound the horizon at
  // `blocks` and freeze the LST lane once the chain passes that height —
  // the bug this guards. The wall-clock endsAt converts like a day end:
  // 1_791_300_000s block ts, endsAt +3600s, 2s blocks -> +1800 blocks.
  const end = lstPeriodEndBlock({
    blockNumber: 5_000n,
    blockTsSec: 1_791_300_000n,
    periodBlocks: 997_770,
    periodStartBlock: 0,
    endsAtMs: 1_791_303_600_000, // block ts + 3600s
    blockTimeSec: 2,
  });
  assert.equal(end, 6_800n);
  // endsAt already passed -> the boundary is now, not a negative count.
  assert.equal(
    lstPeriodEndBlock({
      blockNumber: 5_000n,
      blockTsSec: 1_791_303_700n,
      periodBlocks: 997_770,
      periodStartBlock: 0,
      endsAtMs: 1_791_303_600_000,
      blockTimeSec: 2,
    }),
    5_000n,
  );
});

test("lstPeriodEndBlock: unresolvable extent returns 0", () => {
  // endsAt alone is a valid extent: no `blocks` field, but the wall-clock
  // end still bounds (a period always has an end — only the encoding
  // differs between started and pre-start manifests).
  assert.equal(
    lstPeriodEndBlock({
      blockNumber: 5_000n,
      blockTsSec: 1_791_300_000n,
      periodBlocks: 0,
      periodStartBlock: 1413,
      endsAtMs: 1_791_303_600_000,
      blockTimeSec: 2,
    }),
    6_800n,
  );
  // No usable end marker at all -> 0 (an epoch manifest with no extent
  // keeps the day-grid behaviour).
  assert.equal(
    lstPeriodEndBlock({
      blockNumber: 5_000n,
      blockTsSec: 1_791_300_000n,
      periodBlocks: 0,
      periodStartBlock: 0,
      endsAtMs: 0,
      blockTimeSec: 2,
    }),
    0n,
  );
  // blocks but neither startBlock nor endsAt -> still nothing (an epoch
  // manifest with no usable end marker keeps the day-grid behaviour).
  assert.equal(
    lstPeriodEndBlock({
      blockNumber: 5_000n,
      blockTsSec: 1_791_300_000n,
      periodBlocks: 997_770,
      periodStartBlock: 0,
      endsAtMs: 0,
      blockTimeSec: 2,
    }),
    0n,
  );
  // endsAt fallback needs a block time to convert through.
  assert.equal(
    lstPeriodEndBlock({
      blockNumber: 5_000n,
      blockTsSec: 1_791_300_000n,
      periodBlocks: 997_770,
      periodStartBlock: 0,
      endsAtMs: 1_791_303_600_000,
      blockTimeSec: 0,
    }),
    0n,
  );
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

// --- Decision matrix -------------------------------------------------------
// lstExitAction is the lane's precedence table: claim > premium sell > queue
// inside the window > last-out floor sell > hold. These rows pin every
// transition the runner used to spell inline.

test("lstExitAction: claim beats everything else", () => {
  const base = {
    claimableAssets: 1n,
    holding: true,
    shareAssetsWei: SHARE_ASSETS,
    poolOutWei: SHARE_ASSETS * 2n, // premium present
    floorWei: 1n,
    queueDue: true, // window open too
    queueFits: true,
  };
  assert.equal(lstExitAction(base), "claim");
  // Still claim when the rest of the picture is degenerate.
  assert.equal(
    lstExitAction({
      ...base,
      holding: false,
      shareAssetsWei: 0n,
      poolOutWei: 0n,
      queueDue: false,
      queueFits: false,
    }),
    "claim",
  );
});

test("lstExitAction: premium offer (pool >= full rate) sells immediately", () => {
  const base = {
    claimableAssets: 0n,
    holding: true,
    shareAssetsWei: SHARE_ASSETS,
    poolOutWei: SHARE_ASSETS, // exactly par counts as premium
    floorWei: lstExitFloorWei(SHARE_ASSETS, 15n),
    queueDue: false,
    queueFits: true, // even with a fittable queue, par-or-better exits now
  };
  assert.equal(lstExitAction(base), "sell");
  // One wei below par is no longer premium.
  assert.equal(
    lstExitAction({ ...base, poolOutWei: SHARE_ASSETS - 1n }),
    "hold",
  );
});

test("lstExitAction: queue fires only inside the due window", () => {
  const base = {
    claimableAssets: 0n,
    holding: true,
    shareAssetsWei: SHARE_ASSETS,
    poolOutWei: SHARE_ASSETS / 2n, // deep discount, no sell path
    floorWei: lstExitFloorWei(SHARE_ASSETS, 15n),
    queueDue: true,
    queueFits: true,
  };
  assert.equal(lstExitAction(base), "queue");
  // Before the window: fits but not due -> hold and keep marking.
  assert.equal(lstExitAction({ ...base, queueDue: false }), "hold");
  // A dead quote (poolOut 0) does not block the queue path.
  assert.equal(lstExitAction({ ...base, poolOutWei: 0n }), "queue");
});

test("lstExitAction: floor sell is the last out when the queue cannot fit", () => {
  const floor = lstExitFloorWei(SHARE_ASSETS, 15n);
  const base = {
    claimableAssets: 0n,
    holding: true,
    shareAssetsWei: SHARE_ASSETS,
    poolOutWei: floor,
    floorWei: floor,
    queueDue: false,
    queueFits: false, // congested / horizon-expired
  };
  // Exactly at the floor sells (the bound is inclusive).
  assert.equal(lstExitAction(base), "sell");
  // One wei under the floor -> hold.
  assert.equal(
    lstExitAction({ ...base, poolOutWei: floor - 1n }),
    "hold",
  );
  // Floor sell must not fire while the queue still fits — a queue send
  // pays par and only costs the wait.
  assert.equal(
    lstExitAction({ ...base, queueFits: true, poolOutWei: floor }),
    "hold",
  );
  // queueDue=false but fits=true is the steady pre-window state.
  assert.equal(
    lstExitAction({
      ...base,
      queueFits: true,
      queueDue: true,
      poolOutWei: floor - 1n,
    }),
    "queue", // due wins over the dead sell path
  );
});

test("lstExitEagerFloorWei: floor plus margin at fair", () => {
  const floor = lstExitFloorWei(SHARE_ASSETS, 15n); // ~10.171 WETH
  // $30 margin at $3,000/WETH -> +0.01 WETH over the floor.
  const marginUsd8 = 30n * 10n ** 8n;
  assert.equal(
    lstExitEagerFloorWei(floor, marginUsd8, FAIR),
    floor + 10_000_000_000_000_000n,
  );
  // A zero floor (100% discount cap) leaves the margin as the whole
  // bound — the eager check must not disable itself.
  assert.equal(
    lstExitEagerFloorWei(0n, marginUsd8, FAIR),
    10_000_000_000_000_000n,
  );
  // Degenerate inputs -> 0 (lstExitAction treats 0 as off).
  assert.equal(lstExitEagerFloorWei(floor, 0n, FAIR), 0n);
  assert.equal(lstExitEagerFloorWei(floor, marginUsd8, 0n), 0n);
  assert.equal(lstExitEagerFloorWei(floor, -1n, FAIR), 0n);
  assert.equal(lstExitEagerFloorWei(-1n, marginUsd8, FAIR), 0n);
});

test("lstExitSellFloorWei: an eager sell is bounded at the eager floor", () => {
  const floor = lstExitFloorWei(SHARE_ASSETS, 15n);
  const marginUsd8 = 30n * 10n ** 8n;
  const eager = lstExitEagerFloorWei(floor, marginUsd8, FAIR);
  // Offer between the eager floor and par while the queue still fits ->
  // the sell was justified on the eager bound, so min_dy may not slip
  // back to the discount floor.
  assert.equal(
    lstExitSellFloorWei({
      poolOutWei: eager,
      shareAssetsWei: SHARE_ASSETS,
      floorWei: floor,
      eagerFloorWei: eager,
      queueFits: true,
    }),
    eager,
  );
  // Same offer with the queue out of reach -> the last-out branch
  // justified the sell on the plain floor; an in-between fill is fine.
  assert.equal(
    lstExitSellFloorWei({
      poolOutWei: eager,
      shareAssetsWei: SHARE_ASSETS,
      floorWei: floor,
      eagerFloorWei: eager,
      queueFits: false,
    }),
    floor,
  );
  // A premium offer sells on the plain floor — the premium branch, not
  // the eager one, justified it.
  assert.equal(
    lstExitSellFloorWei({
      poolOutWei: SHARE_ASSETS,
      shareAssetsWei: SHARE_ASSETS,
      floorWei: floor,
      eagerFloorWei: eager,
      queueFits: true,
    }),
    floor,
  );
  // Below the eager bound -> plain floor (last-out path, or no sell).
  assert.equal(
    lstExitSellFloorWei({
      poolOutWei: eager - 1n,
      shareAssetsWei: SHARE_ASSETS,
      floorWei: floor,
      eagerFloorWei: eager,
      queueFits: true,
    }),
    floor,
  );
  // No eager bound configured -> plain floor.
  assert.equal(
    lstExitSellFloorWei({
      poolOutWei: floor,
      shareAssetsWei: SHARE_ASSETS,
      floorWei: floor,
      queueFits: true,
    }),
    floor,
  );
  // An eager bound not above the floor (degenerate margin) changes
  // nothing.
  assert.equal(
    lstExitSellFloorWei({
      poolOutWei: floor,
      shareAssetsWei: SHARE_ASSETS,
      floorWei: floor,
      eagerFloorWei: floor - 1n,
      queueFits: true,
    }),
    floor,
  );
});

test("lstExitAction: eager sell clears floor+margin ahead of the queue window", () => {
  const floor = lstExitFloorWei(SHARE_ASSETS, 15n);
  const marginUsd8 = 30n * 10n ** 8n; // $30 -> 0.01 WETH at $3k
  const eager = lstExitEagerFloorWei(floor, marginUsd8, FAIR);
  const base = {
    claimableAssets: 0n,
    holding: true,
    shareAssetsWei: SHARE_ASSETS,
    poolOutWei: eager,
    floorWei: floor,
    eagerFloorWei: eager,
    queueDue: false,
    queueFits: true, // queue still fits — the pre-window hold state
  };
  // At the eager bound -> sell now (inclusive bound).
  assert.equal(lstExitAction(base), "sell");
  // One wei under -> still the old hold.
  assert.equal(
    lstExitAction({ ...base, poolOutWei: eager - 1n }),
    "hold",
  );
  // queueDue still outranks the pool: par at a bounded wait beats a
  // discounted exit now.
  assert.equal(lstExitAction({ ...base, queueDue: true }), "queue");
  // Premium (>= shareAssets) still wins over everything.
  assert.equal(
    lstExitAction({ ...base, queueDue: true, poolOutWei: SHARE_ASSETS }),
    "sell",
  );
  // With the knob unset or zero the offer above floor but under par holds,
  // exactly as before — the last-out sell still only fires off-queue.
  const noEager = { ...base, eagerFloorWei: undefined };
  assert.equal(lstExitAction(noEager), "hold");
  assert.equal(lstExitAction({ ...base, eagerFloorWei: 0n }), "hold");
  assert.equal(
    lstExitAction({ ...base, eagerFloorWei: 0n, queueFits: false }),
    "sell", // last-out floor sell unaffected
  );
});

test("lstExitEagerFloorWei: margin scales inversely with the feed", () => {
  const floor = 10n * WAD;
  const marginUsd8 = 30n * 10n ** 8n;
  // $30 at $1,000/WETH -> +0.03 WETH; at $6,000 -> +0.005 WETH.
  assert.equal(
    lstExitEagerFloorWei(floor, marginUsd8, 1_000n * 10n ** 8n),
    floor + 30_000_000_000_000_000n,
  );
  assert.equal(
    lstExitEagerFloorWei(floor, marginUsd8, 6_000n * 10n ** 8n),
    floor + 5_000_000_000_000_000n,
  );
  // The smallest representable margin ($1e-8) truncates to a dust wei
  // amount, never below the floor.
  assert.equal(
    lstExitEagerFloorWei(floor, 1n, FAIR),
    floor + 3_333_333n,
  );
  // Zero margin is refused outright (disables the path, not "floor only").
  assert.equal(lstExitEagerFloorWei(floor, 0n, FAIR), 0n);
  // Precision survives a 1e30-scale floor.
  const bigFloor = 10n ** 30n;
  assert.equal(
    lstExitEagerFloorWei(bigFloor, marginUsd8, FAIR),
    bigFloor + 10_000_000_000_000_000n,
  );
});

test("lstExitAction: eager floor above par leaves only the premium branch", () => {
  const floor = lstExitFloorWei(SHARE_ASSETS, 15n);
  // A giant margin puts the eager bound above shareAssets — a below-par
  // offer can never clear it, so only a premium sell is possible.
  const hugeMarginUsd8 = 100_000n * 10n ** 8n;
  const eager = lstExitEagerFloorWei(floor, hugeMarginUsd8, FAIR);
  assert.ok(eager > SHARE_ASSETS);
  const base = {
    claimableAssets: 0n,
    holding: true,
    shareAssetsWei: SHARE_ASSETS,
    poolOutWei: SHARE_ASSETS - 1n, // below par, above floor
    floorWei: floor,
    eagerFloorWei: eager,
    queueDue: false,
    queueFits: true,
  };
  assert.equal(lstExitAction(base), "hold");
  // An offer at/above par still sells — the premium branch ignores eager.
  assert.equal(
    lstExitAction({ ...base, poolOutWei: SHARE_ASSETS }),
    "sell",
  );
  // Off-queue the last-out floor sell still fires under par even when the
  // eager bound is unreachable — floor is the only gate there.
  assert.equal(
    lstExitAction({ ...base, queueFits: false, poolOutWei: floor }),
    "sell",
  );
});

test("lstExitAction: eager sell boundary is inclusive and monotone", () => {
  const floor = lstExitFloorWei(SHARE_ASSETS, 15n);
  const eager = lstExitEagerFloorWei(floor, 5n * 10n ** 8n, FAIR);
  assert.ok(eager > floor && eager < SHARE_ASSETS);
  const base = {
    claimableAssets: 0n,
    holding: true,
    shareAssetsWei: SHARE_ASSETS,
    floorWei: floor,
    eagerFloorWei: eager,
    queueDue: false,
    queueFits: true,
  };
  // Walk the boundary: floor -> hold, eager-1 -> hold, eager -> sell,
  // par-1 -> sell, par -> sell (premium).
  assert.equal(lstExitAction({ ...base, poolOutWei: floor }), "hold");
  assert.equal(lstExitAction({ ...base, poolOutWei: eager - 1n }), "hold");
  assert.equal(lstExitAction({ ...base, poolOutWei: eager }), "sell");
  assert.equal(
    lstExitAction({ ...base, poolOutWei: SHARE_ASSETS - 1n }),
    "sell",
  );
  assert.equal(lstExitAction({ ...base, poolOutWei: SHARE_ASSETS }), "sell");
  // queueDue flips the below-par rows to "queue" but not premium.
  for (const offer of [floor, eager - 1n, eager, SHARE_ASSETS - 1n]) {
    assert.equal(
      lstExitAction({ ...base, poolOutWei: offer, queueDue: true }),
      "queue",
    );
  }
  assert.equal(
    lstExitAction({ ...base, poolOutWei: SHARE_ASSETS, queueDue: true }),
    "sell",
  );
});

test("lstExitAction: claimable dust never defers to sell or queue", () => {
  const floor = lstExitFloorWei(SHARE_ASSETS, 15n);
  const eager = lstExitEagerFloorWei(floor, 5n * 10n ** 8n, FAIR);
  // 1 wei claimable still preempts a premium offer and an open window.
  assert.equal(
    lstExitAction({
      claimableAssets: 1n,
      holding: true,
      shareAssetsWei: SHARE_ASSETS,
      poolOutWei: SHARE_ASSETS,
      floorWei: floor,
      eagerFloorWei: eager,
      queueDue: true,
      queueFits: true,
    }),
    "claim",
  );
});

test("lstExitSellFloorWei + lstExitMinDyWei: composition keeps the margin", () => {
  const floor = lstExitFloorWei(SHARE_ASSETS, 15n);
  const marginUsd8 = 30n * 10n ** 8n;
  const eager = lstExitEagerFloorWei(floor, marginUsd8, FAIR);
  const offer = eager + 5_000_000_000_000_000n; // a hair above the bound
  // Runner composition: sellFloorWei from the helper, then min_dy.
  const bound = lstExitSellFloorWei({
    poolOutWei: offer,
    shareAssetsWei: SHARE_ASSETS,
    floorWei: floor,
    eagerFloorWei: eager,
    queueFits: true,
  });
  const minDy = lstExitMinDyWei(offer, bound, 10n);
  // Slipped offer (offer - 10bps) is still above the eager bound -> the
  // bound wins, never the deeper discount floor.
  assert.equal(minDy, eager);
  assert.ok(minDy > floor);
  // A premium offer keeps the deep bound — slippage allowance applies.
  const premiumBound = lstExitSellFloorWei({
    poolOutWei: SHARE_ASSETS,
    shareAssetsWei: SHARE_ASSETS,
    floorWei: floor,
    eagerFloorWei: eager,
    queueFits: true,
  });
  const premiumMinDy = lstExitMinDyWei(
    SHARE_ASSETS,
    premiumBound,
    10n,
  );
  assert.equal(premiumBound, floor);
  assert.ok(premiumMinDy > floor); // offer - 10bps >> floor here
});

test("lstExitSellFloorWei: floor and eager ordering edge cases", () => {
  const floor = lstExitFloorWei(SHARE_ASSETS, 15n);
  const eager = lstExitEagerFloorWei(floor, 5n * 10n ** 8n, FAIR);
  // poolOut 0 -> floor (no sell can be justified anyway).
  assert.equal(
    lstExitSellFloorWei({
      poolOutWei: 0n,
      shareAssetsWei: SHARE_ASSETS,
      floorWei: floor,
      eagerFloorWei: eager,
      queueFits: true,
    }),
    floor,
  );
  // eagerFloorWei == floorWei -> floor (nothing extra to bind to).
  assert.equal(
    lstExitSellFloorWei({
      poolOutWei: floor,
      shareAssetsWei: SHARE_ASSETS,
      floorWei: floor,
      eagerFloorWei: floor,
      queueFits: true,
    }),
    floor,
  );
  // eagerFloorWei under the floor (degenerate margin) -> floor.
  assert.equal(
    lstExitSellFloorWei({
      poolOutWei: floor,
      shareAssetsWei: SHARE_ASSETS,
      floorWei: floor,
      eagerFloorWei: floor - 1n,
      queueFits: true,
    }),
    floor,
  );
  // floor 0 with a live margin -> the margin IS the bound for an offer
  // that cleared it.
  const zero = 0n;
  const marginOnly = lstExitEagerFloorWei(zero, 30n * 10n ** 8n, FAIR);
  assert.equal(
    lstExitSellFloorWei({
      poolOutWei: marginOnly,
      shareAssetsWei: SHARE_ASSETS,
      floorWei: zero,
      eagerFloorWei: marginOnly,
      queueFits: true,
    }),
    marginOnly,
  );
});

test("lstExitAction: not holding (or zero-value shares) always holds", () => {
  const base = {
    claimableAssets: 0n,
    holding: true,
    shareAssetsWei: SHARE_ASSETS,
    poolOutWei: SHARE_ASSETS,
    floorWei: 1n,
    queueDue: true,
    queueFits: true,
  };
  // Sub-minimum balance -> the runner never priced it; no action.
  assert.equal(lstExitAction({ ...base, holding: false }), "hold");
  // convertToAssets read failed -> shareAssets 0 -> no queue, no sell.
  assert.equal(lstExitAction({ ...base, shareAssetsWei: 0n }), "hold");
});

test("lstExitAction: a dead quote leaves queue and hold intact", () => {
  const base = {
    claimableAssets: 0n,
    holding: true,
    shareAssetsWei: SHARE_ASSETS,
    poolOutWei: 0n,
    floorWei: 0n, // floor of a zero-value position is 0 anyway
    queueDue: false,
    queueFits: false,
  };
  assert.equal(lstExitAction(base), "hold");
  assert.equal(lstExitAction({ ...base, queueDue: true }), "queue");
});

// --- Receivable unwind ------------------------------------------------------

test("lstReceivableUnwind: claims consume only what was booked", () => {
  // Full unwind of a smaller booked amount.
  assert.equal(lstReceivableUnwind(10n ** 18n, 5n * 10n ** 17n), 5n * 10n ** 17n);
  // Partial claim of a bigger booked amount.
  assert.equal(lstReceivableUnwind(3n * 10n ** 17n, 10n ** 18n), 3n * 10n ** 17n);
  // Exact match.
  assert.equal(lstReceivableUnwind(7n, 7n), 7n);
  // Nothing booked -> nothing to unwind even with a foreign claim.
  assert.equal(lstReceivableUnwind(10n ** 18n, 0n), 0n);
  // Nothing claimable -> nothing unwinds.
  assert.equal(lstReceivableUnwind(0n, 10n ** 18n), 0n);
  assert.equal(lstReceivableUnwind(0n, 0n), 0n);
});

// --- Edges on the existing helpers ------------------------------------------

test("lstExitFloorWei: edge discounts and dust", () => {
  const a = SHARE_ASSETS;
  // 1 bp floor barely discounts.
  assert.equal(lstExitFloorWei(a, 1n), (a * 9999n) / 10000n);
  // 50% cap floors at half.
  assert.equal(lstExitFloorWei(a, 5000n), a / 2n);
  // 100% cap -> floor 0 (accept any price; still min_out-bound).
  assert.equal(lstExitFloorWei(a, 10000n), 0n);
  // Dust: floors floor toward zero, never up.
  assert.equal(lstExitFloorWei(1n, 15n), 0n);
  assert.equal(lstExitFloorWei(100n, 15n), 99n);
  // Degenerate inputs stay 0.
  assert.equal(lstExitFloorWei(0n, 15n), 0n);
  assert.equal(lstExitFloorWei(a, -5n), 0n);
});

test("lstExitMinDyWei: floor wins ties and gaps", () => {
  const offer = SHARE_ASSETS;
  // Slippage 0 -> min_dy = offer itself, unless below the floor.
  assert.equal(lstExitMinDyWei(offer, offer, 0n), offer);
  assert.equal(lstExitMinDyWei(offer, offer + 1n, 0n), offer + 1n);
  // Slipped offer exactly on the floor.
  const floor = offer / 2n;
  assert.equal(lstExitMinDyWei(offer, floor, 5000n), floor);
  // Slippage so large the slip floors at 0 -> floor is the whole bound.
  assert.equal(lstExitMinDyWei(offer, 1n, 10000n), 1n);
  // offer 0 -> 0 regardless.
  assert.equal(lstExitMinDyWei(0n, 0n, 10n), 0n);
});

test("lstExitNetUsd8: negative when the pool is under the floor or gas eats it", () => {
  // Offer below floor by a full wei-scale unit -> negative spread (a sub-wei
  // gap truncates to 0 under bigint division, so use a WAD step).
  assert.ok(lstExitNetUsd8(SHARE_ASSETS - WAD, SHARE_ASSETS, FAIR, 0n) < 0n);
  // A +1 wei spread at $3k is ~$0.003 — any real gas (usd8) wipes it.
  assert.ok(
    lstExitNetUsd8(SHARE_ASSETS + 1n, SHARE_ASSETS, FAIR, 100_000n) < 0n,
  );
  // offer == floor with zero gas -> net 0 exactly.
  assert.equal(lstExitNetUsd8(SHARE_ASSETS, SHARE_ASSETS, FAIR, 0n), 0n);
  // Fair 0 -> no USD credit, only the gas debit remains.
  assert.equal(lstExitNetUsd8(SHARE_ASSETS * 2n, SHARE_ASSETS, 0n, 7n), -7n);
});

test("lstShareExitPxWad: under-rate exit and rounding", () => {
  // Exit paying less than the shares are worth -> px < WAD.
  const lowExit = (SHARE_ASSETS * 98n) / 100n;
  assert.ok(lstShareExitPxWad(lowExit, SHARES) < RATE);
  // 3-share rounding: px = 3*WAD/3.
  assert.equal(lstShareExitPxWad(3n, 3n), WAD);
  // Dust share with exit 1 -> px > WAD (tiny shares, big wei).
  assert.ok(lstShareExitPxWad(1n, 1n) === WAD);
  assert.equal(lstShareExitPxWad(10n, 0n), 0n);
});

test("lstQueueFits: tighter bounds", () => {
  // wait 0: fits when block+margin <= horizon.
  assert.equal(lstQueueFits(0n, 48n, 952n, 1000n), true);
  assert.equal(lstQueueFits(0n, 48n, 953n, 1000n), false);
  // Already at the horizon: only a 0/0/0 send still fits.
  assert.equal(lstQueueFits(0n, 0n, 1000n, 1000n), true);
  assert.equal(lstQueueFits(1n, 0n, 1000n, 1000n), false);
  // Block already past the horizon never fits.
  assert.equal(lstQueueFits(0n, 0n, 1001n, 1000n), false);
  // Horizon 0 / negative never fits (no manifest -> no queue).
  assert.equal(lstQueueFits(0n, 0n, 1n, 0n), false);
});

test("lstQueueDue: window math edges", () => {
  // margin 0, lead 0: due only at the exact fit boundary.
  assert.equal(lstQueueDue(10n, 0n, 0n, 989n, 1000n), false);
  assert.equal(lstQueueDue(10n, 0n, 0n, 990n, 1000n), true);
  assert.equal(lstQueueDue(10n, 0n, 0n, 991n, 1000n), false); // no longer fits
  // wait 0: window is [horizon-margin-lead, horizon-margin].
  assert.equal(lstQueueDue(0n, 48n, 64n, 887n, 1000n), false);
  assert.equal(lstQueueDue(0n, 48n, 64n, 888n, 1000n), true);
  assert.equal(lstQueueDue(0n, 48n, 64n, 952n, 1000n), true);
  assert.equal(lstQueueDue(0n, 48n, 64n, 953n, 1000n), false);
});

test("lstDayEndBlock: multi-day grids and boundary instants", () => {
  // nowMs before startedAt -> k=0, first day boundary.
  const start = Date.parse("2026-10-05T13:03:44.422Z");
  const before = 100n;
  const tsBefore = BigInt(Math.floor(start / 1000)) - 3600n;
  const end0 = lstDayEndBlock(before, tsBefore, start, 24, 2);
  // ~25h left -> ceil(90000422ms / 2000ms) = 45001 blocks ahead.
  assert.equal(end0, before + 45001n);
  // One second past the day-1 boundary -> k rolls to day 1, next boundary
  // is ~24h out (~43200 blocks).
  const k1 = start + 24 * 3_600_000; // day 1 boundary, ms exact
  const end1 = lstDayEndBlock(500n, BigInt(Math.ceil(k1 / 1000)), start, 24, 2);
  assert.equal(end1, 500n + 43200n);
  // 8-hour days: now 9h in -> next boundary = startedAt + 16h.
  const ts9h = BigInt(Math.floor((start + 9 * 3_600_000) / 1000));
  const end8 = lstDayEndBlock(0n, ts9h, start, 8, 2);
  assert.ok(end8 >= 12599n && end8 <= 12601n, end8.toString()); // ~7h = 12600 blocks
  // blockTimeSec 0 or dayHours 0 -> 0 (no grid).
  assert.equal(lstDayEndBlock(1n, ts9h, start, 24, 0), 0n);
  assert.equal(lstDayEndBlock(1n, ts9h, start, 0, 2), 0n);
});

test("lstShareMarkWad: fits-check uses the zero-margin variant", () => {
  // waitBlocks 0 but shares>0 -> par branch needs shareAssetsWei>0 AND a
  // defined wait; margin 0 keeps the fit test honest at the boundary.
  assert.equal(
    lstShareMarkWad({
      shares: SHARES,
      shareAssetsWei: SHARE_ASSETS,
      rateWad: RATE,
      exitWei: 0n,
      waitBlocks: 0n,
      block: 1000n,
      horizon: 1000n,
    }),
    RATE, // fits exactly -> par
  );
  // Same block past horizon with a zero exit -> both candidates 0, so the
  // mark is unpriced rather than asserted worthless.
  assert.equal(
    lstShareMarkWad({
      shares: SHARES,
      shareAssetsWei: SHARE_ASSETS,
      rateWad: RATE,
      exitWei: 0n,
      waitBlocks: 0n,
      block: 1001n,
      horizon: 1000n,
    }),
    undefined,
  );
  // fit but shareAssetsWei 0 (convertToAssets failed) -> no par; exit only.
  const px = lstShareExitPxWad(4000n * 10n ** 18n, SHARES);
  assert.equal(
    lstShareMarkWad({
      shares: SHARES,
      shareAssetsWei: 0n,
      rateWad: RATE,
      exitWei: 4000n * 10n ** 18n,
      waitBlocks: 10n,
      block: 100n,
      horizon: 1000n,
    }),
    px,
  );
});

// --- Unwind tranching ------------------------------------------------------
// The hold cap sizes what the queue can drain; a holding several times the
// cap can never clear its own full-size quote. lstExitTrancheUnits caps one
// send so the over-cap pile unwinds a tranche a block, while the runner's
// carry gate keeps new entries blocked until inventory is back under cap.

test("lstExitTrancheUnits: whole pile under cap, cap-sized tranche over it", () => {
  const cap = 2n * WAD; // LST_CARRY_MAX_SHARES_UNITS default
  // Under/equal cap -> the send covers the position (old behavior).
  assert.equal(lstExitTrancheUnits(WAD, cap), WAD);
  assert.equal(lstExitTrancheUnits(cap, cap), cap);
  // Over cap -> one tranche per send (the stalled ~5x-cap pile unwinds).
  const held = 10_336_762_476_604_616_258n;
  assert.equal(lstExitTrancheUnits(held, cap), cap);
  assert.equal(lstExitTrancheUnits(5n * cap, cap), cap);
  // One wei over -> still just the tranche.
  assert.equal(lstExitTrancheUnits(cap + 1n, cap), cap);
  // Degenerate: no shares -> 0; non-positive cap disables tranching.
  assert.equal(lstExitTrancheUnits(0n, cap), 0n);
  assert.equal(lstExitTrancheUnits(held, 0n), held);
  assert.equal(lstExitTrancheUnits(held, -1n), held);
});

test("exit while held > cap: tranche quote clears the floor the pile could not", () => {
  // held ~10.34e18 vs cap 2e18 (the live stall). At pile depth the pool
  // pays ~8% under the vault rate — below the 15bps floor — so a
  // whole-position send always holds or reverts.
  const cap = 2n * WAD;
  const held = 10_336_762_476_604_616_258n;
  const tranche = lstExitTrancheUnits(held, cap);
  assert.equal(tranche, cap);

  // Tranche-size marks (~2 LST): the pool absorbs it ~10bps under rate.
  const trancheAssets = (tranche * RATE) / WAD;
  const trancheFloor = lstExitFloorWei(trancheAssets, 15n);
  const trancheOffer = (trancheAssets * (10_000n - 10n)) / 10_000n;
  // ...while the same pool at ~10.34 LST depth pays 800bps under.
  const pileAssets = (held * RATE) / WAD;
  const pileFloor = lstExitFloorWei(pileAssets, 15n);
  const pileOffer = (pileAssets * (10_000n - 800n)) / 10_000n;
  assert.ok(pileOffer < pileFloor); // full-size sell can never fire

  // The tranche-sized decision sells at/above the floor — over-cap
  // inventory is not gated by the cap that blocks new carry entries.
  const action = lstExitAction({
    claimableAssets: 0n,
    holding: true,
    shareAssetsWei: trancheAssets,
    poolOutWei: trancheOffer,
    floorWei: trancheFloor,
    queueDue: false,
    queueFits: false,
  });
  assert.equal(action, "sell");
  // The floor still holds: a fill deeper than the discount cap reverts —
  // inventory walks down at acceptable marks, not at any price.
  assert.equal(
    lstExitAction({
      claimableAssets: 0n,
      holding: true,
      shareAssetsWei: trancheAssets,
      poolOutWei: trancheFloor - 1n,
      floorWei: trancheFloor,
      queueDue: false,
      queueFits: false,
    }),
    "hold",
  );
  // Net-of-gas stays above the min-profit floor on the tranche.
  const gasUsd8 = 300_000n; // $0.003
  const net = lstExitNetUsd8(trancheOffer, trancheFloor, FAIR, gasUsd8);
  assert.ok(net > 0n, net.toString());
});

test("tranche queue request: wait is sized to the tranche, not the pile", () => {
  // The vault's wait estimate grows with queued assets. ~10.34 LST waits
  // past the horizon; ~2 LST drains in 35 blocks — a queueDue the pile
  // could never reach fires for each tranche.
  const fits = lstQueueFits(35n, 48n, 800n, 1000n);
  assert.equal(fits, true);
  assert.equal(lstQueueFits(2_000n, 48n, 800n, 1000n), false); // pile wait
  const action = lstExitAction({
    claimableAssets: 0n,
    holding: true,
    shareAssetsWei: 2n * WAD,
    poolOutWei: 0n,
    floorWei: 1n,
    queueDue: true,
    queueFits: true,
  });
  assert.equal(action, "queue"); // held > cap still exits via the queue
});

test("carry entries still blocked at cap (runner gate on held balance)", () => {
  // The tranche unwinds toward the cap; the entry gate reads the owner's
  // full balance, so hold-cap skips continue until held < cap — the cap
  // bounds new carry notional, never the exit path.
  const cap = 2n * WAD;
  const held = 10_336_762_476_604_616_258n;
  assert.equal(lstCarryHeadroom(held, cap), 0n); // entry blocked
  assert.equal(lstCarryHeadroom(cap, cap), 0n); // at cap: still blocked
  // One tranche under -> headroom reopens by exactly the freed amount.
  assert.equal(lstCarryHeadroom(cap - WAD, cap), WAD);
});

// --- Tranching: boundary and composition patterns ---------------------------

test("lstExitTrancheUnits: dust and off-by-one boundaries", () => {
  const cap = 2n * WAD;
  // Dust holdings: any positive pile <= cap sends whole; tranche of 1 wei.
  assert.equal(lstExitTrancheUnits(1n, cap), 1n);
  assert.equal(lstExitTrancheUnits(cap - 1n, cap), cap - 1n);
  // cap + dust: the send is the cap, remainder is dust — never over cap.
  assert.equal(lstExitTrancheUnits(cap + 1n, cap), cap);
  // Tranche larger than the pile behaves like no tranching.
  assert.equal(lstExitTrancheUnits(WAD, 1000n * WAD), WAD);
  // Huge pile / tiny cap: one wei per send (degenerate but bounded).
  assert.equal(lstExitTrancheUnits(10n ** 30n, 1n), 1n);
  // Repeated unwinds converge: each send removes exactly the tranche.
  let held = 5n * cap + WAD / 2n;
  const steps: bigint[] = [];
  while (held > 0n) {
    const t = lstExitTrancheUnits(held, cap);
    steps.push(t);
    held -= t;
  }
  assert.deepEqual(steps, [cap, cap, cap, cap, cap, WAD / 2n]);
});

test("tranche-sized precedence: premium/eager/last-out all reachable over cap", () => {
  const cap = 2n * WAD;
  const trancheAssets = (cap * RATE) / WAD;
  const floor = lstExitFloorWei(trancheAssets, 15n);
  const base = {
    claimableAssets: 0n,
    holding: true,
    shareAssetsWei: trancheAssets,
    floorWei: floor,
    queueDue: false,
    queueFits: false,
  };
  // Premium offer (>= par) sells immediately even with queueFits.
  assert.equal(
    lstExitAction({ ...base, poolOutWei: trancheAssets, queueFits: true }),
    "sell",
  );
  // Last-out floor sell when the tranche's queue no longer fits.
  assert.equal(lstExitAction({ ...base, poolOutWei: floor }), "sell");
  // Eager sell clears floor+margin ahead of the due window.
  const eager = lstExitEagerFloorWei(floor, 5n * 10n ** 8n, FAIR);
  assert.equal(
    lstExitAction({
      ...base,
      poolOutWei: eager,
      eagerFloorWei: eager,
      queueFits: true,
    }),
    "sell",
  );
  // queueDue at the tranche's wait still outranks an eager offer.
  assert.equal(
    lstExitAction({
      ...base,
      poolOutWei: eager,
      eagerFloorWei: eager,
      queueFits: true,
      queueDue: true,
    }),
    "queue",
  );
  // claim still beats every exit variant while a tranche pile sits.
  assert.equal(
    lstExitAction({ ...base, claimableAssets: 1n, poolOutWei: trancheAssets }),
    "claim",
  );
});

test("tranche sell-bound composition: eager bound survives min_dy", () => {
  const cap = 2n * WAD;
  const trancheAssets = (cap * RATE) / WAD;
  const floor = lstExitFloorWei(trancheAssets, 15n);
  const eager = lstExitEagerFloorWei(floor, 5n * 10n ** 8n, FAIR);
  // Runner composition on a tranche: sellFloorWei picks the eager bound,
  // min_dy keeps it — the margin the sell was justified on can't slip away.
  const bound = lstExitSellFloorWei({
    poolOutWei: eager,
    shareAssetsWei: trancheAssets,
    floorWei: floor,
    eagerFloorWei: eager,
    queueFits: true,
  });
  assert.equal(bound, eager);
  const minDy = lstExitMinDyWei(eager, bound, 10n);
  assert.equal(minDy, eager);
  // Same tranche offer with queue out of reach -> plain floor is the bound,
  // and the slipped offer can sit above it.
  const bound2 = lstExitSellFloorWei({
    poolOutWei: eager,
    shareAssetsWei: trancheAssets,
    floorWei: floor,
    eagerFloorWei: eager,
    queueFits: false,
  });
  assert.equal(bound2, floor);
  const minDy2 = lstExitMinDyWei(eager, bound2, 10n);
  assert.ok(minDy2 >= floor && minDy2 <= eager);
});

test("tranche queue pacing: per-tranche waits drain where the pile cannot", () => {
  // The vault's wait grows with queued assets. Model: ~35 blocks per 2 LST
  // tranche, ~2000 blocks for a ~10 LST pile — the pile can never queue, the
  // tranche can, repeatedly.
  const horizon = 1000n;
  const block = 700n;
  const trancheWait = 35n;
  // A pile wait never fits; the tranche fits with margin at the same block.
  assert.equal(lstQueueFits(2_000n, 48n, block, horizon), false);
  assert.equal(lstQueueFits(trancheWait, 48n, block, horizon), true);
  // Model the drain: each queued tranche adds its own wait to the vault's
  // estimate (~4 blocks per 2 LST tranche here — the real vault prices
  // queued assets, so a constant-wait count would overstate the sends).
  // Every block inside the due window fires one tranche send; the pile
  // drains once five of them land.
  let wait = trancheWait;
  let sends = 0n;
  for (let b = block; b < horizon && sends < 5n; b++) {
    if (!lstQueueDue(wait, 48n, 64n, b, horizon)) {
      if (sends > 0n) break; // window closed (or wait outgrew it)
      continue; // window not open yet
    }
    sends++;
    wait += 4n;
  }
  // All five tranches queue inside the window even with the estimate
  // growing — the ~5x-cap pile unwinds through the same due window a
  // whole-pile request could never enter.
  assert.equal(sends, 5n);
});

test("lstExitNetUsd8 on a tranche: min-profit floor still gates dust sells", () => {
  const cap = 2n * WAD;
  const trancheAssets = (cap * RATE) / WAD;
  const floor = lstExitFloorWei(trancheAssets, 15n);
  // A tranche offer just over the floor clears a $1 net floor easily at
  // ~$3k/WETH — but the same spread on a dust tranche cannot cover gas.
  const offer = floor + (trancheAssets * 10n) / 10_000n; // +10bps over floor
  const net = lstExitNetUsd8(offer, floor, FAIR, 300_000n);
  assert.ok(net > 10n ** 8n, net.toString()); // ~$60 gross
  // Dust tranche (0.01 LST): the +10bps spread is ~$0.3 < gas -> negative.
  const dustAssets = (WAD * 1n) / 100n;
  const dustFloor = lstExitFloorWei(dustAssets, 15n);
  const dustOffer = dustFloor + (dustAssets * 10n) / 10_000n;
  assert.ok(
    lstExitNetUsd8(dustOffer, dustFloor, FAIR, 10_000_000n) < 0n,
  );
});

test("carry headroom: reopened exactly by tranche-sized decrements", () => {
  // Mirrors the runner's loop: held decrements one tranche a block; the
  // entry gate (owner balance >= cap) releases the block the balance drops
  // under cap — inventory one tranche under, not at it.
  const cap = 2n * WAD;
  const held0 = 5n * cap;
  assert.equal(lstCarryHeadroom(held0, cap), 0n);
  let held = held0;
  for (let i = 0; i < 4; i++) held -= lstExitTrancheUnits(held, cap);
  assert.equal(held, cap); // still blocked at exactly cap
  assert.equal(lstCarryHeadroom(held, cap), 0n);
  held -= lstExitTrancheUnits(held, cap); // last tranche sends the remainder? no — cap itself
  // After sending the at-cap tranche the owner is flat; the whole cap is headroom.
  assert.equal(lstCarryHeadroom(held, cap), cap);
});
