// lp-lane.ts — standalone Uniswap LP/maker lane: earns AMM fees on the venue's
// dominant swap flow by holding a mintLiquidity position in the busiest pool
// (WETH/USDC) centered on the fair price, collecting fees, and re-minting when
// the pool tick drifts out of range. Companion to executor-runner's taker
// legs — this lane is maker-side only.
//
//   npx tsx example/agents/band-taker/lp-lane.ts [--once] [--dry-run]
//
// Runs as its own process beside executor-runner (same timestamp-derived
// nonce convention as liquidation-watch: a second signer on the shared EOA
// never collides). Ops wiring: ops/scripts/run-executor-lp.sh is the
// canonical launcher (flock + env); default OFF via LP_LANE_ENABLED.
//
// Model:
//   - Pool slot0 -> (sqrtPriceX96, tick); tickSpacing on-chain with a config
//     fallback; NFPM.mint/decreaseLiquidity/collect are direct EOA sends —
//     this lane does NOT go through ArbExecutor (no profit assert, no atomic
//     bundle; LP ops are ordinary venue calls by design).
//   - Fair price comes from the operator feed (latestRoundData, USD8). The
//     range centers on the pool tick shifted toward fair, capped at half the
//     half-width (lp-math.lpRange); when the feed is unusable the lane falls
//     back to a full-range mint rather than a blind tight range.
//   - Rebalance = decreaseLiquidity + collect in one NFPM multicall, then a
//     fresh centered mint next eval — when the tick exits the range edge
//     buffer, or every LP_MAX_HOLD_BLOCKS when set.
//   - Minting is gated by the divergence/degraded-feed conventions: stale
//     feed (LP_FEED_STALE_SECS) or pool-vs-fair divergence >= LP_MAX_DIV_BPS
//     blocks fresh mints (removal/collect always allowed).
//   - Drawdown breaker (LP_HALT_*): realized losses (reverted sends,
//     removal proceeds under the mint mark) accumulate in a ledger at
//     LP_STATE_PATH; crossing LP_HALT_USD halts new sends for
//     LP_HALT_BLOCKS and re-arms when booked fee gains cool the ledger to
//     LP_RESUME_USD — the EDGE_DIV_* convention, LP-scoped.
//
// Env (LP_* prefix, following ARB_*/EDGE_*/LIQ_* conventions):
//   AGENT_PRIVATE_KEY        required. EOA holding the LP inventory.
//   RPC_URL                  default https://ascon-rpc.nyx.foundation/
//   ERIS_RPC_HEADERS         JSON object merged into RPC headers.
//   CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET — Cloudflare Access token.
//   LP_LANE_ENABLED          master switch, default "0" (OFF) — enable live
//                            deliberately via the launcher.
//   LP_POOL                  Uniswap V3 pool, default the deployment's
//                            WETH/USDC fee=3000 pool.
//   LP_NFPM                  nonfungiblePositionManager, default deployment.
//   LP_TOKEN0 / LP_TOKEN1    pool tokens (default sim USDC / WETH). Mint
//                            desired amounts map: token0=USDC, token1=WETH.
//   LP_FEED                  fair feed for the base (default WETH feed).
//   LP_MULTICALL3            batched-read contract, default deployment.
//   LP_TICK_SPACING          fallback spacing when the pool read fails,
//                            default 60 (fee=3000).
//   LP_BUDGET_BPS            fraction of each wallet balance per mint,
//                            default 3500 (half stays liquid for re-mint).
//   LP_MAX_NOTIONAL_WETH     per-mint WETH cap, whole-token decimal string,
//                            default "0.5" (0 = uncapped).
//   LP_MAX_NOTIONAL_USDC     per-mint USDC cap, default "2000" (0 = uncapped).
//   LP_HALF_WIDTH_SPACING    range half-width in spacings, default 60.
//   LP_EDGE_BUFFER_SPACING   drift buffer inside the range edges before a
//                            rebalance triggers, default 8.
//   LP_MAX_HOLD_BLOCKS       force a rebalance every N blocks, default 0
//                            (drift only).
//   LP_REBALANCE_ON_START   "1" removes the first managed position once on
//                            process start, then re-mints it at the current
//                            sizing on the next eval. One-shot in memory:
//                            used when ops scaling must resize an existing
//                            in-range position instead of waiting for drift.
//                            Unlike drift removal, the forced removal waits
//                            while a fresh mint would be blocked (stale feed
//                            without full-range fallback, divergence, or a
//                            breaker halt) so resize cannot strand the lane
//                            out of the pool.
//   LP_COLLECT_MIN_USD       collect only when pending fees exceed this,
//                            default 5 — a collect every block is gas waste.
//   LP_FEE_RECIPIENT        recipient for standalone fee collects. Default
//                            the lane EOA; ops sets the scored AT wallet so
//                            fees do not sit unscored until a sweep. Removal
//                            collects stay with the lane to fund the re-mint.
//   LP_MOVE_TO_SCORED_OWNER "1" moves each active lane-minted NFT to the
//                            scored wallet, then re-approves the lane as
//                            operator. Uses ASCON_AT_AGENT_PRIVATE_KEY unless
//                            LP_SCORE_OWNER_PRIVATE_KEY is set.
//   LP_BURN_EMPTY            "1" burns empty owned NFTs in small batches when
//                            there is no collect to send, default 1. This keeps
//                            resize churn from turning every positions scan
//                            into dozens of sequential reads.
//   LP_BURN_EMPTY_BATCH      empty-NFT burns per cleanup tx, default 8.
//   LP_BURN_EMPTY_RETRY_BLOCKS
//                            retry delay after a failed/estimation-blocked
//                            cleanup send, default 150.
//   LP_FULL_RANGE            "1" mints the protocol-wide range instead of a
//                            centered one, default 0.
//   LP_FEED_STALE_SECS       feed staleness bound; a stale feed blocks mints
//                            and drops the range to full-range, default 900.
//   LP_MAX_DIV_BPS           pool-vs-fair divergence mint gate, default 500
//                            (0 = off).
//   LP_HALT_USD              cumulative realized-loss halt bound, default 250.
//   LP_HALT_BLOCKS           halt horizon, default 150 (~5 min).
//   LP_RESUME_USD            ledger re-arm level after a halt, default 0.
//   LP_STATE_PATH            breaker ledger persistence, default
//                            <LP_LOG_PATH>.lp-state.json.
//   LP_POLL_MS               block-poll cadence, default 1000 (~half block
//                            time: sees every block, halves RPC use).
//   LP_LOG_PATH              JSONL event log, default lp-lane.jsonl.
//   LP_FEE_CAP_WEI           fee ceiling, default 0.5 gwei.
//   LP_PRIORITY_BID_WEI      priority bid over baseFee, default 0.5 gwei —
//                            LP sends are not racy; no need to outbid.
//   LP_GAS_LIMIT             explicit gas limit; 0 = estimate x1.3.
//   LP_MIN_WETH_WEI          dust floor for the WETH leg, default 0.005 WETH.
//   LP_MIN_USDC_UNITS        dust floor for the USDC leg, default 10 USDC.
//   LP_APPROVE_WETH / LP_APPROVE_USDC  bounded startup allowances to the
//                            NFPM, defaults 5 WETH / 20000 USDC.
//
// Flags: --once (one eval pass, then exit) · --dry-run (reads + logs only).
//
// JSONL events: lp-state (per-block tick/position snapshot), lp-mint /
// lp-mint-sent / lp-mint-landed / lp-mint-reverted, lp-collect, lp-remove,
// lp-rebalance, lp-skip (gated: feed-stale / divergence / breaker / budget /
// dust / max-positions), lp-approve, lp-halt, lp-error, lp-disabled, start.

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
import {
  lpBreakerAddGain,
  lpBreakerAddLoss,
  lpBreakerAllows,
  lpBreakerParse,
  lpBreakerInit,
  lpCollectFloorUsd8,
  lpDivergenceBps,
  lpMintGate,
  lpRange,
  lpRebalanceDue,
  lpSize,
  lpStartResizeGate,
  tickToUsdcPerWeth,
  type LpBreakerState,
} from "./lp-math.js";
import { feedIsStale } from "./edge-math.js";

// ---- ABIs -------------------------------------------------------------------

const poolAbi = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function tickSpacing() view returns (int24)",
  "function liquidity() view returns (uint128)",
]);

const nfpmAbi = parseAbi([
  "function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline) params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function decreaseLiquidity((uint256 tokenId, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline) params) payable returns (uint256 amount0, uint256 amount1)",
  "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max) params) payable returns (uint256 amount0, uint256 amount1)",
  "function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  "function balanceOf(address owner) view returns (uint256)",
  "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function getApproved(uint256 tokenId) view returns (address)",
  "function approve(address to, uint256 tokenId)",
  "function transferFrom(address from, address to, uint256 tokenId)",
  "function burn(uint256 tokenId) payable",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
]);

const feedAbi = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

// ---- defaults (current deployment — LP_* envs override) ---------------------

const DEFAULT_POOL =
  "0x24f7f1744a9fF6Da261bd6FCa8Ceda8cdbbCd73d" as Address; // WETH/USDC fee=3000
const DEFAULT_NFPM =
  "0xa7A0a6aC6d14f4965D4474bb269f290383e5642d" as Address;
const DEFAULT_USDC =
  "0x04370d7F67549867eB93427B453FF5F6ceb0A27A" as Address; // token0, 6dp
const DEFAULT_WETH =
  "0x4806ddDB48da9285EED230C907075861a50A75f4" as Address; // token1, 18dp
const DEFAULT_FEED =
  "0xac9839ca382fda9a7d0aa84f1a97e98345def33c" as Address; // WETH fair feed
const DEFAULT_MULTICALL3 =
  "0x138dcaD3D08FdfC3C8652955b8c29DD02Ea070BC" as Address;
const POOL_FEE = 3000;
const MAX_UINT128 = (1n << 128n) - 1n;

// ---- env --------------------------------------------------------------------

function envStr(name: string, fallback?: string): string {
  const v = process.env[name];
  return v !== undefined && v !== "" ? v : (fallback ?? "");
}

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const ONCE = args.includes("--once");

const enabled = envStr("LP_LANE_ENABLED", "0") === "1";
const rpcUrl = envStr("RPC_URL", "https://ascon-rpc.nyx.foundation/");
const poolAddr = envStr("LP_POOL", DEFAULT_POOL) as Address;
const nfpm = envStr("LP_NFPM", DEFAULT_NFPM) as Address;
const token0 = envStr("LP_TOKEN0", DEFAULT_USDC) as Address;
const token1 = envStr("LP_TOKEN1", DEFAULT_WETH) as Address;
const feedAddr = envStr("LP_FEED", DEFAULT_FEED) as Address;
const multicall3 = envStr("LP_MULTICALL3", DEFAULT_MULTICALL3) as Address;
const tickSpacingDefault = Number(envStr("LP_TICK_SPACING", "60"));
const budgetBps = BigInt(envStr("LP_BUDGET_BPS", "3500"));
const maxWethWei = parseUnits(envStr("LP_MAX_NOTIONAL_WETH", "0.5"), 18);
const maxUsdcUnits = parseUnits(envStr("LP_MAX_NOTIONAL_USDC", "2000"), 6);
const halfWidthSpacing = Number(envStr("LP_HALF_WIDTH_SPACING", "60"));
const edgeBufferSpacing = Number(envStr("LP_EDGE_BUFFER_SPACING", "8"));
const maxHoldBlocks = BigInt(envStr("LP_MAX_HOLD_BLOCKS", "0"));
const rebalanceOnStart = envStr("LP_REBALANCE_ON_START", "0") === "1";
const collectMinUsd8 = parseUnits(envStr("LP_COLLECT_MIN_USD", "5"), 8);
const haltedCollectMinUsd8 = parseUnits(
  envStr("LP_HALTED_COLLECT_MIN_USD", "5"),
  8,
);
const feeRecipientEnv = envStr("LP_FEE_RECIPIENT", "");
const moveToScoredOwner = envStr("LP_MOVE_TO_SCORED_OWNER", "0") === "1";
const burnEmpty = envStr("LP_BURN_EMPTY", "1") === "1";
const burnEmptyBatch = Math.min(
  16,
  Math.max(1, Math.floor(Number(envStr("LP_BURN_EMPTY_BATCH", "8")) || 8)),
);
const burnEmptyRetryBlocks = BigInt(envStr("LP_BURN_EMPTY_RETRY_BLOCKS", "150"));
const fullRange = envStr("LP_FULL_RANGE", "0") === "1";
const feedStaleSecs = BigInt(envStr("LP_FEED_STALE_SECS", "900"));
const maxDivBps = BigInt(envStr("LP_MAX_DIV_BPS", "500"));
const haltUsd8 = parseUnits(envStr("LP_HALT_USD", "250"), 8);
const haltBlocks = BigInt(envStr("LP_HALT_BLOCKS", "150"));
const resumeUsd8 = parseUnits(envStr("LP_RESUME_USD", "0"), 8);
const pollMs = Number(envStr("LP_POLL_MS", "1000"));
const logPath = envStr("LP_LOG_PATH", "lp-lane.jsonl");
const statePath = envStr("LP_STATE_PATH", `${logPath}.lp-state.json`);
const feeCap = BigInt(envStr("LP_FEE_CAP_WEI", "500000000"));
const priorityBid = BigInt(envStr("LP_PRIORITY_BID_WEI", "500000000"));
const gasLimitOverride = BigInt(envStr("LP_GAS_LIMIT", "0"));
const minWethWei = parseUnits(envStr("LP_MIN_WETH_WEI", "0.005"), 18);
const minUsdcUnits = parseUnits(envStr("LP_MIN_USDC_UNITS", "10"), 6);
const approveWeth = parseUnits(envStr("LP_APPROVE_WETH", "5"), 18);
const approveUsdc = parseUnits(envStr("LP_APPROVE_USDC", "20000"), 6);
// A reverted send's booked loss: gas burned, floored at a flat $5 rather than
// re-measuring each receipt — the ledger only needs an order of magnitude.
const SEND_LOSS_USD8 = parseUnits(envStr("LP_SEND_LOSS_USD", "5"), 8);
const USD8_PER_USDC = 100n;
const WAD = 10n ** 18n;

// ---- logging ----------------------------------------------------------------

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

let errCount = 0;
function logError(scope: string, err: unknown): void {
  errCount += 1;
  if (errCount === 1 || errCount % 120 === 0) {
    logLine({ event: "lp-error", scope, count: errCount, msg: errReason(err) });
  }
}

// ---- breaker persistence ------------------------------------------------------

function loadBreaker(): LpBreakerState {
  try {
    return lpBreakerParse(readFileSync(statePath, "utf8"));
  } catch {
    return lpBreakerInit();
  }
}

function saveBreaker(st: LpBreakerState): void {
  try {
    const tmp = `${statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(st));
    renameSync(tmp, statePath);
  } catch (err) {
    logError("state-save", err);
  }
}

// ---- fees -------------------------------------------------------------------

function feeFields(baseFee: bigint | null): {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
} {
  const bid = (baseFee ?? 0n) + priorityBid;
  const fee = bid <= feeCap ? bid : feeCap;
  return { maxFeePerGas: fee, maxPriorityFeePerGas: fee };
}

// ---- lane -------------------------------------------------------------------

interface TxSender {
  pc: PublicClient;
  // Patient receipt/nonce-chain reads. pc is deliberately fail-fast because
  // it is the block-loop critical path; receipt waits are idempotent but may
  // legitimately need more than one short HTTP timeout.
  rc: PublicClient;
  account: Account;
  sendTx?: (txArgs: Parameters<WalletClient<Transport, Chain, Account>["sendTransaction"]>[0]) => Promise<Hex>;
}

interface LpClients extends TxSender {
  wc: WalletClient<Transport, Chain, Account>;
  // NONCE_DIR-aware send wrappers, installed where the clients are built.
  sendWrite?: (txArgs: Parameters<WalletClient<Transport, Chain, Account>["writeContract"]>[0]) => Promise<Hex>;
}

interface Position {
  tokenId: bigint;
  owner: Address;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  owed0: bigint; // USDC units
  owed1: bigint; // WETH wei
  mintBlock: bigint;
}

// USD8 value of pending fees: owed0 (USDC) + owed1 (WETH at fair).
function feesUsd8(
  pending: { owed0: bigint; owed1: bigint },
  fairUsd8: bigint,
): bigint {
  return pending.owed0 * USD8_PER_USDC + (pending.owed1 * fairUsd8) / WAD;
}

// The RPC gateway transiently rejects a share of eth_calls under load
// ("Request exceeds defined limit") — one short retry clears most of them
// without hiding persistent failures (the second miss still surfaces as
// logError + undefined below).
async function readRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch {
    await new Promise((r) => setTimeout(r, 400));
    return await fn();
  }
}

// readPositions returns undefined when ANY enumeration step fails: a dropped
// read would hide an open NFT and the eval below would mint a duplicate the
// lane then can't see past (managed picks the first active position only).
// Enumeration stays unconditional — a cached id set can't see same-count
// swaps and only saves ~1 call/block, not worth the staleness surface.
// Scored-owner mode enumerates both the lane and the scoring wallet, but only
// positions the lane owns or is approved to manage: foreign NFTs sent to the
// scoring wallet must not become this lane's inventory merely because they are
// in the same pool.
async function readPositions(
  c: LpClients,
  owners: readonly Address[],
): Promise<Position[] | undefined> {
  const out: Position[] = [];
  const seen = new Set<string>();
  for (const owner of owners) {
    let n: bigint;
    try {
      n = await readRetry(() =>
        c.pc.readContract({
          address: nfpm, abi: nfpmAbi, functionName: "balanceOf",
          args: [owner],
        }),
      );
    } catch (err) {
      logError("balanceOf", err);
      return undefined;
    }
    for (let i = 0n; i < n; i++) {
      try {
        const tokenId = await readRetry(() =>
          c.pc.readContract({
            address: nfpm, abi: nfpmAbi, functionName: "tokenOfOwnerByIndex",
            args: [owner, i],
          }),
        );
        const key = tokenId.toString();
        if (seen.has(key)) continue;
        seen.add(key);
        const approved = await readRetry(() =>
          c.pc.readContract({
            address: nfpm, abi: nfpmAbi, functionName: "getApproved", args: [tokenId],
          }),
        );
        const lane = c.account.address.toLowerCase();
        // Check operator authority before the positions tuple: a third party
        // can spam the scoring wallet with foreign NFTs, and those should cost
        // the lightest possible enumeration reads rather than full position
        // decoding every block.
        if (
          owner.toLowerCase() !== lane &&
          approved.toLowerCase() !== lane
        ) continue;
        const p = await readRetry(() =>
          c.pc.readContract({
            address: nfpm, abi: nfpmAbi, functionName: "positions", args: [tokenId],
          }),
        );
        // Only manage positions in OUR pool pair/fee — a foreign position is
        // left alone (owned but out of scope).
        if (
          p[2].toLowerCase() !== token0.toLowerCase() ||
          p[3].toLowerCase() !== token1.toLowerCase() ||
          Number(p[4]) !== POOL_FEE
        ) continue;
        out.push({
          tokenId,
          owner,
          tickLower: Number(p[5]),
          tickUpper: Number(p[6]),
          liquidity: p[7],
          owed0: p[10],
          owed1: p[11],
          mintBlock: 0n, // stamped by the caller's held-map when known
        });
      } catch (err) {
        logError("positions", err);
        return undefined;
      }
    }
  }
  return out;
}

// Read only token ids this lane has already discovered. Post-startup foreign
// NFT spam never enters this set, so it cannot impose a linear per-block read
// cost. If a known-id read fails (including a burn that raced local state), the
// caller falls back to one rediscovery scan rather than risking a hidden live
// position.
async function readKnownPositions(
  c: LpClients,
  owners: readonly Address[],
  tokenIds: ReadonlySet<string>,
): Promise<Position[] | undefined> {
  const out: Position[] = [];
  const ownerOk = new Set(owners.map((o) => o.toLowerCase()));
  const lane = c.account.address.toLowerCase();
  for (const key of tokenIds) {
    const tokenId = BigInt(key);
    try {
      const [owner, approved, p] = await readRetry(() =>
        c.pc.multicall({
          allowFailure: false,
          contracts: [
            {
              address: nfpm,
              abi: nfpmAbi,
              functionName: "ownerOf",
              args: [tokenId],
            },
            {
              address: nfpm,
              abi: nfpmAbi,
              functionName: "getApproved",
              args: [tokenId],
            },
            {
              address: nfpm,
              abi: nfpmAbi,
              functionName: "positions",
              args: [tokenId],
            },
          ],
        }),
      );
      if (
        !ownerOk.has(owner.toLowerCase()) ||
        (owner.toLowerCase() !== lane && approved.toLowerCase() !== lane)
      ) continue;
      if (
        p[2].toLowerCase() !== token0.toLowerCase() ||
        p[3].toLowerCase() !== token1.toLowerCase() ||
        Number(p[4]) !== POOL_FEE
      ) continue;
      out.push({
        tokenId,
        owner,
        tickLower: Number(p[5]),
        tickUpper: Number(p[6]),
        liquidity: p[7],
        owed0: p[10],
        owed1: p[11],
        mintBlock: 0n,
      });
    } catch (err) {
      logError("known-positions", err);
      return undefined;
    }
  }
  return out;
}

// Pending fees claimable RIGHT NOW, including accrued-but-unpoked swap fees
// that positions()'s tokensOwed fields can't see — measured by simulating the
// collect the lane would send (the sdk's own pre-send pattern).
async function pendingFees(
  c: LpClients,
  tokenId: bigint,
  fallback: { owed0: bigint; owed1: bigint },
): Promise<{ owed0: bigint; owed1: bigint }> {
  try {
    const sim = await c.pc.simulateContract({
      account: c.account.address,
      address: nfpm,
      abi: nfpmAbi,
      functionName: "collect",
      args: [
        {
          tokenId,
          recipient: c.account.address,
          amount0Max: MAX_UINT128,
          amount1Max: MAX_UINT128,
        },
      ],
    });
    return { owed0: sim.result[0], owed1: sim.result[1] };
  } catch (err) {
    // Simulation failing does not erase the fees positions() already
    // reported — fall back to tokensOwed rather than skipping the collect.
    logError("pending-fees", err);
    return fallback;
  }
}

// Management check run only right before a send — a tokenId the lane neither
// owns nor is approved for must never be targeted by collect/remove. A read
// failure returns true so the send's own simulation keeps gating.
async function canManageNfpm(c: LpClients, tokenId: bigint): Promise<boolean> {
  try {
    const [owner, approved] = await Promise.all([
      c.pc.readContract({
        address: nfpm, abi: nfpmAbi, functionName: "ownerOf", args: [tokenId],
      }),
      c.pc.readContract({
        address: nfpm, abi: nfpmAbi, functionName: "getApproved", args: [tokenId],
      }),
    ]);
    const lane = c.account.address.toLowerCase();
    return owner.toLowerCase() === lane || approved.toLowerCase() === lane;
  } catch {
    return true;
  }
}

async function ensureApprove(
  c: LpClients,
  token: Address,
  needed: bigint,
  grant: bigint,
  tag: string,
): Promise<boolean> {
  const allow = await c.pc.readContract({
    address: token, abi: erc20Abi, functionName: "allowance",
    args: [c.account.address, nfpm],
  });
  if (allow >= needed) return true;
  const g = grant > needed ? grant : needed;
  const hash = await c.sendWrite!({
    address: token, abi: erc20Abi, functionName: "approve",
    args: [nfpm, g], ...feeFields(await baseFee(c)),
  });
  logLine({ event: "lp-approve", tx: hash, token, grant: g.toString(), tag });
  const receipt = await c.rc.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    logLine({ event: "lp-approve-reverted", tx: hash, token, tag });
    return false;
  }
  return true;
}

class PreBroadcastError extends Error {
  constructor(cause: unknown) {
    super(errReason(cause));
    this.name = "PreBroadcastError";
  }
}

async function sendCall(
  c: TxSender,
  data: Hex,
  event: string,
  base: Record<string, unknown>,
  gasFallback: bigint,
  sendOnEstimateFailure = true,
): Promise<{ hash?: Hex; ok: boolean; skipped?: boolean }> {
  let gas = gasLimitOverride;
  if (gas <= 0n) {
    try {
      gas =
        ((await c.pc.estimateGas({
          account: c.account.address, to: nfpm, data,
        })) * 13n) / 10n;
    } catch (err) {
      logLine({ event: "lp-est-fallback", msg: errReason(err), ...base });
      if (!sendOnEstimateFailure) return { ok: false, skipped: true };
      gas = gasFallback;
    }
  }
  let fees: ReturnType<typeof feeFields>;
  try {
    fees = feeFields(await baseFee(c));
  } catch (err) {
    // No transaction was even constructed. A fee-read timeout must not be
    // booked as a trading loss or trip the breaker.
    logLine({ event: `${event}-prebroadcast-skip`, msg: errReason(err), ...base });
    return { ok: false, skipped: true };
  }
  let hash: Hex;
  try {
    hash = await c.sendTx!({
      to: nfpm, data,
      gas: gas > 10_000_000n ? 10_000_000n : gas,
      ...fees,
    });
  } catch (err) {
    if (err instanceof PreBroadcastError) {
      logLine({ event: `${event}-prebroadcast-skip`, msg: errReason(err), ...base });
      return { ok: false, skipped: true };
    }
    throw err;
  }
  logLine({ event: `${event}-sent`, tx: hash, gas: gas.toString(), ...base });
  const receipt = await c.rc.waitForTransactionReceipt({ hash });
  const ok = receipt.status === "success";
  logLine({
    event: ok ? `${event}-landed` : `${event}-reverted`,
    tx: hash,
    gasUsed: receipt.gasUsed.toString(),
    minedBlock: receipt.blockNumber.toString(),
    ...base,
  });
  return { hash, ok };
}

// Move a freshly minted lane-owned NFT into the scoring wallet without giving
// up lane control: the lane first approves the scoring wallet, then the
// scoring wallet sends one multicall that pulls the NFT and approves the lane
// as the new token's operator. The scorer's provenance rule requires the
// Transfer(to = agent) log to be emitted in a transaction whose tx.from is the
// agent itself, so the scoring wallet — not the lane — must send the pull.
async function movePositionToScoredOwner(
  c: LpClients,
  scored: TxSender,
  tokenId: bigint,
  block: bigint,
): Promise<boolean> {
  const lane = c.account.address;
  const owner = scored.account.address;
  const approveData = encodeFunctionData({
    abi: nfpmAbi,
    functionName: "approve",
    args: [owner, tokenId],
  });
  const approved = await sendCall(c, approveData, "lp-owner-approve", {
    tokenId: tokenId.toString(), owner, block: block.toString(),
  }, 250_000n, false);
  if (!approved.ok) return false;
  const data = encodeFunctionData({
    abi: nfpmAbi,
    functionName: "multicall",
    args: [[
      encodeFunctionData({
        abi: nfpmAbi,
        functionName: "transferFrom",
        args: [lane, owner, tokenId],
      }),
      encodeFunctionData({
        abi: nfpmAbi,
        functionName: "approve",
        args: [lane, tokenId],
      }),
    ]],
  });
  // bot.ts does not join the lane nonce-allocator file, so the one thing we
  // can do for the rare scoring-wallet send is avoid a known-pending bot tx
  // before reserving our nonce. A simultaneous construction race can still
  // produce nonce-too-low; the next eval retries and the allocator releases
  // the failed reservation.
  for (let i = 0; i < 20; i++) {
    const [latest, pending] = await Promise.all([
      c.pc.getTransactionCount({ address: owner, blockTag: "latest" }),
      c.pc.getTransactionCount({ address: owner, blockTag: "pending" }),
    ]);
    if (latest === pending) break;
    if (i === 19) {
      logLine({
        event: "lp-skip", reason: "score-owner-pending",
        tokenId: tokenId.toString(), block: block.toString(),
      });
      return false;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  const moved = await sendCall(scored, data, "lp-score-owner-transfer", {
    tokenId: tokenId.toString(), owner, block: block.toString(),
  }, 550_000n, false);
  return moved.ok;
}

async function baseFee(c: TxSender): Promise<bigint | null> {
  const b = await c.pc.getBlock();
  return b.baseFeePerGas;
}

// The devnet chain clock can run far ahead of wall time, so a wall-clock
// deadline is already 'too old' on-chain. Base it on the latest block instead.
async function deadline(c: LpClients): Promise<bigint> {
  const b = await c.pc.getBlock();
  return b.timestamp + 300n;
}

// ---- main -------------------------------------------------------------------

async function main(): Promise<void> {
  if (!enabled) {
    logLine({ event: "lp-disabled" });
    return;
  }
  const account = privateKeyToAccount(envStr("AGENT_PRIVATE_KEY") as Hex);
  const feeRecipient = (feeRecipientEnv || account.address) as Address;
  if (feeRecipient.toLowerCase() === "0x0000000000000000000000000000000000000000") {
    throw new Error("LP_FEE_RECIPIENT must not be the zero address");
  }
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
      // malformed ERIS_RPC_HEADERS is ignored, same as sdk/src/chain.ts
    }
  }
  const transportOpts = {
    fetchOptions: Object.keys(headers).length ? { headers } : undefined,
    // The gateway 403s eth_fillTransaction; exclude it so sends do not pay viem's retry (sdk chain.ts).
    methods: { exclude: ["eth_fillTransaction"] },
  };
  // Reads are the block-loop critical path. The production gateway sometimes
  // leaves one HTTP request hanging for the full minute; with viem retries
  // that froze width-10 LP evaluations for roughly two minutes even though
  // the next eval could simply re-read fresh state. Keep idempotent reads on
  // a short budget and let the following poll retry naturally. Sends use the
  // separate patient write transport because post-broadcast receipt ambiguity
  // is worse than a slow write acknowledgment.
  const readTransport = http(rpcUrl, {
    ...transportOpts,
    timeout: 2_500,
    retryCount: 1,
    batch: true,
  });
  const writeTransport = http(rpcUrl, {
    ...transportOpts,
    timeout: 60_000,
    retryCount: 3,
  });
  const chain = {
    id: 31337,
    name: "ascon-devnet",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
    contracts: { multicall3: { address: multicall3 } },
  } as const;
  const c: LpClients = {
    pc: createPublicClient({
      chain,
      transport: readTransport,
      batch: { multicall: true },
    }),
    rc: createPublicClient({ chain, transport: writeTransport }),
    wc: createWalletClient({ chain, transport: writeTransport, account }),
    account,
  };

  // Cross-process nonce allocator (nonce-alloc.ts, issue #141): the lane only
  // shares the at EOA when ASCON_LP_AGENT_PRIVATE_KEY is unset, but that
  // fallback puts it in the same race as bot.ts — the file counter keeps OUR
  // senders from ever drawing the same nonce.
  const sharedNonce = sharedNonceAllocator();
  const allocNonce = () =>
    sharedNonce
      ? sharedNonce.alloc(account.address, () =>
          c.pc.getTransactionCount({ address: account.address, blockTag: "pending" }),
        )
      : c.pc.getTransactionCount({ address: account.address, blockTag: "pending" });
  const nonceRejected = async (nonce: number) => {
    if (sharedNonce) await sharedNonce.release(account.address, nonce);
  };
  c.sendWrite = async (txArgs: Parameters<typeof c.wc.writeContract>[0]) => {
    if (!sharedNonce) return c.wc.writeContract(txArgs);
    let nonce: number;
    try {
      nonce = await allocNonce();
    } catch (err) {
      throw new PreBroadcastError(err);
    }
    try {
      return await c.wc.writeContract({ ...txArgs, nonce });
    } catch (err) {
      await nonceRejected(nonce);
      throw err;
    }
  };
  c.sendTx = async (txArgs: Parameters<typeof c.wc.sendTransaction>[0]) => {
    if (!sharedNonce) return c.wc.sendTransaction(txArgs);
    let nonce: number;
    try {
      nonce = await allocNonce();
    } catch (err) {
      throw new PreBroadcastError(err);
    }
    try {
      return await c.wc.sendTransaction({ ...txArgs, nonce });
    } catch (err) {
      await nonceRejected(nonce);
      throw err;
    }
  };

  let scoredOwner: TxSender | undefined;
  if (moveToScoredOwner) {
    const key = process.env.LP_SCORE_OWNER_PRIVATE_KEY || process.env.ASCON_AT_AGENT_PRIVATE_KEY;
    if (!key) {
      logLine({ event: "lp-scored-owner-disabled", reason: "missing-key" });
    } else {
      const scoredAccount = privateKeyToAccount(key as Hex);
      if (scoredAccount.address.toLowerCase() === account.address.toLowerCase()) {
        logLine({ event: "lp-scored-owner-disabled", reason: "same-account" });
      } else {
        const scoredWc = createWalletClient({ chain, transport: writeTransport, account: scoredAccount });
        const allocScoredNonce = () =>
          sharedNonce
            ? sharedNonce.alloc(scoredAccount.address, () =>
                c.pc.getTransactionCount({ address: scoredAccount.address, blockTag: "pending" }),
              )
            : c.pc.getTransactionCount({ address: scoredAccount.address, blockTag: "pending" });
        const scoredNonceRejected = async (nonce: number) => {
          if (sharedNonce) await sharedNonce.release(scoredAccount.address, nonce);
        };
        scoredOwner = { pc: c.pc, rc: c.rc, account: scoredAccount };
        scoredOwner.sendTx = async (txArgs: Parameters<typeof scoredWc.sendTransaction>[0]) => {
          if (!sharedNonce) return scoredWc.sendTransaction(txArgs);
          let nonce: number;
          try {
            nonce = await allocScoredNonce();
          } catch (err) {
            throw new PreBroadcastError(err);
          }
          try {
            return await scoredWc.sendTransaction({ ...txArgs, nonce });
          } catch (err) {
            await scoredNonceRejected(nonce);
            throw err;
          }
        };
      }
    }
  }

  let breaker = loadBreaker();
  // Block number at which a halted lane may retry a reverted drain send.
  // Rate-limits a deterministically-failing removal/collect to one attempt
  // per haltBlocks window — suppressed forever it could never cool the
  // ledger (fees are the cool-down entry), retried every block it burns gas.
  let drainRetryAt = 0n;
  // mintBlock memory: tokenId -> the block the lane saw it open. Positions
  // discovered on-chain that aren't in the map get stamped on first sight —
  // close enough for the hold-age trigger, which only needs an age bound.
  const mintBlocks = new Map<string, bigint>();
  const knownTokenIds = new Set<string>();
  let discoveryScanPending = true;
  // A broadcast-but-invisible mint can land after the first post-send scan.
  // Keep rediscovering for a bounded window until an active position appears;
  // otherwise the known-id cache would hide it and the lane could mint a
  // duplicate. Normal successful mints usually resolve on the next block.
  let discoveryScanUntil = 0n;
  const ownerTransferRetryAt = new Map<string, bigint>();
  let startRebalancePending = rebalanceOnStart;
  let emptyBurnRetryAt = 0n;

  logLine({
    event: "start",
    dryRun: DRY_RUN,
    pool: poolAddr,
    nfpm,
    token0,
    token1,
    feed: feedAddr,
    ourAddress: account.address,
    budgetBps: budgetBps.toString(),
    halfWidthSpacing,
    maxDivBps: maxDivBps.toString(),
    fullRange,
  });

  // Startup allowances: the NFPM pulls both legs on mint. Bounded grants per
  // repo convention rather than uint256.max; topped up lazily if a mint needs
  // more than the startup grant.
  if (!DRY_RUN) {
    // Startup grants are an optimization. If a short read timeout hits here,
    // keep polling anyway: the mint path re-runs ensureApprove lazily, and a
    // transient startup RPC stall must not terminate the lane before the loop
    // even starts.
    try {
      await ensureApprove(c, token0, minUsdcUnits, approveUsdc, "startup");
      await ensureApprove(c, token1, minWethWei, approveWeth, "startup");
    } catch (err) {
      logError("startup-approve", err);
    }
  }

  // tickSpacing is immutable for a v3 pool — read once, not per block. A
  // startup read failure leaves a fallback value that is retried on later
  // evals until the real spacing is fetched.
  let spacing = tickSpacingDefault;
  let spacingPending = true;
  {
    const s = await c.pc
      .readContract({
        address: poolAddr, abi: poolAbi, functionName: "tickSpacing",
      })
      .then(Number)
      .catch(() => undefined);
    if (s !== undefined) {
      spacing = s;
      spacingPending = false;
    }
  }

  // Balances only matter when a mint may be considered (no managed position);
  // while holding they are skipped to stay under the RPC rate limit, so the
  // lp-state log reports the last fetched values.
  let wethBal = 0n;
  let usdcBal = 0n;

  let lastBlock = -1n;
  const evalOnce = async (block: bigint): Promise<void> => {
    const evalStartMs = Date.now();
    // ---- reads (all bounded publicClient calls; no observation payload) ----
    const blk = await c.pc.getBlock({ blockNumber: block });
    if (spacingPending) {
      const s = await c.pc
        .readContract({
          address: poolAddr, abi: poolAbi, functionName: "tickSpacing",
        })
        .then(Number)
        .catch(() => undefined);
      if (s !== undefined) {
        spacing = s;
        spacingPending = false;
      }
    }
    const [slot0, poolLiq, feed] =
      await Promise.all([
        c.pc.readContract({
          address: poolAddr, abi: poolAbi, functionName: "slot0",
        }),
        c.pc
          .readContract({
            address: poolAddr, abi: poolAbi, functionName: "liquidity",
          })
          .catch(() => 0n),
        c.pc
          .readContract({
            address: feedAddr, abi: feedAbi, functionName: "latestRoundData",
          })
          .catch(() => undefined),
      ]);

    const poolTick = Number(slot0[1]);
    const poolPx = tickToUsdcPerWeth(poolTick);
    const feedOk =
      feed !== undefined &&
      !feedIsStale(feed[1], feed[3], blk.timestamp, feedStaleSecs);
    const fairUsd8 = feedOk ? feed![1] : 0n;
    const fairPx = feedOk ? Number(feed![1]) / 1e8 : undefined;
    const divBps =
      fairPx !== undefined ? lpDivergenceBps(poolPx, fairPx) : 0n;
    const scanOwners = [account.address];
    if (
      scoredOwner &&
      scoredOwner.account.address.toLowerCase() !== account.address.toLowerCase()
    ) scanOwners.push(scoredOwner.account.address);
    const scanAll = discoveryScanPending || block <= discoveryScanUntil;
    const positions = scanAll
      ? await readPositions(c, scanOwners)
      : await readKnownPositions(c, scanOwners, knownTokenIds);
    if (positions === undefined) {
      // A failed enumeration hides open NFTs — skip the whole eval rather
      // than risk minting a duplicate (BUG: unmanaged-position divergence).
      logLine({
        event: "lp-skip", reason: "positions-read-failed", block: block.toString(),
      });
      if (!discoveryScanPending) discoveryScanPending = true;
      return;
    }
    if (scanAll) {
      knownTokenIds.clear();
      for (const p of positions) knownTokenIds.add(p.tokenId.toString());
      discoveryScanPending = false;
      if (positions.some((p) => p.liquidity > 0n) || block >= discoveryScanUntil) {
        discoveryScanUntil = 0n;
      }
    }
    for (const p of positions) {
      const k = p.tokenId.toString();
      if (!mintBlocks.has(k)) mintBlocks.set(k, block);
      p.mintBlock = mintBlocks.get(k)!;
    }

    // A lane-owned active NFT is invisible to practice scoring. Move it to
    // the scoring wallet before any collect/rebalance/mint logic; the pull
    // multicall immediately re-approves the lane, so management continues
    // unchanged on the next eval.
    if (scoredOwner && !DRY_RUN) {
      const unscored = positions.find((p) =>
        p.liquidity > 0n &&
        p.owner.toLowerCase() === account.address.toLowerCase()
      );
      if (unscored) {
        const key = unscored.tokenId.toString();
        const retryAt = ownerTransferRetryAt.get(key) ?? 0n;
        if (block >= retryAt) {
          logLine({
            event: "lp-owner-transfer-start",
            tokenId: key,
            owner: scoredOwner.account.address,
            block: block.toString(),
          });
          let moved = false;
          const transferStartMs = Date.now();
          try {
            moved = await movePositionToScoredOwner(c, scoredOwner, unscored.tokenId, block);
          } catch (err) {
            logError("owner-transfer", err);
          }
          if (!moved) {
            // The handoff itself can wait more than 30 blocks. Cool down from
            // the post-attempt chain head, not the stale eval block, so a
            // slow failure does not consume the whole retry window and starve
            // fee collection/removal while management remains authorized.
            const elapsed = BigInt(Math.ceil((Date.now() - transferStartMs) / 2000));
            ownerTransferRetryAt.set(key, block + elapsed + 30n);
          }
          // Never stop managing the lane-owned/operator position because the
          // scoring transfer failed or its receipt is temporarily invisible:
          // the lane remains authorized throughout the handoff. But the two
          // handoff transactions can take minutes to land, so do not apply
          // collect/rebalance decisions from the pre-handoff block in this
          // same eval; the next eval re-reads the pool with fresh ownership.
          return;
        }
      }
    }

    const managed = positions.find((p) => p.liquidity > 0n);
    // The startup resize request applies only to a position that already
    // existed when the process started. With none present, the fresh mint
    // below is already at the new size — clearing here avoids removing that
    // new mint on the following block.
    if (!managed) startRebalancePending = false;
    // A mint may only be considered with no managed position; fetch the
    // leg balances then and only then.
    if (!managed) {
      [wethBal, usdcBal] = await Promise.all([
        c.pc.readContract({
          address: token1, abi: erc20Abi, functionName: "balanceOf",
          args: [account.address],
        }),
        c.pc.readContract({
          address: token0, abi: erc20Abi, functionName: "balanceOf",
          args: [account.address],
        }),
      ]);
    }

    logLine({
      event: "lp-state",
      block: block.toString(),
      poolTick,
      spacing,
      poolLiq: poolLiq.toString(),
      poolPx,
      fairPx,
      divBps: divBps.toString(),
      feedOk,
      wethBal: wethBal.toString(),
      usdcBal: usdcBal.toString(),
      positions: positions.map((p) => ({
        id: p.tokenId.toString(),
        lo: p.tickLower,
        hi: p.tickUpper,
        liq: p.liquidity.toString(),
        owed0: p.owed0.toString(),
        owed1: p.owed1.toString(),
      })),
      breaker: breaker,
      startRebalancePending,
    });

    // ---- managed position: collect / rebalance ------------------------------
    // Removal and collect run even under a breaker halt — they only ever
    // return funds, and collects are what cool the ledger back open. A drain
    // send that reverts while halted is throttled to one retry per
    // haltBlocks window: every-block retries burn gas on a deterministic
    // failure (e.g. a bad LP_GAS_LIMIT), but a hard suppression would block
    // the collects that cool the ledger and strand the lane.
    const brk = lpBreakerAllows(breaker, block, resumeUsd8);
    const drainBlocked = brk.halted && block < drainRetryAt;
    if (managed && drainBlocked) {
      logLine({
        event: "lp-skip",
        reason: "drain-throttled",
        retryAt: drainRetryAt.toString(),
        block: block.toString(),
      });
      return;
    }
    if (managed) {
      const pending = await pendingFees(c, managed.tokenId, {
        owed0: managed.owed0,
        owed1: managed.owed1,
      });
      const pendingUsd8 = feesUsd8(pending, fairUsd8 > 0n ? fairUsd8 : 0n);
      const driftRb = lpRebalanceDue({
        poolTick,
        tickLower: managed.tickLower,
        tickUpper: managed.tickUpper,
        edgeBufferSpacing,
        tickSpacing: spacing,
        heldBlocks: block - managed.mintBlock,
        maxHoldBlocks,
      });
      const resizeGate = lpStartResizeGate({
        startRebalancePending,
        breakerAllows: brk.allow,
        feedStale: !feedOk,
        fullRange,
        divBps,
        maxDivBps,
      });
      const rb = resizeGate.due
        ? { due: true, reason: "start-requested" as const }
        : driftRb;
      if (rb.due) {
        // Remove + collect in one multicall. Drift removal is never
        // mint-gated; the start-requested resize already checked above that
        // a same-block fresh mint is allowed.
        if (DRY_RUN) {
          logLine({
            event: "lp-rebalance",
            dry: true,
            reason: rb.reason,
            tokenId: managed.tokenId.toString(),
            block: block.toString(),
          });
          return;
        }
        // Never send a remove/collect for a token we no longer own.
        if (!(await canManageNfpm(c, managed.tokenId))) {
          logLine({
            event: "lp-skip",
            reason: "tokenId-stale",
            tokenId: managed.tokenId.toString(),
            block: block.toString(),
          });
          return;
        }
        // Min-out the removal at 95% of a fresh simulation, mirroring the
        // mint path. Without these floors a public-mempool removal can land
        // after a large tick move and collect a manipulated token mix.
        const removeDeadline = await deadline(c);
        const decreaseParams = (a0Min: bigint, a1Min: bigint) => ({
          tokenId: managed.tokenId,
          liquidity: managed.liquidity,
          amount0Min: a0Min,
          amount1Min: a1Min,
          deadline: removeDeadline,
        });
        let sim0 = 0n;
        let sim1 = 0n;
        try {
          const sim = await c.pc.simulateContract({
            account: account.address,
            address: nfpm,
            abi: nfpmAbi,
            functionName: "decreaseLiquidity",
            args: [decreaseParams(0n, 0n)],
          });
          sim0 = sim.result[0];
          sim1 = sim.result[1];
        } catch (err) {
          logLine({
            event: "lp-sim-revert",
            msg: errReason(err),
            tokenId: managed.tokenId.toString(),
            reason: rb.reason,
            liquidity: managed.liquidity.toString(),
            block: block.toString(),
          });
          return;
        }
        const data = encodeFunctionData({
          abi: nfpmAbi,
          functionName: "multicall",
          args: [
            [
              encodeFunctionData({
                abi: nfpmAbi,
                functionName: "decreaseLiquidity",
                args: [decreaseParams((sim0 * 95n) / 100n, (sim1 * 95n) / 100n)],
              }),
              encodeFunctionData({
                abi: nfpmAbi,
                functionName: "collect",
                args: [
                  {
                    tokenId: managed.tokenId,
                    recipient: account.address,
                    amount0Max: MAX_UINT128,
                    amount1Max: MAX_UINT128,
                  },
                ],
              }),
            ],
          ],
        });
        const sent = await sendCall(c, data, "lp-remove", {
          tokenId: managed.tokenId.toString(),
          reason: rb.reason,
          liquidity: managed.liquidity.toString(),
          pendingUsd8: pendingUsd8.toString(),
          block: block.toString(),
        }, 800_000n, false);
        if (!sent.ok) {
          if (!sent.skipped) {
            breaker = lpBreakerAddLoss(
              breaker, SEND_LOSS_USD8, block, haltUsd8, haltBlocks,
            );
            saveBreaker(breaker);
            if (brk.halted) drainRetryAt = block + haltBlocks;
          }
          return;
        }
        // Fees actually claimed cool the ledger.
        if (pendingUsd8 > 0n) {
          breaker = lpBreakerAddGain(breaker, pendingUsd8, block);
          saveBreaker(breaker);
        }
        mintBlocks.delete(managed.tokenId.toString());
        startRebalancePending = false;
        // Re-mint happens on the NEXT eval pass with fresh balances — the
        // removal's proceeds must be visible on-chain first.
        logLine({
          event: "lp-rebalance",
          tokenId: managed.tokenId.toString(),
          reason: rb.reason,
          note: "re-mint next eval",
          block: block.toString(),
        });
        return;
      }

      // Empty NFTs are pure scan cost: every resize otherwise adds two more
      // sequential RPC reads to every evaluation forever. Burn them in small
      // batches only when there is no fee collect worth sending, so cleanup
      // never delays realized fees or a drift removal. Failures are throttled
      // rather than retried every block; they do not enter the trading breaker
      // because cleanup is optional maintenance, not LP PnL.
      const effectiveCollectMinUsd8 = lpCollectFloorUsd8(
        collectMinUsd8,
        haltedCollectMinUsd8,
        brk.halted,
      );
      const burnable = positions.filter((p) =>
        p.liquidity === 0n && p.owed0 === 0n && p.owed1 === 0n
      );
      if (
        burnEmpty &&
        pendingUsd8 < effectiveCollectMinUsd8 &&
        burnable.length > 0 &&
        block >= emptyBurnRetryAt
      ) {
        const ids = burnable.slice(0, burnEmptyBatch).map((p) => p.tokenId);
        if (DRY_RUN) {
          logLine({
            event: "lp-burn-empty",
            dry: true,
            count: ids.length,
            tokenIds: ids.map((id) => id.toString()),
            block: block.toString(),
          });
          return;
        }
        const data = encodeFunctionData({
          abi: nfpmAbi,
          functionName: "multicall",
          args: [
            ids.map((tokenId) =>
              encodeFunctionData({
                abi: nfpmAbi,
                functionName: "burn",
                args: [tokenId],
              }),
            ),
          ],
        });
        try {
          const sent = await sendCall(c, data, "lp-burn-empty", {
            count: ids.length,
            tokenIds: ids.map((id) => id.toString()),
            block: block.toString(),
          }, 1_200_000n, false);
          if (sent.ok) {
            for (const tokenId of ids) knownTokenIds.delete(tokenId.toString());
          } else {
            emptyBurnRetryAt = block + burnEmptyRetryBlocks;
          }
        } catch (err) {
          // sendCall throws when the RPC rejects the submission itself. This
          // cleanup is optional, but without the throttle that rejection would
          // retry on every evaluation.
          logError("burn-empty", err);
          emptyBurnRetryAt = block + burnEmptyRetryBlocks;
        }
        return;
      }

      // Not rebalancing: collect when pending fees clear the dust bound.
      if (pendingUsd8 >= effectiveCollectMinUsd8) {
        if (DRY_RUN) {
          logLine({
            event: "lp-collect",
            dry: true,
            tokenId: managed.tokenId.toString(),
            pendingUsd8: pendingUsd8.toString(),
            block: block.toString(),
          });
          return;
        }
        if (!(await canManageNfpm(c, managed.tokenId))) {
          logLine({
            event: "lp-skip",
            reason: "tokenId-stale",
            tokenId: managed.tokenId.toString(),
            block: block.toString(),
          });
          return;
        }
        const data = encodeFunctionData({
          abi: nfpmAbi,
          functionName: "collect",
          args: [
            {
              tokenId: managed.tokenId,
              recipient: feeRecipient,
              amount0Max: MAX_UINT128,
              amount1Max: MAX_UINT128,
            },
          ],
        });
        const sent = await sendCall(c, data, "lp-collect", {
          tokenId: managed.tokenId.toString(),
          pendingUsd8: pendingUsd8.toString(),
          block: block.toString(),
        }, 400_000n);
        if (sent.ok && pendingUsd8 > 0n) {
          breaker = lpBreakerAddGain(breaker, pendingUsd8, block);
          saveBreaker(breaker);
        } else if (!sent.ok) {
          breaker = lpBreakerAddLoss(
            breaker, SEND_LOSS_USD8, block, haltUsd8, haltBlocks,
          );
          saveBreaker(breaker);
          if (brk.halted) drainRetryAt = block + haltBlocks;
        }
        return;
      }
      logLine({
        event: "lp-skip",
        reason: "in-range",
        tokenId: managed.tokenId.toString(),
        pendingUsd8: pendingUsd8.toString(),
        block: block.toString(),
      });
      return;
    }

    // Collect-only: a zero-liquidity position can still hold claimable fees.
    const collectOnly = positions.find(
      (p) => p.liquidity === 0n && (p.owed0 > 0n || p.owed1 > 0n),
    );
    if (collectOnly && !DRY_RUN && !drainBlocked) {
      if (!(await canManageNfpm(c, collectOnly.tokenId))) {
        logLine({
          event: "lp-skip",
          reason: "tokenId-stale",
          tokenId: collectOnly.tokenId.toString(),
          block: block.toString(),
        });
        return;
      }
      const data = encodeFunctionData({
        abi: nfpmAbi,
        functionName: "collect",
        args: [
          {
            tokenId: collectOnly.tokenId,
            recipient: feeRecipient,
            amount0Max: MAX_UINT128,
            amount1Max: MAX_UINT128,
          },
        ],
      });
      await sendCall(c, data, "lp-collect", {
        tokenId: collectOnly.tokenId.toString(),
        why: "zero-liq-fees",
        block: block.toString(),
      }, 400_000n);
      return;
    }

    // ---- fresh mint ----------------------------------------------------------
    // The breaker gates sends that OPEN risk only — the removal/collect paths
    // above already ran so a halted lane unwinds and cools on its own.
    const gate = brk;
    if (!gate.allow) {
      logLine({
        event: "lp-skip",
        reason: "breaker-halt",
        haltedUntil: breaker.haltedUntil,
        block: block.toString(),
      });
      return;
    }

    const gate2 = lpMintGate({
      feedStale: !feedOk,
      divBps,
      maxDivBps,
    });
    // A stale feed blocks a centered mint but not the documented full-range
    // fallback: with no fair we can't know where to center, so rather than
    // mint blind we go protocol-wide (LP_FULL_RANGE=1) or skip (default).
    if (gate2.blocked && gate2.reason === "feed-stale" && !fullRange) {
      logLine({
        event: "lp-skip", reason: "feed-stale", block: block.toString(),
      });
      return;
    }
    if (gate2.blocked && gate2.reason === "divergence") {
      logLine({
        event: "lp-skip",
        reason: "divergence",
        divBps: divBps.toString(),
        maxDivBps: maxDivBps.toString(),
        block: block.toString(),
      });
      return;
    }

    const size = lpSize({
      wethWei: wethBal,
      usdcUnits: usdcBal,
      budgetBps,
      maxWethWei,
      maxUsdcUnits,
    });
    if (size.wethWei < minWethWei || size.usdcUnits < minUsdcUnits) {
      logLine({
        event: "lp-skip",
        reason: "dust",
        wethWei: size.wethWei.toString(),
        usdcUnits: size.usdcUnits.toString(),
        block: block.toString(),
      });
      return;
    }

    const useFullRange = fullRange || !feedOk;
    const range = lpRange({
      poolTick,
      tickSpacing: spacing,
      halfWidthSpacing,
      fairUsdcPerWeth: fairPx,
      poolUsdcPerWeth: poolPx,
      fullRange: useFullRange,
    });
    if (DRY_RUN) {
      logLine({
        event: "lp-mint",
        dry: true,
        ...range,
        wethDesired: size.wethWei.toString(),
        usdcDesired: size.usdcUnits.toString(),
        fullRange: useFullRange,
        block: block.toString(),
      });
      return;
    }

    // Allowance top-up scoped to this mint's desired legs.
    if (
      !(await ensureApprove(c, token0, size.usdcUnits, approveUsdc, "mint")) ||
      !(await ensureApprove(c, token1, size.wethWei, approveWeth, "mint"))
    ) {
      return;
    }

    const mintBase = {
      ...range,
      wethDesired: size.wethWei.toString(),
      usdcDesired: size.usdcUnits.toString(),
      fullRange: useFullRange,
      poolTick,
      divBps: divBps.toString(),
      block: block.toString(),
    };

    // Mins come from the SIMULATED mint outcome, not the desired amounts —
    // the range may only be able to consume one leg's budget, so a
    // desired-relative floor would revert mints it should let through
    // (sdk's buildLpActionData does exactly this).
    const mintDeadline = await deadline(c);
    const mintParams = (a0Min: bigint, a1Min: bigint) => ({
      token0,
      token1,
      fee: POOL_FEE,
      tickLower: range.tickLower,
      tickUpper: range.tickUpper,
      amount0Desired: size.usdcUnits,
      amount1Desired: size.wethWei,
      amount0Min: a0Min,
      amount1Min: a1Min,
      recipient: account.address,
      deadline: mintDeadline,
    });
    let sim0 = 0n;
    let sim1 = 0n;
    try {
      const sim = await c.pc.simulateContract({
        account: account.address,
        address: nfpm,
        abi: nfpmAbi,
        functionName: "mint",
        args: [mintParams(0n, 0n)],
      });
      sim0 = sim.result[2];
      sim1 = sim.result[3];
    } catch (err) {
      logLine({
        event: "lp-sim-revert",
        msg: errReason(err),
        ...mintBase,
      });
      return;
    }
    const data = encodeFunctionData({
      abi: nfpmAbi,
      functionName: "mint",
      args: [mintParams((sim0 * 95n) / 100n, (sim1 * 95n) / 100n)],
    });
    const mintElapsedBlocks = () =>
      BigInt(Math.ceil((Date.now() - evalStartMs) / 2000));
    try {
      const sent = await sendCall(c, data, "lp-mint", mintBase, 800_000n, false);
      if (!sent.ok) {
        if (!sent.skipped) {
          breaker = lpBreakerAddLoss(
            breaker, SEND_LOSS_USD8, block, haltUsd8, haltBlocks,
          );
          saveBreaker(breaker);
        }
      } else {
        // Rediscover until the minted id appears. A receipt can be visible
        // before this gateway's aggregate owner enumeration catches up.
        discoveryScanUntil = block + mintElapsedBlocks() + 120n;
        logLine({ event: "lp-minted", tx: sent.hash, ...mintBase });
      }
    } catch (err) {
      logError("mint-send", err);
      // A post-broadcast receipt failure can still have minted after the
      // first scan; keep rediscovering for a bounded window rather than
      // losing the position behind the known-id cache.
      discoveryScanUntil = block + mintElapsedBlocks() + 120n;
      breaker = lpBreakerAddLoss(
        breaker, SEND_LOSS_USD8, block, haltUsd8, haltBlocks,
      );
      saveBreaker(breaker);
    }
  };

  for (;;) {
    try {
      const block = await c.pc.getBlockNumber();
      if (block !== lastBlock) {
        lastBlock = block;
        await evalOnce(block);
      }
      if (ONCE) break;
    } catch (err) {
      logError("block-loop", err);
      if (ONCE) break;
    }
    await new Promise((r) => setTimeout(r, pollMs));
    if (ONCE) break;
  }
}

main().catch((err) => {
  logLine({ event: "lp-fatal", msg: errReason(err) });
  process.exit(1);
});
