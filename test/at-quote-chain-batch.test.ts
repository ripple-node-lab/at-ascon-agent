import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  maxUint256,
  parseAbi,
  type Address,
  type Hex,
} from "viem";

import { AAVE, BALANCER, TOKENS, UNISWAP } from "@eris/sdk/constants.js";
import {
  FLASH_QUOTE_BATCH_ADDR,
  FLASH_QUOTE_BATCH_RUNTIME,
} from "../example/agents/band-taker/flash-quote-batch.js";
import {
  amountWordOffset,
  QUOTE_CHAIN_BATCH_ADDR,
  QUOTE_CHAIN_BATCH_RUNTIME,
  QUOTE_CHAIN_CALL_GAS,
  QUOTE_CHAINS_PER_CALL,
  runQuoteChains,
  type QuoteChain,
} from "../example/agents/at/lib/quote-chain-batch.js";
import {
  flashCrossVenueAction,
  inventorySweepAction,
  resetFlashCrossVenueForTest,
} from "../example/agents/at/lib/flash-cross-venue.js";

const quoteChainBatchAbi = parseAbi([
  "function run((address buyTarget, bytes buyData, address sellTarget, bytes sellData, uint256 sellAmountOffset, uint256 slippageBps)[] chains) returns (bool[] oks, uint256[] baseOuts, uint256[] usdcOuts)",
]);
const flashExecutorAbi = parseAbi([
  "function run((address target, bytes data)[] calls, uint256 amount, address profitToken, uint256 minProfit, address[] sweepTokens)",
]);
const sweepExecutorAbi = parseAbi([
  "function execute((address target, bytes data)[] calls, address pullToken, uint256 pullAmount, address profitToken, uint256 minProfit, address[] sweepTokens) returns (bool ok, uint256 profit)",
]);
const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);
const curveAbi = parseAbi([
  "function get_dy(uint256 i, uint256 j, uint256 dx) view returns (uint256)",
]);
const balancerQueriesAbi = parseAbi([
  "function querySwap((bytes32 poolId, uint8 kind, address assetIn, address assetOut, uint256 amount, bytes userData) singleSwap, (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds) returns (uint256)",
]);
const AGENT = "0x000000000000000000000000000000000000beef" as Address;
const FLASH_EXECUTOR = "0x000000000000000000000000000000000000dead" as Address;
const SWEEP_EXECUTOR = "0x000000000000000000000000000000000000cafe" as Address;
const USDC = TOKENS.USDC.address;
const WETH = TOKENS.WETH.address;
const USDC_SCALE = 1_000_000n;
const BASE_SCALE = 10n ** 12n;
const FLASH_SIZES = [10_000, 15_000, 20_000, 25_000, 35_000, 50_000];
const SWEEP_SIZES = [800, 1_600, 3_200, 5_000, 10_000];
const FLASH_LEGACY_SIZES = [10_000, 25_000, 50_000];
const SWEEP_LEGACY_SIZES = [800, 3_200, 10_000];
const FLASH_BUFFER_BPS = 20n;
const SWEEP_BUFFER_BPS = 10n;
const originalBatchSetting = process.env.ASCON_FLASH_QUOTE_BATCH;
const originalStateDir = process.env.ERIS_AGENT_STATE_DIR;
let stateDir: string | null = null;

type BatchChainArg = {
  buyTarget: Address;
  buyData: Hex;
  sellTarget: Address;
  sellData: Hex;
  sellAmountOffset: bigint;
  slippageBps: bigint;
};

type BatchCallArgs = {
  to: Address;
  data: Hex;
  gas?: bigint;
  stateOverride?: { address: Address; code: Hex }[];
};

type PricingOptions = {
  lane: "flash" | "sweep";
  profitUsdBySize?: Record<number, number>;
  profitUsdByBaseToken?: Record<string, Record<number, number>>;
  profitUsdByQuoteFunction?: Record<string, Record<number, number>>;
  failBatchCalls?: number[];
  revertBatchSizes?: number[];
  revertAllBatchChains?: boolean;
  hangBatch?: boolean;
  simulateError?: boolean;
  failSimulateCalls?: number[];
  simulateOks?: boolean[];
  flashPremiumBps?: bigint;
  allowance?: bigint;
};

test.beforeEach(() => {
  resetFlashCrossVenueForTest();
  process.env.ASCON_FLASH_QUOTE_BATCH = "1";
  stateDir = null;
});

test.afterEach(() => {
  resetFlashCrossVenueForTest();
  if (stateDir) rmSync(stateDir, { recursive: true, force: true });
  if (originalBatchSetting === undefined) delete process.env.ASCON_FLASH_QUOTE_BATCH;
  else process.env.ASCON_FLASH_QUOTE_BATCH = originalBatchSetting;
  if (originalStateDir === undefined) delete process.env.ERIS_AGENT_STATE_DIR;
  else process.env.ERIS_AGENT_STATE_DIR = originalStateDir;
});

function setExecutorState(t: TestContext): void {
  stateDir = mkdtempSync(join(tmpdir(), "at-quote-chain-batch-"));
  process.env.ERIS_AGENT_STATE_DIR = stateDir;
  writeFileSync(
    join(stateDir, "flash-executor.json"),
    JSON.stringify({ runId: "quote-test", address: FLASH_EXECUTOR }),
  );
  writeFileSync(
    join(stateDir, "sweep-executor.json"),
    JSON.stringify({ runId: "quote-test", address: SWEEP_EXECUTOR }),
  );
  t.after(() => {
    if (stateDir) rmSync(stateDir, { recursive: true, force: true });
    stateDir = null;
  });
}

async function primeSweepAllowanceReady(t: TestContext): Promise<void> {
  setExecutorState(t);
  const zeroProfits = Object.fromEntries(
    [...FLASH_SIZES, ...SWEEP_SIZES].map((size) => [size, 0]),
  );
  const prime = makePublicClient({ lane: "sweep", profitUsdBySize: zeroProfits });
  assert.equal(await runSweep(prime, 9), null);
}

function patchAmount(data: Hex, offset: bigint, amount: bigint): Hex {
  const start = 2 + Number(offset) * 2;
  const word = amount.toString(16).padStart(64, "0");
  return `${data.slice(0, start)}${word}${data.slice(start + 64)}` as Hex;
}

function quoteData(data: Hex): { functionName: string; args: readonly unknown[] } {
  for (const abi of [quoterAbi, curveAbi, balancerQueriesAbi]) {
    try {
      return decodeFunctionData({ abi, data }) as unknown as {
        functionName: string;
        args: readonly unknown[];
      };
    } catch {
      // Try the next supported venue ABI.
    }
  }
  throw new Error(`unsupported quote calldata ${data.slice(0, 10)}`);
}

function quoteInput(data: Hex): { tokenIn: Address; amountIn: bigint } {
  const decoded = quoteData(data);
  if (decoded.functionName === "quoteExactInputSingle") {
    const params = decoded.args[0] as { tokenIn: Address; amountIn: bigint };
    return { tokenIn: params.tokenIn, amountIn: params.amountIn };
  }
  if (decoded.functionName === "querySwap") {
    const single = decoded.args[0] as { assetIn: Address; amount: bigint };
    return { tokenIn: single.assetIn, amountIn: single.amount };
  }
  throw new Error(`unexpected quote function ${decoded.functionName}`);
}

function quoteBaseToken(data: Hex, fallback: Address = WETH): Address {
  const decoded = quoteData(data);
  if (decoded.functionName === "quoteExactInputSingle") {
    const params = decoded.args[0] as { tokenIn: Address; tokenOut: Address };
    return params.tokenIn.toLowerCase() === USDC.toLowerCase()
      ? params.tokenOut
      : params.tokenIn;
  }
  if (decoded.functionName === "querySwap") {
    const single = decoded.args[0] as { assetIn: Address; assetOut: Address };
    return single.assetIn.toLowerCase() === USDC.toLowerCase()
      ? single.assetOut
      : single.assetIn;
  }
  return fallback;
}

function matchingSize(amountBase: bigint, bufferBps?: bigint): number {
  const sizes = [...new Set([...FLASH_SIZES, ...SWEEP_SIZES])];
  const buffers = bufferBps === undefined ? [10n, 20n] : [bufferBps];
  for (const size of sizes) {
    const buyOut = (BigInt(size) * USDC_SCALE * BASE_SCALE) / 3_000n;
    for (const buffer of buffers) {
      const sellIn = (buyOut * (10_000n - buffer)) / 10_000n;
      if (sellIn === amountBase) return size;
    }
  }
  throw new Error(`unmatched sell amount ${amountBase}`);
}

function expectedSellAmounts(sizes: readonly number[], bufferBps: bigint): bigint[] {
  return sizes.map((size) => {
    const baseOut = (BigInt(size) * USDC_SCALE * BASE_SCALE) / 3_000n;
    return (baseOut * (10_000n - bufferBps)) / 10_000n;
  });
}

function quoteResult(
  data: Hex,
  options: PricingOptions,
  bufferBps?: bigint,
  baseToken: Address = quoteBaseToken(data),
): bigint {
  const decoded = quoteData(data);
  const profitForSize = (size: number) =>
    options.profitUsdByQuoteFunction?.[decoded.functionName]?.[size] ??
    options.profitUsdByBaseToken?.[baseToken.toLowerCase()]?.[size] ??
    options.profitUsdBySize?.[size] ??
    size / 1_000 * 3;
  if (decoded.functionName === "quoteExactInputSingle") {
    const params = decoded.args[0] as { tokenIn: Address; amountIn: bigint };
    if (params.tokenIn.toLowerCase() === USDC.toLowerCase()) {
      return (params.amountIn * BASE_SCALE) / 3_000n;
    }
    const size = matchingSize(params.amountIn, bufferBps);
    const profit = profitForSize(size);
    return BigInt(size) * USDC_SCALE + BigInt(Math.round(profit * 1_000_000));
  }
  if (decoded.functionName === "querySwap") {
    const single = decoded.args[0] as { assetIn: Address; amount: bigint };
    if (single.assetIn.toLowerCase() === USDC.toLowerCase()) {
      return (single.amount * BASE_SCALE) / 3_000n;
    }
    const size = matchingSize(single.amount, bufferBps);
    const profit = profitForSize(size);
    return BigInt(size) * USDC_SCALE + BigInt(Math.round(profit * 1_000_000));
  }
  throw new Error(`unexpected quote function ${decoded.functionName}`);
}

function encodeBatchReply(
  oks: readonly boolean[],
  baseOuts: readonly bigint[],
  usdcOuts: readonly bigint[],
): Hex {
  return encodeFunctionResult({
    abi: quoteChainBatchAbi,
    functionName: "run",
    result: [oks, baseOuts, usdcOuts] as never,
  });
}

function makePublicClient(options: PricingOptions) {
  const quoteReads: string[] = [];
  const quoteReadTargets: Array<{
    address: Address;
    functionName: string;
    baseToken: Address;
    tokenIn: Address;
  }> = [];
  const legacySellAmounts: bigint[] = [];
  const batchCalls: BatchCallArgs[] = [];
  const batchSellAmounts: bigint[] = [];
  const batchSlippageBps: bigint[] = [];
  const events: string[] = [];
  let simulateArgs: Record<string, unknown> | null = null;
  let simulateCallCount = 0;

  const publicClient = {
    async readContract({ address, functionName, args }: {
      address: Address;
      functionName: string;
      args?: readonly unknown[];
    }) {
      if (functionName === "owner") return AGENT;
      if (functionName === "aavePool") return AAVE.Pool;
      if (functionName === "usdc") return USDC;
      if (functionName === "FLASHLOAN_PREMIUM_TOTAL") return options.flashPremiumBps ?? 0n;
      if (functionName === "allowance") return options.allowance ?? maxUint256;
      if (functionName === "quoteExactInputSingle" || functionName === "querySwap") {
        quoteReads.push(functionName);
        const data = functionName === "quoteExactInputSingle"
          ? encodeFunctionData({
              abi: quoterAbi,
              functionName,
              args: args as never,
            })
          : encodeFunctionData({
              abi: balancerQueriesAbi,
              functionName,
              args: args as never,
            });
        const input = quoteInput(data);
        const baseToken = quoteBaseToken(data);
        quoteReadTargets.push({ address, functionName, baseToken, tokenIn: input.tokenIn });
        if (input.tokenIn.toLowerCase() !== USDC.toLowerCase()) {
          legacySellAmounts.push(input.amountIn);
        }
        const out = quoteResult(data, options, undefined, baseToken);
        return functionName === "quoteExactInputSingle" ? [out, 0n, 0, 0n] : out;
      }
      throw new Error(`unexpected read ${functionName}`);
    },
    async call(args: BatchCallArgs) {
      const callIndex = batchCalls.length;
      batchCalls.push(args);
      events.push("batch");
      if (options.hangBatch) return new Promise<{ data?: Hex }>(() => undefined);
      if (options.failBatchCalls?.includes(callIndex)) throw new Error("batch transport failed");
      const { args: decodedArgs } = decodeFunctionData({
        abi: quoteChainBatchAbi,
        data: args.data,
      });
      const chains = decodedArgs[0] as unknown as BatchChainArg[];
      const oks: boolean[] = [];
      const baseOuts: bigint[] = [];
      const usdcOuts: bigint[] = [];
      for (const chain of chains) {
        batchSlippageBps.push(chain.slippageBps);
        const baseToken = quoteBaseToken(chain.buyData);
        const buyOut = quoteResult(chain.buyData, options, chain.slippageBps, baseToken);
        const sellIn = (buyOut * (10_000n - chain.slippageBps)) / 10_000n;
        const patchedSellData = patchAmount(chain.sellData, chain.sellAmountOffset, sellIn);
        batchSellAmounts.push(quoteInput(patchedSellData).amountIn);
        const sellOut = quoteResult(patchedSellData, options, chain.slippageBps, baseToken);
        const buy = quoteData(chain.buyData);
        const buyParams = buy.functionName === "quoteExactInputSingle"
          ? buy.args[0] as { amountIn: bigint }
          : null;
        const inputSize = buyParams ? Number(buyParams.amountIn / USDC_SCALE) : -1;
        const reverted = options.revertAllBatchChains ||
          options.revertBatchSizes?.includes(inputSize);
        oks.push(!reverted && buyOut > 0n && sellOut > 0n);
        baseOuts.push(reverted ? 0n : buyOut);
        usdcOuts.push(reverted ? 0n : sellOut);
      }
      return { data: encodeBatchReply(oks, baseOuts, usdcOuts) };
    },
    async getBlock() {
      return { timestamp: 1_000n, baseFeePerGas: 0n };
    },
    async simulateContract(args: Record<string, unknown>) {
      events.push("simulate");
      simulateArgs = args;
      const simulateIndex = simulateCallCount++;
      if (options.simulateError || options.failSimulateCalls?.includes(simulateIndex)) {
        throw new Error("simulation reverted");
      }
      return { result: [options.simulateOks?.[simulateIndex] ?? true, 0n] };
    },
  };

  return {
    publicClient,
    quoteReads,
    quoteReadTargets,
    legacySellAmounts,
    batchCalls,
    batchSellAmounts,
    batchSlippageBps,
    events,
    get simulateArgs() { return simulateArgs; },
  };
}

function flashViews(count = 1) {
  return Array.from({ length: count }, () => ({
    base: "WETH",
    fair: 3_000,
    baseBalanceWei: "0",
    baseDecimals: 18,
    venues: [
      { protocol: "uniswap", swapType: "swap", price: 3_000, feeBps: 0 },
      { protocol: "balancer", swapType: "balancerSwap", price: 3_300, feeBps: 0 },
    ],
  }));
}

type SweepProtocol = "uniswap" | "balancer";

function sweepCandidateView(
  base: "WETH",
  cheap: SweepProtocol,
  rich: SweepProtocol,
  spreadBps: number,
) {
  const swapTypes: Record<SweepProtocol, string> = {
    uniswap: "swap",
    balancer: "balancerSwap",
  };
  return {
    base,
    fair: 3_000,
    baseBalanceWei: "0",
    baseDecimals: 18,
    venues: [
      { protocol: cheap, swapType: swapTypes[cheap], price: 3_000, feeBps: 0 },
      {
        protocol: rich,
        swapType: swapTypes[rich],
        price: 3_000 * (1 + spreadBps / 10_000),
        feeBps: 0,
      },
    ],
  };
}

function sweepBatchChains(client: ReturnType<typeof makePublicClient>): BatchChainArg[] {
  return client.batchCalls.flatMap(({ data }) => {
    const { args } = decodeFunctionData({ abi: quoteChainBatchAbi, data });
    return args[0] as unknown as BatchChainArg[];
  });
}

function sweepBatchRoute(chain: BatchChainArg): string {
  return `${quoteData(chain.buyData).functionName}->${quoteData(chain.sellData).functionName}`;
}

function flashObservation(round = 10) {
  return {
    runId: "quote-test",
    round,
    enabledProtocols: ["aave"],
    fairPriceUsdcPerWeth: 3_000,
    blocksRemaining: 100,
    protocols: { aave: { poolLiquidity: { USDC: (1_000_000n * USDC_SCALE).toString() } } },
    limits: { defaultPriorityFeePerGasWei: "1" },
    competition: { maxCompetitorPriorityFeeWei: "0" },
  };
}

function sweepObservation(round = 10) {
  return {
    runId: "quote-test",
    round,
    fairPriceUsdcPerWeth: 3_000,
    blocksRemaining: 100,
    balances: { usdcUnits: (100_000n * USDC_SCALE).toString() },
    limits: { defaultPriorityFeePerGasWei: "1" },
    competition: { maxCompetitorPriorityFeeWei: "0" },
  };
}

async function runFlash(
  client: ReturnType<typeof makePublicClient>,
  round = 10,
  signals: Record<string, number> = {},
  views = flashViews(),
  obsPatch: Record<string, unknown> = {},
) {
  return flashCrossVenueAction(
    { ...flashObservation(round), ...obsPatch } as never,
    { address: AGENT, publicClient: client.publicClient, log: () => undefined } as never,
    views as never,
    signals,
    false,
    () => 1n,
  );
}

async function runSweep(
  client: ReturnType<typeof makePublicClient>,
  round = 10,
  signals: Record<string, number> = {},
  bid: (profitUsdc: number, gasUnits?: bigint) => bigint = () => 1n,
  views = flashViews(),
) {
  return inventorySweepAction(
    sweepObservation(round) as never,
    { address: AGENT, publicClient: client.publicClient, log: () => undefined } as never,
    views as never,
    signals,
    false,
    (_obs, profitUsdc, _fair, _signals, gasUnits) => bid(profitUsdc, gasUnits),
  );
}

function decodeFlashAction(out: Awaited<ReturnType<typeof runFlash>>) {
  assert.ok(out);
  const action = out.action as { type: string; txs: Array<{ data: Hex }> };
  assert.equal(action.type, "rawBundle");
  return decodeFunctionData({ abi: flashExecutorAbi, data: action.txs[0].data });
}

function decodeSweepAction(out: Awaited<ReturnType<typeof runSweep>>) {
  assert.ok(out);
  const action = out.action as { type: string; txs: Array<{ data: Hex }> };
  assert.equal(action.type, "rawBundle");
  return decodeFunctionData({ abi: sweepExecutorAbi, data: action.txs[0].data });
}

function encodedQuote(
  abi: typeof quoterAbi | typeof curveAbi | typeof balancerQueriesAbi,
  functionName: "quoteExactInputSingle" | "get_dy" | "querySwap",
  args: readonly unknown[],
): Hex {
  return encodeFunctionData({ abi, functionName, args: args as never });
}

function quoteBatchChain(index: number): QuoteChain {
  const marker = `0x${BigInt(index).toString(16).padStart(64, "0")}` as Hex;
  return {
    buy: { to: UNISWAP.quoterV2 as Address, data: marker },
    sell: { to: BALANCER.queries as Address, data: "0x1234" },
    sellAmountOffset: 68n,
  };
}

test("amountWordOffset finds and patches the supported quote-call amount words", () => {
  const quoterEncode = (amountIn: bigint) => encodedQuote(quoterAbi, "quoteExactInputSingle", [{
    tokenIn: USDC,
    tokenOut: WETH,
    amountIn,
    fee: 500,
    sqrtPriceLimitX96: 0n,
  }]);
  const curveEncode = (amountIn: bigint) => encodedQuote(curveAbi, "get_dy", [0n, 1n, amountIn]);
  const balancerEncode = (amountIn: bigint) => encodedQuote(
    balancerQueriesAbi,
    "querySwap",
    [
      {
        poolId: `0x${"11".repeat(32)}`,
        kind: 0,
        assetIn: USDC,
        assetOut: WETH,
        amount: amountIn,
        userData: "0x",
      },
      {
        sender: "0x0000000000000000000000000000000000000000",
        fromInternalBalance: false,
        recipient: "0x0000000000000000000000000000000000000000",
        toInternalBalance: false,
      },
    ],
  );

  const replacements = 98_765_432_100n;
  const quoterOffset = amountWordOffset(quoterEncode);
  assert.equal(quoterOffset, 68n);
  assert.equal(
    (decodeFunctionData({
      abi: quoterAbi,
      data: patchAmount(quoterEncode(1n), quoterOffset!, replacements),
    }).args[0] as { amountIn: bigint }).amountIn,
    replacements,
  );

  const curveOffset = amountWordOffset(curveEncode);
  assert.equal(curveOffset, 68n);
  assert.equal(
    decodeFunctionData({
      abi: curveAbi,
      data: patchAmount(curveEncode(1n), curveOffset!, replacements),
    }).args[2],
    replacements,
  );

  const balancerOffset = amountWordOffset(balancerEncode);
  assert.equal(balancerOffset, 292n);
  assert.equal(
    (decodeFunctionData({
      abi: balancerQueriesAbi,
      data: patchAmount(balancerEncode(1n), balancerOffset!, replacements),
    }).args[0] as { amount: bigint }).amount,
    replacements,
  );
});

test("amountWordOffset rejects encoders without one aligned amount word", () => {
  const validLength = `0x${"00".repeat(68)}` as Hex;
  assert.equal(amountWordOffset(() => { throw new Error("encoder failed"); }), null);
  assert.equal(amountWordOffset(() => validLength), null);
  assert.equal(
    amountWordOffset((amount) => {
      const bytes = "00".repeat(68).split("");
      bytes[62] = amount === 1n ? "1" : "2";
      bytes[130] = amount === 1n ? "1" : "2";
      return `0x${bytes.join("")}` as Hex;
    }),
    null,
  );
  assert.equal(amountWordOffset((amount) => `0x${"00".repeat(amount === 1n ? 68 : 69)}` as Hex), null);
  assert.equal(
    amountWordOffset((amount) => `0x${"00".repeat(31)}${amount.toString(16).padStart(2, "0")}${"00".repeat(36)}` as Hex),
    null,
  );
});

test("at quote-chain batch pins the band-taker runtime and address", () => {
  assert.equal(QUOTE_CHAIN_BATCH_RUNTIME, FLASH_QUOTE_BATCH_RUNTIME);
  assert.equal(QUOTE_CHAIN_BATCH_ADDR, FLASH_QUOTE_BATCH_ADDR);
});

test("runQuoteChains handles empty input, chunking, order, and bounded state-override calls", async () => {
  let calls = 0;
  const callSizes: number[] = [];
  const pc = {
    async call(args: BatchCallArgs) {
      calls++;
      assert.equal(args.to, QUOTE_CHAIN_BATCH_ADDR);
      assert.equal(args.gas, QUOTE_CHAIN_CALL_GAS);
      assert.ok(args.gas! <= 10_000_000n);
      assert.deepEqual(args.stateOverride, [
        { address: QUOTE_CHAIN_BATCH_ADDR, code: QUOTE_CHAIN_BATCH_RUNTIME },
      ]);
      const decoded = decodeFunctionData({ abi: quoteChainBatchAbi, data: args.data });
      const chains = decoded.args[0] as unknown as BatchChainArg[];
      callSizes.push(chains.length);
      const values = chains.map((chain) => BigInt(chain.buyData));
      return {
        data: encodeBatchReply(
          chains.map(() => true),
          values,
          values.map((value) => value * 10n),
        ),
      };
    },
  };

  const empty = await runQuoteChains(pc, [], 20n);
  assert.deepEqual(empty, { outcomes: [], failedCalls: 0, calls: 0 });
  assert.equal(calls, 0);

  const chains = Array.from({ length: 13 }, (_, i) => quoteBatchChain(i + 1));
  const result = await runQuoteChains(pc, chains, 20n, QUOTE_CHAINS_PER_CALL);
  assert.equal(result.calls, 3);
  assert.equal(result.failedCalls, 0);
  assert.deepEqual(callSizes, [6, 6, 1]);
  assert.deepEqual(
    result.outcomes.map((outcome) => outcome.ok ? outcome.baseOut : 0n),
    Array.from({ length: 13 }, (_, i) => BigInt(i + 1)),
  );
  assert.equal(calls, 3);
});

test("runQuoteChains isolates a failed chunk and records whole-call failures", async () => {
  let calls = 0;
  const pc = {
    async call(args: BatchCallArgs) {
      const callIndex = calls++;
      const decoded = decodeFunctionData({ abi: quoteChainBatchAbi, data: args.data });
      const chains = decoded.args[0] as unknown as BatchChainArg[];
      if (callIndex === 1) throw new Error("chunk failed");
      const values = chains.map((chain) => BigInt(chain.buyData));
      return {
        data: encodeBatchReply(
          chains.map(() => true),
          values,
          values.map((value) => value * 2n),
        ),
      };
    },
  };
  const result = await runQuoteChains(
    pc,
    Array.from({ length: 13 }, (_, i) => quoteBatchChain(i + 1)),
    20n,
    6,
  );
  assert.equal(result.calls, 3);
  assert.equal(result.failedCalls, 1);
  assert.deepEqual(
    result.outcomes.map((outcome) => outcome.ok ? outcome.baseOut : null),
    [1n, 2n, 3n, 4n, 5n, 6n, null, null, null, null, null, null, 13n],
  );
});

test("runQuoteChains treats malformed replies as failed calls, not per-chain reverts", async () => {
  const chains = [quoteBatchChain(1)];
  const malformed: Array<Hex | undefined> = [
    "0x",
    encodeBatchReply([true], [1n], []),
  ];
  for (const data of malformed) {
    const result = await runQuoteChains({ call: async () => ({ data }) }, chains, 20n);
    assert.equal(result.calls, 1);
    assert.equal(result.failedCalls, 1);
    assert.deepEqual(result.outcomes, [{ ok: false }]);
  }

  const perChainResults = [
    encodeBatchReply([false], [1n], [10n]),
    encodeBatchReply([true], [0n], [10n]),
    encodeBatchReply([true], [1n], [0n]),
  ];
  for (const data of perChainResults) {
    const result = await runQuoteChains({ call: async () => ({ data }) }, chains, 20n);
    assert.equal(result.failedCalls, 0);
    assert.deepEqual(result.outcomes, [{ ok: false }]);
  }

  let calls = 0;
  for (const slippageBps of [-1n, 10_000n]) {
    const result = await runQuoteChains({
      call: async () => {
        calls++;
        return { data: "0x" };
      },
    }, chains, slippageBps);
    assert.equal(result.calls, 0);
    assert.equal(result.failedCalls, 0);
    assert.deepEqual(result.outcomes, [{ ok: false }]);
  }
  assert.equal(calls, 0);
});

test("inventory sweep approval is unlimited so conversion volume cannot exhaust it", async (t) => {
  setExecutorState(t);
  const client = makePublicClient({ lane: "sweep", allowance: 0n });
  const out = await runSweep(client, 9);
  assert.equal(out?.action.type, "rawTx");
  if (out?.action.type !== "rawTx") throw new Error("expected approval rawTx");
  const decoded = decodeFunctionData({
    abi: parseAbi(["function approve(address spender, uint256 amount)"]),
    data: out.action.tx.data as Hex,
  });
  assert.equal(decoded.args[1], maxUint256);
});

test("flash batching and the legacy path produce the same old-ladder run arguments", async (t) => {
  setExecutorState(t);
  const batchClient = makePublicClient({ lane: "flash" });
  const batch = decodeFlashAction(await runFlash(batchClient));
  assert.equal(batchClient.batchCalls.length, 1);
  assert.equal(batchClient.quoteReads.length, 0);

  resetFlashCrossVenueForTest();
  process.env.ASCON_FLASH_QUOTE_BATCH = "0";
  const legacyClient = makePublicClient({ lane: "flash" });
  const legacy = decodeFlashAction(await runFlash(legacyClient));
  assert.equal(batchClient.batchCalls[0].to, QUOTE_CHAIN_BATCH_ADDR);
  assert.deepEqual(batchClient.batchSellAmounts, expectedSellAmounts(FLASH_SIZES, FLASH_BUFFER_BPS));
  assert.deepEqual(batchClient.batchSlippageBps, FLASH_SIZES.map(() => FLASH_BUFFER_BPS));
  assert.deepEqual(
    legacyClient.legacySellAmounts,
    expectedSellAmounts(FLASH_LEGACY_SIZES, FLASH_BUFFER_BPS),
  );
  assert.deepEqual(batch.args, legacy.args);
  assert.equal(batch.args[1], BigInt(50_000) * USDC_SCALE);
  assert.equal(legacy.args[3], batch.args[3]);
});

test("flash dispatches a more profitable inventory-covered 10k sweep", async (t) => {
  await primeSweepAllowanceReady(t);

  const profits = {
    10_000: 500,
    15_000: 100,
    20_000: 90,
    25_000: 80,
    35_000: 70,
    50_000: 60,
  };
  const client = makePublicClient({ lane: "flash", profitUsdBySize: profits });
  const signals: Record<string, number> = {};
  const out = await runFlash(client, 10, signals, flashViews(), {
    balances: { usdcUnits: (100_000n * USDC_SCALE).toString() },
  });
  assert.equal(decodeSweepAction(out).args[2], 10_000n * USDC_SCALE);
  assert.equal(signals.flashCoveredBySweep, 1);
  assert.deepEqual(
    client.batchSellAmounts,
    expectedSellAmounts(FLASH_SIZES, FLASH_BUFFER_BPS),
  );
});

test("the dispatched sweep uses the covered 10k inventory size", async (t) => {
  await primeSweepAllowanceReady(t);

  const profits = {
    10_000: 500,
    15_000: 100,
    20_000: 90,
    25_000: 80,
    35_000: 70,
    50_000: 60,
  };
  const flashClient = makePublicClient({ lane: "flash", profitUsdBySize: profits });
  const flashSignals: Record<string, number> = {};
  const out = await runFlash(flashClient, 10, flashSignals, flashViews(), {
    balances: { usdcUnits: (100_000n * USDC_SCALE).toString() },
  });
  assert.equal(flashSignals.flashCoveredBySweep, 1);
  const decoded = decodeSweepAction(out);
  assert.equal(decoded.args[2], 10_000n * USDC_SCALE);
});

test("the covered comparison adds back the exact flash premium before choosing", async (t) => {
  await primeSweepAllowanceReady(t);

  const client = makePublicClient({
    lane: "flash",
    flashPremiumBps: 5n,
    profitUsdBySize: {
      10_000: 30,
      15_000: 36.5,
      20_000: 20,
      25_000: 18,
      35_000: 15,
      50_000: 12,
    },
  });
  const signals: Record<string, number> = {};
  const out = await runFlash(client, 10, signals, flashViews(), {
    balances: { usdcUnits: (100_000n * USDC_SCALE).toString() },
  });
  assert.equal(decodeSweepAction(out).args[2], 15_000n * USDC_SCALE);
  assert.equal(signals.flashCoveredBySweep, 1);
});

test("a converted sweep reuses the flash route legs and slippage envelope", async (t) => {
  setExecutorState(t);
  const profits = {
    10_000: 500,
    15_000: 100,
    20_000: 90,
    25_000: 80,
    35_000: 70,
    50_000: 60,
  };
  const flashOnlyClient = makePublicClient({ lane: "flash", profitUsdBySize: profits });
  const flashOnly = await runFlash(flashOnlyClient, 10, {}, flashViews(), {
    balances: { usdcUnits: (100_000n * USDC_SCALE).toString() },
  });
  const flashCalls = decodeFlashAction(flashOnly).args[0] as unknown;

  resetFlashCrossVenueForTest();
  await primeSweepAllowanceReady(t);
  const coveredClient = makePublicClient({ lane: "flash", profitUsdBySize: profits });
  const coveredOut = await runFlash(coveredClient, 10, {}, flashViews(), {
    balances: { usdcUnits: (100_000n * USDC_SCALE).toString() },
  });
  const sweepCalls = decodeSweepAction(coveredOut).args[0] as unknown;
  const normalize = (calls: unknown) => JSON.stringify(calls)
    .toLowerCase()
    .replaceAll(FLASH_EXECUTOR.toLowerCase().slice(2), "0xexecutor")
    .replaceAll(SWEEP_EXECUTOR.toLowerCase().slice(2), "0xexecutor");
  assert.equal(normalize(sweepCalls), normalize(flashCalls));
});

test("the block after a converted sweep does not duplicate the in-flight route as flash", async (t) => {
  await primeSweepAllowanceReady(t);

  const profits = {
    10_000: 500,
    15_000: 100,
    20_000: 90,
    25_000: 80,
    35_000: 70,
    50_000: 60,
  };
  const client = makePublicClient({ lane: "flash", profitUsdBySize: profits });
  const first = await runFlash(client, 10, {}, flashViews(), {
    balances: { usdcUnits: (100_000n * USDC_SCALE).toString() },
  });
  assert.equal(decodeSweepAction(first).args[2], 10_000n * USDC_SCALE);

  const secondSignals: Record<string, number> = {};
  const second = await runFlash(client, 11, secondSignals, flashViews(), {
    balances: { usdcUnits: (100_000n * USDC_SCALE).toString() },
  });
  assert.equal(second, null);
  assert.equal(secondSignals.flashCoveredBySweep, undefined);
});

test("a covered 25k flash rung converts to inventory sweep when wallet capital is sufficient", async (t) => {
  await primeSweepAllowanceReady(t);

  const client = makePublicClient({
    lane: "flash",
    profitUsdBySize: {
      10_000: 100,
      15_000: 120,
      20_000: 140,
      25_000: 500,
      35_000: 90,
      50_000: 80,
    },
  });
  const signals: Record<string, number> = {};
  const out = await runFlash(client, 10, signals, flashViews(), {
    balances: { usdcUnits: (25_000n * USDC_SCALE).toString() },
  });
  assert.equal(decodeSweepAction(out).args[2], 25_000n * USDC_SCALE);
  assert.equal(signals.flashCoveredBySweep, 1);
});

test("a larger flash rung still fires when it beats the covered sweep plan", async (t) => {
  await primeSweepAllowanceReady(t);

  const profits = {
    10_000: 100,
    15_000: 90,
    20_000: 80,
    25_000: 600,
    35_000: 70,
    50_000: 60,
  };
  const client = makePublicClient({ lane: "flash", profitUsdBySize: profits });
  const signals: Record<string, number> = {};
  const out = await runFlash(client, 10, signals, flashViews(), {
    balances: { usdcUnits: (20_000n * USDC_SCALE).toString() },
  });
  assert.equal(decodeFlashAction(out).args[1], 25_000n * USDC_SCALE);
  assert.equal(signals.flashCoveredBySweep, undefined);
});

test("flash keeps the 10k rung when sweep approval is not ready or inventory is insufficient", async (t) => {
  setExecutorState(t);
  const profits = {
    10_000: 500,
    15_000: 100,
    20_000: 90,
    25_000: 80,
    35_000: 70,
    50_000: 60,
  };
  const unready = makePublicClient({ lane: "flash", profitUsdBySize: profits });
  const unreadyOut = await runFlash(unready, 10, {}, flashViews(), {
    balances: { usdcUnits: (100_000n * USDC_SCALE).toString() },
  });
  assert.equal(decodeFlashAction(unreadyOut).args[1], 10_000n * USDC_SCALE);
  assert.deepEqual(
    unready.batchSellAmounts,
    expectedSellAmounts(FLASH_SIZES, FLASH_BUFFER_BPS),
  );

  resetFlashCrossVenueForTest();
  await primeSweepAllowanceReady(t);
  const thinWallet = makePublicClient({ lane: "flash", profitUsdBySize: profits });
  const thinOut = await runFlash(thinWallet, 10, {}, flashViews(), {
    balances: { usdcUnits: (9_999n * USDC_SCALE).toString() },
  });
  assert.equal(decodeFlashAction(thinOut).args[1], 10_000n * USDC_SCALE);
  assert.deepEqual(
    thinWallet.batchSellAmounts,
    expectedSellAmounts(FLASH_SIZES, FLASH_BUFFER_BPS),
  );
});

test("a same-route sweep sent in the previous block keeps flash eligible", async (t) => {
  setExecutorState(t);
  const sweepClient = makePublicClient({ lane: "sweep" });
  assert.ok(await runSweep(sweepClient, 9));

  const profits = {
    10_000: 500,
    15_000: 100,
    20_000: 90,
    25_000: 80,
    35_000: 70,
    50_000: 60,
  };
  const client = makePublicClient({ lane: "flash", profitUsdBySize: profits });
  const signals: Record<string, number> = {};
  const out = await runFlash(client, 10, signals, flashViews(), {
    balances: { usdcUnits: (100_000n * USDC_SCALE).toString() },
  });
  assert.equal(decodeFlashAction(out).args[1], 10_000n * USDC_SCALE);
  assert.equal(signals.flashCoveredBySweep, undefined);
});

test("a failed covered-sweep simulation falls back to the flash plan", async (t) => {
  await primeSweepAllowanceReady(t);

  const profits = {
    10_000: 500,
    15_000: 100,
    20_000: 90,
    25_000: 80,
    35_000: 70,
    50_000: 60,
  };
  const client = makePublicClient({
    lane: "flash",
    profitUsdBySize: profits,
    failSimulateCalls: [0],
  });
  const signals: Record<string, number> = {};
  const out = await runFlash(client, 10, signals, flashViews(), {
    balances: { usdcUnits: (100_000n * USDC_SCALE).toString() },
  });
  assert.equal(decodeFlashAction(out).args[1], 10_000n * USDC_SCALE);
  assert.equal(signals.flashCoveredSweepSimRejected, 1);
  assert.equal(signals.flashCoveredBySweep, undefined);
});

test("a noop covered-sweep simulation falls back to the flash plan", async (t) => {
  await primeSweepAllowanceReady(t);

  const profits = {
    10_000: 500,
    15_000: 100,
    20_000: 90,
    25_000: 80,
    35_000: 70,
    50_000: 60,
  };
  const client = makePublicClient({
    lane: "flash",
    profitUsdBySize: profits,
    simulateOks: [false, true],
  });
  const signals: Record<string, number> = {};
  const out = await runFlash(client, 10, signals, flashViews(), {
    balances: { usdcUnits: (100_000n * USDC_SCALE).toString() },
  });
  assert.equal(decodeFlashAction(out).args[1], 10_000n * USDC_SCALE);
  assert.equal(signals.flashCoveredSweepSimNoop, 1);
  assert.equal(signals.flashCoveredBySweep, undefined);
});

test("the legacy flash fallback also dispatches a dominated 10k plan as sweep", async (t) => {
  await primeSweepAllowanceReady(t);

  process.env.ASCON_FLASH_QUOTE_BATCH = "0";
  const client = makePublicClient({
    lane: "flash",
    profitUsdBySize: { 10_000: 500, 25_000: 80, 50_000: 60 },
  });
  const signals: Record<string, number> = {};
  const out = await runFlash(client, 10, signals, flashViews(), {
    balances: { usdcUnits: (100_000n * USDC_SCALE).toString() },
  });
  assert.equal(decodeSweepAction(out).args[2], 10_000n * USDC_SCALE);
  assert.equal(signals.flashCoveredBySweep, 1);
  assert.deepEqual(
    client.legacySellAmounts,
    expectedSellAmounts(FLASH_LEGACY_SIZES, FLASH_BUFFER_BPS),
  );
});

test("flash batching selects finer 15k and 35k optima while legacy stays on its old ladder", async (t) => {
  const cases: Array<{
    name: string;
    target: number;
    profits: Record<number, number>;
    legacySize: number;
  }> = [
    {
      name: "15k",
      target: 15_000,
      profits: { 10_000: 100, 15_000: 180, 20_000: 130, 25_000: 110, 35_000: 90, 50_000: 70 },
      legacySize: 25_000,
    },
    {
      name: "35k",
      target: 35_000,
      profits: { 10_000: 80, 15_000: 100, 20_000: 120, 25_000: 130, 35_000: 220, 50_000: 180 },
      legacySize: 50_000,
    },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async (subtest) => {
      setExecutorState(subtest);
      resetFlashCrossVenueForTest();
      process.env.ASCON_FLASH_QUOTE_BATCH = "1";
      const batchSignals: Record<string, number> = {};
      const batchClient = makePublicClient({
        lane: "flash",
        profitUsdBySize: scenario.profits,
      });
      const batchOut = await runFlash(batchClient, 10, batchSignals);
      assert.ok(batchOut, JSON.stringify({ signals: batchSignals, events: batchClient.events }));
      const batched = decodeFlashAction(batchOut);

      resetFlashCrossVenueForTest();
      process.env.ASCON_FLASH_QUOTE_BATCH = "0";
      const legacySignals: Record<string, number> = {};
      const legacyOut = await runFlash(makePublicClient({
        lane: "flash",
        profitUsdBySize: scenario.profits,
      }), 10, legacySignals);
      assert.ok(legacyOut, JSON.stringify(legacySignals));
      const legacy = decodeFlashAction(legacyOut);
      assert.equal(
        batched.args[1],
        BigInt(scenario.target) * USDC_SCALE,
        JSON.stringify(batchSignals),
      );
      assert.equal(legacy.args[1], BigInt(scenario.legacySize) * USDC_SCALE);
      assert.ok(
        batchSignals.flashProfitUsd >= legacySignals.flashProfitUsd &&
          scenario.profits[scenario.target] > scenario.profits[scenario.legacySize],
        "the selected batch rung must have at least the legacy quoted profit",
      );
    });
  }
});

test("flash batch all-fail falls back to legacy quotes and signals the failure", async (t) => {
  setExecutorState(t);
  const signals: Record<string, number> = {};
  const failedBatch = makePublicClient({ lane: "flash", failBatchCalls: [0] });
  const failedResult = decodeFlashAction(await runFlash(failedBatch, 10, signals));
  assert.equal(signals.flashQuoteBatchFailed, 1);
  assert.ok(failedBatch.quoteReads.length > 0);

  resetFlashCrossVenueForTest();
  process.env.ASCON_FLASH_QUOTE_BATCH = "0";
  const legacy = decodeFlashAction(await runFlash(makePublicClient({ lane: "flash" })));
  assert.deepEqual(failedResult.args, legacy.args);
});

test("three consecutive all-failed flash batches disable batching until reset", async (t) => {
  setExecutorState(t);
  const failedBatch = makePublicClient({
    lane: "flash",
    failBatchCalls: [0, 1, 2],
  });
  for (let i = 0; i < 3; i++) {
    const signals: Record<string, number> = {};
    assert.ok(await runFlash(failedBatch, 10 + i * 2, signals));
    if (i === 2) assert.equal(signals.quoteBatchDisabled, 1);
  }
  assert.equal(failedBatch.batchCalls.length, 3);
  assert.ok(failedBatch.quoteReads.length > 0);

  const fourth = await runFlash(failedBatch, 16);
  assert.ok(fourth);
  assert.equal(failedBatch.batchCalls.length, 3);

  resetFlashCrossVenueForTest();
  const reenabled = makePublicClient({ lane: "flash" });
  assert.ok(await runFlash(reenabled, 18));
  assert.equal(reenabled.batchCalls.length, 1);
});

test("three flash batch failures do not disable inventory-sweep batching", async (t) => {
  setExecutorState(t);
  const client = makePublicClient({
    lane: "flash",
    failBatchCalls: [0, 1, 2],
  });
  for (let i = 0; i < 3; i++) {
    const signals: Record<string, number> = {};
    assert.ok(await runFlash(client, 10 + i * 2, signals));
    assert.equal(signals.quoteBatchDisabled, i === 2 ? 1 : undefined);
  }
  assert.equal(client.batchCalls.length, 3);

  const sweepSignals: Record<string, number> = {};
  assert.ok(await runSweep(client, 16, sweepSignals));
  assert.equal(client.batchCalls.length, 4);
  assert.equal(sweepSignals.inventorySweepQuoteBatch, 1);
  assert.equal(sweepSignals.quoteBatchDisabled, undefined);
});

test("flash and sweep maintain independent failure streaks and disable on their own third failure", async (t) => {
  setExecutorState(t);
  const client = makePublicClient({
    lane: "flash",
    failBatchCalls: [0, 1, 2, 3, 4, 6, 7, 8],
  });

  for (const round of [10, 12]) {
    const flashSignals: Record<string, number> = {};
    assert.ok(await runFlash(client, round, flashSignals));
    assert.equal(flashSignals.quoteBatchDisabled, undefined);

    const sweepSignals: Record<string, number> = {};
    assert.ok(await runSweep(client, round, sweepSignals));
    assert.equal(sweepSignals.quoteBatchDisabled, undefined);
  }

  const thirdFlashSignals: Record<string, number> = {};
  assert.ok(await runFlash(client, 14, thirdFlashSignals));
  assert.equal(thirdFlashSignals.quoteBatchDisabled, 1);

  const thirdSweepDecisionSignals: Record<string, number> = {};
  assert.ok(await runSweep(client, 14, thirdSweepDecisionSignals));
  assert.equal(thirdSweepDecisionSignals.inventorySweepQuoteBatch, 1);
  assert.equal(thirdSweepDecisionSignals.quoteBatchDisabled, undefined);
  assert.equal(client.batchCalls.length, 6);

  for (let failure = 1; failure <= 3; failure++) {
    const signals: Record<string, number> = {};
    assert.ok(await runSweep(client, 14 + failure * 2, signals));
    assert.equal(signals.quoteBatchDisabled, failure === 3 ? 1 : undefined);
  }
  assert.equal(client.batchCalls.length, 9);

  assert.ok(await runSweep(client, 22, {}));
  assert.equal(client.batchCalls.length, 9);
});

test("a sweep batch success does not reset the flash failure streak", async (t) => {
  setExecutorState(t);
  const client = makePublicClient({
    lane: "flash",
    failBatchCalls: [0, 2, 3],
  });

  const firstFlashSignals: Record<string, number> = {};
  assert.ok(await runFlash(client, 10, firstFlashSignals));
  assert.equal(firstFlashSignals.quoteBatchDisabled, undefined);

  const sweepSignals: Record<string, number> = {};
  assert.ok(await runSweep(client, 12, sweepSignals));
  assert.equal(sweepSignals.inventorySweepQuoteBatch, 1);
  assert.equal(sweepSignals.quoteBatchDisabled, undefined);

  const secondFlashSignals: Record<string, number> = {};
  assert.ok(await runFlash(client, 12, secondFlashSignals));
  assert.equal(secondFlashSignals.quoteBatchDisabled, undefined);

  const thirdFlashSignals: Record<string, number> = {};
  assert.ok(await runFlash(client, 14, thirdFlashSignals));
  assert.equal(thirdFlashSignals.quoteBatchDisabled, 1);
  assert.equal(client.batchCalls.length, 4);
});

test("a flash batch success does not reset the sweep failure streak", async (t) => {
  setExecutorState(t);
  const client = makePublicClient({
    lane: "sweep",
    failBatchCalls: [0, 2, 3],
  });

  const firstSweepSignals: Record<string, number> = {};
  assert.ok(await runSweep(client, 10, firstSweepSignals));
  assert.equal(firstSweepSignals.quoteBatchDisabled, undefined);

  const flashSignals: Record<string, number> = {};
  assert.ok(await runFlash(client, 12, flashSignals));
  assert.equal(flashSignals.flashQuoteBatch, 1);
  assert.equal(flashSignals.quoteBatchDisabled, undefined);

  const secondSweepSignals: Record<string, number> = {};
  assert.ok(await runSweep(client, 12, secondSweepSignals));
  assert.equal(secondSweepSignals.quoteBatchDisabled, undefined);

  const thirdSweepSignals: Record<string, number> = {};
  assert.ok(await runSweep(client, 14, thirdSweepSignals));
  assert.equal(thirdSweepSignals.quoteBatchDisabled, 1);
  assert.equal(client.batchCalls.length, 4);
});

test("a successful flash batch resets the consecutive-failure streak", async (t) => {
  setExecutorState(t);
  const client = makePublicClient({
    lane: "flash",
    failBatchCalls: [0, 1, 3, 4, 5],
  });
  let signals: Record<string, number> = {};
  for (let i = 0; i < 5; i++) {
    signals = {};
    assert.ok(await runFlash(client, 10 + i * 2, signals));
    assert.equal(signals.quoteBatchDisabled, undefined);
  }
  signals = {};
  assert.ok(await runFlash(client, 20, signals));
  assert.equal(signals.quoteBatchDisabled, 1);
  assert.equal(client.batchCalls.length, 6);
});

test("partial flash chunk failure uses surviving chains without legacy quote reads", async (t) => {
  setExecutorState(t);
  const client = makePublicClient({ lane: "flash", failBatchCalls: [0] });
  const signals: Record<string, number> = {};
  const out = await runFlash(client, 10, signals, flashViews(3));
  assert.ok(out);
  assert.equal(client.batchCalls.length, 3);
  assert.equal(client.quoteReads.length, 0);
  assert.equal(signals.flashQuoteBatchFailed, undefined);
  assert.equal(signals.flashQuoteBatch, 3);
});

test("flash per-chain reverts skip only affected plans and never trigger fallback reads", async (t) => {
  setExecutorState(t);
  const revertedBest = makePublicClient({
    lane: "flash",
    revertBatchSizes: [50_000],
  });
  const out = decodeFlashAction(await runFlash(revertedBest));
  assert.equal(out.args[1], BigInt(35_000) * USDC_SCALE);
  assert.equal(revertedBest.quoteReads.length, 0);

  resetFlashCrossVenueForTest();
  const allReverted = makePublicClient({ lane: "flash", revertAllBatchChains: true });
  const none = await runFlash(allReverted);
  assert.equal(none, null);
  assert.equal(allReverted.quoteReads.length, 0);
});

test("flash batch still simulates exact run args before returning, and rejects a failed simulation", async (t) => {
  setExecutorState(t);
  const client = makePublicClient({ lane: "flash" });
  const decoded = decodeFlashAction(await runFlash(client));
  assert.deepEqual(client.events, ["batch", "simulate"]);
  assert.ok(client.simulateArgs);
  assert.equal(client.simulateArgs.functionName, "run");
  assert.deepEqual(client.simulateArgs.args, decoded.args);

  resetFlashCrossVenueForTest();
  const rejected = makePublicClient({ lane: "flash", simulateError: true });
  assert.equal(await runFlash(rejected), null);
  assert.deepEqual(rejected.events, ["batch", "simulate"]);
});

test("slow flash batch returns late without falling back to individual quote reads", async (t) => {
  setExecutorState(t);
  const signals: Record<string, number> = {};
  const client = makePublicClient({ lane: "flash", hangBatch: true });
  assert.equal(await runFlash(client, 10, signals), null);
  assert.equal(signals.flashLate, 1);
  assert.equal(client.batchCalls.length, 1);
  assert.equal(client.quoteReads.length, 0);
});

test("inventory sweep batch and legacy paths match on an old-ladder optimum", async (t) => {
  setExecutorState(t);
  const batchedClient = makePublicClient({ lane: "sweep" });
  const batched = decodeSweepAction(await runSweep(batchedClient));
  assert.equal(batchedClient.batchCalls.length, 1);
  assert.equal(batchedClient.quoteReads.length, 0);

  resetFlashCrossVenueForTest();
  process.env.ASCON_FLASH_QUOTE_BATCH = "0";
  const legacyClient = makePublicClient({ lane: "sweep" });
  const legacy = decodeSweepAction(await runSweep(legacyClient));
  assert.deepEqual(batchedClient.batchSellAmounts, expectedSellAmounts(SWEEP_SIZES, SWEEP_BUFFER_BPS));
  assert.deepEqual(batchedClient.batchSlippageBps, SWEEP_SIZES.map(() => SWEEP_BUFFER_BPS));
  assert.deepEqual(
    legacyClient.legacySellAmounts,
    expectedSellAmounts(SWEEP_LEGACY_SIZES, SWEEP_BUFFER_BPS),
  );
  assert.deepEqual(batched.args, legacy.args);
  assert.equal(batched.args[2], BigInt(10_000) * USDC_SCALE);
  assert.equal(legacy.args[4], batched.args[4]);
});

test("inventory sweep batch quotes exactly the top three candidates", async (t) => {
  setExecutorState(t);
  const views = [
    sweepCandidateView("WETH", "uniswap", "balancer", 1_000),
    sweepCandidateView("WETH", "balancer", "uniswap", 800),
    sweepCandidateView("WETH", "uniswap", "balancer", 600),
    sweepCandidateView("WETH", "balancer", "uniswap", 400),
  ];
  const client = makePublicClient({ lane: "sweep" });
  const action = await runSweep(client, 10, {}, undefined, views);
  assert.ok(action);

  const chains = sweepBatchChains(client);
  assert.equal(chains.length, 3 * SWEEP_SIZES.length);
  assert.ok(chains.every((chain) => quoteBaseToken(chain.buyData) === TOKENS.WETH.address));
  const routeCounts = new Map<string, number>();
  for (const chain of chains) {
    const route = sweepBatchRoute(chain);
    routeCounts.set(route, (routeCounts.get(route) ?? 0) + 1);
  }
  assert.deepEqual([...routeCounts.entries()].sort(), [
    ["querySwap->quoteExactInputSingle", SWEEP_SIZES.length],
    ["quoteExactInputSingle->querySwap", 2 * SWEEP_SIZES.length],
  ]);
});

test("inventory sweep batch selects a more profitable rank-two candidate", async (t) => {
  setExecutorState(t);
  const views = [
    sweepCandidateView("WETH", "uniswap", "balancer", 1_000),
    sweepCandidateView("WETH", "balancer", "uniswap", 800),
  ];
  const client = makePublicClient({
    lane: "sweep",
    profitUsdByQuoteFunction: {
      querySwap: { 800: 5, 1_600: 5, 3_200: 5, 5_000: 5, 10_000: 5 },
      quoteExactInputSingle: { 800: 10, 1_600: 20, 3_200: 30, 5_000: 40, 10_000: 50 },
    },
  });
  const action = decodeSweepAction(await runSweep(client, 10, {}, undefined, views));
  assert.deepEqual(action.args[5], [TOKENS.WETH.address]);
  const calls = action.args[0] as unknown as Array<{ target: Address; data: Hex }>;
  const targets = calls.map((call) => call.target.toLowerCase());
  assert.ok(targets.indexOf(BALANCER.vault.toLowerCase()) < targets.indexOf(UNISWAP.swapRouter.toLowerCase()));
});

test("inventory sweep batch preserves the rank-one plan when it is best", async (t) => {
  setExecutorState(t);
  const views = [
    sweepCandidateView("WETH", "uniswap", "balancer", 1_000),
    sweepCandidateView("WETH", "balancer", "uniswap", 800),
  ];
  const profits = {
    profitUsdByQuoteFunction: {
      querySwap: { 800: 2.4, 1_600: 4.8, 3_200: 9.6, 5_000: 15, 10_000: 30 },
      quoteExactInputSingle: { 800: 1, 1_600: 1, 3_200: 1, 5_000: 1, 10_000: 1 },
    },
  };
  const batch = makePublicClient({ lane: "sweep", ...profits });
  const batchAction = decodeSweepAction(await runSweep(batch, 10, {}, undefined, views));
  assert.deepEqual(batchAction.args[5], [TOKENS.WETH.address]);

  resetFlashCrossVenueForTest();
  process.env.ASCON_FLASH_QUOTE_BATCH = "0";
  const legacy = makePublicClient({ lane: "sweep", ...profits });
  const legacyAction = decodeSweepAction(await runSweep(legacy, 10, {}, undefined, views));
  assert.deepEqual(batchAction.args, legacyAction.args);
});

test("inventory sweep batch selects finer 1.6k and 5k optima", async (t) => {
  const cases: Array<{
    name: string;
    target: number;
    profits: Record<number, number>;
    legacySize: number;
  }> = [
    {
      name: "1.6k",
      target: 1_600,
      profits: { 800: 30, 1_600: 80, 3_200: 50, 5_000: 40, 10_000: 20 },
      legacySize: 3_200,
    },
    {
      name: "5k",
      target: 5_000,
      profits: { 800: 20, 1_600: 30, 3_200: 50, 5_000: 100, 10_000: 70 },
      legacySize: 10_000,
    },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async (subtest) => {
      setExecutorState(subtest);
      resetFlashCrossVenueForTest();
      const batchSignals: Record<string, number> = {};
      const batchClient = makePublicClient({
        lane: "sweep",
        profitUsdBySize: scenario.profits,
      });
      const batchOut = await runSweep(batchClient, 10, batchSignals);
      assert.ok(batchOut, JSON.stringify({ signals: batchSignals, events: batchClient.events }));
      const batch = decodeSweepAction(batchOut);
      resetFlashCrossVenueForTest();
      process.env.ASCON_FLASH_QUOTE_BATCH = "0";
      const legacySignals: Record<string, number> = {};
      const legacyOut = await runSweep(makePublicClient({
        lane: "sweep",
        profitUsdBySize: scenario.profits,
      }), 10, legacySignals);
      assert.ok(legacyOut, JSON.stringify(legacySignals));
      const legacy = decodeSweepAction(legacyOut);
      assert.equal(batch.args[2], BigInt(scenario.target) * USDC_SCALE, JSON.stringify(batchSignals));
      assert.equal(legacy.args[2], BigInt(scenario.legacySize) * USDC_SCALE);
      assert.ok(
        batchSignals.inventorySweepProfitUsd >= legacySignals.inventorySweepProfitUsd &&
          scenario.profits[scenario.target] > scenario.profits[scenario.legacySize],
        "the finer batch rung must beat the old-ladder quote",
      );
    });
  }
});

test("inventory sweep batch all-fail falls back to legacy quotes", async (t) => {
  setExecutorState(t);
  const signals: Record<string, number> = {};
  const failed = makePublicClient({ lane: "sweep", failBatchCalls: [0] });
  const failedAction = decodeSweepAction(await runSweep(failed, 10, signals));
  assert.equal(signals.inventorySweepQuoteBatchFailed, 1);
  assert.ok(failed.quoteReads.length > 0);

  resetFlashCrossVenueForTest();
  process.env.ASCON_FLASH_QUOTE_BATCH = "0";
  const legacy = decodeSweepAction(await runSweep(makePublicClient({ lane: "sweep" })));
  assert.deepEqual(failedAction.args, legacy.args);
});

test("inventory sweep batch fallback reads quotes only for the top candidate", async (t) => {
  setExecutorState(t);
  const views = [
    sweepCandidateView("WETH", "uniswap", "balancer", 1_000),
    sweepCandidateView("WETH", "balancer", "uniswap", 800),
    sweepCandidateView("WETH", "uniswap", "balancer", 600),
  ];
  const signals: Record<string, number> = {};
  const failed = makePublicClient({ lane: "sweep", failBatchCalls: [0, 1, 2] });
  const action = await runSweep(failed, 10, signals, undefined, views);
  assert.ok(action);
  assert.equal(signals.inventorySweepQuoteBatchFailed, 1);
  assert.equal(failed.quoteReadTargets.length, 2 * SWEEP_LEGACY_SIZES.length);
  assert.ok(failed.quoteReadTargets.every((read) => read.baseToken === TOKENS.WETH.address));
  assert.equal(
    failed.quoteReadTargets.filter(
      (read) => read.functionName === "quoteExactInputSingle" && read.tokenIn === USDC,
    ).length,
    SWEEP_LEGACY_SIZES.length,
  );
  assert.equal(
    failed.quoteReadTargets.filter(
      (read) => read.functionName === "querySwap" && read.tokenIn === WETH,
    ).length,
    SWEEP_LEGACY_SIZES.length,
  );
  assert.equal(
    failed.quoteReadTargets.filter(
      (read) => read.functionName === "querySwap" && read.tokenIn === USDC,
    ).length,
    0,
  );
  assert.equal(
    failed.quoteReadTargets.filter(
      (read) => read.functionName === "quoteExactInputSingle" && read.tokenIn === WETH,
    ).length,
    0,
  );
});

test("inventory sweep preserves residue recovery and its unchanged minimum-profit floor", async (t) => {
  setExecutorState(t);
  const client = makePublicClient({ lane: "sweep" });
  const bidCalls: Array<{ profitUsd: number; gasUnits?: bigint }> = [];
  const action = decodeSweepAction(await runSweep(client, 10, {}, (profitUsd, gasUnits) => {
    bidCalls.push({ profitUsd, gasUnits });
    return 1n;
  }));
  assert.deepEqual(action.args[5], [WETH]);
  assert.equal(action.args[4], 1_000_001n);
  assert.deepEqual(bidCalls, [{ profitUsd: 30, gasUnits: 500_000n }]);
  assert.equal(client.quoteReads.length, 0);

  resetFlashCrossVenueForTest();
  const belowFloor = makePublicClient({
    lane: "sweep",
    profitUsdBySize: {
      800: 1,
      1_600: 1,
      3_200: 1,
      5_000: 1,
      10_000: 1,
    },
  });
  const belowFloorBidCalls: number[] = [];
  assert.equal(
    await runSweep(belowFloor, 10, {}, (profitUsd) => {
      belowFloorBidCalls.push(profitUsd);
      return 1n;
    }),
    null,
  );
  assert.deepEqual(belowFloorBidCalls, [1]);
  assert.equal(belowFloor.quoteReads.length, 0);
});

test("slow inventory sweep batch returns late without legacy quote reads", async (t) => {
  setExecutorState(t);
  const signals: Record<string, number> = {};
  const client = makePublicClient({ lane: "sweep", hangBatch: true });
  assert.equal(await runSweep(client, 10, signals), null);
  assert.equal(signals.inventorySweepLate, 1);
  assert.equal(client.batchCalls.length, 1);
  assert.equal(client.quoteReads.length, 0);
});
