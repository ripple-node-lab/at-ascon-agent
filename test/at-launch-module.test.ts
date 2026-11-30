import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeFunctionData, keccak256, maxUint256, type Address, type Hex } from "viem";

import { erc20Abi, swapRouterAbi } from "@eris/sdk/abis.js";
import { MARKET_LEGS, TOKENS } from "@eris/sdk/constants.js";
import {
  launchModule,
  resetLaunchModuleForTest,
} from "../example/agents/at/agent.js";

const USDC = TOKENS.USDC.address;
const WETH = TOKENS.WETH.address;
const WBTC = ((TOKENS.WBTC as { address: Address } | undefined)?.address ??
  "0x1645E05b9061D79D47f208D1f3A6E8DA20800e07") as Address;
if (!(TOKENS.WBTC as { address: Address } | undefined)) {
  (TOKENS as Record<string, { address: Address; decimals: number }>).WBTC = {
    address: WBTC,
    decimals: 8,
  };
}
{
  const legs = MARKET_LEGS as unknown as {
    uniswap?: Record<string, { pool: Address; fee: number; tickSpacing: number } | undefined>;
  };
  legs.uniswap = legs.uniswap ?? {};
  legs.uniswap.WBTC = legs.uniswap.WBTC ?? {
    pool: "0x4778Ff4D4aa83eBf9826AE607a73df31b50CAC30" as Address,
    fee: 3000,
    tickSpacing: 60,
  };
}
const ME = "0x3333333333333333333333333333333333333333" as Address;
const CREATOR = "0x1111111111111111111111111111111111111111" as Address;
const CODEHASH = keccak256("0x1234");
const ONE = 10n ** 18n;

test("production at ships the AgentERC20 artifact its launch verifier reads", () => {
  assert.ok(
    existsSync(new URL("../example/agents/at/out/AgentERC20.sol/AgentERC20.json", import.meta.url)),
    "agents/at/out must carry AgentERC20 because submission extraction copies only agents/at",
  );
});

function addr(seed: number): Address {
  return `0x${seed.toString(16).padStart(40, "0")}` as Address;
}

function postFirstBuyReserves(seedUsdc: number, firstWaveUsd: number) {
  const x = seedUsdc + firstWaveUsd;
  const y = (seedUsdc * seedUsdc) / (seedUsdc + firstWaveUsd * 0.997);
  return {
    usdcReserveUnits: BigInt(Math.round(x * 1e6)),
    tokenReserveUnits: BigInt(Math.round(y * 1e18)),
  };
}

function listing(pool: Address, token: Address, registeredAtBlock: number) {
  return [
    {
      market: pool,
      kind: "uniswapV3Pool",
      creator: CREATOR,
      mine: false,
      token0: USDC,
      token1: token,
      codehashAtRegistration: `0x${"9".repeat(64)}`,
      verified: true,
      registeredAtBlock: String(registeredAtBlock),
    },
    {
      market: token,
      kind: "erc20",
      creator: CREATOR,
      mine: false,
      codehashAtRegistration: CODEHASH,
      codehashNow: CODEHASH,
      verified: true,
      registeredAtBlock: String(registeredAtBlock),
    },
  ];
}

function observation(args: {
  pool: Address;
  token: Address;
  blockNumber: number;
  registeredAtBlock?: number;
  remaining?: number;
  usdcUnits?: bigint;
}) {
  return {
    runId: "launch-test",
    blockNumber: BigInt(args.blockNumber),
    blocksRemaining: args.remaining ?? 100,
    balances: { usdcUnits: (args.usdcUnits ?? 25_000_000_000n).toString() },
    fairPriceUsdcPerWeth: 3_000,
    competition: { maxCompetitorPriorityFeeWei: "0", recentRevertRate: 0 },
    limits: {
      defaultPriorityFeePerGasWei: "100000000",
      maxPriorityFeePerGasWei: "1000000000000000000",
    },
    registry: {
      address: addr(999),
      entries: listing(args.pool, args.token, args.registeredAtBlock ?? 100),
      allowances: [],
    },
  };
}

function clientFor(args: {
  pool: Address;
  token: Address;
  reserveX: bigint;
  reserveY: bigint;
  flowUnits?: bigint;
  heldUnits?: bigint;
  quoteOut?: bigint;
  failLogs?: boolean;
  failQuote?: boolean;
}) {
  const flowUnits = args.flowUnits ?? 0n;
  return {
    async call() {
      return { data: "0x1234" as Hex };
    },
    async readContract(read: {
      address: Address;
      functionName: string;
      args?: readonly unknown[];
    }) {
      if (read.functionName === "fee") return 3000;
      if (read.functionName === "slot0") return [ONE, 0, 0, 0, 0, 0, true];
      if (read.functionName === "liquidity") return 1n;
      if (read.functionName === "balanceOf") {
        const holder = read.args?.[0] as Address;
        if (read.address.toLowerCase() === USDC.toLowerCase()) return args.reserveX;
        if (holder.toLowerCase() === args.pool.toLowerCase()) return args.reserveY;
        if (holder.toLowerCase() === ME.toLowerCase()) return args.heldUnits ?? 0n;
      }
      throw new Error(`unexpected read ${read.functionName}`);
    },
    async getLogs() {
      if (args.failLogs) throw new Error("logs unavailable");
      if (flowUnits === 0n) return [];
      // token is token1 in these fixtures, so USDC is token0. Positive amount0 is a token buy.
      return [{ args: { amount0: flowUnits, amount1: -1n } }];
    },
    async simulateContract() {
      if (args.failQuote) throw new Error("quote unavailable");
      return { result: [args.quoteOut ?? 10n ** 21n] };
    },
  };
}


function multiClientFor(items: Array<{
  pool: Address;
  token: Address;
  reserveX: bigint;
  reserveY: bigint;
  flowUnits: bigint;
  heldUnits?: bigint;
  quoteOut?: bigint;
}>) {
  return {
    async call() {
      return { data: "0x1234" as Hex };
    },
    async readContract(read: {
      address: Address;
      functionName: string;
      args?: readonly unknown[];
    }) {
      if (read.functionName === "fee") return 3000;
      if (read.functionName === "slot0") return [ONE, 0, 0, 0, 0, 0, true];
      if (read.functionName === "liquidity") return 1n;
      if (read.functionName === "balanceOf") {
        const holder = (read.args?.[0] as Address).toLowerCase();
        const byPool = items.find((x) => x.pool.toLowerCase() === holder);
        if (byPool) {
          return read.address.toLowerCase() === USDC.toLowerCase()
            ? byPool.reserveX
            : byPool.reserveY;
        }
        if (holder === ME.toLowerCase()) {
          return items.find((x) => x.token.toLowerCase() === read.address.toLowerCase())?.heldUnits ?? 0n;
        }
      }
      throw new Error(`unexpected read ${read.functionName}`);
    },
    async getLogs(read: { address: Address }) {
      const item = items.find((x) => x.pool.toLowerCase() === read.address.toLowerCase());
      if (!item || item.flowUnits === 0n) return [];
      return [{ args: { amount0: item.flowUnits, amount1: -1n } }];
    },
    async simulateContract() {
      return { result: [10n ** 21n] };
    },
  };
}

function multiObservation(items: Array<{ pool: Address; token: Address }>, blockNumber: number) {
  return {
    blockNumber: BigInt(blockNumber),
    blocksRemaining: 100,
    balances: { usdcUnits: "25000000000" },
    fairPriceUsdcPerWeth: 3_000,
    competition: { maxCompetitorPriorityFeeWei: "0", recentRevertRate: 0 },
    limits: {
      defaultPriorityFeePerGasWei: "100000000",
      maxPriorityFeePerGasWei: "1000000000000000000",
    },
    registry: {
      address: addr(999),
      entries: items.flatMap((x) => listing(x.pool, x.token, 100)),
      allowances: [],
    },
  };
}

function ctx(client: unknown) {
  return { address: ME, publicClient: client } as never;
}

function swapArgsOf(action: unknown): { amountIn: bigint; amountOutMinimum: bigint } {
  const tx = (action as { txs: Array<{ data: Hex }> }).txs[1];
  const decoded = decodeFunctionData({ abi: swapRouterAbi, data: tx.data });
  return decoded.args[0] as { amountIn: bigint; amountOutMinimum: bigint };
}

function amountInOf(action: unknown): bigint {
  return swapArgsOf(action).amountIn;
}

test.beforeEach(() => resetLaunchModuleForTest());

test("launch module waits for the first post-registry tape block, then enters once", async () => {
  const pool = addr(0x1001);
  const token = addr(0x2001);
  const reserves = postFirstBuyReserves(50_000, 1_050);
  const client = clientFor({
    pool,
    token,
    reserveX: reserves.usdcReserveUnits,
    reserveY: reserves.tokenReserveUnits,
    flowUnits: 1_050_000_000n,
  });
  const early = observation({ pool, token, blockNumber: 100 });
  assert.equal(await launchModule(early as never, ctx(client), {}, false), null);

  const obs = observation({ pool, token, blockNumber: 101 });
  const signals: Record<string, number> = {};
  const first = await launchModule(obs as never, ctx(client), signals, false);
  assert.ok(first, "expected a launch entry");
  assert.equal((first.action as { reason?: unknown }).reason, "launch wave front-run");
  assert.equal((first.action as { maxPriorityFeePerGasWei?: unknown }).maxPriorityFeePerGasWei, "20000000000");
  assert.equal(amountInOf(first.action) >= 500n * 1_000_000n, true);
  assert.equal(swapArgsOf(first.action).amountOutMinimum, (10n ** 21n * 9_500n) / 10_000n);
  assert.ok((signals[`launchFlow_${pool.slice(2, 8)}`] ?? 0) >= 25);

  const duplicate = await launchModule(
    observation({ pool, token, blockNumber: 102 }) as never,
    ctx(client),
    {},
    false,
  );
  assert.equal(duplicate, null, "pending entry must not be re-sent");
  const afterGrace = await launchModule(
    observation({ pool, token, blockNumber: 110 }) as never,
    ctx(client),
    {},
    false,
  );
  assert.equal(afterGrace, null, "a failed entry is not retried into possibly changed liquidity");
});

test("launch module ignores weak flow, negative flow, revert suppression, and the end guard", async () => {
  for (const [name, flowUnits, mutate] of [
    ["weak", 100_000_000n, undefined],
    ["below-authentic-wave-band", 400_000_000n, undefined],
    ["zero", 0n, undefined],
    ["negative", -1_050_000_000n, undefined],
    ["positive but suppressed", 1_050_000_000n, "suppressed"],
    ["positive but too late", 1_050_000_000n, "late"],
  ] as const) {
    resetLaunchModuleForTest();
    const pool = addr(0x1100 + name.length);
    const token = addr(0x2100 + name.length);
    const reserves = postFirstBuyReserves(50_000, 1_050);
    const client = clientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits,
    });
    const obs = observation({
      pool,
      token,
      blockNumber: 101,
      remaining: mutate === "late" ? 12 : 100,
    });
    const out = await launchModule(obs as never, ctx(client), {}, mutate === "suppressed");
    assert.equal(out, null, name);
  }
});

test("launch module exits a held token when the wave print disappears", async () => {
  const pool = addr(0x1201);
  const token = addr(0x2201);
  const reserves = postFirstBuyReserves(50_000, 1_050);
  const held = 3n * 10n ** 21n;
  const client = clientFor({
    pool,
    token,
    reserveX: reserves.usdcReserveUnits,
    reserveY: reserves.tokenReserveUnits,
    flowUnits: 0n,
    heldUnits: held,
    quoteOut: 8_000n * 1_000_000n,
  });
  const signals: Record<string, number> = {};
  const first = await launchModule(
    observation({ pool, token, blockNumber: 101 }) as never,
    ctx(client),
    signals,
    false,
  );
  assert.ok(first, "expected a launch exit on the first dead tape");
  assert.equal((first.action as { reason?: unknown }).reason, "launch front-run exit");
  assert.equal(amountInOf(first.action), held);
  const out = first;
  assert.equal((out.action as { reason?: unknown }).reason, "launch front-run exit");
  assert.equal(amountInOf(out.action), held);
  assert.equal(swapArgsOf(out.action).amountOutMinimum, (8_000n * 1_000_000n * 8_500n) / 10_000n);
  assert.match(out.reason, /launch exit/);
});

test("launch module re-enters when a false-positive stop is followed by renewed flow", async () => {
  const pool = addr(0x1202);
  const token = addr(0x2202);
  const reserves = postFirstBuyReserves(50_000, 1_050);
  let flowUnits = 1_050_000_000n;
  let heldUnits = 0n;
  const client = {
    async call() { return { data: "0x1234" as Hex }; },
    async readContract(read: { address: Address; functionName: string; args?: readonly unknown[] }) {
      if (read.functionName === "fee") return 3000;
      if (read.functionName === "slot0") return [ONE, 0, 0, 0, 0, 0, true];
      if (read.functionName === "liquidity") return 1n;
      if (read.functionName === "balanceOf") {
        const holder = read.args?.[0] as Address;
        if (read.address.toLowerCase() === USDC.toLowerCase()) return reserves.usdcReserveUnits;
        if (holder.toLowerCase() === pool.toLowerCase()) return reserves.tokenReserveUnits;
        if (holder.toLowerCase() === ME.toLowerCase()) return heldUnits;
      }
      throw new Error(`unexpected read ${read.functionName}`);
    },
    async getLogs() {
      return flowUnits === 0n ? [] : [{ args: { amount0: flowUnits, amount1: -1n } }];
    },
    async simulateContract() { return { result: [8_000n * 1_000_000n] }; },
  };
  const entry = await launchModule(
    observation({ pool, token, blockNumber: 101 }) as never,
    ctx(client),
    {},
    false,
  );
  assert.ok(entry, "expected initial entry");
  heldUnits = 3n * 10n ** 21n;
  for (let blockNumber = 102; blockNumber <= 110; blockNumber++) {
    const hold = await launchModule(
      observation({ pool, token, blockNumber }) as never,
      ctx(client),
      {},
      false,
    );
    assert.equal(hold, null, `live wave must hold at block ${blockNumber}`);
  }
  flowUnits = 0n;
  const first = await launchModule(
    observation({ pool, token, blockNumber: 111 }) as never,
    ctx(client),
    {},
    false,
  );
  assert.ok(first, "expected first-dead-tape exit");
  heldUnits = 0n;
  flowUnits = 1_050_000_000n;
  const reentry = await launchModule(
    observation({ pool, token, blockNumber: 112 }) as never,
    ctx(client),
    {},
    false,
  );
  assert.ok(reentry, "expected re-entry after the confirmed exit and renewed flow");
  assert.equal((reentry.action as { reason?: unknown }).reason, "launch wave front-run");
});

test("launch module does not exit a live wave early, but forced-exits inside the end guard", async () => {
  for (const [remaining, expectExit] of [[21, false], [20, true]] as const) {
    resetLaunchModuleForTest();
    const pool = addr(0x1300 + remaining);
    const token = addr(0x2300 + remaining);
    const reserves = postFirstBuyReserves(50_000, 1_050);
    const held = 2n * 10n ** 21n;
    const client = clientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 1_050_000_000n,
      heldUnits: held,
      quoteOut: 8_000n * 1_000_000n,
    });
    const out = await launchModule(
      observation({ pool, token, blockNumber: 101, remaining }) as never,
      ctx(client),
      {},
      false,
    );
    assert.equal(out !== null, expectExit, `remaining=${remaining}`);
  }
});


test("launch module bundles simultaneous first-wave entries in one block", async () => {
  const items = [0x1401, 0x1402].map((seed) => {
    const reserves = postFirstBuyReserves(50_000, 1_050);
    return {
      pool: addr(seed),
      token: addr(seed + 0x1000),
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 1_050_000_000n,
    };
  });
  const out = await launchModule(
    multiObservation(items, 101) as never,
    ctx(multiClientFor(items)),
    {},
    false,
  );
  assert.ok(out, "expected simultaneous launch entries");
  assert.match(out.reason, /2 pools/);
  const txs = (out.action as { txs: Array<{ data: Hex }> }).txs;
  assert.equal(txs.length, 4, "two approve+swap pairs in one rawBundle");
  const approvals = [txs[0], txs[2]].map((tx) =>
    decodeFunctionData({ abi: erc20Abi, data: tx.data }).args as [Address, bigint]
  );
  assert.ok(
    approvals.every(([, amount]) => amount === maxUint256),
    "launch approvals must not overwrite the environment's standing router allowance",
  );
  const swaps = [txs[1], txs[3]].map((tx) =>
    decodeFunctionData({ abi: swapRouterAbi, data: tx.data }).args[0] as {
      tokenOut: Address;
      amountIn: bigint;
    }
  );
  assert.deepEqual(
    swaps.map((x) => x.tokenOut.toLowerCase()).sort(),
    items.map((x) => x.token.toLowerCase()).sort(),
  );
  assert.ok(swaps.every((x) => x.amountIn > 0n));

  const duplicate = await launchModule(
    multiObservation(items, 102) as never,
    ctx(multiClientFor(items)),
    {},
    false,
  );
  assert.equal(duplicate, null, "pending bundled entries must not be re-sent");
});


test("launch module bundles simultaneous stopped-wave exits in one block", async () => {
  const items = [0x1501, 0x1502].map((seed) => {
    const reserves = postFirstBuyReserves(50_000, 1_050);
    return {
      pool: addr(seed),
      token: addr(seed + 0x1000),
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 0n,
      heldUnits: 2n * 10n ** 21n,
    };
  });
  const first = await launchModule(
    multiObservation(items, 101) as never,
    ctx(multiClientFor(items)),
    {},
    false,
  );
  assert.ok(first, "expected simultaneous exits on the first dead tape");
  const out = first;
  assert.match(out.reason, /exit 2 pools/);
  const txs = (out.action as { txs: Array<{ data: Hex; to: Address }> }).txs;
  assert.equal(txs.length, 4, "two approve+swap exit pairs in one rawBundle");
  const approvals = [txs[0], txs[2]].map((tx) =>
    decodeFunctionData({ abi: erc20Abi, data: tx.data }).args as [Address, bigint]
  );
  assert.ok(
    approvals.every(([, amount]) => amount === maxUint256),
    "launch exit approvals must leave a standing router allowance after the swap",
  );
  const swaps = [txs[1], txs[3]].map((tx) =>
    decodeFunctionData({ abi: swapRouterAbi, data: tx.data }).args[0] as {
      tokenIn: Address;
      amountIn: bigint;
    }
  );
  assert.deepEqual(
    swaps.map((x) => x.tokenIn.toLowerCase()).sort(),
    items.map((x) => x.token.toLowerCase()).sort(),
  );
  assert.ok(swaps.every((x) => x.amountIn === 2n * 10n ** 21n));
});

test("launch module retries terminal exits every two blocks but normal exits after eight", async () => {
  for (const [remaining, retryBlock, expectRetry] of [[100, 109, true], [20, 103, true]] as const) {
    resetLaunchModuleForTest();
    const pool = addr(0x1600 + remaining);
    const token = addr(0x2600 + remaining);
    const reserves = postFirstBuyReserves(50_000, 1_050);
    const client = clientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 0n,
      heldUnits: 2n * 10n ** 21n,
      quoteOut: 8_000n * 1_000_000n,
    });
    const first = await launchModule(
      observation({ pool, token, blockNumber: 101, remaining }) as never,
      ctx(client),
      {},
      false,
    );
    assert.ok(first, `expected initial exit remaining=${remaining}`);
    assert.equal(await launchModule(
      observation({ pool, token, blockNumber: 102, remaining: remaining - 1 }) as never,
      ctx(client),
      {},
      false,
    ), null, `retry too early remaining=${remaining}`);
    const retry = await launchModule(
      observation({ pool, token, blockNumber: retryBlock, remaining: remaining - (retryBlock - 101) }) as never,
      ctx(client),
      {},
      false,
    );
    assert.equal(retry !== null, expectRetry, `retry result remaining=${remaining}`);
  }
});

test("launch module exits immediately on confirmed net selling", async () => {
  const pool = addr(0x1701);
  const token = addr(0x2701);
  const reserves = postFirstBuyReserves(50_000, 1_050);
  const client = clientFor({
    pool,
    token,
    reserveX: reserves.usdcReserveUnits,
    reserveY: reserves.tokenReserveUnits,
    flowUnits: -1_050_000_000n,
    heldUnits: 2n * 10n ** 21n,
    quoteOut: 8_000n * 1_000_000n,
  });
  const out = await launchModule(
    observation({ pool, token, blockNumber: 101 }) as never,
    ctx(client),
    {},
    false,
  );
  assert.ok(out, "expected sell-signal exit without a second tape");
  assert.equal((out.action as { reason?: unknown }).reason, "launch front-run exit");
});


test("launch module skips reads once the decide budget is already consumed", async () => {
  resetLaunchModuleForTest();
  const pool = addr(0x1601);
  const token = addr(0x2601);
  const client = {
    readContract: () => {
      throw new Error("must not read after the decide budget is consumed");
    },
  };
  const out = await launchModule(
    observation({ pool, token, blockNumber: 101 }) as never,
    ctx(client),
    {},
    false,
    Date.now() - 3_100,
  );
  assert.equal(out, null);
});

test("launch module persists a pending exit across a worker restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "at-launch-state-"));
  const oldDir = process.env.ERIS_AGENT_STATE_DIR;
  process.env.ERIS_AGENT_STATE_DIR = dir;
  try {
    resetLaunchModuleForTest();
    const pool = addr(0x1702);
    const token = addr(0x2702);
    const reserves = postFirstBuyReserves(50_000, 1_050);
    const client = clientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 0n,
      heldUnits: 2n * 10n ** 21n,
      quoteOut: 8_000n * 1_000_000n,
    });
    const first = await launchModule(
      observation({ pool, token, blockNumber: 101 }) as never,
      ctx(client),
      {},
      false,
    );
    assert.ok(first, "expected initial exit");
    resetLaunchModuleForTest();
    const second = await launchModule(
      observation({ pool, token, blockNumber: 102 }) as never,
      ctx(client),
      {},
      false,
    );
    assert.equal(second, null, "persisted exitSentBlock must suppress a duplicate exit");

    resetLaunchModuleForTest();
    const nextEpoch = await launchModule(
      { ...observation({ pool, token, blockNumber: 102 }), runId: "next-epoch" } as never,
      ctx(client),
      {},
      false,
    );
    assert.ok(nextEpoch, "a prior epoch's exit marker must not suppress this epoch's exit");
  } finally {
    if (oldDir === undefined) delete process.env.ERIS_AGENT_STATE_DIR;
    else process.env.ERIS_AGENT_STATE_DIR = oldDir;
    resetLaunchModuleForTest();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launch module fails closed when tape or quote reads fail", async () => {
  for (const failure of ["logs", "quote"] as const) {
    resetLaunchModuleForTest();
    const pool = addr(0x1400 + failure.length);
    const token = addr(0x2400 + failure.length);
    const reserves = postFirstBuyReserves(50_000, 1_050);
    const client = clientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 0n,
      heldUnits: 2n * 10n ** 21n,
      quoteOut: 8_000n * 1_000_000n,
      failLogs: failure === "logs",
      failQuote: failure === "quote",
    });
    const out = await launchModule(
      observation({ pool, token, blockNumber: 101 }) as never,
      ctx(client),
      {},
      false,
    );
    assert.equal(out, null, failure);
  }
});


test("launch module persists a pending entry across a worker restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "at-launch-state-"));
  const oldDir = process.env.ERIS_AGENT_STATE_DIR;
  process.env.ERIS_AGENT_STATE_DIR = dir;
  try {
    resetLaunchModuleForTest();
    const pool = addr(0x1500);
    const token = addr(0x2500);
    const reserves = postFirstBuyReserves(50_000, 1_050);
    const client = clientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 1_050_000_000n,
      heldUnits: 0n,
      quoteOut: 2n * 10n ** 21n,
    });
    const obs = observation({ pool, token, blockNumber: 101 }) as never;
    const first = await launchModule(obs, ctx(client), {}, false);
    assert.ok(first, "expected initial entry");

    resetLaunchModuleForTest();
    const second = await launchModule(obs, ctx(client), {}, false);
    assert.equal(second, null, "persisted entrySentBlock must suppress a duplicate entry");
  } finally {
    if (oldDir === undefined) delete process.env.ERIS_AGENT_STATE_DIR;
    else process.env.ERIS_AGENT_STATE_DIR = oldDir;
    resetLaunchModuleForTest();
    rmSync(dir, { recursive: true, force: true });
  }
});


function conversionClientFor(args: {
  pool: Address;
  token: Address;
  reserveX: bigint;
  reserveY: bigint;
  flowUnits: bigint;
  wethQuoteUnits?: bigint;
  wethQuoteBpsOfFair?: number;
  failWethQuote?: boolean;
  wbtcQuoteUnits?: bigint;
  failWbtcQuote?: boolean;
}) {
  const base = clientFor({
    pool: args.pool,
    token: args.token,
    reserveX: args.reserveX,
    reserveY: args.reserveY,
    flowUnits: args.flowUnits,
  });
  return {
    ...base,
    async simulateContract(sim: {
      args?: readonly unknown[];
    }) {
      const params = sim.args?.[0] as { tokenIn?: Address; amountIn?: bigint } | undefined;
      if (params?.tokenIn?.toLowerCase() === WETH.toLowerCase()) {
        if (args.failWethQuote) throw new Error("conversion quote unavailable");
        const proportional = args.wethQuoteBpsOfFair === undefined || params.amountIn === undefined
          ? undefined
          : (params.amountIn * 3_000n * 1_000_000n * BigInt(args.wethQuoteBpsOfFair)) / (10n ** 18n * 10_000n);
        return { result: [args.wethQuoteUnits ?? proportional ?? 12_000n * 1_000_000n] };
      }
      if (WBTC && params?.tokenIn?.toLowerCase() === WBTC.toLowerCase()) {
        if (args.failWbtcQuote) throw new Error("wbtc conversion quote unavailable");
        return { result: [args.wbtcQuoteUnits ?? 12_000n * 1_000_000n] };
      }
      return { result: [10n ** 21n] };
    },
  };
}

function conversionObservation(args: {
  pool: Address;
  token: Address;
  usdcUnits: bigint;
  wethWei: bigint;
  wbtcUnits?: bigint;
}) {
  const obs = observation({
    pool: args.pool,
    token: args.token,
    blockNumber: 101,
    usdcUnits: args.usdcUnits,
  }) as Record<string, unknown>;
  obs.balances = {
    usdcUnits: args.usdcUnits.toString(),
    wethWei: args.wethWei.toString(),
  };
  obs.baseBalances = args.wbtcUnits === undefined ? {} : { WBTC: args.wbtcUnits.toString() };
  obs.baseDecimals = { WETH: 18, WBTC: 8 };
  obs.fairPricesUsd = { WETH: 3_000, WBTC: 60_000 };
  obs.protocols = {
    uniswap: {
      pool: {
        pair: "WETH/USDC",
        fee: 3000,
        priceUsdcPerWeth: 3000,
        tick: 0,
        tickSpacing: 60,
      },
      positions: [],
    },
  };
  return obs;
}

test("launch module prepends a sized WETH conversion when USDC is the binding constraint", async () => {
  const pool = addr(0x1601);
  const token = addr(0x2601);
  const reserves = postFirstBuyReserves(50_000, 1_050);
  const out = await launchModule(
    conversionObservation({
      pool,
      token,
      usdcUnits: 5_000n * 1_000_000n,
      wethWei: 4n * ONE,
    }) as never,
    ctx(conversionClientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 1_050_000_000n,
    })),
    {},
    false,
  );
  assert.ok(out, "expected a conversion-funded launch entry");
  assert.match(out.reason, /convert=\$/);
  const txs = (out.action as { txs: Array<{ to: Address; data: Hex }> }).txs;
  assert.equal(txs.length, 4);
  assert.equal(txs[0].to.toLowerCase(), WETH.toLowerCase());
  assert.notEqual(txs[1].to.toLowerCase(), WETH.toLowerCase());
  const totalLaunchIn = swapArgsOf({ txs: txs.slice(2) }).amountIn;
  assert.ok(totalLaunchIn > 5_000n * 1_000_000n, `entry exceeds cash USDC: ${totalLaunchIn}`);
});

test("launch module does not convert WETH when cash USDC already funds the EV allocation", async () => {
  const pool = addr(0x1602);
  const token = addr(0x2602);
  const reserves = postFirstBuyReserves(50_000, 1_050);
  const out = await launchModule(
    conversionObservation({
      pool,
      token,
      usdcUnits: 25_000n * 1_000_000n,
      wethWei: 4n * ONE,
    }) as never,
    ctx(conversionClientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 1_050_000_000n,
    })),
    {},
    false,
  );
  assert.ok(out, "expected a launch entry");
  assert.doesNotMatch(out.reason, /convert=/);
  const txs = (out.action as { txs: Array<{ to: Address }> }).txs;
  assert.equal(txs[0].to.toLowerCase(), USDC.toLowerCase());
});

test("launch module falls back to cash-only sizing when the WETH conversion quote fails", async () => {
  const pool = addr(0x1603);
  const token = addr(0x2603);
  const reserves = postFirstBuyReserves(50_000, 1_050);
  const out = await launchModule(
    conversionObservation({
      pool,
      token,
      usdcUnits: 5_000n * 1_000_000n,
      wethWei: 4n * ONE,
    }) as never,
    ctx(conversionClientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 1_050_000_000n,
      failWethQuote: true,
    })),
    {},
    false,
  );
  assert.ok(out, "cash-only entry should survive a conversion quote failure");
  assert.doesNotMatch(out.reason, /convert=/);
  const txs = (out.action as { txs: Array<{ to: Address }> }).txs;
  assert.equal(txs[0].to.toLowerCase(), USDC.toLowerCase());
  assert.ok(amountInOf(out.action) <= 5_000n * 1_000_000n);
});

test("launch module ignores dust WETH instead of paying conversion gas", async () => {
  const pool = addr(0x1604);
  const token = addr(0x2604);
  const reserves = postFirstBuyReserves(50_000, 1_050);
  const out = await launchModule(
    conversionObservation({
      pool,
      token,
      usdcUnits: 5_000n * 1_000_000n,
      wethWei: ONE / 20n,
    }) as never,
    ctx(conversionClientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 1_050_000_000n,
    })),
    {},
    false,
  );
  assert.ok(out, "expected cash-only launch entry");
  assert.doesNotMatch(out.reason, /convert=/);
  const txs = (out.action as { txs: Array<{ to: Address }> }).txs;
  assert.equal(txs[0].to.toLowerCase(), USDC.toLowerCase());
});


test("launch module rescales the WETH conversion once when the first quote is short", async () => {
  const pool = addr(0x1605);
  const token = addr(0x2605);
  const reserves = postFirstBuyReserves(50_000, 1_050);
  const baseClient = conversionClientFor({
    pool,
    token,
    reserveX: reserves.usdcReserveUnits,
    reserveY: reserves.tokenReserveUnits,
    flowUnits: 1_050_000_000n,
  });
  let conversionQuotes = 0;
  const client = {
    ...baseClient,
    async simulateContract(sim: { args?: readonly unknown[] }) {
      const params = sim.args?.[0] as { tokenIn?: Address } | undefined;
      if (params?.tokenIn?.toLowerCase() === WETH.toLowerCase()) {
        conversionQuotes += 1;
        return { result: [conversionQuotes === 1 ? 10n : 12_000n * 1_000_000n] };
      }
      return { result: [10n ** 21n] };
    },
  };
  const out = await launchModule(
    conversionObservation({
      pool,
      token,
      usdcUnits: 5_000n * 1_000_000n,
      wethWei: 4n * ONE,
    }) as never,
    ctx(client),
    {},
    false,
  );
  assert.ok(out, "expected a conversion-funded launch entry");
  assert.equal(conversionQuotes, 2);
  assert.match(out.reason, /convert=\$/);
});

test("launch module falls back to cash sizing when even the scaled WETH quote is short", async () => {
  const pool = addr(0x1606);
  const token = addr(0x2606);
  const reserves = postFirstBuyReserves(50_000, 1_050);
  const out = await launchModule(
    conversionObservation({
      pool,
      token,
      usdcUnits: 5_000n * 1_000_000n,
      wethWei: 4n * ONE,
    }) as never,
    ctx(conversionClientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 1_050_000_000n,
      wethQuoteUnits: 10n,
    })),
    {},
    false,
  );
  assert.ok(out, "cash-only entry should survive an insufficient conversion quote");
  assert.doesNotMatch(out.reason, /convert=/);
  assert.ok(amountInOf(out.action) <= 5_000n * 1_000_000n);
});


test("launch module can use liquid WBTC when WETH is absent", async () => {
  const pool = addr(0x1607);
  const token = addr(0x2607);
  const reserves = postFirstBuyReserves(50_000, 1_050);
  const out = await launchModule(
    conversionObservation({
      pool,
      token,
      usdcUnits: 5_000n * 1_000_000n,
      wethWei: 0n,
      wbtcUnits: 20_000_000n, // 0.2 WBTC = $12k in this fixture
    }) as never,
    ctx(conversionClientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 1_050_000_000n,
    })),
    {},
    false,
  );
  assert.ok(out, "expected a WBTC-conversion-funded launch entry");
  assert.match(out.reason, /convert=\$/);
  const txs = (out.action as { txs: Array<{ to: Address }> }).txs;
  assert.equal(txs.length, 4);
  assert.equal(txs[0].to.toLowerCase(), WBTC.toLowerCase());
  assert.ok(swapArgsOf({ txs: txs.slice(2) }).amountIn > 5_000n * 1_000_000n);
});

test("launch module combines partial WETH coverage with WBTC", async () => {
  const pool = addr(0x1608);
  const token = addr(0x2608);
  const reserves = postFirstBuyReserves(50_000, 1_050);
  const out = await launchModule(
    conversionObservation({
      pool,
      token,
      usdcUnits: 5_000n * 1_000_000n,
      wethWei: ONE / 2n, // $1.5k
      wbtcUnits: 20_000_000n, // $12k
    }) as never,
    ctx(conversionClientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 1_050_000_000n,
      wethQuoteUnits: 1_500n * 1_000_000n,
    })),
    {},
    false,
  );
  assert.ok(out, "expected a combined conversion-funded launch entry");
  const txs = (out.action as { txs: Array<{ to: Address }> }).txs;
  assert.equal(txs.length, 6);
  assert.equal(txs[0].to.toLowerCase(), WETH.toLowerCase());
  assert.equal(txs[2].to.toLowerCase(), WBTC.toLowerCase());
  assert.ok(swapArgsOf({ txs: txs.slice(4) }).amountIn > 5_000n * 1_000_000n);
});

test("launch module rejects conversion quotes that sell inventory far below fair", async () => {
  const pool = addr(0x1609);
  const token = addr(0x2609);
  const reserves = postFirstBuyReserves(50_000, 1_050);
  const out = await launchModule(
    conversionObservation({
      pool,
      token,
      usdcUnits: 5_000n * 1_000_000n,
      wethWei: 4n * ONE,
    }) as never,
    ctx(conversionClientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 1_050_000_000n,
      wethQuoteUnits: 5_000n * 1_000_000n,
    })),
    {},
    false,
  );
  assert.ok(out, "cash-only entry should survive a below-fair conversion quote");
  assert.doesNotMatch(out.reason, /convert=/);
  assert.ok(amountInOf(out.action) <= 5_000n * 1_000_000n);
});


test("launch module does not let low-marginal-value WBTC inventory suppress a profitable WETH conversion", async () => {
  const pool = addr(0x1610);
  const token = addr(0x2610);
  const reserves = postFirstBuyReserves(50_000, 1_050);
  const out = await launchModule(
    conversionObservation({
      pool,
      token,
      usdcUnits: 5_000n * 1_000_000n,
      wethWei: 4n * ONE,
      wbtcUnits: 100_000_000n, // 1 WBTC = $60k, enough to make all-in conversion unattractive
    }) as never,
    ctx(conversionClientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 1_050_000_000n,
    })),
    {},
    false,
  );
  assert.ok(out, "expected the profitable WETH conversion to survive the larger WBTC balance");
  assert.match(out.reason, /convert=\$/);
  const txs = (out.action as { txs: Array<{ to: Address }> }).txs;
  assert.equal(txs[0].to.toLowerCase(), WETH.toLowerCase());
});


test("launch module keeps a profitable WETH conversion when the WBTC quote fails", async () => {
  const pool = addr(0x1611);
  const token = addr(0x2611);
  const reserves = postFirstBuyReserves(50_000, 1_050);
  const out = await launchModule(
    conversionObservation({
      pool,
      token,
      usdcUnits: 5_000n * 1_000_000n,
      wethWei: 4n * ONE,
      wbtcUnits: 20_000_000n,
    }) as never,
    ctx(conversionClientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 1_050_000_000n,
      failWbtcQuote: true,
    })),
    {},
    false,
  );
  assert.ok(out, "WBTC quote failure must not discard the WETH conversion");
  assert.match(out.reason, /convert=\$/);
  const txs = (out.action as { txs: Array<{ to: Address }> }).txs;
  assert.equal(txs.length, 4);
  assert.equal(txs[0].to.toLowerCase(), WETH.toLowerCase());
});


test("launch module accepts a slightly below-fair conversion when wave EV covers the execution cost", async () => {
  const pool = addr(0x1612);
  const token = addr(0x2612);
  const reserves = postFirstBuyReserves(50_000, 1_050);
  const out = await launchModule(
    conversionObservation({
      pool,
      token,
      usdcUnits: 5_000n * 1_000_000n,
      wethWei: 4n * ONE,
    }) as never,
    ctx(conversionClientFor({
      pool,
      token,
      reserveX: reserves.usdcReserveUnits,
      reserveY: reserves.tokenReserveUnits,
      flowUnits: 1_050_000_000n,
      wethQuoteBpsOfFair: 9_700,
    })),
    {},
    false,
  );
  assert.ok(out, "high-EV wave should survive a moderately costly conversion");
  assert.match(out.reason, /convert=\$/);
});
