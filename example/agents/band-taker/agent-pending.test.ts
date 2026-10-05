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
    env: { ...process.env, STEPS_JSON: JSON.stringify(steps), ...env },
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

test("FAIL_TRIP missed landings mute the venue pair", () => {
  // Identical balances every block: each send expires with no balance
  // movement -> miss. Blocks 1-3 emit via the fattest pair (uniswap buy ->
  // balancer sell); their misses land at 4/5/6 and the pair is muted from
  // block 6 on. Mute is pair-scoped: the strategy demotes to the next-best
  // pair (sell leg type flips balancerSwap -> curveSwap) rather than firing
  // the same send into the same revert.
  const out = probe(blocks(14));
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
  // Each surviving pair misses its own three sends in turn; once all three
  // profitable pairs are muted the strategy stops emitting entirely.
  assert.ok(
    muted(out[12]) || muted(out[13]),
    `all pairs muted -> noop: ${JSON.stringify(out.slice(12))}`,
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
  const steps = [
    { blockNumber: 1, usdcUnits: "5000000000" },
    { blockNumber: 2, usdcUnits: "3900000000" },
    { blockNumber: 3, usdcUnits: "2900000000" },
    { blockNumber: 4, usdcUnits: "1900000000" },
    { blockNumber: 5, usdcUnits: "1200000000" },
    { blockNumber: 6, usdcUnits: "800000000" },
    { blockNumber: 7, usdcUnits: "400000000" },
    { blockNumber: 8, usdcUnits: "400000000" },
    { blockNumber: 9, usdcUnits: "400000000" },
    { blockNumber: 10, usdcUnits: "5000000000" },
    { blockNumber: 11, usdcUnits: "3900000000" },
    { blockNumber: 12, usdcUnits: "2900000000" },
    { blockNumber: 13, usdcUnits: "2900000000" },
    { blockNumber: 14, usdcUnits: "2900000000" },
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
