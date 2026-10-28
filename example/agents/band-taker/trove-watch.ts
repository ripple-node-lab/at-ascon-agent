// trove-watch.ts — standalone Liquity trove liquidation watcher.
//
//   npx tsx example/agents/band-taker/trove-watch.ts [--once] [--dry-run]
//
// Monitors every trove on the devnet's Liquity deployment each block and
// fires TroveManager.liquidate / batchLiquidateTroves the moment a trove's
// ICR can be liquidated — the same first-come race as the Aave watcher
// (pending is 403 on this gateway, so nobody can frontrun the mempool: the
// edge is landing the tx in the first block after ICR<MCR is confirmed).
//
// Runs as its own process beside executor-runner.ts / liquidation-watch.ts
// (the timestamp-derived nonce scheme means the signers on the shared EOA
// never collide). Ops wiring: ops/scripts/run-trove-watch.sh is the
// canonical launcher (flock + env), and watchdog-executor.sh relaunches it
// when TROVE_WATCH_OPS=1. See ops/README.md.
//
// Payout: the liquidator receives only the gas compensation — 0.5% of the
// liquidated collateral plus LUSD_GAS_COMPENSATION (200 eUSD) per trove.
// The discounted collateral itself accrues to Stability Pool depositors.
// The leg therefore needs no capital and no allowance — only gas ETH.
//
// Liquidation rules (verified against the vendored TroveManager.sol):
//   Normal mode (TCR >= CCR): ICR < MCR — liquidate(borrower) / batch;
//     even the last trove dies (no owner-count guard in _liquidateNormalMode).
//   Recovery mode (TCR < CCR): the last trove is protected. Otherwise per
//     trove: ICR < MCR always liquidatable (≤100% pure-redistribute,
//     100–MCR% offset+redistribute, no SP needed); ICR in [MCR, TCR)
//     liquidatable only while the trove's entire debt fits the Stability
//     Pool's getMaxAmountToOffset (collateral capped at 110% of debt, the
//     surplus goes to collSurplusPool for the owner). TCR is re-evaluated
//     inside the sequence, so the watcher's read is a best estimate.
//
// Reads (eth_call only — fetchPrice is a nonpayable write that pushes
// lastGoodPrice; sending it in a real tx would be an oracle write):
//   priceFeed.fetchPrice()     via eth_call — the exact price the next
//                              state-changing call will see (the adapter
//                              re-reads source.latestAnswer() live)
//   troveManager.getTCR(price) system ratio at that price
//   troveManager.getTroveOwnersCount owner count (last-trove guard)
//   sortedTroves.getLast / getPrev(id)   target enumeration in `auto`
//                              mode — tail-first, most at-risk first;
//                              when capped, a block-rotating
//                              getTroveFromTroveOwnersArray sweep
//                              covers the rest over ceil(n/cap) blocks
//   troveManager.getEntireDebtAndColl(borrower)
//                              coll/debt incl. pending rewards
//   stabilityPool.getMaxAmountToOffset()
//                              recovery-mode offset capacity
// ICR is computed locally as coll*price/debt — verified identical to
// TroveManager.getCurrentICR on-chain (2026-10-10: genesis trove
// 3.2227099526034263e18 at price 2971.7253e18).
//
// Env (TROVE_* prefix, mirroring LIQ_* conventions):
//   AGENT_PRIVATE_KEY        required. EOA that calls liquidate and
//                            receives the gas compensation.
//   RPC_URL                  default https://ascon-rpc.nyx.foundation/
//   ERIS_RPC_HEADERS         JSON object merged into RPC headers.
//   CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET — Cloudflare Access token.
//   TROVE_WATCH_ENABLED      master switch, default "1"; "0" exits
//                            immediately (ops kill-switch).
//   TROVE_TARGETS            "auto" (default: walk sortedTroves tail-first
//                            each block — lowest NICR first — plus, when
//                            the cap binds, a block-rotating owners-array
//                            sweep covering the rest over ceil(n/cap)
//                            blocks), a JSON array of addresses or
//                            {borrower|user,label} objects, or a comma
//                            list. Our own EOA is always excluded from
//                            firing.
//   TROVE_MGR                TroveManager, default 0x580a815b04ebfb9CC2d5840046d0b31f3BEc469d.
//   TROVE_FEED               LiquityPriceFeedAdapter, default
//                            0x1ea9Fa5faf998C144d86bd1436E433E5ebe3c348.
//   TROVE_SP                 StabilityPool, default
//                            0x471157c23dE505D6Bcc7708B72B858F1719f94bD.
//   TROVE_SORTED             SortedTroves, default
//                            0x2026283B8acB4419e325e639841B23c0dBb7153E.
//   TROVE_MAX_TARGETS        auto-enumeration cap, default 50.
//   TROVE_MAX_LIQ            max borrowers per fire tx, default 8 (each
//                            liquidation adds ~1M gas; the 10M devnet cap
//                            bounds the batch). Overflow fires next block.
//   TROVE_WARN_ICR           edge-triggered trove-warn below this (WAD
//                            decimal), default "1.3".
//   TROVE_SLOW_ICR           while every cached ICR recomputed at the
//                            current price is at/above this band, the
//                            per-trove reads are thinned to the heartbeat;
//                            default "0" = reuse TROVE_WARN_ICR.
//   TROVE_SLOW_EVERY         heartbeat in blocks for the thinned pass,
//                            default 4; "1" restores per-block sampling.
//   TROVE_POLL_MS            block-poll cadence, default 500 (~2s blocks).
//   TROVE_LOG_PATH           JSONL event log, default trove-watch.jsonl
//                            (ops sets ~/.ascon/trove-watch.jsonl).
//   TROVE_FEE_CAP_WEI        fee ceiling, default 5 gwei.
//   TROVE_PRIORITY_BID_WEI   priority bid added to baseFee, default 5 gwei.
//   TROVE_GAS_LIMIT          explicit gas limit for the fire tx; default 0
//                            = estimateGas × 1.3 (fallback 3M + 1M per extra
//                            borrower, capped at the 10M devnet tx cap).
//   TROVE_WATCH_PROBE        "1" forces a simulated fire on the first
//                            target under --once even when nothing is
//                            liquidatable (captures the "TroveManager:
//                            nothing to liquidate" revert for verification).
//
// Flags: --once (single sample pass, then exit) · --dry-run (observe +
// simulate only — never sends).
//
// JSONL events: trove-icr (price/TCR/mode + every target's ICR/coll/debt
// — every block while any cached ICR at the current price is inside
// TROVE_SLOW_ICR or a trove opened/closed, otherwise every
// TROVE_SLOW_EVERY blocks; the crash-episode history keeps per-block
// coverage inside the warn band), trove-warn (approaching the bound,
// edge-triggered), trove-fast (the gate just triggered a full sample),
// trove-mode (recovery-mode transitions),
// trove-fire → trove-sent → trove-landed / trove-reverted, trove-skip
// (liquidatable-side rows that didn't fire: batch-cap, self; and per-row
// verdict skips when a fire went out), trove-sim-ok / trove-sim-revert,
// trove-est-fallback, trove-error (rate-limited), trove-fatal, start,
// trove-no-targets.

import { appendFileSync } from "node:fs";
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
  computeIcr,
  estPayout,
  gateNeedsSample,
  icrToLog,
  icrWarns,
  parseTroveTargets,
  selectFireList,
  type LiquitySystemState,
  type TroveRow,
  type TroveTarget,
} from "./trove-math.js";

// ---- ABIs -------------------------------------------------------------------

const troveManagerAbi = parseAbi([
  "function getTCR(uint256 price) view returns (uint256)",
  "function MCR() view returns (uint256)",
  "function CCR() view returns (uint256)",
  "function LUSD_GAS_COMPENSATION() view returns (uint256)",
  "function getTroveOwnersCount() view returns (uint256)",
  "function getTroveFromTroveOwnersArray(uint256 index) view returns (address)",
  "function getEntireDebtAndColl(address borrower) view returns (uint256 debt, uint256 coll, uint256 pendingLUSDDebtReward, uint256 pendingETHReward)",
  "function liquidate(address borrower)",
  "function batchLiquidateTroves(address[] troveArray)",
]);

// fetchPrice is nonpayable — it writes lastGoodPrice — but read-only via
// eth_call it returns the current price the next state-changing call sees.
const priceFeedAbi = parseAbi(["function fetchPrice() returns (uint256)"]);

const stabilityPoolAbi = parseAbi([
  "function getMaxAmountToOffset() view returns (uint256)",
]);

const sortedTrovesAbi = parseAbi([
  "function getLast() view returns (address)",
  "function getPrev(address id) view returns (address)",
]);

// ---- defaults (current run's deployment — TROVE_* envs override) ------------

const DEFAULT_MGR = "0x580a815b04ebfb9CC2d5840046d0b31f3BEc469d" as Address;
const DEFAULT_FEED = "0x1ea9Fa5faf998C144d86bd1436E433E5ebe3c348" as Address;
const DEFAULT_SP = "0x471157c23dE505D6Bcc7708B72B858F1719f94bD" as Address;
const DEFAULT_SORTED =
  "0x2026283B8acB4419e325e639841B23c0dBb7153E" as Address;

// ---- env --------------------------------------------------------------------

function envStr(name: string, fallback?: string): string {
  const v = process.env[name];
  return v !== undefined && v !== "" ? v : (fallback ?? "");
}

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const ONCE = args.includes("--once");

const enabled = envStr("TROVE_WATCH_ENABLED", "1") !== "0";
const rpcUrl = envStr("RPC_URL", "https://ascon-rpc.nyx.foundation/");
const troveMgr = envStr("TROVE_MGR", DEFAULT_MGR) as Address;
const priceFeed = envStr("TROVE_FEED", DEFAULT_FEED) as Address;
const stabilityPool = envStr("TROVE_SP", DEFAULT_SP) as Address;
const sortedTroves = envStr("TROVE_SORTED", DEFAULT_SORTED) as Address;
const maxTargets = Number(envStr("TROVE_MAX_TARGETS", "50"));
const maxLiq = Math.max(1, Number(envStr("TROVE_MAX_LIQ", "8")));
const warnIcr = parseUnits(envStr("TROVE_WARN_ICR", "1.3"), 18);
const slowIcrRaw = envStr("TROVE_SLOW_ICR", "0");
const slowIcr =
  slowIcrRaw === "0" ? warnIcr : parseUnits(slowIcrRaw, 18);
const slowEvery = BigInt(envStr("TROVE_SLOW_EVERY", "4"));
const pollMs = Number(envStr("TROVE_POLL_MS", "500"));
const logPath = envStr("TROVE_LOG_PATH", "trove-watch.jsonl");
const feeCap = BigInt(envStr("TROVE_FEE_CAP_WEI", "5000000000"));
const priorityBid = BigInt(envStr("TROVE_PRIORITY_BID_WEI", "5000000000"));
const gasLimitOverride = BigInt(envStr("TROVE_GAS_LIMIT", "0"));
const probeFirst = envStr("TROVE_WATCH_PROBE", "0") === "1";

function short(a: string): string {
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

const targetsCfg = parseTroveTargets(process.env.TROVE_TARGETS);

// ---- logging ----------------------------------------------------------------

function writeLine(line: string): void {
  appendFileSync(logPath, `${line}\n`);
  console.log(line);
}

function logLine(record: Record<string, unknown>): void {
  writeLine(JSON.stringify({ ts: new Date().toISOString(), ...record }));
}

// viem wraps reverts in nested errors — pull the readable reason onto one
// line (e.g. "…reverted with the following reason: TroveManager: nothing to
// liquidate").
function errReason(err: unknown): string {
  const e = err as {
    reason?: string;
    shortMessage?: string;
    message?: string;
  };
  const raw = e.reason ?? e.shortMessage ?? e.message ?? String(err);
  return raw.replace(/\s+/g, " ").slice(0, 240);
}

// trove-error is rate-limited: a gateway hiccup would otherwise log every
// 500ms.
let errCount = 0;
function logError(scope: string, err: unknown): void {
  errCount += 1;
  if (errCount === 1 || errCount % 120 === 0) {
    logLine({
      event: "trove-error",
      scope,
      count: errCount,
      msg: errReason(err),
    });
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

// ---- watcher ----------------------------------------------------------------

interface TroveClients {
  pc: PublicClient;
  wc: WalletClient<Transport, Chain, Account>;
  account: Account;
  // NONCE_DIR-aware send wrapper, installed where the clients are built.
  sendWrite?: (txArgs: Parameters<WalletClient<Transport, Chain, Account>["writeContract"]>[0]) => Promise<Hex>;
}

interface Deployment {
  mcr: bigint;
  ccr: bigint;
  eusdGasCompWei: bigint;
}

async function readDebtAndColl(
  c: TroveClients,
  borrower: Address,
): Promise<{ debtWei: bigint; collWei: bigint }> {
  const r = await c.pc.readContract({
    address: troveMgr,
    abi: troveManagerAbi,
    functionName: "getEntireDebtAndColl",
    args: [borrower],
  });
  return { debtWei: r[0], collWei: r[1] };
}

// Enumerate targets. Primary: walk the sortedTroves list from its tail —
// getLast() is the lowest-NICR trove, so the capped list always covers the
// `maxTargets` MOST at-risk troves, in risk order (also the batch order the
// liquidation sequence prefers). NICR is a stored nominal ratio though:
// redistribution adds debt+collateral without repositioning nodes, so a
// trove deeper than the cap CAN be liquidatable on actual ICR (added debt
// outweighs added collateral once price crashes). Complementary: when the
// cap binds, also sweep `maxTargets` owners-array indices starting at
// (block % n), so every trove is examined at least once per ceil(n/cap)
// blocks regardless of list staleness. Reads are sequential — the gateway
// 429s bursts; a ~2s block still leaves headroom at 2×50 reads.
// `n` is the owner count already read this block (it also feeds the
// recovery-mode last-trove guard); `block` derives the sweep window.
async function enumerateOwners(
  c: TroveClients,
  n: number,
  block: bigint,
): Promise<TroveTarget[]> {
  const owners: TroveTarget[] = [];
  if (n === 0) return owners;
  const seen = new Set<string>();
  let cursor: Address;
  try {
    cursor = await c.pc.readContract({
      address: sortedTroves,
      abi: sortedTrovesAbi,
      functionName: "getLast",
    });
  } catch (err) {
    logError("sorted-last", err);
    return owners;
  }
  const ZERO = "0x0000000000000000000000000000000000000000" as Address;
  while (
    cursor !== ZERO &&
    owners.length < Math.min(n, maxTargets)
  ) {
    owners.push({ borrower: cursor, label: short(cursor) });
    seen.add(cursor.toLowerCase());
    try {
      cursor = await c.pc.readContract({
        address: sortedTroves,
        abi: sortedTrovesAbi,
        functionName: "getPrev",
        args: [cursor],
      });
    } catch (err) {
      // The list mutates as troves close — a link read racing a removal
      // reverts. The walked prefix (the riskiest end) is still valid.
      logError("sorted-prev", err);
      break;
    }
  }
  if (n <= maxTargets) return owners;

  // Cap bound — round-robin the owners array so no trove stays invisible.
  const sweepStart = Number(block % BigInt(n));
  for (let k = 0; k < Math.min(n, maxTargets); k++) {
    const i = (sweepStart + k) % n;
    try {
      const borrower = await c.pc.readContract({
        address: troveMgr,
        abi: troveManagerAbi,
        functionName: "getTroveFromTroveOwnersArray",
        args: [BigInt(i)],
      });
      if (!seen.has(borrower.toLowerCase())) {
        seen.add(borrower.toLowerCase());
        owners.push({ borrower, label: short(borrower) });
      }
    } catch (err) {
      // The owners array shrinks as troves close — an index read racing a
      // removal reverts. Log and continue; the row is gone either way.
      logError("owner-index", err);
    }
  }
  logLine({
    event: "trove-skip",
    reason: "enumerate-cap",
    owners: n,
    cap: maxTargets,
    sweepStart,
    sweepWindow: Math.min(n, maxTargets),
  });
  return owners;
}

// Fire path for the block's liquidatable set. One tx per block: a single
// liquidatable borrower goes out as liquidate(borrower), a set as
// batchLiquidateTroves (the contract skips rows that no longer qualify, so
// a slightly stale list never reverts the rest). simOnly runs reads +
// simulation only (dry-run and TROVE_WATCH_PROBE verification); the live
// path deliberately skips pre-send simulation — a reverting send costs
// ~0.001 ETH while a false-blocked fire loses the first-come race.
async function fire(
  c: TroveClients,
  dep: Deployment,
  rows: TroveRow[],
  sys: LiquitySystemState,
  blockNumber: bigint,
  simOnly: boolean,
): Promise<void> {
  const single = rows.length === 1;
  const functionName = single ? "liquidate" : "batchLiquidateTroves";
  const callArgs = single
    ? ([rows[0]!.borrower] as const)
    : ([rows.map((r) => r.borrower)] as const);
  const payout = estPayout(rows, dep.eusdGasCompWei);
  const base = {
    borrowers: rows.map((r) => r.borrower),
    count: rows.length,
    block: blockNumber.toString(),
    icrs: rows.map((r) => icrToLog(r.icr)),
    collWei: rows.map((r) => r.collWei.toString()),
    debtWei: rows.map((r) => r.debtWei.toString()),
    tcr: icrToLog(sys.tcr),
    recoveryMode: sys.recoveryMode,
    estGasCompEth: payout.ethWei.toString(),
    estGasCompEusd: payout.eusdWei.toString(),
  };
  logLine({ event: "trove-fire", fn: functionName, ...base });

  if (simOnly) {
    // Dry-run/probe verification of the send path — the revert reason
    // ("TroveManager: nothing to liquidate" on a healthy system) is what
    // --dry-run exists to capture.
    try {
      await c.pc.simulateContract({
        address: troveMgr,
        abi: troveManagerAbi,
        functionName,
        args: [...callArgs],
        account: c.account.address,
      });
      logLine({ event: "trove-sim-ok", fn: functionName, ...base });
    } catch (err) {
      logLine({
        event: "trove-sim-revert",
        fn: functionName,
        msg: errReason(err),
        ...base,
      });
    }
    return;
  }

  let gas = gasLimitOverride;
  if (gas <= 0n) {
    try {
      gas =
        ((await c.pc.estimateGas({
          account: c.account.address,
          to: troveMgr,
          data: encodeFunctionData({
            abi: troveManagerAbi,
            functionName,
            args: [...callArgs],
          }),
        })) *
          13n) /
        10n;
    } catch (err) {
      // estimateGas itself may be gateway-capped or race the mined state —
      // fall back to a fixed limit rather than skipping the fire; if the tx
      // then reverts we learn from trove-reverted. 3M covers one Liquity
      // liquidation comfortably; each extra borrower adds ~1M.
      gas = 3_000_000n + BigInt(rows.length - 1) * 1_000_000n;
      logLine({ event: "trove-est-fallback", msg: errReason(err), ...base });
    }
  }
  const hash = await c.sendWrite!({
    address: troveMgr,
    abi: troveManagerAbi,
    functionName,
    args: [...callArgs],
    gas: gas > 10_000_000n ? 10_000_000n : gas,
    ...feeFields(await baseFee(c)),
  });
  logLine({ event: "trove-sent", tx: hash, gas: gas.toString(), ...base });
  const receipt = await c.pc.waitForTransactionReceipt({ hash });
  if (receipt.status === "success") {
    logLine({
      event: "trove-landed",
      tx: hash,
      gasUsed: receipt.gasUsed.toString(),
      minedBlock: receipt.blockNumber.toString(),
      ...base,
    });
  } else {
    logLine({ event: "trove-reverted", tx: hash, ...base });
  }
}

async function baseFee(c: TroveClients): Promise<bigint | null> {
  const b = await c.pc.getBlock();
  return b.baseFeePerGas;
}

// ---- main -------------------------------------------------------------------

async function main(): Promise<void> {
  if (!enabled) {
    logLine({ event: "trove-disabled" });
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
      // malformed ERIS_RPC_HEADERS is ignored, same as sdk/src/chain.ts
    }
  }
  // Calm blocks are 3 gate reads (fetchPrice + ownerCount + TCR); a sample block
  // costs ~5 plus one per trove — far below the ~30-call burst the
  // gateway's rate limiter rejects, so this process needs no slot limiter
  // (see executor-runner.ts for why one exists there). Owner enumeration is
  // sequential for the same reason.
  const transport = http(rpcUrl, {
    timeout: 60_000,
    retryCount: 3,
    fetchOptions: Object.keys(headers).length ? { headers } : undefined,
    // The gateway 403s eth_fillTransaction; exclude it so sends do not pay viem's retry (sdk chain.ts).
    methods: { exclude: ["eth_fillTransaction"] },
  });
  const chain = {
    id: 31337,
    name: "ascon-devnet",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  } as const;
  const c: TroveClients = {
    pc: createPublicClient({ chain, transport }),
    wc: createWalletClient({ chain, transport, account }),
    account,
  };

  // Cross-process nonce allocator (nonce-alloc.ts, issue #141): this watcher
  // shares the at EOA with bot.ts and the other owned senders — NONCE_DIR
  // opts in so our processes can never draw the same number.
  const sharedNonce = sharedNonceAllocator();
  c.sendWrite = async (txArgs: Parameters<typeof c.wc.writeContract>[0]) => {
    if (!sharedNonce) return c.wc.writeContract(txArgs);
    const nonce = await sharedNonce.alloc(account.address, () =>
      c.pc.getTransactionCount({ address: account.address, blockTag: "pending" }),
    );
    try {
      return await c.wc.writeContract({ ...txArgs, nonce });
    } catch (err) {
      await sharedNonce.release(account.address, nonce);
      throw err;
    }
  };

  const [mcr, ccr, eusdGasCompWei] = await Promise.all([
    c.pc.readContract({
      address: troveMgr,
      abi: troveManagerAbi,
      functionName: "MCR",
    }),
    c.pc.readContract({
      address: troveMgr,
      abi: troveManagerAbi,
      functionName: "CCR",
    }),
    c.pc.readContract({
      address: troveMgr,
      abi: troveManagerAbi,
      functionName: "LUSD_GAS_COMPENSATION",
    }),
  ]);
  const dep: Deployment = { mcr, ccr, eusdGasCompWei };
  const self = new Set([account.address.toLowerCase()]);

  logLine({
    event: "start",
    dryRun: DRY_RUN,
    mode: targetsCfg.mode,
    targets: targetsCfg.mode === "static" ? targetsCfg.targets.length : "auto",
    troveMgr,
    priceFeed,
    stabilityPool,
    sortedTroves,
    ourAddress: account.address,
    mcr: mcr.toString(),
    ccr: ccr.toString(),
    eusdGasCompWei: eusdGasCompWei.toString(),
    warnIcr: warnIcr.toString(),
    maxLiq,
  });

  const warned = new Set<string>();
  const firedInBlock = new Set<string>();
  let lastRecovery: boolean | null = null;

  // Adaptive-sampling state: the gate runs on the rows + system state the
  // last full sample read — ICRs recomputed at each new price are exact
  // (coll*price/debt), so between samples only fetchPrice + ownerCount + TCR
  // hit the chain.
  let cachedRows: TroveRow[] = [];
  let cachedSys: LiquitySystemState | null = null;
  let nextSampleAt = 0n;
  let slowLogged = false;
  let fastActive = false;

  const sampleOnce = async (n: bigint): Promise<void> => {
    // fetchPrice() via eth_call — the price the next state-changing call
    // will see (the adapter re-reads its source's latestAnswer live).
    // It is nonpayable (writes lastGoodPrice), so viem types readContract's
    // return as never; the eth_call result is a uint256 price.
    const [price, spOffset, ownerCountBn] = await Promise.all([
      c.pc.readContract({
        address: priceFeed,
        abi: priceFeedAbi,
        functionName: "fetchPrice",
      }) as Promise<bigint>,
      c.pc.readContract({
        address: stabilityPool,
        abi: stabilityPoolAbi,
        functionName: "getMaxAmountToOffset",
      }),
      c.pc.readContract({
        address: troveMgr,
        abi: troveManagerAbi,
        functionName: "getTroveOwnersCount",
      }),
    ]);
    const ownerCount = Number(ownerCountBn);
    const tcr = await c.pc.readContract({
      address: troveMgr,
      abi: troveManagerAbi,
      functionName: "getTCR",
      args: [price],
    });
    const targets =
      targetsCfg.mode === "auto"
        ? await enumerateOwners(c, ownerCount, n)
        : targetsCfg.targets;
    // ownerCount is the chain's real count (also in static mode): the
    // recovery-mode verdict protects the last remaining trove, which a
    // capped/static target list cannot see.
    const sys: LiquitySystemState = {
      mcr: dep.mcr,
      ccr: dep.ccr,
      tcr,
      recoveryMode: tcr < dep.ccr,
      spOffsetEusdWei: spOffset,
      ownerCount,
    };

    if (sys.recoveryMode !== lastRecovery) {
      if (lastRecovery !== null) {
        logLine({
          event: "trove-mode",
          block: n.toString(),
          recoveryMode: sys.recoveryMode,
          tcr: icrToLog(tcr),
          price: price.toString(),
        });
      }
      lastRecovery = sys.recoveryMode;
    }

    if (targets.length === 0) {
      cachedRows = [];
      cachedSys = sys;
      nextSampleAt = n + slowEvery;
      logLine({ event: "trove-no-targets", block: n.toString() });
      return;
    }

    // One read per trove; ICR computed locally (coll*price/debt == the
    // contract's getCurrentICR at the same price). Sequential — same
    // burst-limit rationale as enumerateOwners.
    const rows: TroveRow[] = [];
    let readFailures = 0;
    for (const t of targets) {
      try {
        const { debtWei, collWei } = await readDebtAndColl(c, t.borrower);
        rows.push({
          borrower: t.borrower,
          label: t.label,
          icr: computeIcr(collWei, debtWei, price),
          collWei,
          debtWei,
        });
      } catch (err) {
        readFailures += 1;
        logError("getEntireDebtAndColl", err);
      }
    }
    logLine({
      event: "trove-icr",
      block: n.toString(),
      price: price.toString(),
      tcr: icrToLog(tcr),
      recoveryMode: sys.recoveryMode,
      owners: sys.ownerCount,
      spOffset: spOffset.toString(),
      t: rows.map((r) => ({
        l: r.label,
        icr: icrToLog(r.icr),
        coll: r.collWei.toString(),
        debt: r.debtWei.toString(),
      })),
    });

    cachedRows = rows;
    cachedSys = sys;
    // A failed trove read leaves that borrower out of the cache — the gate
    // then cannot watch its ICR. Un-thin until a clean full sample lands.
    nextSampleAt = n + (readFailures > 0 ? 1n : slowEvery);

    const sel = selectFireList(rows, sys, maxLiq, self);
    for (const r of sel.fire) {
      warned.delete(r.borrower.toLowerCase());
    }
    for (const { row: r, reason } of sel.skips) {
      const key = r.borrower.toLowerCase();
      if (reason === "self") continue; // expected — not worth a log line
      if (
        (reason === "above-bound" ||
          reason === "no-debt" ||
          reason === "last-trove") &&
        !icrWarns(r, sys, warnIcr)
      ) {
        warned.delete(key);
        continue;
      }
      if (reason === "batch-cap") {
        logLine({
          event: "trove-skip",
          reason,
          user: r.borrower,
          label: r.label,
          icr: icrToLog(r.icr),
          block: n.toString(),
        });
        continue;
      }
      // Warn-band rows (approaching the bound) and recovery-mode blockers
      // (last-trove / sp-capacity) get one edge-triggered line each.
      if (!warned.has(key)) {
        warned.add(key);
        logLine({
          event: "trove-warn",
          user: r.borrower,
          label: r.label,
          icr: icrToLog(r.icr),
          verdict: reason,
          block: n.toString(),
        });
      }
    }

    if (sel.fire.length > 0) {
      const fireKey = `${n}`;
      if (!firedInBlock.has(fireKey)) {
        firedInBlock.add(fireKey);
        try {
          await fire(c, dep, sel.fire, sys, n, DRY_RUN);
        } catch (err) {
          logError("fire", err);
        }
      }
    }

    // TROVE_WATCH_PROBE: dry-run verification of the send path — simulate
    // a fire on the first target even while healthy, capturing the revert.
    // --once only: in the continuous loop it would re-simulate every block.
    if (
      ONCE &&
      probeFirst &&
      rows.length > 0 &&
      !firedInBlock.has("probe")
    ) {
      firedInBlock.add("probe");
      try {
        await fire(c, dep, [rows[0]!], sys, n, true);
      } catch (err) {
        logError("probe", err);
      }
    }
  };

  if (ONCE) {
    const n = await c.pc.getBlockNumber();
    await sampleOnce(n);
    return;
  }

  // Cheap per-block gate: fetchPrice + ownerCount + TCR. A full sample
  // follows when the gate cannot prove every trove is safely away from
  // the bound (see gateNeedsSample in trove-math.ts).
  // The slow band can never sit below MCR — a band misconfigured under
  // the liquidation threshold would thin-read right past liquidatable
  // troves.
  const slowBand = slowIcr > dep.mcr ? slowIcr : dep.mcr;

  const gate = async (n: bigint): Promise<void> => {
    if (n >= nextSampleAt) {
      await sampleOnce(n);
      return;
    }
    let price: bigint;
    let ownersBn: bigint;
    let tcr: bigint;
    try {
      [price, ownersBn] = await Promise.all([
        c.pc.readContract({
          address: priceFeed,
          abi: priceFeedAbi,
          functionName: "fetchPrice",
        }) as Promise<bigint>,
        c.pc.readContract({
          address: troveMgr,
          abi: troveManagerAbi,
          functionName: "getTroveOwnersCount",
        }),
      ]);
      tcr = await c.pc.readContract({
        address: troveMgr,
        abi: troveManagerAbi,
        functionName: "getTCR",
        args: [price],
      });
    } catch (err) {
      // A failed gate read cannot prove health — fall back to the full
      // pass (its own errors are already logged per-scope).
      logError("gate", err);
      await sampleOnce(n);
      return;
    }
    let minIcr: bigint | undefined;
    for (const r of cachedRows) {
      const icr = computeIcr(r.collWei, r.debtWei, price);
      if (minIcr === undefined || icr < minIcr) minIcr = icr;
    }
    const owners = Number(ownersBn);
    const need = gateNeedsSample(minIcr, slowBand, {
      ownerCountChanged:
        cachedSys !== null && owners !== cachedSys.ownerCount,
      recoveryMode: cachedSys?.recoveryMode === true,
      tcrBelowCcr: tcr < dep.ccr,
      // auto enumeration only covers min(ownerCount, maxTargets) troves —
      // while the cap binds, off-list troves are invisible to the gate, so
      // the watcher must not thin.
      enumerationCapped:
        targetsCfg.mode === "auto" && owners > maxTargets,
      ownersPresent: owners > 0,
    });
    if (need) {
      if (!fastActive) {
        fastActive = true;
        logLine({
          event: "trove-fast",
          block: n.toString(),
          minIcr: minIcr === undefined ? "-1" : icrToLog(minIcr),
        });
      }
      await sampleOnce(n);
    } else {
      fastActive = false;
      if (!slowLogged) {
        slowLogged = true;
        logLine({
          event: "trove-slow",
          block: n.toString(),
          every: slowEvery.toString(),
          band: slowBand.toString(),
        });
      }
    }
  };

  let last = 0n;
  for (;;) {
    try {
      const n = await c.pc.getBlockNumber();
      if (n > last) {
        last = n;
        firedInBlock.clear(); // per-block dedup — never fire twice in one block
        await gate(n);
      }
    } catch (err) {
      logError("loop", err);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

main().catch((err) => {
  logLine({
    event: "trove-fatal",
    msg: errReason(err),
  });
  process.exit(1);
});
