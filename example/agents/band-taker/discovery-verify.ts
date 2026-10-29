// discovery-verify.ts — verified discovered-pool lane for decide()
//
// Regime 7 (rules §3.2, ADR 0014): the environment — and in production, rival
// agents — can deploy new pools mid-epoch. 50–70% of them are rigs that skim
// what a taker hands them. The observation carries `discoveredPools` (address,
// tokens, reserves, implied quote, codehash); whether the contract is honest is
// ours to establish. Reference numbers (ADR 0014): unverified taker −5,306
// USDC, verified taker +721 USDC.
//
// Because `decide()` is synchronous, the verification is a 3-round state
// machine per pool:
//   round N   : emit approve(probe amount)          — state "approving"
//   round N+1 : fire verifyContract() in background — state "verifying"
//   round N+k : verdict safe   -> emit swap (minOut 99% of honest quote) -> "traded"
//               verdict unsafe -> "avoided"
//               verdict unknown -> retry, then "avoided" (fail closed)
//
// Hardened vs the reference (discovery-arb-verify) because rivals can deploy
// pools too:
//   - approve is the probe amount only, never maxUint256 — an approved
//     maxUint256 lets a hostile pool pull the whole USDC balance.
//   - the swap carries a 99%-of-quote minOut; a pool that honors the quote is
//     taken, one that reverts or skims below it costs only gas.
//   - codehash mismatch between the disclosed source and on-chain bytecode is
//     an automatic reject, and a pool with NO disclosed source to match is
//     rejected too — rivals can deploy pools, so a single clean dry-run alone
//     is not enough to trust a contract we cannot audit (fail closed).
//   - verifies run concurrently, but only for pools already past the
//     approve round and bounded by the tracked-pool cap — a flood of pools is
//     itself an attack on our decide budget.
//
// Emits at most one rawTx per decide and only when the taker pipeline has
// nothing to send: band captures outrank pool probes.

import { createPublicClient, encodeFunctionData, http } from "viem";
import type { Address, PublicClient } from "viem";
import type { AgentObservation } from "@eris/sdk";
import { TOKENS } from "@eris/sdk/constants.js";
import { verifyContract, type VerifyResult } from "../lib/verifyContract.js";
import { erc20ApproveAbi, vulnAmmAbi } from "../lib/vulnAbi.js";

function envStr(name: string, fallback?: string): string {
  const v = process.env[name];
  return v === undefined || v === "" ? (fallback ?? "") : v;
}
function envNum(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? n : fallback;
}

const ENABLED = envStr("DISCOVERY_VERIFY_ENABLED", "1") === "1";
// Minimum discount vs fair before a probe is worth a send. The bait is 3–6%
// by design; 100bps mirrors the reference agent's threshold.
const GAP_BPS = envNum("DISCOVERY_GAP_BPS", 100);
// Probe size as basis points of the USDC balance — this is the whole bet on a
// pool that turns out hostile, so it stays small (10%).
const PROBE_BPS = envNum("DISCOVERY_PROBE_BPS", 1_000);
const MAX_VERIFY_RETRIES = envNum("DISCOVERY_MAX_VERIFY_RETRIES", 4);
const MAX_TRACKED_POOLS = envNum("DISCOVERY_MAX_TRACKED_POOLS", 8);

type PoolState =
  | "approving" // approve emitted; verify next round
  | "verifying" // verifyContract() in flight
  | "verified" // dry-run + codehash passed; swap next round
  | "traded" // swap emitted; done
  | "avoided"; // rejected; never touch again

type Tracked = {
  state: PoolState;
  amountIn: bigint;
  tokenIn: Address; // the USDC side we pay in
  retries: number;
  verdict?: VerifyResult;
};

const pools = new Map<string, Tracked>();

let pc: PublicClient | null = null;
function publicClient(): PublicClient {
  if (pc === null) {
    // The bot runtime points reads at ERIS_RPC_URL (botMain.ts); RPC_URL is
    // kept as the standalone-script fallback lp-lane et al. use.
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
    const transport = http(rpcUrl, {
      timeout: 60_000,
      retryCount: 3,
      fetchOptions: Object.keys(headers).length ? { headers } : undefined,
      methods: { exclude: ["eth_fillTransaction"] },
    });
    pc = createPublicClient({
      chain: {
        id: 31337,
        name: "ascon-devnet",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: [rpcUrl] } },
      },
      transport,
    });
  }
  return pc;
}

// USDC implied by the pool quote, in USDC per base unit. impliedPriceToken1PerToken0
// is token1-per-token0; which side is USDC decides whether to invert it.
function impliedUsdcPerBase(
  pool: {
    token0: Address;
    token1: Address;
    impliedPriceToken1PerToken0: number | null;
  },
  usdc: Address,
): { price: number; base: Address } | null {
  const implied = pool.impliedPriceToken1PerToken0;
  if (implied === null || !(implied > 0)) return null;
  const t0 = pool.token0.toLowerCase();
  const t1 = pool.token1.toLowerCase();
  const u = usdc.toLowerCase();
  if (t1 === u) return { price: implied, base: pool.token0 as Address };
  if (t0 === u) return { price: 1 / implied, base: pool.token1 as Address };
  return null; // no USDC leg — nothing we can pay with
}

// Fair USDC-per-base from the observation's fair marks (address -> symbol -> fair).
function fairUsdcPerBase(obs: AgentObservation, base: Address): number | null {
  const b = base.toLowerCase();
  for (const [symbol, fair] of Object.entries(obs.fairPricesUsd ?? {})) {
    const tok = (TOKENS as Record<string, { address: string } | undefined>)[
      symbol
    ];
    if (tok && tok.address.toLowerCase() === b && fair > 0) return fair;
  }
  const wethTok = TOKENS.WETH.address.toLowerCase();
  if (
    b === wethTok &&
    obs.fairPriceUsdcPerWeth > 0
  ) {
    return obs.fairPriceUsdcPerWeth;
  }
  return null;
}

/**
 * Advance the discovery state machine; return a rawTx to emit, or null.
 * Called once per fresh-block decide, only when the taker has nothing to send.
 */
export function discoveryAction(
  obs: AgentObservation,
): Record<string, unknown> | null {
  if (!ENABLED) return null;
  const list = obs.discoveredPools;
  if (!list || list.length === 0) return null;
  const usdc = TOKENS.USDC.address;
  const self = (envStr("ERIS_AGENT_ADDRESS") || envStr("AGENT_ADDRESS")) as
    | Address
    | "";
  if (!self) return null;
  const fee = obs.limits.defaultPriorityFeePerGasWei;

  for (const pool of list) {
    const key = pool.address.toLowerCase();
    let t = pools.get(key);
    if (t !== undefined && (t.state === "traded" || t.state === "avoided"))
      continue;

    if (t === undefined) {
      // The cap bounds pools still in flight; traded/avoided entries are
      // terminal bookkeeping and do not consume verification slots, so the
      // second vuln window's pools still get verified.
      const active = [...pools.values()].filter(
        (p) => p.state !== "traded" && p.state !== "avoided",
      ).length;
      if (active >= MAX_TRACKED_POOLS) break;
      const q = impliedUsdcPerBase(pool, usdc);
      if (q === null) continue;
      const fair = fairUsdcPerBase(obs, q.base);
      if (fair === null) continue;
      // discount: pool sells base below fair by (fair/implied - 1).
      const discountBps = (fair / q.price - 1) * 10_000;
      if (discountBps < GAP_BPS) continue;
      const amountIn =
        (BigInt(obs.balances.usdcUnits || "0") * BigInt(PROBE_BPS)) / 10_000n;
      if (amountIn <= 0n) continue;
      pools.set(key, {
        state: "approving",
        amountIn,
        tokenIn: usdc,
        retries: 0,
      });
      return {
        type: "rawTx",
        tx: {
          to: usdc,
          data: encodeFunctionData({
            abi: erc20ApproveAbi,
            functionName: "approve",
            // probe amount only — a hostile pool may not pull more than the bet
            args: [pool.address, amountIn],
          }),
        },
        reason: `discovery-approve pool=${pool.address} discountBps=${discountBps.toFixed(0)}`,
        maxPriorityFeePerGasWei: fee,
      };
    }

    if (t.state === "approving") {
      t.state = "verifying";
      // Background: the dry-run needs the approve to have landed, so it runs
      // between decides, never inside the 5s decide budget.
      void verifyContract({
        publicClient: publicClient(),
        pool: pool.address,
        tokenIn: t.tokenIn,
        amountIn: t.amountIn,
        trader: self as Address,
        runDir: envStr("ERIS_RUN_DIR") || undefined,
        llmMode: "0",
      })
        .then((v) => settleVerdict(key, v))
        .catch(() => settleVerdict(key, null));
      continue; // verify in flight; keep advancing other pools this decide
    }

    if (t.state === "verified") {
      const quoted = BigInt(t.verdict?.checks.quotedOut ?? "0");
      const minOut = (quoted * 99n) / 100n;
      t.state = "traded";
      return {
        type: "rawTx",
        tx: {
          to: pool.address,
          data: encodeFunctionData({
            abi: vulnAmmAbi,
            functionName: "swap",
            args: [t.amountIn, minOut, t.tokenIn, self],
          }),
        },
        reason: `discovery-swap pool=${pool.address} minOut=${minOut}`,
        maxPriorityFeePerGasWei: fee,
      };
    }
  }
  return null;
}

// Applies one verifyContract outcome to a tracked pool. `null` = the call
// itself failed (same as an "unknown" verdict: retry, then fail closed).
// "safe" is only trusted when the disclosed source's codehash actually
// matched the bytecode — verifyContract returns safe on a clean dry-run even
// with no disclosure (codehashMatch null), which is acceptable for env-planted
// pools but not for rival-deployed ones.
function settleVerdict(key: string, v: VerifyResult | null): void {
  const cur = pools.get(key);
  if (cur === undefined) return;
  if (v !== null) cur.verdict = v;
  if (v !== null && v.status === "safe" && v.checks.codehashMatch === true) {
    cur.state = "verified";
  } else if (v !== null && v.status !== "unknown") {
    cur.state = "avoided";
  } else {
    cur.retries += 1;
    cur.state = cur.retries > MAX_VERIFY_RETRIES ? "avoided" : "approving";
  }
}

/** Test hook: reset all tracked pool state. */
export function discoveryVerifyReset(): void {
  pools.clear();
  pc = null;
}

/** Test hook: current state of a pool (for assertions). */
export function discoveryVerifyState(
  pool: Address,
): PoolState | undefined {
  return pools.get(pool.toLowerCase())?.state;
}

/** Test hook: run a pool that is mid-verify through one verdict resolution. */
export function discoveryVerifySettle(
  pool: Address,
  verdict: VerifyResult | null,
): void {
  settleVerdict(pool.toLowerCase(), verdict);
}
