// Unit tests for agent-fuel.ts — the in-bundle fuel self-guard — plus
// decide() probe coverage for the suppression/unwrap/disable paths.
// Run:
//   node --import tsx --test example/agents/band-taker/agent-fuel.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fuelGuard, fuelUnwrapData } from "./agent-fuel.js";

const ETH = (n: number) => BigInt(Math.round(n * 1e18));
const FLOOR = ETH(0.01);
const TARGET = ETH(0.02);

test("fuelGuard: at/above the floor nothing is suppressed", () => {
  assert.deepEqual(
    fuelGuard({ ethWei: FLOOR, wethWei: ETH(1), floorWei: FLOOR, targetWei: TARGET }),
    { suppress: false },
  );
  assert.deepEqual(
    fuelGuard({ ethWei: ETH(1), wethWei: 0n, floorWei: FLOOR, targetWei: TARGET }),
    { suppress: false },
  );
});

test("fuelGuard: below the floor, unwrap = min(deficit-to-target, wethWei)", () => {
  // 0.005 ETH held, target 0.02 -> deficit 0.015, WETH covers it all
  assert.deepEqual(
    fuelGuard({ ethWei: ETH(0.005), wethWei: ETH(1), floorWei: FLOOR, targetWei: TARGET }),
    { suppress: true, unwrapWei: ETH(0.015) },
  );
  // WETH thinner than the deficit -> capped at the WETH balance
  assert.deepEqual(
    fuelGuard({ ethWei: ETH(0.005), wethWei: ETH(0.01), floorWei: FLOOR, targetWei: TARGET }),
    { suppress: true, unwrapWei: ETH(0.01) },
  );
});

test("fuelGuard: below floor with no WETH suppresses without an unwrap", () => {
  assert.deepEqual(
    fuelGuard({ ethWei: 0n, wethWei: 0n, floorWei: FLOOR, targetWei: TARGET }),
    { suppress: true },
  );
});

test("fuelGuard: a target below the floor clamps to the floor", () => {
  // Target 0.005 < floor 0.01: deficit counts to the floor, not past it.
  assert.deepEqual(
    fuelGuard({ ethWei: ETH(0.004), wethWei: ETH(1), floorWei: FLOOR, targetWei: ETH(0.005) }),
    { suppress: true, unwrapWei: ETH(0.006) },
  );
});

test("fuelUnwrapData: WETH9.withdraw(uint256) calldata", () => {
  assert.equal(
    fuelUnwrapData(ETH(0.015)),
    `0x2e1a7d4d${ETH(0.015).toString(16).padStart(64, "0")}`,
  );
  assert.equal(fuelUnwrapData(0n).length, 10 + 64);
});

// ---- decide() integration (subprocess: env is read at module load) -------

const DIR = dirname(fileURLToPath(import.meta.url));
const PROBE = join(DIR, "agent-fuel.probe.ts");

interface DecideOut {
  type: string;
  reason?: string;
  tx?: { to?: string; data?: string };
  maxPriorityFeePerGasWei?: string;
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

// The probe's buyPx 2900 / sellPx 3030 spread clears BAND_MIN_BPS=60, so a
// fuel-ok decide emits a bundle — the thing suppression must withhold.

test("decide: fuel-ok path is untouched (bundle still fires)", () => {
  const [d] = probe([{ ethWei: "2000000000000000000" }]);
  assert.equal(d.type, "bundle");
});

test("decide: below-floor eth suppresses the send and returns a 0-bid unwrap", () => {
  const [d] = probe([
    { ethWei: "5000000000000000", wethWei: "1000000000000000000" },
  ]);
  assert.equal(d.type, "rawTx");
  // deficit to the 0.02 target = 0.015 ETH, WETH covers it
  assert.equal(
    d.tx?.data,
    `0x2e1a7d4d${(15_000_000_000_000_000n).toString(16).padStart(64, "0")}`,
  );
  assert.equal(d.maxPriorityFeePerGasWei, "0");
  assert.match(d.tx?.to ?? "", /^0x[0-9a-fA-F]{40}$/);
});

test("decide: below-floor eth with no WETH suppresses to a noop", () => {
  const [d] = probe([{ ethWei: "5000000000000000", wethWei: "0" }]);
  assert.equal(d.type, "noop");
  assert.match(d.reason ?? "", /fuel-guard/);
});

test("decide: the unwrap respects the emit cooldown, suppression persists", () => {
  const [d1, d2, d3, d4] = probe([
    { ethWei: "5000000000000000", wethWei: "1000000000000000000" },
    { ethWei: "5000000000000000", wethWei: "1000000000000000000" },
    { ethWei: "5000000000000000", wethWei: "1000000000000000000" },
    { ethWei: "5000000000000000", wethWei: "1000000000000000000" },
  ]);
  assert.equal(d1.type, "rawTx");
  // rounds 2 and 3 are inside the default 3-block cooldown -> suppressed
  assert.equal(d2.type, "noop");
  assert.equal(d3.type, "noop");
  // round 4 is exactly cooldown blocks after the emit -> unwrap again
  assert.equal(d4.type, "rawTx");
});

test("decide: floor/target env parse keeps full wei precision (>2^53)", () => {
  // intEnv (Number) would round 10000000000000001 to 1e16 and the probe's
  // ethWei = 1e16 would read as AT the floor; weiEnv keeps the exact wei so
  // it is one wei below -> suppressed into the unwrap.
  const [d] = probe(
    [{ ethWei: "10000000000000000", wethWei: "1000000000000000000" }],
    { AGENT_FUEL_FLOOR_WEI: "10000000000000001" },
  );
  assert.equal(d.type, "rawTx");
});

test("decide: nonpositive floor falls back to the default (guard still fires)", () => {
  // AGENT_FUEL_FLOOR_WEI=0 must not silently disable protection — disabling
  // is AGENT_FUEL_GUARD's job. ethWei 0.005 < default floor 0.01 -> unwrap.
  const [d] = probe(
    [{ ethWei: "5000000000000000", wethWei: "1000000000000000000" }],
    { AGENT_FUEL_FLOOR_WEI: "0" },
  );
  assert.equal(d.type, "rawTx");
});

test("decide: AGENT_FUEL_GUARD=0 is byte-identical to before (bundle fires below floor)", () => {
  const [d] = probe([{ ethWei: "5000000000000000", wethWei: "1000000000000000000" }], {
    AGENT_FUEL_GUARD: "0",
  });
  assert.equal(d.type, "bundle");
});
