// liquidation-watch.ts — standalone Aave liquidation watcher ("liquidator" profit leg).
//
//   npx tsx example/agents/band-taker/liquidation-watch.ts [--once] [--dry-run]
//
// Monitors other agents' Aave positions every block and fires
// `liquidationCall` the moment a healthFactor drops below 1.0 — a
// first-come race against the baseline liquidator and any external watcher
// (pending is 403 on this gateway, so nobody can frontrun the mempool: the
// edge is landing the tx in the first block after HF<1 is confirmed).
//
// Runs as its own process beside executor-runner.ts (the timestamp-derived
// nonce scheme means two signers on the shared EOA never collide). Ops wiring:
// ops/scripts/run-liq-watch.sh is the canonical launcher (flock + env), and
// watchdog-executor.sh relaunches it when LIQ_WATCH_OPS=1. See ops/README.md.
//
// Model (verified on-chain 2026-10-06, block ~30110):
//   - Pool.getUserAccountData(user) → (totalCollateralBase, totalDebtBase,
//     availableBorrowsBase, currentLiquidationThreshold, ltv, healthFactor);
//     USD values in 1e8, HF in 1e18, type(uint256).max when no debt.
//   - HF < 1.0e18 → liquidatable; HF < 0.95e18 → 100% close allowed, else 50%.
//   - liquidationCall(collateralAsset, debtAsset, user, debtToCover, false):
//     Pool pulls debtToCover of debtAsset via transferFrom (needs ERC20
//     allowance) and pays out collateralAsset + liquidation bonus (WETH 5%,
//     ERLST 7.5% on this deployment). Simulating on a healthy position reverts
//     with "45" (HEALTH_FACTOR_LOWER_THAN_LIQUIDATION_THRESHOLD).
//   - debtToCover = min(closeFactor cap, our debt-token balance). The cap only
//     widens as debt accrues, and a balance-bounded cover can never revert on
//     the pull — so no per-send buffer is needed.
//
// Env (LIQ_* prefix, following ARB_*/EDGE_* conventions):
//   AGENT_PRIVATE_KEY        required. EOA paying the debt and receiving collateral.
//   RPC_URL                  default https://ascon-rpc.nyx.foundation/
//   ERIS_RPC_HEADERS         JSON object merged into RPC headers (same as
//                            sdk/src/chain.ts; carries {"X-ASCON-Key": "..."}).
//   CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET — Cloudflare Access token.
//   LIQ_WATCH_ENABLED        master switch, default "1"; "0" exits immediately
//                            (ops kill-switch when the launcher env is stale).
//   LIQ_WATCH_TARGETS        JSON array — entries are either address strings or
//                            {"user": "0x…", "label": "…", "debtAsset": "0x…",
//                            "collaterals": ["0x…", …]} overrides. Default: the
//                            known borrowers on the current run (levered-long
//                            plus the flow EOAs observed via Borrow events).
//   LIQ_POOL_ADDR            Aave Pool, default 0x2978556fFBF5946f3A6e08174FCB29939206157F.
//   LIQ_POOL_DATA_PROVIDER   AaveProtocolDataProvider for getUserReserveData,
//                            default 0x28Cf22d66CbABbf622e00aBB140fF152C3FFF1D7.
//   LIQ_DEBT_ASSET           debt reserve to repay, default USDC
//                            0x04370d7F67549867eB93427B453FF5F6ceb0A27A.
//   LIQ_COLLATERALS          JSON ordered preference list of collateral reserves
//                            to seize (highest bonus first); first reserve the
//                            target actually posts as collateral wins.
//                            Default ["0x1917f4727A7Cc440B0AB2ac55A87c0Bd4A0C265c" (ERLST 7.5%),
//                                     "0x4806ddDB48da9285EED230C907075861a50A75f4" (WETH 5%)].
//   LIQ_MIN_COVER_USDC       skip fires whose computed cover is below this
//                            (dust not worth the gas / position churn), default 100.
//   LIQ_WARN_HF              emit an edge-triggered liq-warn when HF is in
//                            [1.0, this), default "1.1" (WAD-scaled decimal).
//   LIQ_POLL_MS              block-poll cadence, default 500 (~2s blocks).
//   LIQ_SLOW_HF              every tracked HF at/above this level means the
//                            watcher may thin out reads, default "1.3" — above
//                            the warn band so liq-warn still fires on the way
//                            down.
//   LIQ_SLOW_EVERY           heartbeat for the slow path: HFs are sampled at
//                            least every Nth new block (default 4), bounding
//                            detection latency for declines the price guard
//                            can't see (a big Borrow, interest accrual).
//   LIQ_ORACLE_ADDR          Aave price oracle for the crash guard; default =
//                            resolve via the Pool's ADDRESSES_PROVIDER.
//   LIQ_LOG_PATH             JSONL event log, default liq-watch.jsonl
//                            (ops sets ~/.ascon/liq-watch.jsonl).
//   LIQ_FEE_CAP_WEI          fee ceiling, default 5 gwei (ARB_FEE_CAP_WEI parity).
//   LIQ_PRIORITY_BID_WEI     priority bid added to baseFee, default 5 gwei —
//                            aggressive on purpose, the race pays ~$2.4k.
//   LIQ_APPROVE_USDC         bounded USDC allowance granted to the Pool when the
//                            current allowance can't cover a fire, default
//                            100000 (≈2× the current levered-long debt). Bounded
//                            per repo convention rather than uint256.max.
//   LIQ_GAS_LIMIT            explicit gas limit for liquidationCall; default 0
//                            = estimateGas × 1.3 at send time (devnet cap 10M).
//   LIQ_WATCH_PROBE          "1" forces a fire-path simulation on the first
//                            target under --once even while HF>1 (typically
//                            with --dry-run) — captures the revert reason
//                            (expected "45") without waiting for a real
//                            liquidation opportunity.
//   LIQ_DISCOVER_ENABLED     borrower auto-discovery from Pool Borrow events,
//                            default "1". The static list only covers debtors
//                            known when the script shipped — a production
//                            epoch's new borrowers would go unwatched (issue
//                            #138). One eth_getLogs per LIQ_DISCOVER_EVERY
//                            blocks; each discovered onBehalfOf joins the
//                            watch list with its borrowed reserve as debtAsset.
//   LIQ_DISCOVER_EVERY       rescan cadence in blocks, default 300 (~10 min).
//   LIQ_DISCOVER_LOOKBACK    first-scan backscan window, default 50000 blocks.
//   LIQ_DISCOVER_MAX         cap on auto-added targets, default 64.
//
// Flags: --once (single sample pass, then exit) · --dry-run (observe +
// simulate only — no approve, no liquidationCall).
//
// JSONL events: liq-hf (HF of every target — every new block while any HF is
// below LIQ_SLOW_HF or a price just dropped, otherwise every LIQ_SLOW_EVERY
// blocks), liq-warn (HF in warn
// band, edge-triggered), liq-fire / liq-sent / liq-landed / liq-reverted,
// liq-skip (liquidatable but blocked: no debt asset / no collateral / cover
// too small), liq-approve, liq-sim-revert, liq-dry-send-skipped,
// liq-est-fallback, liq-error (rate-limited), liq-fatal, start,
// liq-slow / liq-fast (adaptive-sample mode transitions).

import { appendFileSync } from "node:fs";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  parseAbi,
  parseAbiItem,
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
  debtToCover,
  HF_FULL_CLOSE_BELOW,
  hfInWarnBand,
  hfToLog,
  isLiquidatable,
  pickCollateral,
  sampleGapBlocks,
  totalDebtUnits,
  type ReserveSnapshot,
  type TargetConfig,
} from "./liq-math.js";

// ---- ABIs -------------------------------------------------------------------

const poolAbi = parseAbi([
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
  "function liquidationCall(address collateralAsset, address debtAsset, address user, uint256 debtToCover, bool receiveAToken)",
  "function ADDRESSES_PROVIDER() view returns (address)",
]);

const providerAbi = parseAbi([
  "function getPriceOracle() view returns (address)",
]);

// AavePriceOracle.getAssetPrice — USD8 per whole asset. A HF can only drop
// into the liquidation band two ways: collateral price down (caught by this
// per-block guard) or debt up (borrow or interest; borrow is the only fast
// one and the slowEvery heartbeat bounds it).
const oracleAbi = parseAbi([
  "function getAssetPrice(address asset) view returns (uint256)",
]);

const dataProviderAbi = parseAbi([
  "function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebt, uint256 currentVariableDebt, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 stableBorrowRate, uint256 liquidityRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)",
]);

const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function decimals() view returns (uint8)",
]);

// ---- defaults (current run's deployment — LIQ_* envs override) ---------------

const DEFAULT_POOL = "0x2978556fFBF5946f3A6e08174FCB29939206157F" as Address;
const DEFAULT_DATA_PROVIDER =
  "0x28Cf22d66CbABbf622e00aBB140fF152C3FFF1D7" as Address;
const DEFAULT_DEBT_ASSET =
  "0x04370d7F67549867eB93427B453FF5F6ceb0A27A" as Address; // sim USDC, 6dp
const DEFAULT_COLLATERALS: Address[] = [
  "0x1917f4727A7Cc440B0AB2ac55A87c0Bd4A0C265c", // ERLST — 7.5% bonus
  "0x4806ddDB48da9285EED230C907075861a50A75f4", // WETH — 5% bonus
];
// Default watch list: every borrower seen on the current run. levered-long is
// the fat target ($93.7k WETH / $48.9k USDC debt); the flow EOAs carry small
// USDC debts that can still pay the 5%/7.5% bonus.
const DEFAULT_TARGETS: TargetConfig[] = [
  { user: "0x1D918037e75F177574F237a7C067cbf930019b7d", label: "levered-long" },
  { user: "0xf838d152ea22428dd0095cdc599b50014779c53a", label: "flow-0xf838" },
  { user: "0x14d88ab3adc96f29e0e2875f04bc5836cff7633e", label: "flow-0x14d8" },
  { user: "0x7c5981e7b81ca95cc7c6f900ff4d257a6c0cbc60", label: "flow-0x7c59" },
  { user: "0xc6d2e547e1ce4f5b996f12d7e3f341eca2effbba", label: "flow-0xc6d2" },
];

// ---- env --------------------------------------------------------------------

function envStr(name: string, fallback?: string): string {
  const v = process.env[name];
  return v !== undefined && v !== "" ? v : (fallback ?? "");
}

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const ONCE = args.includes("--once");

const enabled = envStr("LIQ_WATCH_ENABLED", "1") !== "0";
const rpcUrl = envStr("RPC_URL", "https://ascon-rpc.nyx.foundation/");
const poolAddr = envStr("LIQ_POOL_ADDR", DEFAULT_POOL) as Address;
const dataProvider = envStr(
  "LIQ_POOL_DATA_PROVIDER",
  DEFAULT_DATA_PROVIDER,
) as Address;
const debtAssetDefault = envStr("LIQ_DEBT_ASSET", DEFAULT_DEBT_ASSET) as Address;
const collateralsDefault: Address[] = process.env.LIQ_COLLATERALS
  ? (JSON.parse(process.env.LIQ_COLLATERALS) as Address[])
  : DEFAULT_COLLATERALS;
// Whole-token strings; scaled by each debt asset's decimals() at startup so a
// non-USDC override (e.g. an 18-dec debt token) keeps the same token floor.
const minCoverStr = envStr("LIQ_MIN_COVER_USDC", "100");
const approveStr = envStr("LIQ_APPROVE_USDC", "100000");
const warnHf = parseUnits(envStr("LIQ_WARN_HF", "1.1"), 18);
const pollMs = Number(envStr("LIQ_POLL_MS", "500"));
// Adaptive sampling: while every tracked HF sits at or above slowMinHf the
// watcher samples only every slowEvery blocks — the per-target reads were
// the last large source of "Request exceeds defined limit" churn, and the
// race only needs every-block cadence near HF 1.0. 1.3 is above the warn
// band so liq-warn still fires on the way down.
const slowMinHf = parseUnits(envStr("LIQ_SLOW_HF", "1.3"), 18);
const slowEvery = BigInt(envStr("LIQ_SLOW_EVERY", "4"));
const logPath = envStr("LIQ_LOG_PATH", "liq-watch.jsonl");
const feeCap = BigInt(envStr("LIQ_FEE_CAP_WEI", "5000000000"));
const priorityBid = BigInt(envStr("LIQ_PRIORITY_BID_WEI", "5000000000"));
const gasLimitOverride = BigInt(envStr("LIQ_GAS_LIMIT", "0"));
const probeFirst = envStr("LIQ_WATCH_PROBE", "0") === "1";
const discoverEnabled = envStr("LIQ_DISCOVER_ENABLED", "1") !== "0";
const discoverEvery = BigInt(envStr("LIQ_DISCOVER_EVERY", "300"));
const discoverLookback = BigInt(envStr("LIQ_DISCOVER_LOOKBACK", "50000"));
const discoverMax = Number(envStr("LIQ_DISCOVER_MAX", "64"));
// Aave V3 Pool Borrow event — topic1 = indexed reserve (the debt asset),
// topic2 = indexed onBehalfOf (the position that accrues debt).
const borrowEvent = parseAbiItem(
  "event Borrow(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint8 interestRateMode, uint256 borrowRate, uint16 indexed referralCode)",
);

function short(a: string): string {
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

// LIQ_WATCH_TARGETS accepts ["0x…", …] or [{user,label?,debtAsset?,collaterals?}].
function parseTargets(raw: string | undefined): TargetConfig[] {
  if (!raw) return DEFAULT_TARGETS;
  const parsed = JSON.parse(raw) as Array<string | TargetConfig>;
  return parsed.map((t) =>
    typeof t === "string"
      ? { user: t as Address, label: short(t) }
      : { ...t, label: t.label ?? short(t.user) },
  );
}
const targets = parseTargets(process.env.LIQ_WATCH_TARGETS);
// Dedup between the static list and Borrow-event auto-discovery, keyed by
// user+reserve so a second borrowed asset isn't dropped; the array stays
// mutable so discovered borrowers join mid-run.
const seenTargets = new Set(
  targets.map(
    (t) =>
      `${t.user.toLowerCase()}:${(t.debtAsset ?? debtAssetDefault).toLowerCase()}`,
  ),
);
let discoveredCount = 0;

// ---- logging ----------------------------------------------------------------

function writeLine(line: string): void {
  appendFileSync(logPath, `${line}\n`);
  console.log(line);
}

function logLine(record: Record<string, unknown>): void {
  writeLine(JSON.stringify({ ts: new Date().toISOString(), ...record }));
}

// viem wraps reverts in nested errors — pull the readable reason onto one
// line (e.g. "…reverted with the following reason: 45").
function errReason(err: unknown): string {
  const e = err as {
    reason?: string;
    shortMessage?: string;
    message?: string;
  };
  const raw = e.reason ?? e.shortMessage ?? e.message ?? String(err);
  return raw.replace(/\s+/g, " ").slice(0, 240);
}

// liq-error is rate-limited: a gateway hiccup would otherwise log every 500ms.
let errCount = 0;
function logError(scope: string, err: unknown): void {
  errCount += 1;
  if (errCount === 1 || errCount % 120 === 0) {
    logLine({
      event: "liq-error",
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

interface LiqClients {
  pc: PublicClient;
  wc: WalletClient<Transport, Chain, Account>;
  account: Account;
  // NONCE_DIR-aware send wrapper, installed where the clients are built.
  sendWrite?: (txArgs: Parameters<WalletClient<Transport, Chain, Account>["writeContract"]>[0]) => Promise<Hex>;
}

async function readAccountData(
  c: LiqClients,
  user: Address,
  blockNumber: bigint,
): Promise<{ hf: bigint; collUsd8: bigint; debtUsd8: bigint }> {
  const r = await c.pc.readContract({
    address: poolAddr,
    abi: poolAbi,
    functionName: "getUserAccountData",
    args: [user],
    blockNumber,
  });
  return { collUsd8: r[0], debtUsd8: r[1], hf: r[5] };
}

async function readReserve(
  c: LiqClients,
  asset: Address,
  user: Address,
): Promise<ReserveSnapshot> {
  const r = await c.pc.readContract({
    address: dataProvider,
    abi: dataProviderAbi,
    functionName: "getUserReserveData",
    args: [asset, user],
  });
  return {
    asset,
    aTokenBalance: r[0],
    stableDebt: r[1],
    variableDebt: r[2],
    usageAsCollateral: r[8],
  };
}

// Per-debt-asset unit config: decimals() resolved once at startup.
interface AssetUnits {
  minCover: bigint;
  approve: bigint;
}
const assetUnits = new Map<Address, AssetUnits>();

// Fire path for one liquidatable target. probe/simOnly runs reads +
// simulation only (dry-run and LIQ_WATCH_PROBE verification); the live path
// deliberately skips pre-send simulation — a reverting send costs ~0.001
// ETH while a false-blocked fire loses the first-come race entirely, and
// the gateway's read gas cap could false-revert a big liquidationCall sim.
async function fire(
  c: LiqClients,
  t: TargetConfig,
  hf: bigint,
  blockNumber: bigint,
  simOnly: boolean,
): Promise<void> {
  const debtAsset = t.debtAsset ?? debtAssetDefault;
  const units = assetUnits.get(debtAsset) ?? {
    minCover: parseUnits(minCoverStr, 6),
    approve: parseUnits(approveStr, 6),
  };
  const collaterals = t.collaterals ?? collateralsDefault;
  const [debtReserve, collateralReserves, balance, allowance] =
    await Promise.all([
      readReserve(c, debtAsset, t.user),
      Promise.all(collaterals.map((a) => readReserve(c, a, t.user))),
      c.pc.readContract({
        address: debtAsset,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [c.account.address],
      }),
      c.pc.readContract({
        address: debtAsset,
        abi: erc20Abi,
        functionName: "allowance",
        args: [c.account.address, poolAddr],
      }),
    ]);
  const debtUnits = totalDebtUnits(debtReserve);
  const collateral = pickCollateral(collateralReserves);
  const cover = debtToCover(debtUnits, hf, balance);
  const base = {
    user: t.user,
    label: t.label,
    block: blockNumber.toString(),
    hf: hfToLog(hf),
    debtUnits: debtUnits.toString(),
    cover: cover.toString(),
    collateral,
    fullClose: hf < HF_FULL_CLOSE_BELOW,
  };
  if (debtUnits <= 0n) {
    logLine({ event: "liq-skip", reason: "no-debt-on-asset", debtAsset, ...base });
    return;
  }
  if (!collateral) {
    logLine({ event: "liq-skip", reason: "no-eligible-collateral", ...base });
    return;
  }
  if (cover < units.minCover) {
    logLine({
      event: "liq-skip",
      reason: "cover-below-min",
      balance: balance.toString(),
      ...base,
    });
    return;
  }

  const callArgs = [collateral, debtAsset, t.user, cover, false] as const;
  logLine({ event: "liq-fire", debtAsset, allowance: allowance.toString(), ...base });

  if (simOnly) {
    // Dry-run/probe verification of the send path — the revert reason
    // ("45" = HEALTH_FACTOR_LOWER_THAN_LIQUIDATION_THRESHOLD on a healthy
    // position) is what --dry-run exists to capture.
    try {
      await c.pc.simulateContract({
        address: poolAddr,
        abi: poolAbi,
        functionName: "liquidationCall",
        args: [...callArgs],
        account: c.account.address,
      });
      logLine({ event: "liq-sim-ok", ...base });
    } catch (err) {
      logLine({
        event: "liq-sim-revert",
        msg: errReason(err),
        ...base,
      });
    }
    return;
  }

  // Bounded allowance top-up — only when the grant can't cover this fire.
  if (allowance < cover) {
    const grant = units.approve > cover ? units.approve : cover;
    const approveHash = await c.sendWrite!({
      address: debtAsset,
      abi: erc20Abi,
      functionName: "approve",
      args: [poolAddr, grant],
      ...feeFields(await baseFee(c)),
    });
    logLine({ event: "liq-approve", tx: approveHash, grant: grant.toString(), ...base });
    const approveReceipt = await c.pc.waitForTransactionReceipt({
      hash: approveHash,
    });
    // waitForTransactionReceipt resolves on a reverted tx too — a dead grant
    // means the liquidation reverts on the pull, so don't fire.
    if (approveReceipt.status !== "success") {
      logLine({ event: "liq-approve-reverted", tx: approveHash, ...base });
      return;
    }
  }

  let gas = gasLimitOverride;
  if (gas <= 0n) {
    try {
      gas =
        ((await c.pc.estimateGas({
          account: c.account.address,
          to: poolAddr,
          data: encodeFunctionData({
            abi: poolAbi,
            functionName: "liquidationCall",
            args: [...callArgs],
          }),
        })) *
          13n) /
        10n;
    } catch (err) {
      // estimateGas itself may be gateway-capped or race the mined state —
      // fall back to a fixed limit rather than skipping the fire; if the tx
      // then reverts we learn from liq-reverted. 3M is well under the 10M
      // devnet tx cap and ~4x a typical Aave v3 liquidationCall.
      gas = 3_000_000n;
      logLine({ event: "liq-est-fallback", msg: errReason(err), ...base });
    }
  }
  const hash = await c.sendWrite!({
    address: poolAddr,
    abi: poolAbi,
    functionName: "liquidationCall",
    args: [...callArgs],
    gas: gas > 10_000_000n ? 10_000_000n : gas,
    ...feeFields(await baseFee(c)),
  });
  logLine({ event: "liq-sent", tx: hash, gas: gas.toString(), ...base });
  const receipt = await c.pc.waitForTransactionReceipt({ hash });
  if (receipt.status === "success") {
    logLine({
      event: "liq-landed",
      tx: hash,
      gasUsed: receipt.gasUsed.toString(),
      minedBlock: receipt.blockNumber.toString(),
      ...base,
    });
  } else {
    logLine({ event: "liq-reverted", tx: hash, ...base });
  }
}

async function baseFee(c: LiqClients): Promise<bigint | null> {
  const b = await c.pc.getBlock();
  return b.baseFeePerGas;
}

// ---- main -------------------------------------------------------------------

async function main(): Promise<void> {
  if (!enabled) {
    logLine({ event: "liq-disabled" });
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
  // ~5 reads/block plus a handful on a fire — far below the ~30-call burst the
  // gateway's rate limiter rejects, so this process needs no slot limiter
  // (see executor-runner.ts for why one exists there).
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
  const c: LiqClients = {
    pc: createPublicClient({ chain, transport }),
    wc: createWalletClient({ chain, transport, account }),
    account,
  };

  // Cross-process nonce allocator (nonce-alloc.ts, issue #141): on the shared
  // at EOA this watcher races bot.ts and the other owned senders. NONCE_DIR
  // opts in — our processes can never draw the same number, and a rejected
  // send reset()s so the next alloc reseeds from pending.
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

  const debtAssets = [...new Set(targets.map((t) => t.debtAsset ?? debtAssetDefault))];
  if (targets.length === 0) {
    // LIQ_WATCH_TARGETS=[] — log once and idle rather than crash-looping
    // under the watchdog's relaunch gate.
    logLine({ event: "liq-no-targets" });
  }
  // Resolve decimals() per unique debt asset so minCover/approve scale with
  // the asset instead of assuming USDC's 6 decimals (skips with no targets).
  await Promise.all(
    debtAssets.map(async (a) => {
      const dec = await c.pc.readContract({
        address: a,
        abi: erc20Abi,
        functionName: "decimals",
      });
      assetUnits.set(a, {
        minCover: parseUnits(minCoverStr, dec),
        approve: parseUnits(approveStr, dec),
      });
    }),
  );
  const [bal, allow] =
    debtAssets.length === 0
      ? [0n, 0n]
      : await Promise.all([
          c.pc.readContract({
            address: debtAssets[0]!,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [account.address],
          }),
          c.pc.readContract({
            address: debtAssets[0]!,
            abi: erc20Abi,
            functionName: "allowance",
            args: [account.address, poolAddr],
          }),
        ]);
  // Resolve the Aave price oracle for the crash guard (env override lets an
  // ops box pin it; otherwise the Pool's addresses provider is canonical).
  let oracleAddr = envStr("LIQ_ORACLE_ADDR", "") as Address;
  if (!oracleAddr) {
    const provider = await c.pc.readContract({
      address: poolAddr,
      abi: poolAbi,
      functionName: "ADDRESSES_PROVIDER",
    });
    oracleAddr = await c.pc.readContract({
      address: provider as Address,
      abi: providerAbi,
      functionName: "getPriceOracle",
    });
  }
  logLine({
    event: "start",
    dryRun: DRY_RUN,
    targets: targets.map((t) => t.label),
    pool: poolAddr,
    oracle: oracleAddr,
    debtAsset: debtAssets[0],
    collaterals: collateralsDefault,
    ourAddress: account.address,
    debtBalance: bal.toString(),
    poolAllowance: allow.toString(),
    warnHf: warnHf.toString(),
    fullCloseBelow: HF_FULL_CLOSE_BELOW.toString(),
  });

  // Startup allowance grant: if the Pool can't pull even the minimum cover,
  // grant the bounded amount now so a future fire isn't delayed a block.
  // Skipped under --dry-run (never sends) and with no targets.
  const startupUnits = debtAssets.length ? assetUnits.get(debtAssets[0]!)! : undefined;
  if (!DRY_RUN && startupUnits && allow < startupUnits.minCover) {
    const grant =
      startupUnits.approve > startupUnits.minCover
        ? startupUnits.approve
        : startupUnits.minCover;
    const hash = await c.sendWrite!({
      address: debtAssets[0]!,
      abi: erc20Abi,
      functionName: "approve",
      args: [poolAddr, grant],
      ...feeFields(await baseFee(c)),
    });
    logLine({ event: "liq-approve", tx: hash, grant: grant.toString(), why: "startup" });
    const receipt = await c.pc.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success")
      logLine({ event: "liq-approve-reverted", tx: hash, why: "startup" });
  }

  // Borrower auto-discovery (issue #138): the static watch list only covers
  // debtors known when the script shipped — a production epoch's new
  // borrowers would go unwatched otherwise. Forward-scan the Pool's Borrow
  // events every discoverEvery blocks (one eth_getLogs); each new
  // onBehalfOf joins with its borrowed reserve as debtAsset.
  // The window anchors lazily on the first scan: a getBlockNumber here
  // would be a startup RPC outside the loop's retry, and a transient
  // gateway error would liq-fatal the watcher before it ever watched.
  let discoverFrom = -1n; // <0 = unanchored, set on first discover()
  let nextDiscoverAt = 0n; // first scan fires on the first loop block
  // Reserves whose decimals() read failed — retried at the top of each
  // scan so a transient error doesn't pin the 6-decimal fallback forever.
  const pendingDecimals = new Set<Address>();
  const resolveDecimals = async (a: Address): Promise<void> => {
    try {
      const dec = await c.pc.readContract({
        address: a,
        abi: erc20Abi,
        functionName: "decimals",
      });
      assetUnits.set(a, {
        minCover: parseUnits(minCoverStr, dec),
        approve: parseUnits(approveStr, dec),
      });
      pendingDecimals.delete(a);
    } catch (err) {
      logError("decimals", err);
      pendingDecimals.add(a);
    }
  };
  const discover = async (n: bigint): Promise<void> => {
    try {
      if (discoverFrom < 0n)
        discoverFrom = n > discoverLookback ? n - discoverLookback : 1n;
      for (const r of pendingDecimals) await resolveDecimals(r);
      let logs;
      try {
        logs = await c.pc.getLogs({
          address: poolAddr,
          event: borrowEvent,
          fromBlock: discoverFrom,
          toBlock: n,
        });
      } catch (err) {
        // Failed ranges are retried: advance to the midpoint so a window
        // the gateway cannot serve (e.g. pruned logs) shrinks toward a
        // readable span instead of either skipping borrowers or retrying
        // the same failing range forever.
        const span = n - discoverFrom;
        if (span > 300n) {
          discoverFrom += span / 2n;
          logLine({
            event: "liq-discover-shrink",
            nextFrom: discoverFrom.toString(),
          });
        }
        throw err;
      }
      // Only now is the scanned range consumed — a failed scan keeps its
      // borrowers discoverable on the next pass.
      const scanFrom = discoverFrom;
      discoverFrom = n + 1n;
      const added: string[] = [];
      for (const l of logs) {
        const onBehalfOf = l.args.onBehalfOf as Address | undefined;
        const reserve = l.args.reserve as Address | undefined;
        const debtAsset = reserve ?? debtAssetDefault;
        const key = `${onBehalfOf?.toLowerCase()}:${debtAsset.toLowerCase()}`;
        if (!onBehalfOf || seenTargets.has(key)) continue;
        if (discoveredCount >= discoverMax) break;
        seenTargets.add(key);
        targets.push({
          user: onBehalfOf,
          label: `disc-${short(onBehalfOf)}`,
          debtAsset,
        });
        discoveredCount++;
        added.push(short(onBehalfOf));
        // A reserve absent from the static list needs its decimals()
        // resolved before a fire can scale minCover/approve for it.
        if (!assetUnits.has(debtAsset)) await resolveDecimals(debtAsset);
      }
      if (logs.length > 0 || added.length > 0)
        logLine({
          event: "liq-discover",
          fromBlock: scanFrom.toString(),
          toBlock: n.toString(),
          borrows: logs.length,
          added,
          watched: targets.length,
        });
    } catch (err) {
      logError("discover", err);
    }
  };

  const warned = new Set<string>();
  const firedInBlock = new Set<string>();
  // Returns the lowest successfully-read HF this block (undefined when every
  // read failed) so the adaptive sampler can widen/narrow the gap.
  const sampleOnce = async (n: bigint): Promise<bigint | undefined> => {
    const rows = await Promise.all(
      targets.map(async (t) => {
        try {
          const d = await readAccountData(c, t.user, n);
          return { t, ...d, err: undefined as string | undefined };
        } catch (err) {
          logError("getUserAccountData", err);
          return {
            t,
            hf: undefined as bigint | undefined,
            collUsd8: 0n,
            debtUsd8: 0n,
            err: "read-failed",
          };
        }
      }),
    );
    logLine({
      event: "liq-hf",
      block: n.toString(),
      t: rows.map((r) => ({
        l: r.t.label,
        hf: r.hf === undefined ? r.err : hfToLog(r.hf),
        c8: r.collUsd8.toString(),
        d8: r.debtUsd8.toString(),
      })),
    });
    for (const r of rows) {
      if (r.hf === undefined) continue;
      const key = `${r.t.user}:${n}`;
      if (isLiquidatable(r.hf)) {
        warned.delete(r.t.user);
        if (firedInBlock.has(key)) continue;
        firedInBlock.add(key);
        try {
          await fire(c, r.t, r.hf, n, DRY_RUN);
        } catch (err) {
          logError("fire", err);
        }
      } else if (hfInWarnBand(r.hf, warnHf)) {
        if (!warned.has(r.t.user)) {
          warned.add(r.t.user);
          logLine({
            event: "liq-warn",
            user: r.t.user,
            label: r.t.label,
            hf: hfToLog(r.hf),
            block: n.toString(),
          });
        }
      } else {
        warned.delete(r.t.user);
      }
    }
    // LIQ_WATCH_PROBE: dry-run verification of the send path — simulate the
    // fire on the first target even while healthy, capturing the revert.
    // --once only: in the continuous loop it would re-simulate every block.
    if (ONCE && probeFirst && targets.length > 0 && !firedInBlock.has("probe")) {
      firedInBlock.add("probe");
      try {
        await fire(c, targets[0]!, 0n, n, true);
      } catch (err) {
        logError("probe", err);
      }
    }
    return rows.reduce<bigint | undefined>(
      (m, r) => (r.hf === undefined ? m : m === undefined || r.hf < m ? r.hf : m),
      undefined,
    );
  };

  if (ONCE) {
    const n = await c.pc.getBlockNumber();
    await sampleOnce(n);
    return;
  }

  // The cheap per-block guard: one getAssetPrice per unique watched
  // collateral (~2 reads) replaces a full per-target sweep when calm. Any
  // downward tick triggers the full sample in the same block, so a crash is
  // never slept through; the slowEvery heartbeat below bounds the only other
  // decline path (a big Borrow event or interest accrual).
  const watchAssets: Address[] = [
    ...new Set(targets.flatMap((t) => t.collaterals ?? collateralsDefault)),
  ];
  const lastPrices = new Map<Address, bigint>();
  const priceDropped = async (): Promise<boolean> => {
    try {
      const prices = await Promise.all(
        watchAssets.map((a) =>
          c.pc.readContract({
            address: oracleAddr,
            abi: oracleAbi,
            functionName: "getAssetPrice",
            args: [a],
          }),
        ),
      );
      let dropped = false;
      for (let i = 0; i < watchAssets.length; i++) {
        const a = watchAssets[i]!;
        const prev = lastPrices.get(a);
        if (prev === undefined || prices[i]! < prev) dropped = true;
        lastPrices.set(a, prices[i]!);
      }
      return dropped;
    } catch (err) {
      logError("assetPrice", err);
      // Fail toward the full sample — a blind watcher must not skip.
      return true;
    }
  };

  let last = 0n;
  let nextSampleAt = 0n;
  let slow = false;
  for (;;) {
    try {
      const n = await c.pc.getBlockNumber();
      if (n > last) {
        last = n;
        firedInBlock.clear(); // per-block dedup — never fire twice in one block
        if (discoverEnabled && n >= nextDiscoverAt) {
          nextDiscoverAt = n + discoverEvery;
          await discover(n);
        }
        if ((await priceDropped()) || n >= nextSampleAt) {
          const minHf = await sampleOnce(n);
          const gap = sampleGapBlocks(minHf, slowMinHf, slowEvery);
          if (!slow && gap > 1n) {
            slow = true;
            logLine({ event: "liq-slow", block: n.toString(), every: slowEvery.toString(), minHf: minHf === undefined ? "-" : hfToLog(minHf) });
          } else if (slow && gap <= 1n) {
            slow = false;
            logLine({ event: "liq-fast", block: n.toString(), minHf: minHf === undefined ? "-" : hfToLog(minHf) });
          }
          nextSampleAt = n + gap;
        }
      }
    } catch (err) {
      logError("loop", err);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

main().catch((err) => {
  logLine({
    event: "liq-fatal",
    msg: errReason(err),
  });
  process.exit(1);
});
