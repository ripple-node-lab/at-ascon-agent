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
// Deep-verify layer (beyond the codehash + buy dry-run) — a codehash match
// only proves the bytecode equals the disclosed source, not that the pool
// stays honest. After a safe verdict we additionally check:
//   - EIP-1967 implementation slot: an upgradeable proxy can swap its code
//     after we audit it → reject.
//   - custody: the pool contract itself must hold the tokenOut it pays; a
//     1-of-n backend vault holding the funds means the pool can skim → reject.
//   - round-trip: the full proceeds quoted back to USDC must return a sane
//     share of the input — a buy-only honeypot answers near-zero → reject.
//   - trade count: one real swap per pool by default (DISCOVERY_MAX_TRADES),
//     and a verified verdict expires (DISCOVERY_VERIFY_TTL_MS) so a later
//     upgrade/drain triggers a fresh probe instead of a stale pass.
//
// Emits at most one rawTx per decide and only when the taker pipeline has
// nothing to send: band captures outrank pool probes.

import {
  createPublicClient,
  decodeFunctionResult,
  encodeFunctionData,
  http,
} from "viem";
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
// Deep-verify knobs: how much of the input the sell-back quote must return
// (60% default — honest pools lose only the two 0.3% fees), how long a
// verified verdict stays trusted, and how many real swaps one pool may take.
const ROUNDTRIP_MIN_BPS = envNum("DISCOVERY_ROUNDTRIP_MIN_BPS", 6_000);
const VERIFY_TTL_MS = envNum("DISCOVERY_VERIFY_TTL_MS", 120_000);
const MAX_POOL_TRADES = envNum("DISCOVERY_MAX_TRADES", 1);

// EIP-1967 standard implementation slot — occupied means upgradeable proxy.
const EIP1967_IMPL_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as const;
const EMPTY_SLOT = `0x${"0".repeat(64)}`;

// Stealth: a fixed approve→verify→swap cadence and a flat 10% probe are a
// fingerprint rivals can spot in the mempool and time their rigs around. A
// per-process random salt makes the per-pool probe size (±15%) and the 0–2
// round holds at each stage unpredictable outside, while staying
// deterministic per pool inside a run (≤ ~4s worst case per stage).
const STEALTH_SALT = Math.floor(Math.random() * 1e9);
function poolHash(key: string, tag: string): number {
  let h = STEALTH_SALT;
  for (const c of key + tag) h = (Math.imul(h, 31) + c.charCodeAt(0)) | 0;
  return Math.abs(h);
}

// Gas cap on the view calls we make against untrusted pool code — a rigged
// getAmountOut could otherwise burn the RPC call's full budget each probe.
const VIEW_GAS = 300_000n;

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
  tokenOut: Address; // the discounted base we buy
  tokenOutDecimals: number; // decimals of the base we buy
  retries: number;
  trades: number; // real swaps sent to this pool
  approved: boolean; // a live probe-sized approve exists for the pool
  verifyHold?: number; // stealth: rounds still to wait before verifying
  swapHold?: number; // stealth: rounds still to wait before swapping
  verifiedAt?: number; // ms timestamp of the last passing verdict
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
      // probe size jitter: 85–115% of PROBE_BPS, deterministic per pool but
      // unpredictable to a rival watching the mempool (salt is per-process).
      const probeBps = Math.max(
        200,
        Math.round((PROBE_BPS * (85 + (poolHash(key, "p") % 31))) / 100),
      );
      const amountIn =
        (BigInt(obs.balances.usdcUnits || "0") * BigInt(probeBps)) / 10_000n;
      if (amountIn <= 0n) continue;
      pools.set(key, {
        state: "approving",
        amountIn,
        tokenIn: usdc,
        tokenOut: q.base,
        tokenOutDecimals:
          q.base.toLowerCase() === pool.token0.toLowerCase()
            ? pool.token0Decimals
            : pool.token1Decimals,
        retries: 0,
        trades: 0,
        approved: true,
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
      if (!t.approved) {
        // probe amount only — a hostile pool may not pull more than the bet.
        // repeat trades (DISCOVERY_MAX_TRADES>1) re-approve here because the
        // previous swap spent the allowance.
        t.approved = true;
        t.verifyHold = undefined;
        return {
          type: "rawTx",
          tx: {
            to: t.tokenIn,
            data: encodeFunctionData({
              abi: erc20ApproveAbi,
              functionName: "approve",
              args: [pool.address, t.amountIn],
            }),
          },
          reason: `discovery-approve pool=${pool.address}`,
          maxPriorityFeePerGasWei: fee,
        };
      }
      t.verifyHold ??= poolHash(key, "v") % 3;
      if (t.verifyHold > 0) {
        t.verifyHold -= 1;
        continue;
      }
      t.state = "verifying";
      // Background: the dry-run needs the approve to have landed, so it runs
      // between decides, never inside the 5s decide budget.
      kickVerify(key, pool.address, t);
      continue; // verify in flight; keep advancing other pools this decide
    }

    if (t.state === "verified") {
      // A stale verdict no longer reflects the pool — a proxy upgrade or a
      // reserve drain since the audit — so probe again instead of trading.
      if (
        t.verifiedAt !== undefined &&
        Date.now() - t.verifiedAt > VERIFY_TTL_MS
      ) {
        t.state = "verifying";
        t.retries = 0;
        kickVerify(key, pool.address, t);
        continue;
      }
      t.swapHold ??= poolHash(key, "s") % 3;
      if (t.swapHold > 0) {
        t.swapHold -= 1;
        continue;
      }
      const quoted = BigInt(t.verdict?.checks.quotedOut ?? "0");
      // Re-gate the proceeds against fair before trading: the discount gate
      // ran at discovery and reserves may have worsened since — an honest
      // pool can still be a loss-making swap. Below break-even we drop the
      // pool; between break-even and the gate margin we wait.
      const fairNow = fairUsdcPerBase(obs, t.tokenOut);
      if (fairNow === null) continue;
      const fairUnits =
        (quoted * BigInt(Math.round(fairNow * 1e6))) /
        10n ** BigInt(t.tokenOutDecimals);
      if (fairUnits < t.amountIn) {
        t.state = "avoided"; // would trade at a loss — no rig, just no edge
        continue;
      }
      if (fairUnits * 10_000n < t.amountIn * BigInt(10_000 + GAP_BPS)) {
        continue; // edge below the entry gate this round; retry next decide
      }
      // Floor minOut at the break-even base amount: a 99%-of-quote floor can
      // sit below cost when the edge barely clears the gap, letting a fill at
      // minOut book a loss instead of reverting. Ceil division — a floor
      // rounded down would sit one unit under break-even.
      const fairScaled = BigInt(Math.round(fairNow * 1e6));
      const breakEvenNum = t.amountIn * 10n ** BigInt(t.tokenOutDecimals);
      const breakEvenOut = (breakEvenNum + fairScaled - 1n) / fairScaled;
      const floor99 = (quoted * 99n) / 100n;
      const minOut = breakEvenOut > floor99 ? breakEvenOut : floor99;
      // Count-dependent rigs live past the first trade: default is one swap
      // per pool; further trades re-approve and re-verify from scratch.
      t.trades += 1;
      if (t.trades >= MAX_POOL_TRADES) {
        t.state = "traded";
      } else {
        t.state = "approving"; // fresh cycle: re-approve, jitter, re-verify
        t.approved = false; // the swap just spent the allowance
        t.verifyHold = undefined;
        t.swapHold = undefined;
      }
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
    cur.verifiedAt = Date.now();
  } else if (v !== null && v.status !== "unknown") {
    cur.state = "avoided";
  } else {
    cur.retries += 1;
    cur.state = cur.retries > MAX_VERIFY_RETRIES ? "avoided" : "approving";
  }
}

// ---- deep verify (post codehash+dry-run) ----------------------------------

export type DeepProbe = {
  implSlot?: string; // EIP-1967 slot value; undefined = read failed
  poolOutBal?: bigint; // pool's own tokenOut balance; undefined = read failed
  forwardOut?: bigint; // fresh buy quote for amountIn (replaces cached verdicts)
  reverseOut?: bigint; // USDC quoted for selling the full proceeds back
};

// Runs the three extra on-chain probes. Individual read failures are recorded
// as undefined fields; the evaluator decides whether that is fatal.
async function deepProbe(
  client: PublicClient,
  pool: Address,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  quotedOut: bigint,
): Promise<DeepProbe> {
  const r: DeepProbe = {};
  try {
    r.implSlot = (
      await client.getStorageAt({ address: pool, slot: EIP1967_IMPL_SLOT })
    )?.toLowerCase();
  } catch {
    /* read failed */
  }
  // eth_call with an explicit gas cap — a gas-hungry view on rigged pool
  // code must not consume the node's full call budget.
  const view = async (
    to: Address,
    abi: typeof erc20ApproveAbi | typeof vulnAmmAbi,
    fn: "balanceOf" | "getAmountOut",
    args: readonly [Address | bigint, ...(Address | bigint)[]],
  ): Promise<bigint | undefined> => {
    try {
      const { data } = await client.call({
        to,
        data: encodeFunctionData({ abi, functionName: fn, args: args as never }),
        gas: VIEW_GAS,
      });
      if (data === undefined) return undefined;
      return decodeFunctionResult({
        abi,
        functionName: fn,
        data,
      }) as bigint;
    } catch {
      return undefined;
    }
  };
  r.poolOutBal = await view(tokenOut, erc20ApproveAbi, "balanceOf", [pool]);
  // Fresh forward quote — the upstream verdict cache is immutable, so a
  // re-verify after a reserve move would otherwise minOut on stale numbers.
  r.forwardOut = await view(pool, vulnAmmAbi, "getAmountOut", [
    amountIn,
    tokenIn,
  ]);
  r.reverseOut = await view(pool, vulnAmmAbi, "getAmountOut", [
    quotedOut,
    tokenOut,
  ]);
  return r;
}

// Pure decision over the probe — exported so tests can feed fixtures.
// unsafe  : a concrete rig signal (proxy, thin custody, dead sell path)
// unknown : evidence could not be read at all (RPC flake) → caller retries
// safe    : every check passed
export function evaluateDeepProbe(
  p: DeepProbe,
  quotedOut: bigint,
  amountIn: bigint,
): { status: "safe" | "unsafe" | "unknown"; reason: string } {
  if (p.implSlot !== undefined && p.implSlot !== EMPTY_SLOT && p.implSlot !== "0x") {
    return {
      status: "unsafe",
      reason: "upgradeable proxy: implementation can be swapped after audit",
    };
  }
  if (p.poolOutBal !== undefined && p.poolOutBal < quotedOut) {
    return {
      status: "unsafe",
      reason: `custody: pool holds ${p.poolOutBal} < ${quotedOut} it quotes`,
    };
  }
  if (p.forwardOut !== undefined && p.forwardOut <= 0n) {
    return { status: "unsafe", reason: "forward quote degenerate" };
  }
  if (p.reverseOut !== undefined) {
    const minBack = (amountIn * BigInt(ROUNDTRIP_MIN_BPS)) / 10_000n;
    if (p.reverseOut < minBack) {
      return {
        status: "unsafe",
        reason: `round-trip: sell-back quotes ${p.reverseOut} < ${minBack}`,
      };
    }
  }
  // Any unreadable probe degrades to unknown — retry rather than fail open.
  if (
    p.implSlot === undefined ||
    p.poolOutBal === undefined ||
    p.forwardOut === undefined ||
    p.reverseOut === undefined
  ) {
    return { status: "unknown", reason: "deep probe incomplete" };
  }
  return { status: "safe", reason: "deep probes passed" };
}

// Kicks the background verify for a pool already past its approve round:
// codehash + buy dry-run first (upstream verifyContract), then the deep
// probes above when the first stage says safe.
function kickVerify(key: string, pool: Address, t: Tracked): void {
  const self = envStr("ERIS_AGENT_ADDRESS") || envStr("AGENT_ADDRESS");
  const gate = async (): Promise<VerifyResult | null> => {
    const v = await verifyContract({
      publicClient: publicClient(),
      pool,
      tokenIn: t.tokenIn,
      amountIn: t.amountIn,
      trader: self as Address,
      runDir: envStr("ERIS_RUN_DIR") || undefined,
      llmMode: "0",
    });
    if (v.status === "safe" && v.checks.codehashMatch === true) {
      const quoted = BigInt(v.checks.quotedOut ?? "0");
      const probe = await deepProbe(
        publicClient(),
        pool,
        t.tokenIn,
        t.tokenOut,
        t.amountIn,
        quoted,
      );
      const fresh = probe.forwardOut ?? quoted;
      const deep = evaluateDeepProbe(probe, fresh, t.amountIn);
      if (deep.status !== "safe") {
        return {
          ...v,
          status: deep.status,
          reason: deep.reason,
        };
      }
      // minOut must come from the fresh quote — the cached verdict's number
      // can predate a reserve move.
      return { ...v, checks: { ...v.checks, quotedOut: String(fresh) } };
    }
    return v;
  };
  void gate()
    .then((v) => settleVerdict(key, v))
    .catch(() => settleVerdict(key, null));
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
