// momentum-lane.ts — gap-following momentum sleeve for the devnet.
//
// Under the revised §3.2 price dynamics the oracle fair takes discrete steps
// ("gaps" of ~1-4%) that NEVER revert — direction is up-or-down and stays.
// That makes mark-to-market the dominant P&L driver: the leading competitor
// simply held a large static base position through the up-gaps. This lane is
// the disciplined version of that trade: after an up-gap is CONFIRMED (the
// new level persists across several evals — not a single tick) it buys a
// bounded base position, then exits on a trailing stop on the fair itself or
// a hold timeout. Down-gaps are never faded and never bought; the lane only
// ever goes long, so its worst case is a bounded stop-out, not a stranded
// short.
//
// Runs as its own process beside executor-runner (same pattern as lp-lane).
// Per-base state machine is flat -> confirm -> long -> flat; the flat->long
// transition requires the gap to persist MOMENTUM_CONFIRM evals so a single
// noisy tick cannot enter. The position is capped two ways —
// MOMENTUM_MAX_USDC notional AND MOMENTUM_BUDGET_BPS of the wallet's USDC —
// and realized round-trip losses feed a halt ledger (LP breaker convention)
// so a bad regime mutes the lane instead of bleeding forever.
//
//   npx tsx example/agents/band-taker/momentum-lane.ts [--once] [--dry-run]
//
//   MOMENTUM_LANE_ENABLED   master switch, default 0 — ops flips to 1.
//   MOMENTUM_BASES          comma list of bases, default "WETH,WBTC".
//   MOMENTUM_GAP_BPS        min up-move vs the lookback anchor to arm, default 150.
//   MOMENTUM_ANCHOR_SECS    lookback window for the gap anchor, default 300.
//   MOMENTUM_CONFIRM        consecutive evals above the anchor to enter, default 4.
//   MOMENTUM_STOP_BPS       trailing stop below peak fair, default 75.
//   MOMENTUM_HOLD_BLOCKS    force exit after N blocks in position (0=off).
//   MOMENTUM_MAX_USDC       per-entry USDC notional cap, default 5000.
//   MOMENTUM_BUDGET_BPS     per-entry share of wallet USDC, default 1500.
//   MOMENTUM_SLIP_BPS       minOut haircut vs the uniswap quoter, default 150.
//   MOMENTUM_HALT_USD       realized-loss halt, default 250.
//   MOMENTUM_HALT_BLOCKS    halt duration in blocks, default 600.
//   MOMENTUM_MIN_ETH_WEI    fuel floor — no sends below it, default 0.005.
//   MOMENTUM_POLL_MS        eval cadence, default 2000.
//   MOMENTUM_LOG_PATH       JSONL decision log, default momentum-lane.jsonl.
//
// Logged events: momentum-start, momentum-gap, momentum-confirm,
// momentum-enter(-sent/-landed/-reverted), momentum-exit(-sent/-landed/
// -reverted), momentum-skip, momentum-halt, momentum-state.

import { appendFileSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  parseAbi,
  parseUnits,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sharedNonceAllocator } from "./nonce-alloc.js";
import { feedIsStale } from "./edge-math.js";
import {
  anchorPx,
  entrySpend,
  exitReason,
  gapMoveBps,
  nextArmed,
  stopPx,
} from "./momentum-math.js";
import { DEFAULT_FEEDS, DEFAULT_SEGMENT } from "./segment-config.js";

// ---- ABIs -------------------------------------------------------------------

const feedAbi = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function allowance(address, address) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

const quoterV2Abi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

const swapRouterAbi = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
]);

// ---- env --------------------------------------------------------------------

function envStr(name: string, fallback?: string): string {
  const v = process.env[name];
  return v !== undefined && v !== "" ? v : (fallback ?? "");
}

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const ONCE = args.includes("--once");

const enabled = envStr("MOMENTUM_LANE_ENABLED", "0") === "1";
const rpcUrl = envStr("RPC_URL", "https://ascon-rpc.nyx.foundation/");
const usdc = envStr("MOMENTUM_USDC", DEFAULT_SEGMENT.usdc) as Address;
const router = envStr(
  "MOMENTUM_ROUTER",
  "0x0f958dC97eabC0774006E45781dCbCEaCBCBdF2f",
) as Address;
const quoter = envStr(
  "MOMENTUM_QUOTER",
  "0x9B7e0263A354329AA97eAc09A6843EC3191d93E8",
) as Address;
const gapBps = BigInt(envStr("MOMENTUM_GAP_BPS", "150"));
const anchorSecs = Number(envStr("MOMENTUM_ANCHOR_SECS", "300"));
// "min" (default): up-gap vs the window low. "start": signed drift vs the
// oldest in-window tick — the beta sleeve's hold-only-in-uptrend gate.
const anchorMode = envStr("MOMENTUM_ANCHOR_MODE", "min") === "start" ? "start" : "min";
const confirmN = Number(envStr("MOMENTUM_CONFIRM", "4"));
const stopBps = BigInt(envStr("MOMENTUM_STOP_BPS", "75"));
const holdBlocks = BigInt(envStr("MOMENTUM_HOLD_BLOCKS", "0"));
const maxUsdcUnits = parseUnits(envStr("MOMENTUM_MAX_USDC", "5000"), 6);
const budgetBps = BigInt(envStr("MOMENTUM_BUDGET_BPS", "1500"));
const slipBps = BigInt(envStr("MOMENTUM_SLIP_BPS", "150"));
// Max quoted-fill premium over fair, in bps, before the entry spend is halved
// and re-quoted. Protects oversized buys from consuming the whole slip budget
// on impact alone (the 2026-11-22 ~$640k sends reverted on minOut twice).
const impactBps = BigInt(envStr("MOMENTUM_IMPACT_BPS", "50"));
const minSpendUnits = parseUnits(envStr("MOMENTUM_MIN_USDC", "2000"), 6);
const haltUsd8 = parseUnits(envStr("MOMENTUM_HALT_USD", "250"), 8);
const haltBlockLen = BigInt(envStr("MOMENTUM_HALT_BLOCKS", "600"));
const minEthWei = BigInt(envStr("MOMENTUM_MIN_ETH_WEI", "5000000000000000"));
const feedStaleSecs = BigInt(envStr("MOMENTUM_FEED_STALE_SECS", "900"));
const pollMs = Number(envStr("MOMENTUM_POLL_MS", "2000"));
const logPath = envStr("MOMENTUM_LOG_PATH", "momentum-lane.jsonl");
const statePath = envStr("MOMENTUM_STATE_PATH", `${logPath}.state.json`);
const feeCap = BigInt(envStr("MOMENTUM_FEE_CAP_WEI", "500000000"));
const priorityBid = BigInt(envStr("MOMENTUM_PRIORITY_BID_WEI", "500000000"));
const approveUsdc = parseUnits(envStr("MOMENTUM_APPROVE_USDC", "200000"), 6);
// Per-base approve grants at each token's own decimals — a shared 18dp grant
// would be unbounded on the 8dp WBTC token.
const approveByBase: Record<string, bigint> = {
  WETH: parseUnits(envStr("MOMENTUM_APPROVE_WETH", "100"), 18),
  WBTC: parseUnits(envStr("MOMENTUM_APPROVE_WBTC", "5"), 8),
};
// Static decimals fallback for the configured bases — used ONLY when the
// on-chain decimals() read fails at startup and the market holds a
// persisted long, so its stop path keeps running instead of dropping the
// position until the next restart. Bases absent from this map still skip.
const decimalsByBase: Record<string, number> = {
  WETH: 18,
  WBTC: 8,
};
const WAD = 10n ** 18n;
const USD8_PER_USDC = 100n;
const BPS = 10_000n;

// ---- logging ----------------------------------------------------------------

function writeLine(line: string): void {
  appendFileSync(logPath, `${line}\n`);
  console.log(line);
}

function logLine(record: Record<string, unknown>): void {
  writeLine(JSON.stringify({ ts: new Date().toISOString(), ...record }));
}

function logError(scope: string, err: unknown): void {
  const e = err as { shortMessage?: string; message?: string };
  logLine({ event: "error", scope, msg: e?.shortMessage ?? e?.message ?? String(err) });
}

// ---- state ------------------------------------------------------------------

interface BasePos {
  mode: "flat" | "long";
  entryFairUsd8: string;
  peakFairUsd8: string;
  entryBlock: string;
  baseUnits: string;
  usdcInUnits: string;
}

interface LaneState {
  positions: Record<string, BasePos>;
  lossUsd8: string;
  haltUntilBlock: string;
}

function loadState(): LaneState {
  try {
    const s = JSON.parse(readFileSync(statePath, "utf8")) as LaneState;
    if (s && s.positions) return s;
  } catch {
    /* fresh state */
  }
  return { positions: {}, lossUsd8: "0", haltUntilBlock: "0" };
}

function saveState(st: LaneState): void {
  const tmp = `${statePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(st));
  renameSync(tmp, statePath);
}

// ---- clients ----------------------------------------------------------------

interface Clients {
  pc: PublicClient<Transport>;
  wc: WalletClient<Transport, Chain, Account>;
  account: Account;
  sendTx?: (txArgs: Parameters<WalletClient<Transport, Chain, Account>["sendTransaction"]>[0]) => Promise<Hex>;
}

interface Market {
  base: string;
  baseToken: Address;
  feed: Address;
  fee: number;
  decimals: number;
  hist: { ts: bigint; px: bigint }[];
  armed: number; // consecutive evals above the anchor threshold
}

function feeFields(baseFee: bigint | null): {
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
} {
  const bid = (baseFee ?? 0n) + priorityBid;
  const fee = bid <= feeCap ? bid : feeCap;
  return { maxFeePerGas: fee, maxPriorityFeePerGas: fee };
}

async function readRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch {
    await new Promise((r) => setTimeout(r, 400));
    return await fn();
  }
}

async function baseFee(c: Clients): Promise<bigint | null> {
  const b = await c.pc.getBlock();
  return b.baseFeePerGas;
}

// Block-based deadline — the devnet chain clock runs far ahead of wall time.
async function deadline(c: Clients): Promise<bigint> {
  const b = await c.pc.getBlock();
  return b.timestamp + 300n;
}

async function ensureApprove(
  c: Clients,
  token: Address,
  want: bigint,
  grant: bigint,
  tag: string,
): Promise<boolean> {
  const cur = (await readRetry(() =>
    c.pc.readContract({
      address: token, abi: erc20Abi, functionName: "allowance",
      args: [c.account.address, router],
    }),
  )) as bigint;
  if (cur >= want) return true;
  const data = encodeFunctionData({
    abi: erc20Abi, functionName: "approve", args: [router, grant],
  });
  const hash = await c.sendTx!({ to: token, data, ...feeFields(await baseFee(c)) });
  logLine({ event: "momentum-approve", token, grant: grant.toString(), tag, tx: hash });
  const r = await c.pc.waitForTransactionReceipt({ hash });
  return r.status === "success";
}

async function quoteIn(
  c: Clients,
  m: Market,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): Promise<bigint | undefined> {
  try {
    const [amountOut] = (await readRetry(() =>
      c.pc.readContract({
        address: quoter, abi: quoterV2Abi,
        functionName: "quoteExactInputSingle",
        args: [
          { tokenIn, tokenOut, amountIn, fee: m.fee, sqrtPriceLimitX96: 0n },
        ],
      }),
    )) as [bigint, bigint, number, bigint];
    return amountOut;
  } catch {
    return undefined;
  }
}

async function swap(
  c: Clients,
  m: Market,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  amountOutMin: bigint,
  event: string,
  base: Record<string, unknown>,
): Promise<{ hash?: Hex; ok: boolean }> {
  const dl = await deadline(c);
  const data = encodeFunctionData({
    abi: swapRouterAbi,
    functionName: "exactInputSingle",
    args: [
      {
        tokenIn, tokenOut, fee: m.fee, recipient: c.account.address,
        deadline: dl, amountIn, amountOutMinimum: amountOutMin,
        sqrtPriceLimitX96: 0n,
      },
    ],
  });
  let gas = 0n;
  try {
    gas = ((await c.pc.estimateGas({
      account: c.account.address, to: router, data,
    })) * 13n) / 10n;
  } catch (err) {
    gas = 400_000n;
    logLine({ event: "momentum-est-fallback", msg: (err as { shortMessage?: string })?.shortMessage, ...base });
  }
  const hash = await c.sendTx!({
    to: router, data, gas: gas > 10_000_000n ? 10_000_000n : gas,
    ...feeFields(await baseFee(c)),
  });
  logLine({ event: `${event}-sent`, tx: hash, gas: gas.toString(), ...base });
  const receipt = await c.pc.waitForTransactionReceipt({ hash });
  const ok = receipt.status === "success";
  logLine({
    event: ok ? `${event}-landed` : `${event}-reverted`,
    tx: hash, gasUsed: receipt.gasUsed.toString(),
    minedBlock: receipt.blockNumber.toString(), ...base,
  });
  return { hash, ok };
}

// ---- main -------------------------------------------------------------------

async function main(): Promise<void> {
  if (!enabled) {
    logLine({ event: "momentum-disabled" });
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
      /* malformed ERIS_RPC_HEADERS ignored */
    }
  }
  const transport = http(rpcUrl, {
    timeout: 60_000,
    retryCount: 3,
    fetchOptions: Object.keys(headers).length ? { headers } : undefined,
    methods: { exclude: ["eth_fillTransaction"] },
  });
  const chain = {
    id: 31337,
    name: "ascon-devnet",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  } as const;
  const c: Clients = {
    pc: createPublicClient({ chain, transport }),
    wc: createWalletClient({ chain, transport, account }),
    account,
  };

  const sharedNonce = sharedNonceAllocator();
  const allocNonce = () =>
    sharedNonce
      ? sharedNonce.alloc(account.address, () =>
          c.pc.getTransactionCount({ address: account.address, blockTag: "pending" }),
        )
      : c.pc.getTransactionCount({ address: account.address, blockTag: "pending" });
  c.sendTx = async (txArgs) => {
    if (!sharedNonce) return c.wc.sendTransaction(txArgs);
    const nonce = await allocNonce();
    try {
      return await c.wc.sendTransaction({ ...txArgs, nonce });
    } catch (err) {
      if (sharedNonce) await sharedNonce.release(account.address, nonce);
      throw err;
    }
  };

  // Markets: bases with a uniswapV3 venue + an operator feed. WBTC units are
  // 8dp — approveBase is written for 18dp WETH; WBTC spends are small enough
  // that a 1e18 grant still bounds exposure (the wallet just can't hold more).
  const wantBases = new Set(
    envStr("MOMENTUM_BASES", "WETH,WBTC")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const state = loadState();
  const markets: Market[] = [];
  for (const mkt of DEFAULT_SEGMENT.markets) {
    if (!wantBases.has(mkt.base)) continue;
    const uni = mkt.venues.find((v) => v.kind === "uniswapV3");
    const feed = DEFAULT_FEEDS[mkt.base];
    if (!uni || !feed) continue;
    const decimals = (await readRetry(() =>
      c.pc.readContract({
        address: mkt.baseToken, abi: erc20Abi, functionName: "decimals",
      }),
    ).catch(() => undefined)) as number | undefined;
    const hasPersistedLong = state.positions[mkt.base]?.mode === "long";
    const dec = decimals ?? (hasPersistedLong ? decimalsByBase[mkt.base] : undefined);
    if (dec === undefined) {
      logLine({ event: "momentum-skip", base: mkt.base, reason: "decimals-read-failed" });
      continue;
    }
    if (decimals === undefined) {
      logLine({ event: "momentum-note", base: mkt.base, reason: "decimals-fallback", decimals: dec });
    }
    markets.push({
      base: mkt.base, baseToken: mkt.baseToken, feed,
      fee: (uni as { fee: number }).fee, decimals: dec, hist: [], armed: 0,
    });
  }

  logLine({
    event: "momentum-start", dryRun: DRY_RUN, ourAddress: account.address,
    bases: markets.map((m) => m.base), gapBps: gapBps.toString(),
    stopBps: stopBps.toString(), maxUsdcUnits: maxUsdcUnits.toString(),
    budgetBps: budgetBps.toString(),
  });

  if (!DRY_RUN) {
    await ensureApprove(c, usdc, maxUsdcUnits, approveUsdc, "startup");
    for (const m of markets) {
      const grant = approveByBase[m.base] ?? approveByBase.WETH;
      await ensureApprove(c, m.baseToken, grant / 10n, grant, "startup");
    }
  }

  const toWad = (units: bigint, decimals: number): bigint =>
    decimals === 18 ? units : units * 10n ** BigInt(18 - decimals);

  const balOf = (token: Address) =>
    readRetry(() =>
      c.pc.readContract({
        address: token, abi: erc20Abi, functionName: "balanceOf",
        args: [c.account.address],
      }),
    ) as Promise<bigint>;

  // Startup reconciliation: a persisted long whose wallet balance is gone was
  // closed while the lane was down — drop it so the state machine restarts
  // flat instead of waiting on a stop that can never fire.
  if (!DRY_RUN) {
    for (const m of markets) {
      const pos = state.positions[m.base];
      if (pos?.mode === "long") {
        const held = await balOf(m.baseToken).catch(() => -1n);
        if (held < 0n) {
          logLine({ event: "momentum-adopt-skip", base: m.base, reason: "balance-read-failed" });
          continue;
        }
        if (held <= 0n) {
          logLine({ event: "momentum-adopt-drop", base: m.base, reason: "no-balance" });
          state.positions[m.base] = { ...pos, mode: "flat" };
        }
      }
    }
    saveState(state);
  }

  let lastBlock = -1n;
  const evalOnce = async (block: bigint): Promise<void> => {
    const blk = await c.pc.getBlock({ blockNumber: block });
    const halted = BigInt(state.haltUntilBlock) > block;
    if (!halted && state.haltUntilBlock !== "0") {
      state.haltUntilBlock = "0";
      state.lossUsd8 = "0";
      saveState(state);
    }
    for (const m of markets) {
      // ---- fair read ----------------------------------------------------
      const feed = (await readRetry(() =>
        c.pc.readContract({
          address: m.feed, abi: feedAbi, functionName: "latestRoundData",
        }),
      ).catch((err: unknown) => {
        logError(`feed-${m.base}`, err);
        return undefined;
      })) as [bigint, bigint, bigint, bigint, bigint] | undefined;
      if (!feed) continue;
      const [, answer, , updatedAt] = feed;
      if (feedIsStale(answer, updatedAt, blk.timestamp, feedStaleSecs)) {
        logLine({ event: "momentum-skip", base: m.base, reason: "feed-stale", block: block.toString() });
        continue;
      }
      const px = answer; // USD8 per base unit

      m.hist.push({ ts: blk.timestamp, px });
      while (m.hist.length > 0 && blk.timestamp - m.hist[0].ts > anchorSecs) {
        m.hist.shift();
      }
      const anchor = anchorPx(m.hist, blk.timestamp, anchorSecs, anchorMode);
      const moveBps = gapMoveBps(px, anchor);

      const pos = state.positions[m.base];

      // ---- long side: trailing stop / timeout ---------------------------
      if (pos && pos.mode === "long") {
        const peak = BigInt(pos.peakFairUsd8);
        if (px > peak) {
          pos.peakFairUsd8 = px.toString();
          saveState(state);
        }
        const sPx = stopPx(BigInt(pos.peakFairUsd8), stopBps);
        const reason = exitReason(
          px, BigInt(pos.peakFairUsd8), stopBps, block, BigInt(pos.entryBlock), holdBlocks,
        );
        if (reason !== null) {
          if (DRY_RUN) {
            logLine({ event: "momentum-exit", base: m.base, reason, dryRun: true,
              px: px.toString(), stopPx: sPx.toString() });
          } else {
            const held = await balOf(m.baseToken).catch(() => 0n);
            const posUnits = BigInt(pos.baseUnits);
            const toSell = held < posUnits ? held : posUnits;
            if (toSell <= 0n) {
              logLine({ event: "momentum-exit", base: m.base, reason: "no-balance", block: block.toString() });
              state.positions[m.base] = { ...pos, mode: "flat" };
              saveState(state);
              continue;
            }
            if (!(await ensureApprove(c, m.baseToken, toSell, approveByBase[m.base] ?? approveByBase.WETH, "exit"))) {
              logLine({ event: "momentum-skip", base: m.base, reason: "exit-approve-failed", block: block.toString() });
              continue;
            }
            const out = await quoteIn(c, m, m.baseToken, usdc, toSell);
            if (out === undefined) {
              logLine({ event: "momentum-skip", base: m.base, reason: "exit-quote-failed", block: block.toString() });
              continue;
            }
            const minOut = (out * (BPS - slipBps)) / BPS;
            const r = await swap(c, m, m.baseToken, usdc, toSell, minOut,
              "momentum-exit",
              { base: m.base, reason, px: px.toString(), held: toSell.toString(), block: block.toString() });
            if (r.ok) {
              const soldWad = toWad(toSell, m.decimals);
              const evUsd8 = (soldWad * BigInt(pos.entryFairUsd8)) / WAD;
              const nowUsd8 = (soldWad * px) / WAD;
              const legUsd8 = nowUsd8 - evUsd8;
              const net = BigInt(state.lossUsd8) - legUsd8;
              state.lossUsd8 = (net < 0n ? 0n : net).toString();
              logLine({
                event: "momentum-close", base: m.base, reason,
                legFairUsd8: legUsd8.toString(), lossUsd8: state.lossUsd8,
                held: toSell.toString(),
              });
              if (BigInt(state.lossUsd8) >= haltUsd8) {
                state.haltUntilBlock = (block + haltBlockLen).toString();
                logLine({ event: "momentum-halt", base: m.base, until: state.haltUntilBlock });
              }
              state.positions[m.base] = { ...pos, mode: "flat" };
              saveState(state);
            }
          }
        }
        continue;
      }

      // ---- flat side: gap detection + confirm ---------------------------
      if (BigInt(state.haltUntilBlock) > block) continue;
      if (moveBps >= gapBps) {
        m.armed = nextArmed(m.armed, moveBps, gapBps);
        if (m.armed === 1) {
          logLine({ event: "momentum-gap", base: m.base, block: block.toString(),
            px: px.toString(), anchor: anchor.toString(), moveBps: moveBps.toString() });
        }
        if (m.armed < confirmN) {
          logLine({ event: "momentum-confirm", base: m.base, n: m.armed, of: confirmN });
          continue;
        }
      } else {
        m.armed = 0;
        continue;
      }

      // confirmed up-gap -> enter long
      const usdcBal = await balOf(usdc).catch(() => 0n);
      const spend = entrySpend(usdcBal, budgetBps, maxUsdcUnits);
      if (spend <= 0n) {
        logLine({ event: "momentum-skip", base: m.base, reason: "no-usdc" });
        continue;
      }
      const ethBal = await c.pc.getBalance({ address: c.account.address });
      if (ethBal < minEthWei) {
        logLine({ event: "momentum-skip", base: m.base, reason: "fuel-low", ethWei: ethBal.toString() });
        continue;
      }
      // Impact gate: shrink the spend until the quoter's implied fill price
      // sits within IMPACT_BPS of fair — the live probe only covers small
      // sizes, so a big send would otherwise revert on minOut after the
      // pool moves past the quote.
      let sendSpend = spend;
      let out = await quoteIn(c, m, usdc, m.baseToken, sendSpend);
      while (out !== undefined && out > 0n) {
        const impliedUsd8 = (sendSpend * 10n ** BigInt(m.decimals + 2)) / out;
        if (impliedUsd8 <= (px * (BPS + impactBps)) / BPS) break;
        sendSpend /= 2n;
        if (sendSpend < minSpendUnits) { out = 0n; break; }
        out = await quoteIn(c, m, usdc, m.baseToken, sendSpend);
      }
      if (out === undefined || out <= 0n) {
        logLine({ event: "momentum-skip", base: m.base, reason: "impact-too-deep", spend: spend.toString(), block: block.toString() });
        continue;
      }
      if (sendSpend !== spend) {
        logLine({ event: "momentum-note", base: m.base, reason: "impact-shrink",
          spend: sendSpend.toString(), from: spend.toString(), block: block.toString() });
      }
      if (DRY_RUN) {
        logLine({ event: "momentum-enter", base: m.base, dryRun: true,
          spend: sendSpend.toString(), out: out.toString(), px: px.toString() });
        m.armed = 0;
        continue;
      }
      if (!(await ensureApprove(c, usdc, sendSpend, approveUsdc, "entry"))) {
        logLine({ event: "momentum-skip", base: m.base, reason: "entry-approve-failed", block: block.toString() });
        continue;
      }
      const heldPre = await balOf(m.baseToken).catch(() => 0n);
      const minOut = (out * (BPS - slipBps)) / BPS;
      const r = await swap(c, m, usdc, m.baseToken, sendSpend, minOut,
        "momentum-enter",
        { base: m.base, spend: sendSpend.toString(), px: px.toString(),
          moveBps: moveBps.toString(), block: block.toString() });
      if (r.ok) {
        const heldPost = await balOf(m.baseToken).catch(() => -1n);
        const delta = heldPost < 0n ? -1n : heldPost - heldPre;
        const bought = delta < 0n ? minOut : delta;
        if (delta < 0n) {
          logLine({ event: "momentum-enter-note", base: m.base,
            reason: heldPost < 0n ? "balance-read-failed" : "negative-delta",
            fallbackUnits: minOut.toString() });
        }
        state.positions[m.base] = {
          mode: "long", entryFairUsd8: px.toString(), peakFairUsd8: px.toString(),
          entryBlock: block.toString(), baseUnits: bought.toString(),
          usdcInUnits: sendSpend.toString(),
        };
        saveState(state);
        m.armed = 0;
      }
    }
  };

  const loop = async (): Promise<void> => {
    const block = await c.pc.getBlockNumber();
    if (block === lastBlock) return;
    lastBlock = block;
    await evalOnce(block);
    logLine({ event: "momentum-state", block: block.toString(),
      positions: Object.fromEntries(
        Object.entries(state.positions).map(([k, v]) => [k, v.mode]),
      ), lossUsd8: state.lossUsd8 });
  };

  if (ONCE) {
    await evalOnce(await c.pc.getBlockNumber());
    return;
  }
  // Poll on a timer — the feed block granularity is coarse enough that one
  // eval per new block suffices; the loop is cheap (1 feed read per base).
  for (;;) {
    try {
      await loop();
    } catch (err) {
      logError("loop", err);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

main().catch((err) => {
  logError("fatal", err);
  process.exit(1);
});
