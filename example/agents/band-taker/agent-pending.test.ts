// decide() probe tests for in-flight spend accounting and repeat-failure
// suppression (BAND_PENDING_BLOCKS / BAND_FAIL_TRIP / BAND_FAIL_MUTE_BLOCKS /
// BAND_SELL_FILL_BPS). Pending state is module-level, so the probe calls
// decide() once per STEPS_JSON entry inside one process and each test drives
// a fresh spawn.
// Run: node --import tsx --test example/agents/band-taker/agent-pending.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const PROBE = join(DIR, "agent-pending.probe.ts");

interface Leg {
  type: string;
  tokenIn?: string;
  amountIn?: string;
}
interface DecideOut {
  type: string;
  reason?: string;
  actions?: Leg[];
}

function probe(
  steps: Record<string, unknown>[],
  env: Record<string, string> = {},
): DecideOut[] {
  const out = execFileSync("node", ["--import", "tsx", PROBE], {
    env: {
      ...process.env,
      // Tests exercise the expiry behavior the send-reservation window had
      // before BAND_SETTLE_BLOCKS split it: expire at PENDING_BLOCKS so
      // fixtures keep working; override explicitly when testing the longer
      // settle horizon itself.
      BAND_SETTLE_BLOCKS: env.BAND_PENDING_BLOCKS ?? "3",
      STEPS_JSON: JSON.stringify(steps),
      ...env,
    },
    encoding: "utf8",
    cwd: DIR,
    timeout: 60_000,
  });
  return JSON.parse(out.trim());
}

const blocks = (n: number, over: Record<string, unknown> = {}) =>
  Array.from({ length: n }, (_, i) => ({ blockNumber: i + 1, ...over }));
const isBundle = (d: DecideOut) => d.type === "bundle";
const buyAmt = (d: DecideOut) => BigInt(d.actions?.[0]?.amountIn ?? "0");
const sellAmt = (d: DecideOut) => BigInt(d.actions?.[1]?.amountIn ?? "0");
const muted = (d: DecideOut) =>
  d.type === "noop" && (d.reason ?? "").includes("muted");
const floorSkip = (d: DecideOut) =>
  (d.reason ?? "").includes("floor round-trip skipped");
const ATOMIC = {
  ATOMIC_BAND_ENABLED: "1",
  ATOMIC_EXECUTOR_ADDRESS: "0x1111111111111111111111111111111111111111",
  // Judge atomic sends on the fixture cadence, not the ~5min live default.
  ATOMIC_SETTLE_ROUNDS: "3",
};

test("a still-pending send reserves its USDC: next buy sizes smaller", () => {
  const [d0, d1] = probe(blocks(2));
  assert.ok(isBundle(d0), `first decision should bundle, got ${d0.type}`);
  assert.ok(isBundle(d1), `second decision should still bundle, got ${d1.type}`);
  // availUsdc = 5000 - usdcOut(d0) -> 25% share shrinks below the probe cap.
  assert.ok(
    buyAmt(d1) < buyAmt(d0),
    `pending reservation should shrink the next buy (${buyAmt(d1)} !< ${buyAmt(d0)})`,
  );
});

test("a still-pending sell leg reserves its base: residual spendable shrinks", () => {
  // Block 2 credits 0.5 WETH on top of an unchanged USDC balance. Without the
  // reservation the next sell leg would sweep ~0.5 WETH of residual on top of
  // the new buy's fill share; with it, only ~0.5 - baseOut(d0) is spendable.
  const [d0, d1] = probe([
    { blockNumber: 1 },
    { blockNumber: 2, wethWei: "500000000000000000" },
  ]);
  assert.ok(isBundle(d0) && isBundle(d1));
  const s1 = sellAmt(d1);
  // Unreserved the sell would claim ~93% of the new buy PLUS the whole 0.5
  // WETH residual (>0.8 WETH). The reservation leaves only the uncommitted
  // slice — assert the sell stays well under that.
  assert.ok(
    s1 < 700_000_000_000_000_000n,
    `sell leg ${s1} should exclude the reserved base spend`,
  );
});

test("BAND_PENDING_BLOCKS=1 expires the reservation next block", () => {
  const [d0, d1] = probe(blocks(2), { BAND_PENDING_BLOCKS: "1" });
  assert.ok(isBundle(d0) && isBundle(d1));
  assert.equal(buyAmt(d1), buyAmt(d0));
});

test("BAND_SETTLE_BLOCKS holds the reservation past PENDING_BLOCKS", () => {
  // Late-landing sends: with the default probe the reservation would die
  // after 3 blocks; a longer settle horizon keeps the outflow reserved so a
  // slow mempool send can't be double-spent. Identical balances the whole
  // time -> nothing settles early; block 6 still sizes below the unreserved
  // buy, and once the horizon elapses the spend frees again.
  const out = probe(blocks(10), {
    BAND_PENDING_BLOCKS: "3",
    BAND_SETTLE_BLOCKS: "7",
  });
  assert.ok(isBundle(out[0]));
  for (const d of out.slice(1, 6)) {
    assert.ok(
      isBundle(d) && buyAmt(d) < buyAmt(out[0]),
      `reservation should persist inside the settle horizon: ${JSON.stringify(
        out,
      )}`,
    );
  }
  // The block-1 reservation expires at block 8 (1 + 7): releasing the
  // largest committed outflow makes the next buy bigger again even though
  // the intermediate sends still reserve their own spends.
  assert.ok(
    buyAmt(out[7]) > buyAmt(out[6]),
    `expired settle should free the first send's reservation: ${JSON.stringify(
      out,
    )}`,
  );
});

test("an expired send reports its emit estimate in miss telemetry", () => {
  // Unmoving balances make every send a miss at its settle horizon — each
  // judgment pushes an `x<pair>+<age>b<estBps>u<estUsd>` sample that rides the
  // next noop's reason like a landing sample (bundles carry no reason, so the
  // sample flushes once every pair mutes into a noop).
  const out = probe(blocks(70));
  // Require positive estimates: `b0u0` would also match when the emit never
  // stored estBps/estUsd, which is what this test is checking for.
  const miss = out
    .slice(1)
    .find(
      (d) =>
        d.type === "noop" &&
        /\bland=[^"]*x[^,]+\+\d+b[1-9]\d*u[1-9]\d*/.test(d.reason ?? ""),
    );
  assert.ok(
    miss,
    `miss telemetry must report the emit estimate: ${JSON.stringify(out)}`,
  );
});

test("a miss on the spend token is judged even when another balance moves", () => {
  // The shared EOA's other processes move balances all the time — a buy whose
  // USDC never leaves the wallet is a miss no matter what WETH does. Only
  // movement on the spend's own token is ambiguous landing evidence.
  const steps = blocks(8).map((s, i) => ({
    ...s,
    wethWei: String(100_000_000_000_000_000n + BigInt(i) * 10_000_000_000_000_000n),
  }));
  const out = probe(steps, { BAND_FAIL_TRIP: "2" });
  assert.ok(isBundle(out[0]));
  // Sends at blocks 1..n each expire 3 later with USDC unmoved -> misses
  // accumulate and the pair demotes (or mutes outright) by the end.
  const demoted = out.slice(3).find(
    (d) =>
      muted(d) ||
      (isBundle(d) &&
        (d.actions?.[0]?.type !== "swap" ||
          d.actions?.[1]?.type !== "balancerSwap")),
  );
  assert.ok(demoted, `spend-side misses must accumulate: ${JSON.stringify(out)}`);
});

test("misses are judged at BAND_SETTLE_BLOCKS, not PENDING_BLOCKS", () => {
  // Identical balances the whole time: every send is a miss, but the verdict
  // must wait for the settle horizon — a mempool-late send is still in-flight
  // at PENDING_BLOCKS. With SETTLE=8 the block-1 send is judged at block 9,
  // so nothing demotes before that even under FAIL_TRIP=1.
  const out = probe(blocks(12), {
    BAND_PENDING_BLOCKS: "3",
    BAND_SETTLE_BLOCKS: "8",
    BAND_FAIL_TRIP: "1",
  });
  assert.ok(isBundle(out[0]) && out[0].actions?.[1]?.type === "balancerSwap");
  const early = out.slice(3, 8).find(
    (d) =>
      muted(d) ||
      (isBundle(d) &&
        (d.actions?.[0]?.type !== "swap" ||
          d.actions?.[1]?.type !== "balancerSwap")),
  );
  assert.ok(
    !early,
    `no miss may be judged before the settle horizon: ${JSON.stringify(out)}`,
  );
  const demoted = out.slice(8).find(
    (d) =>
      muted(d) ||
      (isBundle(d) &&
        (d.actions?.[0]?.type !== "swap" ||
          d.actions?.[1]?.type !== "balancerSwap")),
  );
  assert.ok(demoted, `miss at the settle horizon: ${JSON.stringify(out)}`);
});

test("BAND_SETTLE_BLOCKS=1 judges a miss the next block", () => {
  // The settle horizon is honored independently of the reservation window:
  // a 1-block settle judges the block-1 send's miss at block 2 even though
  // PENDING_BLOCKS=3 still has the outflow reserved.
  const out = probe(blocks(6), {
    BAND_PENDING_BLOCKS: "3",
    BAND_SETTLE_BLOCKS: "1",
    BAND_FAIL_TRIP: "1",
  });
  const demoted = out.slice(1, 4).find(
    (d) =>
      muted(d) ||
      (isBundle(d) &&
        (d.actions?.[0]?.type !== "swap" ||
          d.actions?.[1]?.type !== "balancerSwap")),
  );
  assert.ok(
    demoted,
    `a 1-block settle must judge promptly: ${JSON.stringify(out)}`,
  );
});

test("a landed buy with an unlanded sell leg is judged a base-side miss", () => {
  // Block 2's USDC drop proves the buy leg landed (spend side consumed), but
  // the base balance never moves — the sell leg's base spend never left the
  // wallet. The cleared USDC side does not mask the base side: at the settle
  // horizon the send is a miss and the pair demotes.
  const steps = [
    { blockNumber: 1 },
    { blockNumber: 2, usdcUnits: "3900000000" },
    ...blocks(8, {}).map((s) => ({ ...s, blockNumber: s.blockNumber + 2 })),
  ];
  const out = probe(steps, {
    BAND_PENDING_BLOCKS: "3",
    BAND_SETTLE_BLOCKS: "4",
    BAND_FAIL_TRIP: "1",
  });
  const demoted = out.slice(4).find(
    (d) =>
      muted(d) ||
      (isBundle(d) &&
        (d.actions?.[0]?.type !== "swap" ||
          d.actions?.[1]?.type !== "balancerSwap")),
  );
  assert.ok(
    demoted,
    `unlanded sell leg must count as a miss: ${JSON.stringify(out)}`,
  );
});

test("an earlier landed send does not pre-judge a later unlanded one", () => {
  // Send at block 1 lands (both balances move in its window); sends from
  // block 2 on emit into balances frozen at the post-landing level. The
  // landed send is never a miss — its window saw movement — but the later
  // sends still miss at their own settle horizons: landing evidence is
  // latched per entry against its own emit-time baseline, so send 1's
  // observed movement cannot rescue send 2's frozen spend.
  const frozen = { usdcUnits: "3900000000", wethWei: "0" };
  const steps = [
    { blockNumber: 1 },
    { blockNumber: 2, usdcUnits: "3900000000", wethWei: "300000000000000000" },
    { blockNumber: 3, ...frozen },
    { blockNumber: 4, ...frozen },
    { blockNumber: 5, ...frozen },
    { blockNumber: 6, ...frozen },
    { blockNumber: 7, ...frozen },
    { blockNumber: 8, ...frozen },
    { blockNumber: 9, ...frozen },
    { blockNumber: 10, ...frozen },
    { blockNumber: 11, ...frozen },
  ];
  const out = probe(steps, {
    BAND_PENDING_BLOCKS: "3",
    BAND_SETTLE_BLOCKS: "3",
    BAND_FAIL_TRIP: "1",
  });
  // No demotion before the block-2 send's settle expiry at block 5.
  const early = out.slice(1, 4).find(
    (d) =>
      muted(d) ||
      (isBundle(d) &&
        (d.actions?.[0]?.type !== "swap" ||
          d.actions?.[1]?.type !== "balancerSwap")),
  );
  assert.ok(
    !early,
    `the landed send must not be judged a miss: ${JSON.stringify(out)}`,
  );
  const demoted = out.slice(4).find(
    (d) =>
      muted(d) ||
      (isBundle(d) &&
        (d.actions?.[0]?.type !== "swap" ||
          d.actions?.[1]?.type !== "balancerSwap")),
  );
  assert.ok(
    demoted,
    `later unlanded sends must still miss: ${JSON.stringify(out)}`,
  );
});

test("FAIL_TRIP missed landings mute the venue pair", () => {
  // Identical balances every block: each send expires with no balance
  // movement -> miss. Blocks 1-14 emit via the fattest pair (uniswap buy ->
  // balancer sell) until its misses trip the mute; the strategy demotes to
  // the next-best pair rather than firing the same send into the same
  // revert. The floor-limited pair trades as a round-trip and racks up its
  // own misses, so the all-muted noop lands much later than it did when
  // the floor vetoed the pair outright (~block 52 with default knobs).
  const out = probe(blocks(70));
  assert.ok(isBundle(out[0]) && isBundle(out[1]) && isBundle(out[2]));
  assert.equal(out[0].actions?.[1]?.type, "balancerSwap");
  const demoted = out.slice(5).find(
    (d) =>
      isBundle(d) &&
      (d.actions?.[0]?.type !== "swap" ||
        d.actions?.[1]?.type !== "balancerSwap"),
  );
  assert.ok(
    demoted,
    `expected demotion to the unmuted pair: ${JSON.stringify(out)}`,
  );
  // Each surviving pair misses its own sends in turn; once the clean pairs
  // are muted the strategy stops emitting them entirely. Whether the noop
  // reports the mute or the unbuildable floor round-trip depends on which
  // muted pair the scan saw last — either is the stopped-emitting signal.
  const stopped = (d: DecideOut) => muted(d) || floorSkip(d);
  assert.ok(
    out.some(stopped),
    `all clean pairs muted -> noop: ${JSON.stringify(out.slice(-12))}`,
  );
});

test("BAND_FAIL_TRIP=1 demotes after a single missed landing", () => {
  const out = probe(blocks(8), { BAND_FAIL_TRIP: "1" });
  assert.equal(out[0].actions?.[1]?.type, "balancerSwap");
  // block1 emits; expiry at block4 (3-block window) -> one miss -> muted
  // from the moment the miss is judged (block 4 or 5).
  const later = out.slice(3).find(
    (d) =>
      muted(d) ||
      (isBundle(d) &&
        (d.actions?.[0]?.type !== "swap" ||
          d.actions?.[1]?.type !== "balancerSwap")),
  );
  assert.ok(later, JSON.stringify(out));
});

test("balance movement judges the send landed and never mutes", () => {
  // USDC keeps dropping (the buys are landing) and replenishes at block 10:
  // every expired reservation is judged landed, so no mute ever trips.
  // wethWei wiggles too — a landed round trip credits the bought base, so a
  // realistic wallet's base balance is never perfectly flat; a spend side
  // whose own token moved is ambiguous and can never be judged a miss.
  const steps = [
    { blockNumber: 1, usdcUnits: "5000000000", wethWei: "100000000000000000" },
    { blockNumber: 2, usdcUnits: "3900000000", wethWei: "150000000000000000" },
    { blockNumber: 3, usdcUnits: "2900000000", wethWei: "120000000000000000" },
    { blockNumber: 4, usdcUnits: "1900000000", wethWei: "140000000000000000" },
    { blockNumber: 5, usdcUnits: "1200000000", wethWei: "110000000000000000" },
    { blockNumber: 6, usdcUnits: "800000000", wethWei: "160000000000000000" },
    { blockNumber: 7, usdcUnits: "400000000", wethWei: "130000000000000000" },
    { blockNumber: 8, usdcUnits: "400000000", wethWei: "130000000000000000" },
    { blockNumber: 9, usdcUnits: "400000000", wethWei: "130000000000000000" },
    { blockNumber: 10, usdcUnits: "5000000000", wethWei: "100000000000000000" },
    { blockNumber: 11, usdcUnits: "3900000000", wethWei: "150000000000000000" },
    { blockNumber: 12, usdcUnits: "2900000000", wethWei: "120000000000000000" },
    { blockNumber: 13, usdcUnits: "2900000000", wethWei: "120000000000000000" },
    { blockNumber: 14, usdcUnits: "2900000000", wethWei: "120000000000000000" },
  ];
  const out = probe(steps);
  assert.ok(
    !out.some(muted),
    `landed sends must never mute: ${JSON.stringify(out)}`,
  );
  // And with USDC back, the pair still trades.
  assert.ok(
    out.slice(9).some(isBundle),
    "trading should resume after replenishment",
  );
});

test("SELL_FILL_BPS default 9300 sweeps ~93% of the estimated new-buy fill", () => {
  const [def] = probe(blocks(1));
  const [fat] = probe(blocks(1), { BAND_SELL_FILL_BPS: "9800" });
  assert.ok(isBundle(def) && isBundle(fat));
  const s93 = sellAmt(def);
  const s98 = sellAmt(fat);
  // Both sell the same estimate base; the 93% knob leaves ~5 points unsold.
  assert.ok(s93 < s98, `${s93} !< ${s98}`);
  const ratio = Number(s93) / Number(s98);
  assert.ok(ratio > 0.93 && ratio < 0.97, `ratio ${ratio} ~= 0.93/0.98`);
});

test("a landed buy releases its USDC reservation early (no double-count)", () => {
  // Block 2's obs already reflects the spend (USDC dropped ~1.1k, base
  // arrived): keeping the reservation would subtract it a second time from
  // the reduced balance — the next buy must size from the NEW balance.
  const [d0, d1] = probe([
    { blockNumber: 1 },
    {
      blockNumber: 2,
      usdcUnits: "3900000000",
      wethWei: "300000000000000000",
    },
  ]);
  assert.ok(isBundle(d0) && isBundle(d1));
  // availUsdc = 3900 (not 3900 - ~1015 pending): 25% share = 975e6, below
  // the probe-size cap and BAND_MAX_USDC.
  assert.equal(buyAmt(d1), 975_000_000n);
});

test("a landed round trip's residue is never judged a miss", () => {
  // A landed round trip nets ~+profit USDC and ~+keep base, so post-landing
  // balances step a little each block (+5 USDC, +0.05 WETH). Each pending's
  // judgment then sees movement -> moved -> never a miss -> never a mute.
  const steps = Array.from({ length: 14 }, (_, i) => ({
    blockNumber: i + 1,
    usdcUnits: String(5_000_000_000n + 5_000_000n * BigInt(i)),
    wethWei: String(50_000_000_000_000_000n * BigInt(i)),
  }));
  const out = probe(steps);
  assert.ok(
    !out.some(muted),
    `landed round trips must never mute: ${JSON.stringify(out)}`,
  );
});

test("movement mid-window counts even if balances restore by expiry", () => {
  // Block 2's obs reflects the landing; blocks 3+ coincidentally return to
  // the exact emit-time figures (replenished / re-consumed residue). The
  // landing evidence captured inside the window must survive the restore —
  // only sends emitted AFTER the restore (which genuinely produce nothing)
  // may accumulate misses.
  const restored = { usdcUnits: "5000000000", wethWei: "0" };
  const out = probe([
    { blockNumber: 1 },
    { blockNumber: 2, usdcUnits: "3900000000", wethWei: "300000000000000000" },
    { blockNumber: 3, ...restored },
    { blockNumber: 4, ...restored },
    { blockNumber: 5, ...restored },
    { blockNumber: 6, ...restored },
    { blockNumber: 7, ...restored },
    { blockNumber: 8, ...restored },
    { blockNumber: 9, ...restored },
    { blockNumber: 10, ...restored },
  ]);
  // The restored send is not a miss: no mute before the post-restore sends
  // start failing and tripping the streak.
  assert.ok(
    !out.slice(0, 6).some(muted),
    `landing evidence lost to restored balances: ${JSON.stringify(out)}`,
  );
  // Misses still accumulate for sends emitted into the frozen balances:
  // the top pair (uniswap->balancer) mutes at ~block 8 and the strategy
  // demotes to curve->balancer (uniswap->curve's 2965 sell is fair-floor
  // blocked) — visible as the buy leg's type switching to curveSwap.
  const late = out.slice(7).filter(isBundle);
  assert.ok(
    late.length > 0 &&
      late.every(
        (d) =>
          (d.actions as { type: string }[])[0].type === "curveSwap" &&
          (d.actions as { type: string }[])[1].type === "balancerSwap",
      ),
    `frozen obs should still mute the top pair: ${JSON.stringify(out)}`,
  );
});

test("stop-exit reservation suppresses a duplicate stop while pending", () => {
  // Fair stays 3000 for two blocks (peak forms, no band: the sell floor keeps
  // the 2900 sell quote floor-blocked), then crashes to 2900 -> sleeve stop
  // fires once. The next block's identical obs finds the residual reserved
  // by the pending exit, so no duplicate sell is emitted.
  const steps = [
    { blockNumber: 1, sellPx: 2900, buyPx: 2890, wethWei: "0" },
    {
      blockNumber: 2,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "100000000000000000",
    },
    {
      blockNumber: 3,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "100000000000000000",
      fair: 2900,
    },
    {
      blockNumber: 4,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "100000000000000000",
      fair: 2900,
    },
  ];
  const out = probe(steps, { BAND_SELL_MIN_FAIR_BPS: "0" });
  assert.equal(out[2].type, "bundle", JSON.stringify(out[2]));
  assert.match(out[2].reason ?? "", /sleeve stop/);
  // Block 4's identical obs: the pending exit still reserves the residual,
  // so the stop cannot re-fire a duplicate sell of the same inventory.
  assert.doesNotMatch(out[3].reason ?? "", /sleeve stop/);
});

test("stop exit tranches the unwind at BAND_STOP_MAX_SELL_USD", () => {
  // 10 WETH at fair ~2900 is a ~$29k bag; with a $10k tranche cap the first
  // stop emit must sell ~3.45 WETH, not the whole residual (the 2026-10-30
  // 77.5 WETH single-fill bleed this guards against).
  const steps = [
    { blockNumber: 1, sellPx: 2900, buyPx: 2890, wethWei: "0" },
    {
      blockNumber: 2,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "10000000000000000000",
    },
    {
      blockNumber: 3,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "10000000000000000000",
      fair: 2900,
    },
  ];
  const out = probe(steps, {
    BAND_SELL_MIN_FAIR_BPS: "0",
    BAND_STOP_MAX_SELL_USD: "10000",
  });
  assert.equal(out[2].type, "bundle", JSON.stringify(out[2]));
  const amt = BigInt(out[2].actions?.[0]?.amountIn ?? "0");
  const capWeth = (10_000n * 10n ** 18n) / 2900n;
  assert.ok(
    amt <= capWeth && amt > capWeth / 2n,
    `tranche ${amt} should be ~${capWeth} (capped), not the full 10 WETH`,
  );
});

test("BAND_STOP_MAX_SELL_USD=0 keeps the whole-residual stop", () => {
  const steps = [
    { blockNumber: 1, sellPx: 2900, buyPx: 2890, wethWei: "0" },
    {
      blockNumber: 2,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "10000000000000000000",
    },
    {
      blockNumber: 3,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "10000000000000000000",
      fair: 2900,
    },
  ];
  const out = probe(steps, {
    BAND_SELL_MIN_FAIR_BPS: "0",
    BAND_STOP_MAX_SELL_USD: "0",
  });
  assert.equal(out[2].type, "bundle", JSON.stringify(out[2]));
  // Cap disabled: the emit is the whole 10 WETH residual (under the old
  // intEnv the 0 fell back to the $20k default and emitted only ~6.9).
  assert.equal(
    out[2].actions?.[0]?.amountIn,
    "10000000000000000000",
    JSON.stringify(out[2]),
  );
});

test("stop tranches keep firing while the bag remains (retry cadence)", () => {
  // First tranche lands (balance drops 10 -> ~6.55 WETH); with
  // STOP_RETRY_BLOCKS=2 the next tranche must emit on block 5 even though
  // tranche 1's pending reservation still reserves ~3.45 WETH of the rest.
  const steps = [
    { blockNumber: 1, sellPx: 2900, buyPx: 2890, wethWei: "0" },
    {
      blockNumber: 2,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "10000000000000000000",
    },
    {
      blockNumber: 3,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "10000000000000000000",
      fair: 2900,
    },
    {
      blockNumber: 4,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "6551724137931034483",
      fair: 2900,
    },
    {
      blockNumber: 5,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "6551724137931034483",
      fair: 2900,
    },
  ];
  const out = probe(steps, {
    BAND_SELL_MIN_FAIR_BPS: "0",
    BAND_STOP_MAX_SELL_USD: "10000",
    BAND_STOP_RETRY_BLOCKS: "2",
  });
  const stops = out.filter(
    (d) => isBundle(d) && /sleeve stop/.test(d.reason ?? ""),
  );
  assert.equal(stops.length, 2, JSON.stringify(out));
  assert.ok(
    BigInt(stops[1].actions?.[0]?.amountIn ?? "0") > 0n,
    "second tranche must sell a positive amount",
  );
});

test("dust residual under BAND_STOP_MIN_USD never fires a stop", () => {
  // ~0.02 WETH spendable ≈ $58 < the $100 minimum — the ride-the-crash
  // branch, not an exit send.
  const steps = [
    { blockNumber: 1, sellPx: 2900, buyPx: 2890, wethWei: "0" },
    {
      blockNumber: 2,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "30000000000000000",
    },
    {
      blockNumber: 3,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "30000000000000000",
      fair: 2900,
    },
  ];
  const out = probe(steps, { BAND_SELL_MIN_FAIR_BPS: "0" });
  assert.ok(
    !out.some((d) => isBundle(d) && /sleeve stop/.test(d.reason ?? "")),
    `dust fired a stop: ${JSON.stringify(out)}`,
  );
});

test("STOP_RETRY_BLOCKS suppresses the next tranche until the wait elapses", () => {
  // Default retry=5 from the block-3 emit -> blocks 4-7 must not refire
  // even with the bag still held; a second tranche only becomes legal at
  // block 8.
  const crash = {
    sellPx: 2900,
    buyPx: 2890,
    wethWei: "6551724137931034483",
    fair: 2900,
  };
  const steps = [
    { blockNumber: 1, sellPx: 2900, buyPx: 2890, wethWei: "0" },
    {
      blockNumber: 2,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "10000000000000000000",
    },
    {
      blockNumber: 3,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "10000000000000000000",
      fair: 2900,
    },
    { blockNumber: 4, ...crash },
    { blockNumber: 5, ...crash },
    { blockNumber: 6, ...crash },
    { blockNumber: 7, ...crash },
    { blockNumber: 8, ...crash },
  ];
  const out = probe(steps, {
    BAND_SELL_MIN_FAIR_BPS: "0",
    BAND_STOP_MAX_SELL_USD: "10000",
  });
  const stops = out.filter(
    (d) => isBundle(d) && /sleeve stop/.test(d.reason ?? ""),
  );
  assert.ok(
    stops.length >= 2,
    `expected the refire by block 8: ${JSON.stringify(out)}`,
  );
  assert.ok(
    out
      .slice(3, 7)
      .every((d) => !/sleeve stop/.test(d.reason ?? "")),
    `early refire before the retry wait: ${JSON.stringify(out)}`,
  );
});

test("the tranche cap tracks px: cheaper base sells more units", () => {
  // $10k cap at fair 2900 -> ~3.45 WETH; at fair 2000 -> ~5 WETH. The cap is
  // USD-denominated so the base amount must move with the price.
  const mk = (fair: number) => [
    { blockNumber: 1, sellPx: 2900, buyPx: 2890, wethWei: "0" },
    {
      blockNumber: 2,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "10000000000000000000",
    },
    {
      blockNumber: 3,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "10000000000000000000",
      fair,
    },
  ];
  const env = {
    BAND_SELL_MIN_FAIR_BPS: "0",
    BAND_STOP_MAX_SELL_USD: "10000",
  };
  const high = probe(mk(2900), env)[2];
  const low = probe(mk(2000), env)[2];
  const aHigh = BigInt(high.actions?.[0]?.amountIn ?? "0");
  const aLow = BigInt(low.actions?.[0]?.amountIn ?? "0");
  assert.ok(
    aLow > aHigh,
    `cap at fair 2000 (${aLow}) should exceed cap at 2900 (${aHigh})`,
  );
});

test("a bounce out of stopped mode parks the rest of the bag", () => {
  // Tranche fires at block 3, then fair rebounds to ~2975 (+2.5% off the
  // 2900 trough) -> stopped mode exits; the unsold remainder rides as
  // sleeve again and no further tranche fires unless it crashes again.
  const steps = [
    { blockNumber: 1, sellPx: 2900, buyPx: 2890, wethWei: "0" },
    {
      blockNumber: 2,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "10000000000000000000",
    },
    {
      blockNumber: 3,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "10000000000000000000",
      fair: 2900,
    },
    {
      blockNumber: 4,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "6551724137931034483",
      fair: 2980,
    },
    {
      blockNumber: 5,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "6551724137931034483",
      fair: 2980,
    },
    {
      blockNumber: 6,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "6551724137931034483",
      fair: 2980,
    },
  ];
  const out = probe(steps, {
    BAND_SELL_MIN_FAIR_BPS: "0",
    BAND_STOP_MAX_SELL_USD: "10000",
  });
  const stops = out.filter(
    (d) => isBundle(d) && /sleeve stop/.test(d.reason ?? ""),
  );
  assert.equal(
    stops.length,
    1,
    `bounce should park the remaining bag: ${JSON.stringify(out)}`,
  );
});

test("cap larger than the bag sells the whole residual", () => {
  // $10M cap at fair 2900 -> capBase ~3448 WETH >> the 6.9 WETH residual:
  // the emit must be the residual itself, not inflated to the cap.
  const steps = [
    { blockNumber: 1, sellPx: 2900, buyPx: 2890, wethWei: "0" },
    {
      blockNumber: 2,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "10000000000000000000",
    },
    {
      blockNumber: 3,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "10000000000000000000",
      fair: 2900,
    },
  ];
  const out = probe(steps, {
    BAND_SELL_MIN_FAIR_BPS: "0",
    BAND_STOP_MAX_SELL_USD: "10000000",
  });
  const amt = BigInt(out[2].actions?.[0]?.amountIn ?? "0");
  assert.equal(
    amt,
    10_000_000_000_000_000_000n,
    `cap above the bag must emit the full residual, got ${amt}`,
  );
});

test("invalid BAND_STOP_MAX_SELL_USD values keep the default tranche", () => {
  // Blank or negative env must NOT disable the cap (a 10 WETH bag at the
  // $20k default emits ~6.9 WETH, not the whole residual).
  const steps = [
    { blockNumber: 1, sellPx: 2900, buyPx: 2890, wethWei: "0" },
    {
      blockNumber: 2,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "10000000000000000000",
    },
    {
      blockNumber: 3,
      sellPx: 2900,
      buyPx: 2890,
      wethWei: "10000000000000000000",
      fair: 2900,
    },
  ];
  const defaultCap = (20_000n * 10n ** 18n) / 2900n;
  for (const bad of ["", "-1", "abc"]) {
    const out = probe(steps, {
      BAND_SELL_MIN_FAIR_BPS: "0",
      BAND_STOP_MAX_SELL_USD: bad,
    });
    const amt = BigInt(out[2].actions?.[0]?.amountIn ?? "0");
    assert.equal(
      amt,
      defaultCap,
      `BAND_STOP_MAX_SELL_USD=${JSON.stringify(bad)} should use the $20k default`,
    );
  }
});

test("a muted pair returns after FAIL_MUTE_BLOCKS elapse", () => {
  // Frozen obs: every send misses. With TRIP=1/MUTE=2/PENDING=1 the mute
  // cycle is: emit -> miss -> muted 2 blocks -> demote -> free again. The
  // top pair must come back instead of staying muted forever. With a third
  // candidate trading as a floor-limited round-trip, a fully-muted noop is
  // no longer guaranteed to coincide — the observable contract is the
  // demotion->return rotation itself.
  const out = probe(blocks(40), {
    BAND_PENDING_BLOCKS: "1",
    BAND_FAIL_TRIP: "1",
    BAND_FAIL_MUTE_BLOCKS: "2",
  });
  const pairOf = (d: DecideOut) =>
    ((d.actions ?? []) as { type: string }[])
      .map((a) => a.type)
      .join(">");
  const seq = out.filter(isBundle).map(pairOf);
  const top = seq[0];
  const firstDemotion = seq.findIndex((p) => p !== top);
  assert.ok(
    firstDemotion > 0,
    `top pair never demoted by its mute: ${JSON.stringify(seq)}`,
  );
  assert.ok(
    seq.slice(firstDemotion + 1).some((p) => p === top),
    `top pair never returned after its mute expired: ${JSON.stringify(seq)}`,
  );
});

test("PENDING_BLOCKS=2: reservation survives N-1, releases at N", () => {
  const [d0, d1, d2] = probe(blocks(3), { BAND_PENDING_BLOCKS: "2" });
  assert.ok(isBundle(d0) && isBundle(d1) && isBundle(d2));
  // Block 2 is inside the window -> reserved -> smaller buy.
  assert.ok(buyAmt(d1) < buyAmt(d0));
  // Block 3 expires the first reservation but the second still counts:
  // sizing recovers part-way, not all the way.
  assert.ok(
    buyAmt(d2) > buyAmt(d1) && buyAmt(d2) < buyAmt(d0),
    `partial release ${buyAmt(d0)} > ${buyAmt(d2)} > ${buyAmt(d1)}`,
  );
});

test("reservations accumulate: two pending sends size the third buy", () => {
  const [d0, d1, d2] = probe(blocks(3));
  assert.ok(isBundle(d0) && isBundle(d1) && isBundle(d2));
  // availUsdc = 5000e6 - usdcOut(d0) - usdcOut(d1); 25% share wins over the
  // ~1018e6 probe cap, so the third buy equals the exact floor of the
  // reservation-subtracted balance share.
  const expected =
    ((5_000_000_000n - buyAmt(d0) - buyAmt(d1)) * 2500n) / 10_000n;
  assert.equal(buyAmt(d2), expected);
});

test("stop-key misses never mute venue pairs", () => {
  // A sleeve stop emits on "WETH:stop". Its frozen-obs miss must not bleed
  // into the "base:buy->sell" streak space: the next band decision is a
  // normal bundle, not a muted noop.
  const steps = [
    { blockNumber: 1 },
    { blockNumber: 2 },
    {
      blockNumber: 3,
      fair: 2900,
      wethWei: "1000000000000000000",
    },
    { blockNumber: 4, fair: 2900, wethWei: "1000000000000000000" },
    { blockNumber: 5, fair: 2900, wethWei: "1000000000000000000" },
  ];
  const out = probe(steps, { BAND_SELL_MIN_FAIR_BPS: "0" });
  assert.match(out[2].reason ?? out[2].type ?? "", /sleeve stop|bundle/);
  assert.ok(
    isBundle(out[3]),
    `band must keep trading after a stop send: ${JSON.stringify(out)}`,
  );
});

test("a confirmed landing mid-streak resets the miss streak", () => {
  // Frozen obs until block 5: misses at expiry stack to 2. Block 6 drops
  // USDC — the send emitted at block 3 sees its spend reflected (>= half),
  // a CONFIRMED settle that resets the streak. Only the fresh-baseline
  // sends from block 6 onward can miss, so pair 1 survives to block 11
  // and the demotion happens there, not at block 6.
  const out = probe(
    [
      { blockNumber: 1 },
      { blockNumber: 2 },
      { blockNumber: 3 },
      { blockNumber: 4 },
      { blockNumber: 5 },
      { blockNumber: 6, usdcUnits: "3900000000" },
      { blockNumber: 7, usdcUnits: "3900000000" },
      { blockNumber: 8, usdcUnits: "3900000000" },
      { blockNumber: 9, usdcUnits: "3900000000" },
      { blockNumber: 10, usdcUnits: "3900000000" },
      { blockNumber: 11, usdcUnits: "3900000000" },
    ],
  );
  assert.ok(
    !out.slice(0, 10).some(muted),
    `streak should have been reset by the landing: ${JSON.stringify(out)}`,
  );
  // Block 11: three fresh misses trip the top pair and the decision demotes.
  const d11 = out[10];
  assert.ok(isBundle(d11), `expected demoted bundle: ${JSON.stringify(d11)}`);
  assert.equal((d11.actions as { type: string }[])[0].type, "curveSwap");
});

test("a duplicate observation is a noop and consumes nothing", () => {
  const out = probe([
    { blockNumber: 1 },
    { blockNumber: 1 },
    { blockNumber: 2 },
  ]);
  assert.ok(isBundle(out[0]));
  assert.equal(out[1].type, "noop");
  assert.match(out[1].reason ?? "", /same observation/);
  assert.ok(isBundle(out[2]));
});

test("BAND_FAIL_TRIP=2 needs two misses before muting", () => {
  // Frozen obs: pair-1 misses twice before muting, so the top pair keeps
  // emitting while the first miss is forgiven; the demotion (observable
  // as the emitted pair switching) is what surfaces the mute. With the
  // floor-limited pair trading as a round-trip a fully-muted noop is not
  // guaranteed to coincide — assert the rotation boundary instead.
  const out = probe(blocks(24), { BAND_FAIL_TRIP: "2" });
  const isTop = (d: DecideOut) =>
    isBundle(d) &&
    (d.actions as { type: string }[])[0].type === "swap" &&
    (d.actions as { type: string }[])[1].type === "balancerSwap";
  // With SETTLE=3 the first miss is judged at block 4 and the second at
  // block 5: the single miss must not demote, so blocks 1-4 stay on the
  // top pair; the mute then surfaces as the pair switch right after.
  assert.ok(
    out.slice(0, 4).every((d) => !isBundle(d) || isTop(d)),
    `demoted before the second miss landed: ${JSON.stringify(out)}`,
  );
  assert.ok(
    out.slice(4, 10).some((d) => isBundle(d) && !isTop(d)),
    `expected a demotion once the top pair trips: ${JSON.stringify(out)}`,
  );
});

const actionTypes = (d: DecideOut): string[] =>
  d.type === "bundle"
    ? ((d.actions ?? []) as { type: string }[]).map((a) => a.type)
    : [d.type];

test("yield: a landed SP provide settles its eUSD reservation (no ping-pong)", () => {
  // First step provides 45k eUSD above the 5k floor; step 2's wallet balance
  // reflects the landed deposit. If the yield:EUSD reservation cannot see
  // eUSD movement it keeps reserving 45k, reads a 40k deficit and emits a
  // full withdraw — the provide -> withdraw oscillation seen on backtest.
  const [d0, d1] = probe(
    [
      { eusdWei: "50000000000000000000000" },
      {
        eusdWei: "5000000000000000000000",
        spDepositWei: "45000000000000000000000",
      },
    ],
    { YIELD_SP: "1" },
  );
  assert.ok(
    actionTypes(d0).includes("liquityProvideToSP"),
    `first decision should provide eUSD to the SP: ${JSON.stringify(d0)}`,
  );
  assert.ok(
    !actionTypes(d1).some((t) => t.startsWith("liquity")),
    `no SP action once the provide landed: ${JSON.stringify(d1)}`,
  );
});

test("yield: an unlanded SP provide keeps reserving (no duplicate provide)", () => {
  // Same eUSD balance on step 2: the deposit is still in flight, so the
  // reservation must block a re-emit without tripping a deficit withdraw.
  const [d0, d1] = probe(
    [{ eusdWei: "50000000000000000000000" }, { eusdWei: "50000000000000000000000" }],
    { YIELD_SP: "1" },
  );
  assert.ok(actionTypes(d0).includes("liquityProvideToSP"));
  assert.ok(
    !actionTypes(d1).some((t) => t.startsWith("liquity")),
    `in-flight provide must not re-emit or withdraw: ${JSON.stringify(d1)}`,
  );
});

test("yield: an unlanded aaveSupply reserves past the taker settle window (no duplicate supply)", () => {
  // Devnet 2026-11-18: a low-fee aaveSupply sat in the mempool past the 15-
  // block taker horizon, expiry re-emitted the same ~$802 supply ~10x until
  // the wallet drained past the floor and the tail txs reverted. The yield
  // reservation must hold for YIELD_SETTLE_BLOCKS (default 180 ≫ probe's
  // BAND_SETTLE_BLOCKS=3), so 8 identical blocks emit exactly one supply.
  const out = probe(blocks(8, { usdcUnits: "20000000000" }), {
    YIELD_AAVE: "1",
  });
  const supplies = out.filter((d) => actionTypes(d).includes("aaveSupply"));
  assert.equal(
    supplies.length,
    1,
    `in-flight supply must not re-emit: ${JSON.stringify(out)}`,
  );
});

test("yield: YIELD_SETTLE_BLOCKS expiry re-emits a still-unlanded supply", () => {
  // Shrink the window to 2 blocks: the block-1 reservation dies at block 3
  // while the balance still reads unspent, so the supply fires again.
  const out = probe(blocks(6, { usdcUnits: "20000000000" }), {
    YIELD_AAVE: "1",
    YIELD_SETTLE_BLOCKS: "2",
  });
  const supplies = out.filter((d) => actionTypes(d).includes("aaveSupply"));
  assert.ok(
    supplies.length >= 2,
    `expired reservation should re-emit the supply: ${JSON.stringify(out)}`,
  );
});

test("yield: a landed supply settles early and frees the reservation", () => {
  // Block 2's wallet already shows the spend (20k -> 5k floor): the
  // reservation settles on the balance move, so nothing re-emits and no
  // deficit withdraw fires either.
  const [d0, d1] = probe(
    [
      { usdcUnits: "20000000000" },
      { blockNumber: 2, usdcUnits: "5000000000" },
    ],
    { YIELD_AAVE: "1" },
  );
  assert.ok(actionTypes(d0).includes("aaveSupply"));
  assert.ok(
    !actionTypes(d1).some((t) => t.startsWith("aave")),
    `landed supply must not re-emit or withdraw: ${JSON.stringify(d1)}`,
  );
});

test("yield: an unlanded aaveWithdraw dedups across the same long window", () => {
  // Wallet at 0 with $10k supplied -> a 5k deficit withdraw fires. While the
  // balance is unchanged the inbound credit keeps covering the deficit, so
  // no second withdraw goes out inside the yield window (the old
  // PENDING_BLOCKS=3 dedup would re-emit at block 4).
  const out = probe(
    blocks(8, {
      usdcUnits: "0",
      aaveSuppliedUsdc: "10000000000",
      aavePoolLiqUsdc: "10000000000",
    }),
    { YIELD_AAVE: "1" },
  );
  const withdraws = out.filter((d) => actionTypes(d).includes("aaveWithdraw"));
  assert.equal(
    withdraws.length,
    1,
    `in-flight withdraw must not re-emit: ${JSON.stringify(out)}`,
  );
});

const aaveLegs = (d: DecideOut): Leg[] => {
  const isAave = (a: { type?: string }) =>
    a.type === "aaveSupply" || a.type === "aaveWithdraw";
  if (isAave(d)) return [d as unknown as Leg];
  return ((d.actions ?? []) as Leg[]).filter(isAave);
};
const aaveAmt = (d: DecideOut, type: string): bigint | null => {
  const l = aaveLegs(d).find((a) => a.type === type);
  const raw = (l as unknown as { amount?: string })?.amount;
  return raw === undefined ? null : BigInt(raw);
};

test("yield: supply amount is exactly avail minus the floor", () => {
  // $20k wallet, $5k floor, and the taker's own same-tick buy reserving
  // its USDC: the supply must be avail minus keep with avail already net
  // of the in-flight bundle — supply = 20k - takerBuy - 5k.
  const [d0] = probe([{ usdcUnits: "20000000000" }], { YIELD_AAVE: "1" });
  const supply = aaveAmt(d0, "aaveSupply");
  assert.notEqual(supply, null, `expected a supply: ${JSON.stringify(d0)}`);
  assert.equal(
    supply,
    20_000_000_000n - buyAmt(d0) - 5_000_000_000n,
    `supply must size off post-taker avail: ${JSON.stringify(d0)}`,
  );
});

test("yield: a sub-$1 excess over the floor emits nothing", () => {
  // Dust above the floor is not worth a send: excess must clear
  // MIN_SUPPLY_USDC (1 USDC).
  const [d0] = probe([{ usdcUnits: "5000500000" }], { YIELD_AAVE: "1" });
  assert.ok(
    aaveLegs(d0).length === 0,
    `dust excess should not supply: ${JSON.stringify(d0)}`,
  );
});

test("yield: withdraw is capped by pool liquidity", () => {
  // $5k deficit, $2k pool liquidity -> withdraw exactly $2k.
  const [d0] = probe(
    [
      {
        usdcUnits: "0",
        aaveSuppliedUsdc: "10000000000",
        aavePoolLiqUsdc: "2000000000",
      },
    ],
    { YIELD_AAVE: "1" },
  );
  assert.equal(
    aaveAmt(d0, "aaveWithdraw"),
    2_000_000_000n,
    JSON.stringify(d0),
  );
});

test("yield: withdraw is capped by the supplied position", () => {
  // $5k deficit but only $1k supplied -> withdraw exactly $1k.
  const [d0] = probe(
    [
      {
        usdcUnits: "0",
        aaveSuppliedUsdc: "1000000000",
        aavePoolLiqUsdc: "90000000000",
      },
    ],
    { YIELD_AAVE: "1" },
  );
  assert.equal(
    aaveAmt(d0, "aaveWithdraw"),
    1_000_000_000n,
    JSON.stringify(d0),
  );
});

test("yield: idle WETH above its floor supplies too", () => {
  // 2 WETH idle; keep = 0.5 floor + 0.02 fuel-guard unwrap reserve ->
  // a 1.48 WETH supply.
  const [d0] = probe(
    [
      {
        usdcUnits: "0",
        wethWei: "2000000000000000000",
        sellPx: 3005,
        buyPx: 2995,
      },
    ],
    { YIELD_AAVE: "1" },
  );
  assert.equal(
    aaveAmt(d0, "aaveSupply"),
    1_480_000_000_000_000_000n,
    `expected 1.48 WETH supply: ${JSON.stringify(d0)}`,
  );
});

test("yield: WETH deficit below floor withdraws", () => {
  const [d0] = probe(
    [
      {
        usdcUnits: "5000000000",
        sellPx: 3005,
        buyPx: 2995,
        wethWei: "0",
        aaveSuppliedWeth: "1000000000000000000",
        aavePoolLiqWeth: "10000000000000000000",
      },
    ],
    { YIELD_AAVE: "1" },
  );
  assert.equal(
    aaveAmt(d0, "aaveWithdraw"),
    520_000_000_000_000_000n, // keep = 0.5e18 floor + 0.02e18 fuel reserve
    JSON.stringify(d0),
  );
});

test("yield: a stale aave section drops the lane but not SP", () => {
  // StaleMark = last-good read: don't trust balances that may be a block
  // old. The liquity side still provides normally.
  const [d0] = probe(
    [
      {
        usdcUnits: "20000000000",
        sellPx: 3005,
        buyPx: 2995,
        aaveStale: true,
        eusdWei: "50000000000000000000000",
      },
    ],
    { YIELD_AAVE: "1", YIELD_SP: "1" },
  );
  assert.ok(
    aaveLegs(d0).length === 0,
    `stale aave must not act: ${JSON.stringify(d0)}`,
  );
  assert.ok(
    actionTypes(d0).includes("liquityProvideToSP"),
    `healthy lane should still fire: ${JSON.stringify(d0)}`,
  );
});

test("yield: Recovery Mode skips SP but leaves aave alone", () => {
  const [d0] = probe(
    [
      {
        usdcUnits: "20000000000",
        sellPx: 3005,
        buyPx: 2995,
        eusdWei: "50000000000000000000000",
        recoveryMode: true,
      },
    ],
    { YIELD_AAVE: "1", YIELD_SP: "1" },
  );
  assert.ok(
    !actionTypes(d0).some((t) => t.startsWith("liquity")),
    `SP must skip during Recovery Mode: ${JSON.stringify(d0)}`,
  );
  assert.ok(
    aaveLegs(d0).length === 1,
    `aave supply should still fire: ${JSON.stringify(d0)}`,
  );
});

test("yield: an unlanded withdraw re-emits after the settle window", () => {
  const out = probe(
    blocks(6, {
      usdcUnits: "0",
      aaveSuppliedUsdc: "10000000000",
      aavePoolLiqUsdc: "10000000000",
    }),
    { YIELD_AAVE: "1", YIELD_SETTLE_BLOCKS: "2" },
  );
  const withdraws = out.filter((d) =>
    actionTypes(d).includes("aaveWithdraw"),
  );
  assert.ok(
    withdraws.length >= 2,
    `expired withdraw dedup should re-emit: ${JSON.stringify(out)}`,
  );
});

test("yield: YIELD_AAVE unset emits nothing even with a large excess", () => {
  // Opt-in posture: an unset flag must be byte-identical to disabled —
  // submissions without the env never touch Aave.
  const [d0] = probe([{ usdcUnits: "90000000000" }]);
  assert.ok(
    aaveLegs(d0).length === 0,
    `yield layer must stay off without the flag: ${JSON.stringify(d0)}`,
  );
});

test("yield: USDC and WETH excess supply in the same decision", () => {
  const [d0] = probe(
    [
      {
        usdcUnits: "20000000000",
        wethWei: "2000000000000000000",
        sellPx: 3005,
        buyPx: 2995,
      },
    ],
    { YIELD_AAVE: "1" },
  );
  assert.equal(aaveLegs(d0).length, 2, JSON.stringify(d0));
  // USDC leg sizes off post-taker avail (same accounting as the
  // exact-amount test); the WETH leg sits beside it.
  assert.equal(
    aaveAmt(d0, "aaveSupply"),
    20_000_000_000n - buyAmt(d0) - 5_000_000_000n,
    JSON.stringify(d0),
  );
});

// ---------------------------------------------------------------------------
// floorSell emit-path edge cases (PR #194 review coverage)
// ---------------------------------------------------------------------------

test("a skipped floor round-trip leaves no reservation (never mutes)", () => {
  // The atomic-unavailable floor pick emits nothing — its pushed pending
  // entry is popped before the noop returns, so the pair can never accrue
  // misses and mute. After the two clean pairs mute, EVERY later decision
  // must be the floor-skip noop; a single "muted" noop would prove the
  // popped reservation was still judged.
  const out = probe(blocks(40), { BAND_FAIL_TRIP: "1" });
  const firstSkip = out.findIndex(floorSkip);
  assert.ok(
    firstSkip > 0,
    `floor-skip never fired — the fallback never became the pick: ${JSON.stringify(out)}`,
  );
  assert.ok(
    out.slice(firstSkip).every(floorSkip),
    `a non-floor noop after the skips began means the pair muted: ${JSON.stringify(out.slice(firstSkip))}`,
  );
  assert.ok(
    !out.slice(firstSkip).some(muted),
    `floor pair must never mute — its sends were never reserved: ${JSON.stringify(out)}`,
  );
});

test("atomic env: the floor fallback trades after clean pairs mute", () => {
  // Under ATOMIC_BAND the under-fair candidate emits real rawTx sends —
  // demotion to the floor pair keeps the lane trading, and the atomic
  // reservation (baseOut=0, moved-any judgment) misses and mutes on the
  // same cadence as ordinary sends.
  const out = probe(blocks(40), { BAND_FAIL_TRIP: "1", ...ATOMIC });
  assert.equal(out[0].type, "rawTx", JSON.stringify(out[0]));
  // No floor-skip noop may appear: the executor IS configured.
  assert.ok(
    !out.some(floorSkip),
    `atomic lane configured -> no skipped round-trips: ${JSON.stringify(out)}`,
  );
  // Every pair (including the floor pair) emits, misses, and mutes in
  // turn — the run ends with the all-muted noop, not a silent floor pick.
  assert.ok(
    out.some(muted),
    `atomic sends must still miss and mute: ${JSON.stringify(out.slice(-10))}`,
  );
});

test("a floor-sell pending does not suppress the sleeve stop", () => {
  // Regression for the baseOut reservation bug: the floor round-trip's
  // pending entry reserves only its USDC spend (baseOut=0 — the EOA never
  // sends base). If it reserved the sell leg's base, a residual arriving
  // next block would look committed and the fair-crash sleeve stop would
  // skip or under-sell the real bag.
  const steps = [
    // block 1: balancer sell 2995 < floor(3000*1.01=3030) -> floorPick -> rawTx
    { blockNumber: 1, buyPx: 2890, sellPx: 2995, wethWei: "0" },
    { blockNumber: 2, buyPx: 2890, sellPx: 2995, wethWei: "100000000000000000" },
    // fair crashes to 2900 -> floor drops to 2929; the residual must unwind.
    {
      blockNumber: 3,
      buyPx: 2890,
      sellPx: 2995,
      wethWei: "100000000000000000",
      fair: 2900,
    },
  ];
  const out = probe(steps, {
    BAND_SELL_MIN_FAIR_BPS: "100",
    ...ATOMIC,
  });
  assert.equal(out[0].type, "rawTx", `floor round-trip expected: ${JSON.stringify(out[0])}`);
  assert.match(
    out[2].reason ?? "",
    /sleeve stop/,
    `floor pending suppressed the stop: ${JSON.stringify(out)}`,
  );
});

test("a missing obs.history degrades to a normal-regime sample, never an error noop", () => {
  // Regression: obs.history is absent from hand-built observations (this
  // probe among them). volClass() used to read history.length unguarded, so
  // every SAMPLE_EVERY-th round threw a TypeError that the decide catch
  // turned into an `error:` noop — silently discarding one whole decision
  // every 15 blocks on any harness that drops the field. 40 blocks crosses
  // two sampling strides: none may carry an error reason.
  const out = probe(blocks(40));
  const errors = out.filter((d) => (d.reason ?? "").startsWith("error:"));
  assert.deepEqual(errors, [], `decide threw: ${JSON.stringify(errors)}`);
});
