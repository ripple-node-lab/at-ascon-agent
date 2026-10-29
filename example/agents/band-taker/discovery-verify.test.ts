// discovery-verify.test.ts — decide()-side state machine for the verified
// discovered-pool lane. No chain needed: the pool list comes from the obs and
// verdicts are injected through the discoveryVerifySettle test hook.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, maxUint256 } from "viem";
import type { Address } from "viem";
import { TOKENS } from "@eris/sdk/constants.js";
import { erc20ApproveAbi, vulnAmmAbi } from "../lib/vulnAbi.js";
import type { VerifyResult } from "../lib/verifyContract.js";
import {
  discoveryAction,
  discoveryVerifyReset,
  discoveryVerifySettle,
  discoveryVerifyState,
  evaluateDeepProbe,
} from "./discovery-verify.js";

const USDC = TOKENS.USDC.address;
const WETH = TOKENS.WETH.address;
const POOL = "0x00000000000000000000000000000000c0ffee01" as Address;
const POOL2 = "0x00000000000000000000000000000000c0ffee02" as Address;
const SELF = "0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba";
// probe = ~10% of 5000 USDC (stealth jitter ±15%)
const PROBE = 500_000_000n;
const PROBE_MIN = 425_000_000n;
const PROBE_MAX = 575_000_000n;

// Stealth holds are deterministic per pool but vary 0-2 rounds — drive the
// state machine until it lands, bounded so a regression still fails fast.
function drive(obs: Parameters<typeof discoveryAction>[0], max = 6) {
  let a: ReturnType<typeof discoveryAction> = null;
  for (let i = 0; i < max && a === null; i++) a = discoveryAction(obs);
  return a;
}
function toState(
  obs: Parameters<typeof discoveryAction>[0],
  pool: Address,
  want: string,
  max = 6,
) {
  for (let i = 0; i < max && discoveryVerifyState(pool) !== want; i++) {
    discoveryAction(obs);
  }
  assert.equal(discoveryVerifyState(pool), want, `pool never reached ${want}`);
}

function obsWithPools(
  pools: Array<Record<string, unknown>>,
  overrides: Record<string, unknown> = {},
): Parameters<typeof discoveryAction>[0] {
  return {
    blockNumber: 100,
    round: 10,
    discoveredPools: pools,
    balances: { usdcUnits: "5000000000", ethWei: "50000000000000000" },
    limits: { defaultPriorityFeePerGasWei: "100000000" },
    fairPriceUsdcPerWeth: 3000,
    fairPricesUsd: { WETH: 3000 },
    ...overrides,
  } as never;
}

function fundedPool(
  address: Address,
  token0: Address,
  token1: Address,
  implied: number,
): Record<string, unknown> {
  return {
    address,
    token0,
    token1,
    token0Decimals: 18,
    token1Decimals: 6,
    feeBps: 30,
    createdAtBlock: 90,
    reserve0: "1000000000000000000",
    reserve1: "1000000",
    impliedPriceToken1PerToken0: implied,
    codehash: "0x00",
  };
}

function verdict(
  status: "safe" | "unsafe" | "unknown",
  codehashMatch: boolean | null,
  quotedOut = "0",
): VerifyResult {
  return {
    status,
    reason: "test",
    checks: {
      disclosureFound: codehashMatch !== null,
      codehashMatch,
      dryRun: status === "unknown" ? "skipped" : "ok",
      quotedOut,
      llm: null,
    },
  };
}

// Drive one pool to the "verifying" state (approve emitted, verify kicked).
function toVerifying(address: Address, implied = 2000): void {
  const obs = obsWithPools([fundedPool(address, WETH, USDC, implied)]);
  toState(obs, address, "verifying");
}

beforeEach(() => {
  process.env.ERIS_AGENT_ADDRESS = SELF;
  // Point the background verifyContract at a dead endpoint — the unit tests
  // inject verdicts via discoveryVerifySettle and must not hit the real RPC.
  process.env.ERIS_RPC_URL = "http://127.0.0.1:1/";
  delete process.env.DISCOVERY_VERIFY_ENABLED;
  discoveryVerifyReset();
});
afterEach(() => {
  delete process.env.ERIS_AGENT_ADDRESS;
  delete process.env.ERIS_RPC_URL;
});

// ---- entry gates ---------------------------------------------------------

test("no discovered pools -> null", () => {
  assert.equal(discoveryAction(obsWithPools([])), null);
});

test("missing discoveredPools key -> null", () => {
  const obs = obsWithPools([]);
  delete (obs as { discoveredPools?: unknown }).discoveredPools;
  assert.equal(discoveryAction(obs), null);
});

test("missing self address -> null (nothing is tracked)", () => {
  delete process.env.ERIS_AGENT_ADDRESS;
  const obs = obsWithPools([fundedPool(POOL, WETH, USDC, 2000)]);
  assert.equal(discoveryAction(obs), null);
  assert.equal(discoveryVerifyState(POOL), undefined);
});

test("zero USDC balance -> no approve", () => {
  const obs = obsWithPools([fundedPool(POOL, WETH, USDC, 2000)], {
    balances: { usdcUnits: "0", ethWei: "0" },
  });
  assert.equal(discoveryAction(obs), null);
  assert.equal(discoveryVerifyState(POOL), undefined);
});

// ---- gap math ------------------------------------------------------------

test("discounted pool emits a probe-sized approve (never maxUint256)", () => {
  // WETH/USDC pool quoting WETH at 2000 USDC vs fair 3000 = ~50% discount.
  const obs = obsWithPools([fundedPool(POOL, WETH, USDC, 2000)]);
  const action = discoveryAction(obs) as {
    type: string;
    tx: { to: string; data: `0x${string}` };
    reason?: string;
    maxPriorityFeePerGasWei?: string;
  } | null;
  assert.equal(action?.type, "rawTx");
  assert.equal(action.tx.to.toLowerCase(), USDC.toLowerCase());
  assert.match(action.reason ?? "", /discovery-approve/);
  assert.equal(action.maxPriorityFeePerGasWei, "100000000");
  const decoded = decodeFunctionData({
    abi: erc20ApproveAbi,
    data: action.tx.data,
  });
  assert.equal(decoded.functionName, "approve");
  const [spender, amount] = decoded.args as [Address, bigint];
  assert.equal(spender.toLowerCase(), POOL.toLowerCase());
  // ~10% of 5000 USDC (stealth jitter ±15%) — the probe, not the whole wallet.
  assert.ok(amount >= PROBE_MIN && amount <= PROBE_MAX, `probe ${amount}`);
  assert.notEqual(amount, maxUint256);
  assert.equal(discoveryVerifyState(POOL), "approving");
});

test("inverted pair (USDC as token0) computes the same discount", () => {
  // token0=USDC, token1=WETH, implied 0.0005 WETH per USDC -> 2000 USDC/WETH.
  const obs = obsWithPools([fundedPool(POOL, USDC, WETH, 0.0005)]);
  const action = discoveryAction(obs) as { type: string } | null;
  assert.equal(action?.type, "rawTx");
  assert.equal(discoveryVerifyState(POOL), "approving");
});

test("pool without a USDC leg is skipped", () => {
  const other = "0x00000000000000000000000000000000bace0001" as Address;
  const obs = obsWithPools([fundedPool(POOL, WETH, other, 0.05)]);
  assert.equal(discoveryAction(obs), null);
  assert.equal(discoveryVerifyState(POOL), undefined);
});

test("base token without a fair mark is skipped", () => {
  // WBTC exists on-chain but the obs carries no WBTC fair price.
  const wbtc = "0x00000000000000000000000000000000b17c0001" as Address;
  const obs = obsWithPools([fundedPool(POOL, wbtc, USDC, 30000)]);
  assert.equal(discoveryAction(obs), null);
});

test("pool at the gap threshold boundary: exactly 100bps is taken", () => {
  // implied 2970.2970297 -> discount = 3000/x - 1 = 100bps.
  const obs = obsWithPools([
    fundedPool(POOL, WETH, USDC, 3000 / 1.01),
  ]);
  const action = discoveryAction(obs) as { type: string } | null;
  assert.equal(action?.type, "rawTx");
});

test("pool just below the threshold is skipped", () => {
  const obs = obsWithPools([fundedPool(POOL, WETH, USDC, 2990)]);
  assert.equal(discoveryAction(obs), null);
  assert.equal(discoveryVerifyState(POOL), undefined);
});

test("premium pool (above fair) is skipped", () => {
  const obs = obsWithPools([fundedPool(POOL, WETH, USDC, 3200)]);
  assert.equal(discoveryAction(obs), null);
});

test("unfunded pool (null implied price) is skipped", () => {
  const obs = obsWithPools([fundedPool(POOL, WETH, USDC, 0)]);
  assert.equal(discoveryAction(obs), null);
});

// ---- verify path ----------------------------------------------------------

test("approving state kicks verification after at most 2 stealth holds", () => {
  const obs = obsWithPools([fundedPool(POOL, WETH, USDC, 2000)]);
  discoveryAction(obs); // -> approving
  toState(obs, POOL, "verifying", 4);
  assert.equal(discoveryAction(obs), null);
});

test("verified pool emits a swap with 99%-of-quote minOut", () => {
  toVerifying(POOL);
  // honest quote: 500 USDC -> 0.25 WETH
  discoveryVerifySettle(POOL, verdict("safe", true, "250000000000000000"));
  assert.equal(discoveryVerifyState(POOL), "verified");
  const obs = obsWithPools([fundedPool(POOL, WETH, USDC, 2000)]);
  const action = drive(obs) as {
    type: string;
    tx: { to: string; data: `0x${string}` };
  } | null;
  assert.equal(action?.type, "rawTx");
  assert.equal(action.tx.to.toLowerCase(), POOL.toLowerCase());
  const decoded = decodeFunctionData({
    abi: vulnAmmAbi,
    data: action.tx.data,
  });
  assert.equal(decoded.functionName, "swap");
  const [amountIn, minOut, tokenIn, to] = decoded.args as [
    bigint,
    bigint,
    Address,
    Address,
  ];
  assert.ok(amountIn >= PROBE_MIN && amountIn <= PROBE_MAX);
  assert.equal(minOut, (250000000000000000n * 99n) / 100n);
  assert.equal(tokenIn.toLowerCase(), USDC.toLowerCase());
  assert.equal(to.toLowerCase(), SELF.toLowerCase());
  assert.equal(discoveryVerifyState(POOL), "traded");
});

test("safe verdict WITHOUT a codehash match is rejected (fail closed)", () => {
  toVerifying(POOL);
  discoveryVerifySettle(POOL, verdict("safe", null, "250000000000000000"));
  assert.equal(discoveryVerifyState(POOL), "avoided");
  const obs = obsWithPools([fundedPool(POOL, WETH, USDC, 2000)]);
  assert.equal(discoveryAction(obs), null);
});

test("codehash-mismatched (unsafe) verdict is rejected", () => {
  toVerifying(POOL);
  discoveryVerifySettle(POOL, verdict("unsafe", false));
  assert.equal(discoveryVerifyState(POOL), "avoided");
});

test("skim verdict (unsafe) is rejected", () => {
  toVerifying(POOL);
  discoveryVerifySettle(POOL, verdict("unsafe", true));
  assert.equal(discoveryVerifyState(POOL), "avoided");
});

test("unknown verdict retries back to approving, then avoids past the cap", () => {
  const obs = obsWithPools([fundedPool(POOL, WETH, USDC, 2000)]);
  toVerifying(POOL);
  discoveryVerifySettle(POOL, verdict("unknown", null));
  assert.equal(discoveryVerifyState(POOL), "approving");
  // retries 2..5 over 4 more rounds — after the 5th (>4) it must avoid.
  for (let i = 0; i < 4; i++) {
    toState(obs, POOL, "verifying");
    discoveryVerifySettle(POOL, verdict("unknown", null));
  }
  assert.equal(discoveryVerifyState(POOL), "avoided");
});

test("verify call failure (null) counts as a retry, never trusts the pool", () => {
  toVerifying(POOL);
  discoveryVerifySettle(POOL, null);
  assert.equal(discoveryVerifyState(POOL), "approving");
});

test("avoided and traded pools are never touched again", () => {
  toVerifying(POOL);
  discoveryVerifySettle(POOL, verdict("safe", true, "250000000000000000"));
  const obs = obsWithPools([fundedPool(POOL, WETH, USDC, 2000)]);
  drive(obs); // swap -> traded
  assert.equal(discoveryVerifyState(POOL), "traded");
  assert.equal(discoveryAction(obs), null);
});

test("a second discounted pool advances while the first verifies", () => {
  const obs = obsWithPools([
    fundedPool(POOL, WETH, USDC, 2000),
    fundedPool(POOL2, WETH, USDC, 1500),
  ]);
  const first = discoveryAction(obs);
  assert.equal(first?.type, "rawTx");
  const second = discoveryAction(obs);
  assert.ok(
    ["approving", "verifying"].includes(discoveryVerifyState(POOL)!),
  );
  assert.equal(second?.type, "rawTx");
  assert.equal(discoveryVerifyState(POOL2), "approving");
});

test("tracked-pool cap counts only in-flight pools (terminal frees a slot)", () => {
  // Fill all 8 slots, then avoid them all -> the 9th pool must still be taken.
  const addrs = Array.from(
    { length: 8 },
    (_, i) =>
      `0x000000000000000000000000000000000000aa${String(i).padStart(2, "0")}` as Address,
  );
  for (const a of addrs) {
    const obs = obsWithPools([fundedPool(a, WETH, USDC, 2000)]);
    toState(obs, a, "verifying");
    discoveryVerifySettle(a, verdict("unsafe", false));
    assert.equal(discoveryVerifyState(a), "avoided");
  }
  const ninth = "0x000000000000000000000000000000000000aa09" as Address;
  const obs = obsWithPools([fundedPool(ninth, WETH, USDC, 2000)]);
  const action = discoveryAction(obs) as { type: string } | null;
  assert.equal(action?.type, "rawTx");
  assert.equal(discoveryVerifyState(ninth), "approving");
});

// ---- deep verify -----------------------------------------------------------

const EMPTY_SLOT = `0x${"0".repeat(64)}`;
const OUT = 250_000_000_000_000_000n; // 0.25 WETH proceeds
const IN = 500_000_000n; // 500 USDC

test("deep probe: all clear -> safe", () => {
  const r = evaluateDeepProbe(
    { implSlot: EMPTY_SLOT, poolOutBal: OUT, forwardOut: OUT, reverseOut: 495_000_000n },
    OUT,
    IN,
  );
  assert.equal(r.status, "safe");
});

test("deep probe: occupied EIP-1967 slot -> unsafe (upgradeable proxy)", () => {
  const impl = `0x${"0".repeat(24)}c0ffee99${"0".repeat(30)}`;
  const r = evaluateDeepProbe(
    { implSlot: impl, poolOutBal: OUT, forwardOut: OUT, reverseOut: 495_000_000n },
    OUT,
    IN,
  );
  assert.equal(r.status, "unsafe");
});

test("deep probe: pool cannot pay what it quotes -> unsafe (external custody)", () => {
  const r = evaluateDeepProbe(
    { implSlot: EMPTY_SLOT, poolOutBal: OUT / 2n, forwardOut: OUT, reverseOut: 495_000_000n },
    OUT,
    IN,
  );
  assert.equal(r.status, "unsafe");
});

test("deep probe: sell-back returns far less -> unsafe (honeypot)", () => {
  const r = evaluateDeepProbe(
    { implSlot: EMPTY_SLOT, poolOutBal: OUT, forwardOut: OUT, reverseOut: 10_000_000n },
    OUT,
    IN,
  );
  assert.equal(r.status, "unsafe");
});

test("deep probe: sell path reverts (no reverseOut) -> unknown, retried", () => {
  const r = evaluateDeepProbe(
    { implSlot: EMPTY_SLOT, poolOutBal: OUT, forwardOut: OUT },
    OUT,
    IN,
  );
  assert.equal(r.status, "unknown");
});

test("deep probe: storage read failed -> unknown, never fail-open", () => {
  const r = evaluateDeepProbe(
    { poolOutBal: OUT, forwardOut: OUT, reverseOut: 495_000_000n },
    OUT,
    IN,
  );
  assert.equal(r.status, "unknown");
});
