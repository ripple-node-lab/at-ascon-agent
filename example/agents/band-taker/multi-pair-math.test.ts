// Unit tests for multi-pair-math.ts — the ARB_MULTI_PAIR env gate and the
// pick-or-skip decision behind the executor-runner's multi-pair bundle.
// Run: node --import tsx --test example/agents/band-taker/multi-pair-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  parseMultiPairEnv,
  selectBundle,
} from "./multi-pair-math.js";

const P = 10_000_000_000n; // 10,000 USDC principal

// ---- env gate -------------------------------------------------------------

test("default off: unset ARB_MULTI_PAIR disables the bundler", () => {
  const cfg = parseMultiPairEnv({});
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.maxPairs, 2);
  assert.deepEqual(selectBundle([1, 2], P, P * 4n, cfg), {
    ok: false,
    reason: "not-enough-pairs",
  });
});

test("ARB_MULTI_PAIR=1 enables with default cap 2", () => {
  const cfg = parseMultiPairEnv({ ARB_MULTI_PAIR: "1" });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.maxPairs, 2);
});

test("malformed knobs keep the bundler safe", () => {
  for (const env of [
    { ARB_MULTI_PAIR: "yes" },
    { ARB_MULTI_PAIR: "1", ARB_MULTI_PAIR_MAX: "abc" },
    { ARB_MULTI_PAIR: "1", ARB_MULTI_PAIR_MAX: "-3" },
  ]) {
    const cfg = parseMultiPairEnv(env);
    // cap always lands inside 2..8 — never 1 (useless) or above 8 (gas)
    assert.ok(cfg.maxPairs >= 2 && cfg.maxPairs <= 8);
  }
});

test("ARB_MULTI_PAIR_MAX clamps to 2..8", () => {
  assert.equal(
    parseMultiPairEnv({ ARB_MULTI_PAIR: "1", ARB_MULTI_PAIR_MAX: "1" }).maxPairs,
    2,
  );
  assert.equal(
    parseMultiPairEnv({ ARB_MULTI_PAIR: "1", ARB_MULTI_PAIR_MAX: "4" }).maxPairs,
    4,
  );
  assert.equal(
    parseMultiPairEnv({ ARB_MULTI_PAIR: "1", ARB_MULTI_PAIR_MAX: "99" }).maxPairs,
    8,
  );
});

// ---- selection ------------------------------------------------------------

test("fewer than 2 cleared plans never bundle", () => {
  const cfg = parseMultiPairEnv({ ARB_MULTI_PAIR: "1" });
  assert.deepEqual(selectBundle(["a"], P, P * 10n, cfg), {
    ok: false,
    reason: "not-enough-pairs",
  });
  assert.deepEqual(selectBundle([], P, P * 10n, cfg), {
    ok: false,
    reason: "not-enough-pairs",
  });
});

test("two cleared plans bundle when the wallet covers the summed pull", () => {
  const cfg = parseMultiPairEnv({ ARB_MULTI_PAIR: "1" });
  const r = selectBundle(["x", "y"], P, P * 2n, cfg);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.deepEqual(r.picked, ["x", "y"]);
    assert.equal(r.pull, P * 2n);
  }
});

test("wallet below even two pulls skips instead of reverting on-chain", () => {
  const cfg = parseMultiPairEnv({ ARB_MULTI_PAIR: "1" });
  assert.deepEqual(selectBundle(["x", "y"], P, P * 2n - 1n, cfg), {
    ok: false,
    reason: "owner-usdc-below-pull",
  });
});

test("a cap wider than the affordable count shrinks the bundle, not rejects", () => {
  const cfg = parseMultiPairEnv({ ARB_MULTI_PAIR: "1", ARB_MULTI_PAIR_MAX: "3" });
  const r = selectBundle(["a", "b", "c"], P, P * 2n, cfg);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.deepEqual(r.picked, ["a", "b"]);
    assert.equal(r.pull, P * 2n);
  }
});

test("cap limits the bundle; leftover plans stay as their own sends", () => {
  const cfg = parseMultiPairEnv({ ARB_MULTI_PAIR: "1", ARB_MULTI_PAIR_MAX: "2" });
  const r = selectBundle(["a", "b", "c"], P, P * 4n, cfg);
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.picked, ["a", "b"]);
});
