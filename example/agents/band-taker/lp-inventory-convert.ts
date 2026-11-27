// lp-inventory-convert.ts — gradually rebalance the LP lane's liquid inventory
// toward a half-USDC / half-WETH value mix. The LP mint itself can only use
// both legs; this lane converts a bounded excess clip in either direction only
// when the live venue quote is within a configurable slippage floor of the oracle fair.
// The swap itself rides the lane-owned ArbExecutor, preserving the ops
// surface convention that EOAs send only approvals and own-contract calls.
//
// The lane is deliberately default-off. It uses the LP lane EOA and the shared
// nonce allocator, so it can run beside lp-lane.ts without nonce collisions.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  createPublicClient,
  createWalletClient,
  decodeFunctionResult,
  encodeFunctionData,
  http,
  parseAbi,
  parseUnits,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sharedNonceAllocator } from "./nonce-alloc.js";
import {
  curveTwocryptoAbi,
  encodeExecute,
  legCalls,
} from "./atomic-calls.js";
import { DEFAULT_SEGMENT, type Venue } from "./segment-config.js";
import { feedIsStale } from "./edge-math.js";

const DEFAULT_USDC =
  "0x04370d7F67549867eB93427B453FF5F6ceb0A27A" as Address;
const DEFAULT_WETH =
  "0x4806ddDB48da9285EED230C907075861a50A75f4" as Address;
const DEFAULT_FEED =
  "0xac9839ca382fda9a7d0aa84f1a97e98345def33c" as Address;
const POOL_FEE = 3000;

const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
]);
const feedAbi = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);
const quoterV2Abi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);
const approveAbi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const executorOwnerAbi = parseAbi(["function owner() view returns (address)"]);
const balancerQueriesAbi = parseAbi([
  "function querySwap((bytes32 poolId, uint8 kind, address assetIn, address assetOut, uint256 amount, bytes userData) singleSwap, (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds) returns (uint256)",
]);

function envStr(name: string, fallback?: string): string {
  const v = process.env[name];
  return v !== undefined && v !== "" ? v : (fallback ?? "");
}

const enabled = envStr("LP_INVENTORY_CONVERT_ENABLED", "0") === "1";
const rpcUrl = envStr(
  "ERIS_RPC_URL",
  envStr("RPC_URL", "https://ascon-rpc.nyx.foundation/"),
);
const token0 = envStr("LP_TOKEN0", DEFAULT_USDC) as Address;
const token1 = envStr("LP_TOKEN1", DEFAULT_WETH) as Address;
const feedAddr = envStr("LP_FEED", DEFAULT_FEED) as Address;
const maxClipUsd = Number(parseUnits(envStr("LP_CONVERT_CLIP_USDC", "1000"), 6)) / 1e6;
const minClipUsd = Number(parseUnits(envStr("LP_CONVERT_MIN_CLIP_USDC", "1000"), 6)) / 1e6;
const minUsd = Number(envStr("LP_CONVERT_MIN_USD", "500"));
const targetWethWei = parseUnits(envStr("LP_CONVERT_TARGET_WETH", "0"), 18);
const maxSlippageBps = BigInt(envStr("LP_CONVERT_MAX_SLIPPAGE_BPS", "125"));
const cooldownBlocks = BigInt(envStr("LP_CONVERT_COOLDOWN_BLOCKS", "30"));
const pollMs = Number(envStr("LP_CONVERT_POLL_MS", "2000"));
const idlePollMs = Math.max(
  pollMs,
  Number(envStr("LP_CONVERT_IDLE_POLL_MS", "30000")),
);
const pauseFile = envStr("LP_CONVERT_PAUSE_FILE", "");
const feedStaleSecs = BigInt(envStr("LP_FEED_STALE_SECS", "900"));
const logPath = envStr("LP_CONVERT_LOG_PATH", "lp-inventory-convert.jsonl");
const statePath = envStr(
  "LP_CONVERT_STATE_PATH",
  `${logPath}.state.json`,
);
const executor = envStr("LP_CONVERT_EXECUTOR_ADDRESS", "") as Address;
const venues =
  DEFAULT_SEGMENT.markets.find(
    (m) => m.baseToken.toLowerCase() === token1.toLowerCase(),
  )?.venues ?? [];
const priorityBid = BigInt(envStr("LP_CONVERT_PRIORITY_BID_WEI", "500000000"));
const ONCE = process.argv.includes("--once");
const DRY_RUN = process.argv.includes("--dry-run");

function writeLine(line: string): void {
  appendFileSync(logPath, `${line}\n`);
  console.log(line);
}
function logLine(record: Record<string, unknown>): void {
  writeLine(JSON.stringify({ ts: new Date().toISOString(), ...record }));
}
function errReason(err: unknown): string {
  const e = err as { reason?: string; shortMessage?: string; message?: string };
  const raw = e.reason ?? e.shortMessage ?? e.message ?? String(err);
  return raw.replace(/\s+/g, " ").slice(0, 240);
}
function pauseRequested(): boolean {
  return pauseFile !== "" && existsSync(pauseFile);
}

interface ConvertState {
  lastConvertBlock?: string;
  pendingTx?: Hex;
  pendingKind?: "approve" | "convert";
  pendingSinceBlock?: string;
  pendingNonce?: string;
}
function loadState(): ConvertState {
  try {
    return JSON.parse(readFileSync(statePath, "utf8")) as ConvertState;
  } catch {
    return {};
  }
}
function saveState(st: ConvertState): void {
  writeFileSync(statePath, JSON.stringify(st));
}

async function main(): Promise<void> {
  if (!enabled) {
    logLine({ event: "lpc-disabled" });
    return;
  }
  const account = privateKeyToAccount(envStr("AGENT_PRIVATE_KEY") as Hex);
  const headers: Record<string, string> = {};
  const cfId = process.env.CF_ACCESS_CLIENT_ID;
  const cfSecret = process.env.CF_ACCESS_CLIENT_SECRET;
  if (cfId && cfSecret) {
    headers["CF-Access-Client-Id"] = cfId;
    headers["CF-Access-Client-Secret"] = cfSecret;
  }
  if (process.env.ERIS_RPC_HEADERS) {
    try {
      Object.assign(headers, JSON.parse(process.env.ERIS_RPC_HEADERS));
    } catch {
      // same convention as sdk/src/chain.ts
    }
  }
  headers["user-agent"] = headers["user-agent"] ?? "ascon-ops/1.0";
  const transport = http(rpcUrl, {
    timeout: Number(envStr("LP_CONVERT_RPC_TIMEOUT_MS", "10000")),
    retryCount: 2,
    fetchOptions: Object.keys(headers).length ? { headers } : undefined,
    methods: { exclude: ["eth_fillTransaction"] },
  });
  const chain = {
    id: 31337,
    name: "ascon-devnet",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  } as const;
  const sendTransport = http(rpcUrl, {
    timeout: 60_000,
    retryCount: 2,
    fetchOptions: Object.keys(headers).length ? { headers } : undefined,
    methods: { exclude: ["eth_fillTransaction"] },
  });
  const pc = createPublicClient({ chain, transport });
  const wc = createWalletClient({ chain, transport: sendTransport, account });
  const allocator = sharedNonceAllocator();

  async function feeFields(): Promise<{
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
  }> {
    const block = await pc.getBlock();
    const base = block.baseFeePerGas ?? 0n;
    // The practice gateway orders on maxFee but only admits maxFee ==
    // maxPriority. Fold the base fee into that single bid on positive-base
    // chains instead of submitting a mismatched pair it rejects.
    const bid = base + priorityBid;
    return { maxFeePerGas: bid, maxPriorityFeePerGas: bid };
  }

  async function sendRaw(
    to: Address,
    data: Hex,
    gasFallback: bigint,
    estimate: boolean,
    pendingKind?: "approve" | "convert",
  ): Promise<{ hash?: Hex; ok: boolean; receiptMissing?: boolean }> {
    let gas = gasFallback;
    if (estimate) {
      try {
        gas = ((await pc.estimateGas({ account: account.address, to, data })) * 13n) / 10n;
      } catch {
        return { ok: false };
      }
    }
    const fees = await feeFields();
    let nonce: number | undefined;
    if (allocator) {
      nonce = await allocator.alloc(account.address, () =>
        pc.getTransactionCount({ address: account.address, blockTag: "pending" }),
      );
    }
    let hash: Hex;
    try {
      hash = await wc.sendTransaction({ to, data, gas, ...fees, nonce });
    } catch (err) {
      if (allocator && nonce !== undefined) {
        await allocator.release(account.address, nonce);
      }
      throw err;
    }
    if (pendingKind) {
      state = { ...state, pendingTx: hash, pendingKind, pendingNonce: nonce?.toString() };
      saveState(state);
    }
    try {
      const receipt = await pc.waitForTransactionReceipt({ hash });
      return { hash, ok: receipt.status === "success" };
    } catch {
      return { hash, ok: false, receiptMissing: true };
    }
  }

  let cachedExecutorOwnerMatch: boolean | undefined;
  async function executorOwnedByLane(): Promise<boolean> {
    if (!executor) return false;
    if (cachedExecutorOwnerMatch !== undefined) return cachedExecutorOwnerMatch;
    try {
      const owner = await pc.readContract({
        address: executor, abi: executorOwnerAbi, functionName: "owner",
      });
      cachedExecutorOwnerMatch = owner.toLowerCase() === account.address.toLowerCase();
      return cachedExecutorOwnerMatch;
    } catch (err) {
      throw err;
    }
  }

  async function quoteVenue(
    venue: Venue,
    tokenIn: Address,
    tokenOut: Address,
    amountIn: bigint,
  ): Promise<bigint> {
    if (venue.kind === "uniswapV3") {
      const data = encodeFunctionData({
        abi: quoterV2Abi,
        functionName: "quoteExactInputSingle",
        args: [{
          tokenIn,
          tokenOut,
          amountIn,
          fee: venue.fee,
          sqrtPriceLimitX96: 0n,
        }],
      });
      const ret = await pc.call({ to: venue.quoter, data });
      if (!ret.data) return 0n;
      const decoded = decodeFunctionResult({
        abi: quoterV2Abi,
        functionName: "quoteExactInputSingle",
        data: ret.data,
      });
      return decoded[0];
    }
    if (venue.kind === "curveTwocrypto") {
      return await pc.readContract({
        address: venue.pool,
        abi: curveTwocryptoAbi,
        functionName: "get_dy",
        args: [
          BigInt(tokenIn.toLowerCase() === token0.toLowerCase() ? venue.usdcIndex : venue.baseIndex),
          BigInt(tokenIn.toLowerCase() === token0.toLowerCase() ? venue.baseIndex : venue.usdcIndex),
          amountIn,
        ],
      });
    }
    const data = encodeFunctionData({
      abi: balancerQueriesAbi,
      functionName: "querySwap",
      args: [
        {
          poolId: venue.poolId,
          kind: 0,
          assetIn: tokenIn,
          assetOut: tokenOut,
          amount: amountIn,
          userData: "0x",
        },
        {
          sender: zeroAddress,
          fromInternalBalance: false,
          recipient: zeroAddress,
          toInternalBalance: false,
        },
      ],
    });
    const ret = await pc.call({ to: venue.queries, data });
    if (!ret.data) return 0n;
    return decodeFunctionResult({
      abi: balancerQueriesAbi,
      functionName: "querySwap",
      data: ret.data,
    });
  }


  let state = loadState();
  let errCount = 0;
  let activeClipUsd = maxClipUsd;
  let lastBlock = -1n;
  let pauseLogged = false;
  let fastMode = Boolean(state.pendingTx);
  for (;;) {
    const loopPollMs = fastMode ? pollMs : idlePollMs;
    try {
      if (pauseRequested()) {
        if (!pauseLogged) {
          logLine({ event: "lpc-skip", reason: "ops-pause", pauseFile });
          pauseLogged = true;
        }
        if (ONCE) break;
        await new Promise((r) => setTimeout(r, loopPollMs));
        continue;
      }
      pauseLogged = false;
      const block = await pc.getBlockNumber();
      if (block === lastBlock) {
        if (ONCE) break;
        await new Promise((r) => setTimeout(r, loopPollMs));
        continue;
      }
      lastBlock = block;
      if (state.pendingTx) {
        let receipt;
        try {
          receipt = await pc.getTransactionReceipt({ hash: state.pendingTx });
        } catch {
          receipt = undefined;
        }
        if (!receipt) {
          const since = BigInt(state.pendingSinceBlock ?? block.toString());
          if (block >= since + 120n) {
            const [tx, latestNonce] = await Promise.all([
              pc.getTransaction({ hash: state.pendingTx }).catch(() => undefined),
              pc.getTransactionCount({ address: account.address, blockTag: "latest" }).catch(() => 0),
            ]);
            void tx; // the participant gateway returns null for pending and unknown alike
            if (
              state.pendingNonce !== undefined &&
              latestNonce <= Number(state.pendingNonce)
            ) {
              // Cannot distinguish a still-pending tx from a dropped one through
              // the participant RPC. Treat an unconsumed nonce as potentially
              // pending forever rather than risking a duplicate conversion; an
              // operator can clear the state file after inspecting the lane.
              fastMode = true;
              logLine({ event: "lpc-skip", reason: "pending-unconfirmed", tx: state.pendingTx });
              if (ONCE) break;
              await new Promise((r) => setTimeout(r, pollMs));
              continue;
            }
            logLine({ event: "lpc-pending-expired", tx: state.pendingTx });
            // A nonce-consuming invisible conversion may have landed. Start
            // the cooldown at expiry either way; if it dropped, the cost is
            // only a conservative extra delay.
            state = { lastConvertBlock: block.toString() };
            saveState(state);
          } else {
            if (!state.pendingSinceBlock) {
              state = { ...state, pendingSinceBlock: block.toString() };
              saveState(state);
            }
            fastMode = true;
            logLine({ event: "lpc-skip", reason: "pending-tx", tx: state.pendingTx });
            if (ONCE) break;
            await new Promise((r) => setTimeout(r, pollMs));
            continue;
          }
        } else {
          if (state.pendingKind === "convert" && receipt.status === "success") {
            activeClipUsd = maxClipUsd;
          }
          state = {
            lastConvertBlock:
              state.pendingKind === "convert"
                ? receipt.blockNumber.toString()
                : state.lastConvertBlock,
          };
          saveState(state);
        }
      }
      const lastConvert = BigInt(state.lastConvertBlock ?? "0");
      if (lastConvert > 0n && block < lastConvert + cooldownBlocks) {
        fastMode = true;
        if (ONCE) break;
        await new Promise((r) => setTimeout(r, pollMs));
        continue;
      }

      const [wethBal, usdcBal, feed, blk] = await Promise.all([
        pc.readContract({
          address: token1, abi: erc20Abi, functionName: "balanceOf", args: [account.address],
        }),
        pc.readContract({
          address: token0, abi: erc20Abi, functionName: "balanceOf", args: [account.address],
        }),
        pc.readContract({
          address: feedAddr, abi: feedAbi, functionName: "latestRoundData",
        }),
        pc.getBlock({ blockNumber: block }),
      ]);
      const stale = feedIsStale(feed[1], feed[3], blk.timestamp, feedStaleSecs);
      const fairPx = Number(feed[1]) / 1e8;
      const wethUsd = (Number(wethBal) / 1e18) * fairPx;
      const usdcUsd = Number(usdcBal) / 1e6;
      const imbalanceUsd = usdcUsd - wethUsd;
      const baseLog = {
        block: block.toString(),
        wethWei: wethBal.toString(),
        usdcUnits: usdcBal.toString(),
        fairPx,
        imbalanceUsd: imbalanceUsd.toFixed(2),
      };
      const targetDeficitWeth =
        targetWethWei > 0n && wethBal < targetWethWei
          ? targetWethWei - wethBal
          : 0n;
      const targetDeficitUsd =
        (Number(targetDeficitWeth) / 1e18) * fairPx;
      const targetDirected = targetDeficitWeth > 0n && usdcUsd > 0;
      const direction = targetDirected
        ? "usdc-to-weth"
        : imbalanceUsd >= minUsd
          ? "usdc-to-weth"
          : imbalanceUsd <= -minUsd
            ? "weth-to-usdc"
            : undefined;
      const targetBlocked =
        targetWethWei > 0n &&
        direction === "usdc-to-weth" &&
        wethBal >= targetWethWei;
      fastMode = direction !== undefined && !targetBlocked;
      if (stale || !(fairPx > 0)) {
        logLine({ event: "lpc-skip", reason: "feed-stale", ...baseLog });
      } else if (targetBlocked) {
        logLine({
          event: "lpc-skip",
          reason: "target-weth-reached",
          targetWethWei: targetWethWei.toString(),
          ...baseLog,
        });
      } else if (!direction) {
        logLine({ event: "lpc-skip", reason: "balanced", ...baseLog });
      } else {
        const excessUsd = Math.abs(imbalanceUsd);
        const sourceUsd = direction === "usdc-to-weth" ? usdcUsd : wethUsd;
        const convertUsd = Math.min(
          targetDirected ? targetDeficitUsd : excessUsd / 2,
          activeClipUsd,
          sourceUsd,
        );
        const usdcToWeth = direction === "usdc-to-weth";
        let amountIn = usdcToWeth
          ? BigInt(Math.floor(convertUsd * 1e6))
          : BigInt(Math.floor((convertUsd / fairPx) * 1e18));
        if (!usdcToWeth && targetWethWei > 0n) {
          const sellable =
            wethBal > targetWethWei ? wethBal - targetWethWei : 0n;
          if (amountIn > sellable) amountIn = sellable;
        }
        const inputUsd = usdcToWeth
          ? Number(amountIn) / 1e6
          : (Number(amountIn) / 1e18) * fairPx;
        const fairOut = usdcToWeth
          ? BigInt(Math.floor((inputUsd / fairPx) * 1e18))
          : BigInt(Math.floor(inputUsd * 1e6));
        const sourceBal = usdcToWeth ? usdcBal : wethBal;
        if (amountIn <= 0n || amountIn > sourceBal) {
          logLine({ event: "lpc-skip", reason: "dust", direction, ...baseLog });
        } else {
          const fairFloor =
            (fairOut * (10_000n - maxSlippageBps)) / 10_000n;
          const rawQuoteResults = await Promise.all(
            venues.map(async (venue) => ({
              venue,
              out: await quoteVenue(
                venue,
                usdcToWeth ? token0 : token1,
                usdcToWeth ? token1 : token0,
                amountIn,
              ).catch(() => null),
            })),
          );
          if (
            rawQuoteResults.length > 0 &&
            rawQuoteResults.every((row) => row.out === null)
          ) {
            throw new Error("all conversion venue quotes failed");
          }
          const quoteResults = rawQuoteResults.map((row) => ({
            venue: row.venue,
            out: row.out ?? 0n,
          }));
          const best = quoteResults.reduce<(typeof quoteResults)[number] | undefined>(
            (acc, row) => (acc === undefined || row.out > acc.out ? row : acc),
            undefined,
          );
          const quoteOut = best?.out ?? 0n;
          const quoteByVenue = Object.fromEntries(
            quoteResults.map((r) => [r.venue.id, r.out.toString()]),
          );
          if (quoteOut === 0n) {
            logLine({
              event: "lpc-skip", reason: "quote-error", quoteByVenue, ...baseLog,
            });
          } else if (quoteOut < fairFloor) {
            if (activeClipUsd > minClipUsd) {
              activeClipUsd = Math.max(minClipUsd, inputUsd / 2);
            }
            logLine({
              event: "lpc-skip",
              reason: "slippage",
              direction,
              venue: best?.venue.id,
              amountIn: amountIn.toString(),
              nextClipUsd: activeClipUsd,
              quoteOut: quoteOut.toString(),
              quoteByVenue,
              fairFloor: fairFloor.toString(),
              ...baseLog,
            });
          } else if (DRY_RUN) {
            logLine({
              event: "lpc-convert",
              dry: true,
              direction,
              venue: best?.venue.id,
              amountIn: amountIn.toString(),
              quoteOut: quoteOut.toString(),
              quoteByVenue,
              fairFloor: fairFloor.toString(),
              ...baseLog,
            });
          } else if (best) {
            if (!executor) {
              logLine({
                event: "lpc-skip", reason: "missing-executor", ...baseLog,
              });
              if (ONCE) break;
              await new Promise((r) => setTimeout(r, loopPollMs));
              continue;
            }
            const quoteMin = (quoteOut * 995n) / 1000n;
            const minOut = quoteMin > fairFloor ? quoteMin : fairFloor;
            const deadline = blk.timestamp + 300n;
            if (!(await executorOwnedByLane())) {
              logLine({ event: "lpc-skip", reason: "executor-owner-mismatch", executor, ...baseLog });
              if (ONCE) break;
              await new Promise((r) => setTimeout(r, loopPollMs));
              continue;
            }
            if (pauseRequested()) {
              logLine({ event: "lpc-skip", reason: "ops-pause", pauseFile });
              if (ONCE) break;
              await new Promise((r) => setTimeout(r, loopPollMs));
              continue;
            }
            const allowance = await pc.readContract({
              address: usdcToWeth ? token0 : token1,
              abi: erc20Abi,
              functionName: "allowance",
              args: [account.address, executor],
            });
            if (allowance < amountIn) {
              const grant = amountIn * 10n;
              const approveData = encodeFunctionData({
                abi: approveAbi,
                functionName: "approve",
                args: [executor, grant],
              });
              const approved = await sendRaw(usdcToWeth ? token0 : token1, approveData, 120_000n, true, "approve");
              logLine({
                event: approved.ok ? "lpc-approve-landed" : "lpc-approve-failed",
                tx: approved.hash,
                spender: executor,
                grant: grant.toString(),
                block: block.toString(),
              });
              if (approved.hash && approved.receiptMissing) {
                state = { ...state, pendingTx: approved.hash, pendingKind: "approve" };
                saveState(state);
                if (ONCE) break;
                await new Promise((r) => setTimeout(r, loopPollMs));
                continue;
              }
              if (!approved.ok) {
                if (ONCE) break;
                await new Promise((r) => setTimeout(r, loopPollMs));
                continue;
              }
            }
            if (pauseRequested()) {
              logLine({ event: "lpc-skip", reason: "ops-pause", pauseFile });
              if (ONCE) break;
              await new Promise((r) => setTimeout(r, loopPollMs));
              continue;
            }
            const calls = legCalls(
              token0,
              best.venue,
              usdcToWeth ? token0 : token1,
              usdcToWeth ? token1 : token0,
              amountIn,
              minOut,
              executor,
              deadline,
            );
            const data = encodeExecute(
              calls,
              usdcToWeth ? token0 : token1,
              amountIn,
              usdcToWeth ? token1 : token0,
              minOut,
              [],
            );
            const sent = await sendRaw(executor, data, 550_000n, true, "convert");
            if (sent.ok) {
              activeClipUsd = maxClipUsd;
            } else if (!sent.receiptMissing && activeClipUsd > minClipUsd) {
              activeClipUsd = Math.max(minClipUsd, inputUsd / 2);
            }
            logLine({
              event: sent.ok ? "lpc-convert-landed" : "lpc-convert-reverted",
              direction,
              tx: sent.hash,
              venue: best.venue.id,
              executor,
              amountIn: amountIn.toString(),
              quoteOut: quoteOut.toString(),
              quoteByVenue,
              minOut: minOut.toString(),
              fairFloor: fairFloor.toString(),
              nextClipUsd: activeClipUsd,
              ...baseLog,
            });
            if (sent.hash && sent.receiptMissing) {
              // sendRaw already persisted hash/kind/nonce before waiting; keep
              // those diagnostics and only stamp the first observed block.
              state = {
                ...state,
                pendingSinceBlock: state.pendingSinceBlock ?? block.toString(),
              };
              saveState(state);
            } else if (sent.hash) {
              const landedBlock = await pc.getBlockNumber().catch(() => block);
              state = { lastConvertBlock: landedBlock.toString() };
              saveState(state);
            }
          }
        }
      }
      errCount = 0;
    } catch (err) {
      errCount += 1;
      if (errCount === 1 || errCount % 60 === 0) {
        logLine({ event: "lpc-error", count: errCount, msg: errReason(err) });
      }
    }
    if (ONCE) break;
    const currentPollMs = fastMode ? pollMs : idlePollMs;
    const backoffMs =
      errCount === 0
        ? currentPollMs
        : Math.max(currentPollMs, Math.min(30_000, currentPollMs * Math.min(errCount, 15)));
    await new Promise((r) => setTimeout(r, backoffMs));
  }
}

await main();
