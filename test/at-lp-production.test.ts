import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PROBE = "test/helpers/at-lp-probe.ts";

type ProbeAction = {
  type?: string;
  maxPriorityFeePerGasWei?: string;
  actions?: { type?: string }[];
};

function probe(
  steps: Record<string, unknown>[],
  stateDir: string,
  lpEnv?: "0" | "1",
  runId?: string,
): ProbeAction[] {
  const env: Record<string, string | undefined> = {
    ...process.env,
    STEPS_JSON: JSON.stringify(steps),
    ERIS_AGENT_STATE_DIR: stateDir,
  };
  delete env.LP_ENABLED;
  delete env.PROBE_RUN_ID;
  if (lpEnv !== undefined) env.LP_ENABLED = lpEnv;
  if (runId !== undefined) env.PROBE_RUN_ID = runId;
  const out = execFileSync("node", ["--import", "tsx", PROBE], {
    env,
    encoding: "utf8",
    cwd: process.cwd(),
    timeout: 30_000,
  });
  return JSON.parse(out.trim()) as ProbeAction[];
}

test("production at LP is disabled by default", () => {
  const dir = mkdtempSync(join(tmpdir(), "at-lp-probe-"));
  const [action] = probe([{}], dir);
  assert.equal(action.type, "noop");
  assert.equal(existsSync(join(dir, "lp-pending.json")), false);
  assert.equal(existsSync(join(dir, "lp-breaker.json")), false);
});

test("production at LP mints when explicitly enabled, pays inclusion fee, and persists the pending send", () => {
  const dir = mkdtempSync(join(tmpdir(), "at-lp-probe-"));
  const [first, second] = probe([{}, {}], dir, "1");
  assert.equal(first.type, "mintLiquidity");
  assert.equal((first as { amountWethDesired?: string }).amountWethDesired, "250000000000000000");
  assert.equal((first as { amountUsdcDesired?: string }).amountUsdcDesired, "1250000000");
  assert.equal(BigInt(first.maxPriorityFeePerGasWei ?? "0"), 500_000_000n);
  // The second in-process decide is inside the pending landing window even
  // though the position is not observable yet: no duplicate mint is emitted.
  assert.equal(second.type, "noop");
  const pending = JSON.parse(readFileSync(join(dir, "lp-pending.json"), "utf8")) as {
    pending?: { kind?: string };
  };
  assert.equal(pending.pending?.kind, "mint");
  assert.equal(existsSync(join(dir, "lp-breaker.json")), true);
});

test("production at LP pending state from another runId is ignored", () => {
  const dir = mkdtempSync(join(tmpdir(), "at-lp-probe-"));
  const [first] = probe([{}], dir, "1", "epoch-a");
  assert.equal(first.type, "mintLiquidity");
  assert.equal(
    JSON.parse(readFileSync(join(dir, "lp-pending.json"), "utf8")).runId,
    "epoch-a",
  );

  const [nextEpoch] = probe([{}], dir, "1", "epoch-b");
  assert.equal(nextEpoch.type, "mintLiquidity");
});

test("production at LP leaves an in-range position alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "at-lp-probe-"));
  const [action] = probe([
    {
      positions: [
        {
          tokenId: "7",
          tickLower: -92820,
          tickUpper: -91620,
          liquidity: "500000",
        },
      ],
    },
  ], dir, "1");
  assert.equal(action.type, "noop");
});

test("production at LP drains an out-of-range position as remove+collect", () => {
  const dir = mkdtempSync(join(tmpdir(), "at-lp-probe-"));
  const [action] = probe([
    {
      positions: [
        {
          tokenId: "7",
          tickLower: -96000,
          tickUpper: -94000,
          liquidity: "500000",
        },
      ],
    },
  ], dir, "1");
  assert.equal(action.type, "bundle");
  assert.deepEqual(action.actions?.map((a) => a.type), ["removeLiquidity", "collectFees"]);
  assert.equal(BigInt(action.maxPriorityFeePerGasWei ?? "0"), 500_000_000n);
});
