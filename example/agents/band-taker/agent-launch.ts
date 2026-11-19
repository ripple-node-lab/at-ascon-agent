// agent-launch.ts — verified launch-token lane for decide() (official regime `launch`).
//
// The launch regime lists 2-3 new ERC-20 tokens mid-run through the environment's
// TokenLauncher, each in a thin Uniswap V3 pool against USDC. A per-token demand wave
// may or may not follow (`dudProb`/`waveStopProb` are seed-drawn and never disclosed);
// holdings are worth zero at the bell (ADR 0022). The only evidence is the pool's Swap
// tape: net USDC flowing in block after block means a wave; selling must happen before
// the wave wallet sells back or before the run ends.
//
// Verification (fail closed — registry entries alone do not prove an official launch):
//   - `launchPools` (lib/launchSwap.ts) already requires the token's `erc20` entry to be
//     `verified`, its `creator` to match the pool's creator, and the registered codehash
//     to be unchanged since registration (proxy-rug rejection). On top of that this lane
//     REQUIRES the AgentERC20 codehash match: a rival that deploys its own token+pool
//     never passes, and when the AgentERC20 artifact is unavailable the lane stays inert
//     rather than trusting listing shape alone.
//   - pools the agent itself created (`mine`) are skipped.
//
// decide() is synchronous, so all chain reads run in the background between decides and
// settle into watch state — same pattern as discovery-verify.ts's kickVerify. Each decide:
//   1. register new launch pools (fee read kicked once per pool);
//   2. kick a tape refresh per watch (Swap-log flow + pool state + held balance);
//   3. settle quote results and emit at most one rawBundle (approve+swap via swapBundle).
//
// Entry needs CONFIRM_BLOCKS consecutive blocks of net buying at >= MIN_FLOW_BPS of the
// pool's USDC reserve; sizing is min(SIZE_BPS of wallet USDC, MAX_RESERVE_BPS of reserve).
// Exit fires on the first net-selling block >= EXIT_FLOW_BPS, on MAX_HOLD_BLOCKS held, or
// when LAUNCH_EXIT_BLOCKS remain — tokens held at the bell score zero, so the end guard
// is what makes the lane safe to leave enabled.
//
// LAUNCH_LANE_ENABLED defaults OFF: the lane emits nothing until enabled, and on devnet
// (which has no launch episodes) it is inert even when on. Emits only when the taker
// pipeline is empty — band captures outrank launch trades, and a rawBundle cannot merge
// into a taker bundle anyway.

import { createPublicClient, http } from "viem";
import type { Address, Hex, PublicClient } from "viem";
import type { AgentObservation } from "@eris/sdk";
import { TOKENS } from "@eris/sdk/constants.js";
import {
  applySlippage,
  bpsOf,
  launchPools,
  launchPoolState,
  launchTokenCodehash,
  poolFee,
  poolFlow,
  quoteLaunch,
  swapBundle,
  tokenBalance,
  type LaunchPool,
} from "../lib/launchSwap.js";

function envStr(name: string, fallback?: string): string {
  const v = process.env[name];
  return v === undefined || v === "" ? (fallback ?? "") : v;
}
function envNum(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const v = Number(raw);
  return Number.isFinite(v) ? v : fallback;
}

const ENABLED = envStr("LAUNCH_LANE_ENABLED", "0") === "1";
const CONFIRM_BLOCKS = envNum("LAUNCH_CONFIRM_BLOCKS", 3);
const MIN_FLOW_BPS = envNum("LAUNCH_MIN_FLOW_BPS", 25);
const SIZE_BPS = envNum("LAUNCH_SIZE_BPS", 2000);
const MAX_RESERVE_BPS = envNum("LAUNCH_MAX_RESERVE_BPS", 1000);
const EXIT_FLOW_BPS = envNum("LAUNCH_EXIT_FLOW_BPS", 10);
const MAX_HOLD_BLOCKS = envNum("LAUNCH_MAX_HOLD_BLOCKS", 60);
const EXIT_BLOCKS = envNum("LAUNCH_EXIT_BLOCKS", 12);
const SLIPPAGE_BPS = envNum("LAUNCH_SLIPPAGE_BPS", 1000);
const MAX_WATCHES = envNum("LAUNCH_MAX_WATCHES", 8);
const MAX_QUOTE_FAILS = envNum("LAUNCH_MAX_QUOTE_FAILS", 3);
const MIN_USDC_UNITS = 1_000_000n;
// A zero token balance right after emitting the entry only means the bundle
// has not landed yet; give it this many blocks before concluding it failed.
const ENTRY_GRACE_BLOCKS = 8;

// ---- pure decision math (unit-testable without a chain) -------------------

export function streakNext(
  prev: number,
  net: bigint,
  netBps: number,
): number {
  if (net > 0n && netBps >= MIN_FLOW_BPS) return prev + 1;
  if (net < 0n) return 0;
  return prev;
}

export function entrySizeUnits(
  usdcBalanceUnits: bigint,
  usdcReserveUnits: bigint,
): bigint {
  const a = bpsOf(usdcBalanceUnits, SIZE_BPS);
  const b = bpsOf(usdcReserveUnits, MAX_RESERVE_BPS);
  return a < b ? a : b;
}

export type ExitReason = "sell-signal" | "max-hold" | "end-guard" | null;

export function exitReason(input: {
  net: bigint;
  netBps: number;
  heldBlocks: number;
  remaining: number;
}): ExitReason {
  if (input.net < 0n && -input.netBps >= EXIT_FLOW_BPS) return "sell-signal";
  if (input.heldBlocks >= MAX_HOLD_BLOCKS) return "max-hold";
  if (input.remaining <= EXIT_BLOCKS) return "end-guard";
  return null;
}

// ---- watches --------------------------------------------------------------

type Watch = {
  pool: LaunchPool;
  fee: number | null;
  readThrough: number;
  buyStreak: number;
  // Settled from the last tape refresh.
  usdcReserveUnits: bigint;
  lastNet: bigint;
  lastNetBps: number;
  heldUnits: bigint | undefined; // undefined = not read yet / unreadable
  enteredBlock: number | null;
  done: boolean;
  pendingRead: boolean;
  pendingQuote: "entry" | "exit" | null;
  pendingQuoteAmountIn: bigint;
  settledQuote: { amountIn: bigint; out: bigint } | null;
  quoteFailed: number;
};

const watches = new Map<string, Watch>();

let pc: PublicClient | null = null;
function publicClient(): PublicClient {
  if (pc === null) {
    const rpcUrl =
      envStr("ERIS_RPC_URL") ||
      envStr("RPC_URL", "https://ascon-rpc.nyx.foundation/");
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
        // malformed ERIS_RPC_HEADERS ignored, same as sdk/src/chain.ts
      }
    }
    pc = createPublicClient({
      chain: {
        id: 31337,
        name: "ascon-devnet",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: [rpcUrl] } },
      },
      transport: http(rpcUrl, {
        timeout: 60_000,
        retryCount: 3,
        fetchOptions: Object.keys(headers).length ? { headers } : undefined,
        methods: { exclude: ["eth_fillTransaction"] },
      }),
    });
  }
  return pc;
}

let codehashState: "pending" | "ok" | "unavailable" = "pending";
let codehashValue: Hex | null = null;
function kickCodehash(): void {
  if (codehashState !== "pending") return;
  void launchTokenCodehash(publicClient())
    .then((h) => {
      codehashValue = h;
      codehashState = h === null ? "unavailable" : "ok";
    })
    .catch(() => {
      // leave "pending": retry on the next decide
    });
}

function kickRefresh(key: string, w: Watch, block: number): void {
  w.pendingRead = true;
  const from = w.readThrough + 1;
  const needBalance = w.enteredBlock !== null;
  const self = (envStr("ERIS_AGENT_ADDRESS") ||
    envStr("AGENT_ADDRESS")) as Address;
  void (async () => {
    const [flow, state, held] = await Promise.all([
      poolFlow(publicClient(), w.pool, from, block),
      launchPoolState(publicClient(), w.pool),
      needBalance
        ? tokenBalance(publicClient(), w.pool.token, self)
        : Promise.resolve(undefined),
    ]);
    return { flow, state, held };
  })()
    .then(({ flow, state, held }) => {
      const cur = watches.get(key);
      if (cur === undefined) return;
      const net = flow.usdcInUnits - flow.usdcOutUnits;
      const reserve = state.usdcReserveUnits;
      const netBps = reserve > 0n ? Number((net * 10_000n) / reserve) : 0;
      cur.buyStreak = streakNext(cur.buyStreak, net, netBps);
      cur.lastNet = net;
      cur.lastNetBps = netBps;
      cur.usdcReserveUnits = reserve;
      cur.readThrough = block;
      if (needBalance) cur.heldUnits = held;
    })
    .catch(() => {
      // Read failure leaves state stale; the next decide retries.
    })
    .finally(() => {
      const cur = watches.get(key);
      if (cur !== undefined) cur.pendingRead = false;
    });
}

function kickQuote(
  key: string,
  w: Watch,
  kind: "entry" | "exit",
  amountIn: bigint,
  tokenIn: Address,
  tokenOut: Address,
): void {
  w.pendingQuote = kind;
  w.pendingQuoteAmountIn = amountIn;
  void quoteLaunch(publicClient(), {
    tokenIn,
    tokenOut,
    fee: w.fee ?? 3000,
    amountIn,
  })
    .then((out) => {
      const cur = watches.get(key);
      if (cur !== undefined) {
        cur.settledQuote = { amountIn, out };
      }
    })
    .catch(() => {
      const cur = watches.get(key);
      if (cur !== undefined) cur.quoteFailed += 1;
    })
    .finally(() => {
      const cur = watches.get(key);
      if (cur !== undefined) cur.pendingQuote = null;
    });
}

/** Advance the launch state machine; return a rawBundle to emit, or null. */
export function launchAction(
  obs: AgentObservation,
): Record<string, unknown> | null {
  if (!ENABLED) return null;
  const self = (envStr("ERIS_AGENT_ADDRESS") || envStr("AGENT_ADDRESS")) as
    | Address
    | "";
  if (!self) return null;
  const block = Number(obs.blockNumber);
  const fee = obs.limits.defaultPriorityFeePerGasWei;
  const remaining = obs.blocksRemaining ?? Number.POSITIVE_INFINITY;

  // Fail closed until the AgentERC20 codehash is provable.
  if (codehashState === "pending") kickCodehash();
  if (codehashState !== "ok" || codehashValue === null) return null;

  // Register newly listed pools (environment launches only — see header).
  for (const pool of launchPools(obs, { tokenCodehash: codehashValue })) {
    if (pool.mine) continue;
    const key = pool.pool.toLowerCase();
    if (watches.has(key) || watches.size >= MAX_WATCHES) continue;
    const w: Watch = {
      pool,
      fee: null,
      readThrough: Math.max(pool.registeredAtBlock, block - 1),
      buyStreak: 0,
      usdcReserveUnits: 0n,
      lastNet: 0n,
      lastNetBps: 0,
      heldUnits: undefined,
      enteredBlock: null,
      done: false,
      pendingRead: false,
      pendingQuote: null,
      pendingQuoteAmountIn: 0n,
      settledQuote: null,
      quoteFailed: 0,
    };
    watches.set(key, w);
    void poolFee(publicClient(), pool.pool)
      .then((f) => {
        const cur = watches.get(key);
        if (cur !== undefined) cur.fee = f;
      })
      .catch(() => {
        // fee stays null: the watch never enters (fail closed)
      });
  }

  // Kick tape refreshes, then evaluate each watch.
  for (const w of watches.values()) {
    if (w.done) continue;
    if (!w.pendingRead && w.readThrough < block) {
      kickRefresh(w.pool.pool.toLowerCase(), w, block);
    }
  }

  for (const [key, w] of watches) {
    if (w.done || w.pendingQuote !== null || w.settledQuote !== null) continue;
    if (w.quoteFailed >= MAX_QUOTE_FAILS) {
      w.done = true;
      continue;
    }

    if (w.enteredBlock !== null) {
      // ---- exit path ----
      if (w.heldUnits === 0n) {
        // Sold out already, or the entry bundle never filled.
        if (block - w.enteredBlock > ENTRY_GRACE_BLOCKS) {
          w.done = true;
        }
        continue;
      }
      if (w.heldUnits === undefined) continue; // cannot size a sale this round
      const reason = exitReason({
        net: w.lastNet,
        netBps: w.lastNetBps,
        heldBlocks: block - w.enteredBlock,
        remaining,
      });
      if (reason === null) continue;
      kickQuote(key, w, "exit", w.heldUnits, w.pool.token, TOKENS.USDC.address);
      continue;
    }

    // ---- entry path ----
    if (
      w.buyStreak < CONFIRM_BLOCKS ||
      w.fee === null ||
      remaining <= EXIT_BLOCKS
    )
      continue;
    const amountIn = entrySizeUnits(
      BigInt(obs.balances.usdcUnits || "0"),
      w.usdcReserveUnits,
    );
    if (amountIn < MIN_USDC_UNITS) continue;
    kickQuote(key, w, "entry", amountIn, TOKENS.USDC.address, w.pool.token);
  }

  // Emit at most one settled quote per decide.
  for (const w of watches.values()) {
    if (w.done || w.settledQuote === null) continue;
    const isExit = w.enteredBlock !== null;
    const q = w.settledQuote;
    w.settledQuote = null;
    if (isExit && q.out < MIN_USDC_UNITS) {
      w.done = true; // dust: not worth a swap, position abandoned
      continue;
    }
    const minOut = applySlippage(q.out, SLIPPAGE_BPS);
    if (isExit) {
      w.done = true; // one exit bundle per position
    } else {
      w.enteredBlock = block;
      w.heldUnits = undefined; // until the next tape read confirms the fill
    }
    return swapBundle({
      tokenIn: isExit ? w.pool.token : TOKENS.USDC.address,
      tokenOut: isExit ? TOKENS.USDC.address : w.pool.token,
      fee: w.fee ?? 3000,
      recipient: self as Address,
      amountIn: q.amountIn,
      minOut,
      reason: isExit
        ? "launch exit"
        : `launch entry pool=${w.pool.pool} streak=${w.buyStreak}`,
      maxPriorityFeePerGasWei: fee,
    });
  }
  return null;
}
