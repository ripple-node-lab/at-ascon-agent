// Unit tests for deploy-gas.ts — the explicit deploy gas limit shared by the
// runner's --deploy/--deploy-redeem branches and ops/deploy-redeem.ts.
// Run: node --import tsx --test example/agents/band-taker/deploy-gas.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { DEPLOY_GAS_LIMIT } from "./deploy-gas.js";

test("DEPLOY_GAS_LIMIT covers the observed deploy cost with headroom", () => {
  // Live devnet, 2026-10-03: the node's estimateGas returned 593,389 for the
  // AtomicRedeem deploy but the tx actually consumed 1,123,469 and reverted
  // "gas required exceeds allowance". The explicit limit must keep >=3x
  // headroom over the observed cost so ordinary bytecode growth can't re-break.
  const ATOMIC_REDEEM_OBSERVED = 1_123_469n;
  assert.ok(
    DEPLOY_GAS_LIMIT >= ATOMIC_REDEEM_OBSERVED * 3n,
    `DEPLOY_GAS_LIMIT ${DEPLOY_GAS_LIMIT} < 3x observed ${ATOMIC_REDEEM_OBSERVED}`,
  );
});

test("DEPLOY_GAS_LIMIT stays far under the devnet block gas limit", () => {
  // Devnet gasLimit reads 320,000,000; keep the deploy limit under a
  // conservative ceiling so a bad edit can't push it near a block's worth.
  assert.ok(DEPLOY_GAS_LIMIT <= 30_000_000n);
});
