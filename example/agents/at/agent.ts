/**
 * at: production base-agnostic cross-venue arbitrage with competition-aware bidding.
 *
 * Core loop (per block):
 *   1) Prefer 2-leg delta-neutral arbitrage — when the cross-venue spread for some base exceeds
 *      both venue fees + safety margin, buy base with USDC on the cheapest venue and sell it back
 *      on the most expensive one in a single bundle (the sell leg spends the buy leg's output).
 *   2) Fall back to a single leg pulling the most deviated (base, venue) back toward fair when no
 *      funded 2-leg exists.
 *
 * On top of multi-arb it adds competition-aware priority-fee bidding (like adaptive-arb): bid just
 * above the top competitor's last-block fee, never above the trade's own expected-profit ceiling.
 */
import { encodeFunctionData, maxUint256 } from "viem";
import type { Address } from "viem";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAction, AgentContext, AgentObservation, RawTx } from "@eris/sdk";
import { AAVE, CURVE, LIQUITY, MARKET_LEGS, TOKENS, UNISWAP } from "@eris/sdk/constants.js";
import { curveStableSwapNgAbi, curveTricryptoAbi } from "@eris/sdk/abis.js";
import { marketViews, type MarketView } from "./lib/markets.js";
import { balanceOf, canFund } from "./lib/affordable.js";
import { buildLiquidationCall, liquidationAbi } from "./lib/aave-liquidation.js";
import { vulnAmmAbi } from "./lib/vulnAbi.js";
import { betaAction, momentumAction } from "./agent-drift-lanes.js";
import {
  flashCrossVenueAction,
  inventorySweepAction,
  quoteVenueExact,
  resolveSweepExecutorAddress,
  sweepExecutorDeployAction,
  type VenueKind,
} from "./lib/flash-cross-venue.js";
import {
  singleLegExactDecision,
  singleLegExactSlippageBps,
  twoLegExactDecision,
  twoLegMinBuy,
} from "./lib/two-leg-math.js";
import {
  lstConfigFromEnv,
  lstEstimatedProfitUsdc,
  lstDiscountLifecycleGasUsd,
  lstNativeDecide,
  lstPrefilter,
  lstMarkPremiumRouteSent,
  lstPremiumAction,
  lstPremiumCanQuote,
  lstQuoteDiscountBuy,
  type LstOpportunisticConfig,
  type LstPendingKind,
} from "./lib/lst-opportunistic.js";
import {
  applySlippage,
  approveTx,
  exactInputSingleTx,
  launchPoolState,
  launchPools,
  launchTokenCodehash,
  poolFee,
  poolFlow,
  quoteLaunch,
  swapBundle,
  tokenBalance,
  type LaunchPool,
  type LaunchPoolState,
} from "./lib/launchSwap.js";
import {
  artifactAbi,
  currentNonce,
  deployAction,
  findDeployedContracts,
} from "./lib/deployContract.js";
import {
  lpConfigFromEnv,
  lpEvaluate,
  lpFairFrozen,
  lpLaneStateParse,
  lpLaneStateSerialize,
  lpPositionFeesUsd8,
  type LpLaneState,
  type LpPending,
} from "./lib/agent-lp.js";

// Tunables are env-overridable (ASCON_*) so the roster and the LLM revision loop can adjust them
// without code rewrites.
const num = (v: string | undefined, d: number): number => {
  const n = v === undefined ? d : Number(v);
  return Number.isFinite(n) ? n : d;
};
type TwoLegMode = "off" | "exact" | "spot";
const TWO_LEG_MODE: TwoLegMode =
  process.env.ASCON_TWO_LEG_MODE === "spot"
    ? "spot"
    : process.env.ASCON_TWO_LEG_MODE === "exact"
      ? "exact"
      : "off";
type SingleLegMode = "off" | "exact" | "spot";
const SINGLE_LEG_ENV = process.env.ASCON_SINGLE_LEG;
const SINGLE_LEG_MODE: SingleLegMode =
  SINGLE_LEG_ENV === undefined || SINGLE_LEG_ENV === "exact"
    ? "exact"
    : SINGLE_LEG_ENV === "1" || SINGLE_LEG_ENV === "spot"
      ? "spot"
      : "off";
// Local 360-block production-capital epochs: 2-leg never formed a candidate; spot single-leg
// profited in cex-drift/crash, but balance-fraction sizing has no impact check, so unset mode uses
// exact quotes and only trades sizes whose executable quote clears fair-value EV plus gas.
const SAFETY_2LEG_BPS = num(process.env.ASCON_SAFETY_2LEG_BPS, 50); // round-trip margin
const SAFETY_1LEG_BPS = num(process.env.ASCON_SAFETY_1LEG_BPS, 15); // public-set ablation: 15bps beat 30bps merged (49.9 vs 48.4 weighted T)
const MIN_SIZE_BPS = num(process.env.ASCON_MIN_SIZE_BPS, 150);
const MAX_SIZE_BPS = num(process.env.ASCON_MAX_SIZE_BPS, 2500);
// Crash defense: if a base's fair price fell more than ASCON_CRASH_BPS over the last
// ASCON_CRASH_WINDOW observations, stop buying it — sell-side legs (reducing exposure)
// still run. ASCON_DEFENSE=0 disables the switch. Measured on own seeds: real crashes
// (crash, cdp-incident) plunge one base past -1600bps in 12 blocks while calm, informed
// flow and cex-drift stay within ±250bps, so a deep single-base threshold separates the
// regimes that shallow or breadth-gated triggers confuse with noise.
const CRASH_BPS = num(process.env.ASCON_CRASH_BPS, -400);
const CRASH_WINDOW = Math.max(2, Math.floor(num(process.env.ASCON_CRASH_WINDOW, 12)));
const CRASH_MIN_BASES = Math.max(1, Math.floor(num(process.env.ASCON_CRASH_MIN_BASES, 1)));
const DEFENSE_ON = process.env.ASCON_DEFENSE !== "0";
const LST_OPPORTUNISTIC = lstConfigFromEnv(process.env);
// Rules §3.2 (2026-11-13): price gaps are permanent level shifts, so the
// old fade-the-gap recovery trade has no positive expected edge. Keep it
// opt-in for local ablations only; production submissions cannot receive env.
const GAP_ON = process.env.ASCON_GAP === "1";
const GAP_MIN_BPS = num(process.env.ASCON_GAP_MIN_BPS, 800);
const GAP_FAST_BLOCKS = Math.max(1, Math.floor(num(process.env.ASCON_GAP_FAST_BLOCKS, 10)));
const GAP_STALL_BPS = num(process.env.ASCON_GAP_STALL_BPS, 150);
const GAP_LEVERAGE = num(process.env.ASCON_GAP_LEVERAGE, 3);
const GAP_COLLATERAL_BPS = num(process.env.ASCON_GAP_COLLATERAL_BPS, 3000);
const GAP_MAX_ENTRIES = Math.max(1, Math.floor(num(process.env.ASCON_GAP_MAX_ENTRIES, 1)));
const GAP_EXIT_BPS = num(process.env.ASCON_GAP_EXIT_BPS, 150);
const GAP_MAX_HOLD_BLOCKS = Math.max(1, Math.floor(num(process.env.ASCON_GAP_MAX_HOLD_BLOCKS, 24)));
const GAP_REARM_BLOCKS = Math.max(0, Math.floor(num(process.env.ASCON_GAP_REARM_BLOCKS, 40)));
const GAP_MIN_BLOCKS_LEFT = 20;
// Skip trades whose expected net profit is below this — thin-edge small tickets are where
// noop beats the field.
const EV_MIN_USD = num(process.env.ASCON_EV_MIN_USD, 50);
// Peg module (depeg/depeg-persist): buy a market-quoted stable below par, sell once it re-pegs.
// Excludes EUSD — redemption enforces par there and is the strictly better instrument.
const PEG_BUY_BPS = num(process.env.ASCON_PEG_BUY_BPS, 120); // public-set ablation: deep-only peg buys beat 60bps merged
const PEG_SELL_BPS = num(process.env.ASCON_PEG_SELL_BPS, 10);
const PEG_SIZE_BPS = num(process.env.ASCON_PEG_SIZE_BPS, 2000);
// Don't open a peg position this close to the end — an open discount at the last block marks at
// the pool price, and depeg-persist never comes back.
const PEG_MIN_BLOCKS_LEFT = Math.floor(num(process.env.ASCON_PEG_MIN_BLOCKS, 20));
const STABLE_SLIPPAGE_BPS = 100;
// eUSD redemption loop (depeg regimes): buy discounted eUSD, redeem at par minus the protocol fee,
// unwind the ETH proceeds back to USDC. The fee rises with every redemption in the run, so the
// edge window belongs to whoever acts first. ASCON_REDEMPTION=0 gates the redeem leg only —
// the proceeds unwind in this module still runs so liquidation/SP gains are never stranded.
const REDEMPTION_ON = process.env.ASCON_REDEMPTION !== "0";
const RED_SAFETY_BPS = num(process.env.ASCON_RED_SAFETY_BPS, 20);
const RED_EXIT_COST_BPS = num(process.env.ASCON_RED_EXIT_COST_BPS, 35); // sell redeemed ETH back via AMM
const RED_BUY_FRACTION_BPS = num(process.env.ASCON_RED_BUY_FRACTION_BPS, 3000);
const RED_MAX_POOL_SHARE_BPS = num(process.env.ASCON_RED_POOL_SHARE_BPS, 1000);
const RED_IMPACT_CONVEXITY = num(process.env.ASCON_RED_IMPACT, 1.5); // discount moves ~1.5x removed share
const RED_SLIPPAGE_BPS = num(process.env.ASCON_RED_SLIPPAGE_BPS, 100);
// eUSD buyback carry: the stress event sells eUSD into its pool and then buys the same inventory
// back over the decay. Redeeming the first positive fee edge closes that trade at par-minus-fee;
// carrying the discounted inventory through the buyback is the larger protocol-priced edge when the
// discount is deep enough to identify the event. This is spot inventory only — no Trove debt.
const RED_WAVE_ON = process.env.ASCON_RED_WAVE !== "0";
const RED_WAVE_MIN_DISCOUNT_BPS = num(process.env.ASCON_RED_WAVE_MIN_BPS, 75);
const RED_WAVE_BUY_FRACTION_BPS = num(process.env.ASCON_RED_WAVE_BUY_FRACTION_BPS, 2000);
const RED_WAVE_MAX_USDC_UNITS =
  BigInt(Math.floor(num(process.env.ASCON_RED_WAVE_MAX_USDC, 10_000))) * 10n ** 6n;
const RED_WAVE_MID_BPS = num(process.env.ASCON_RED_WAVE_MID_BPS, 150);
const RED_WAVE_DEEP_BPS = num(process.env.ASCON_RED_WAVE_DEEP_BPS, 300);
const RED_WAVE_HOLD_BLOCKS = Math.floor(num(process.env.ASCON_RED_WAVE_HOLD_BLOCKS, 44));
const RED_WAVE_MIN_BLOCKS_LEFT = Math.floor(num(process.env.ASCON_RED_WAVE_MIN_BLOCKS, 24));
const RED_MIN_EUSD_WEI = 200n * 10n ** 18n;
const RED_MIN_USDC_UNITS = 200n * 10n ** 6n;
const RED_MIN_WETH_WEI = 10n ** 16n;
// The loop needs buy → redeem → unwind — opening this late leaves discounted eUSD marked at the
// pool price at the last block.
const RED_MIN_BLOCKS_LEFT = Math.floor(num(process.env.ASCON_RED_MIN_BLOCKS, 5));
// A redeem burns eUSD against the lowest-ICR trove — inside the liquidation band that rescues
// the very trove the liquidation/SP paths are hunting (debt cut -> icr recovers -> it survives
// the crash that would have paid the bigger capture). Suppress redeems while a trove sits
// inside the rescue zone; the eUSD waits in the wallet and doubles as Stability Pool fuel.
const RED_RESCUE_ICR = num(process.env.ASCON_RED_RESCUE_ICR, 1.45);
// Revert breaker: a sustained high revert rate on our own included txs means we either keep
// losing the fee auction or a chain assumption broke — either way each attempt still burns gas
// inside the bid ceiling. Trip after REVERT_TRIP_TICKS consecutive hot observations, then stop
// emitting contest/entry actions for REVERT_COOLDOWN_BLOCKS. Exit paths (unwinds, withdrawals,
// claims, held-asset exits) are never gated — stranded exposure costs more than gas.
// ASCON_REVERT_BREAKER=0 disables.
const REVERT_BREAKER_ON = process.env.ASCON_REVERT_BREAKER !== "0";
const REVERT_TRIP_RATE = num(process.env.ASCON_REVERT_TRIP_RATE, 0.6);
const REVERT_MIN_SAMPLES = Math.max(
  1,
  Math.floor(num(process.env.ASCON_REVERT_MIN_SAMPLES, 5)),
);
const REVERT_TRIP_TICKS = Math.max(
  1,
  Math.floor(num(process.env.ASCON_REVERT_TRIP_TICKS, 2)),
);
const REVERT_COOLDOWN_BLOCKS = Math.max(
  1,
  Math.floor(num(process.env.ASCON_REVERT_COOLDOWN, 10)),
);
let revertHotStreak = 0;
let revertCooldownUntil = -1;
// Baselines: only balances above the endowment are proceeds to unwind — the endowment
// itself pays gas and dumping it strands the agent.
let baselineEthWei: bigint | null = null;
let baselineWethWei: bigint | null = null;
// WETH attributable to our own redemption/liquidation proceeds. The unwind leg sells only this
// much — a plain above-baseline diff also dumps WETH the arb core bought cheap, which churned
// buy→sell round-trips for fees+slippage (measured: redemption-off twin won 6/6 on non-depeg
// regimes where the loop should have been inert). Estimated conservatively at emit time so we
// under-sell rather than over-sell; resets to 0 on strategy revision (strands leftovers as WETH).
let pendingProceedsWeth = 0n;
// Reconcile unwind success from the actual above-baseline WETH decline instead of treating
// emission as success. A reverted first unwind previously decremented the estimate and stranded
// nearly all of the collateral; now the cap follows observed inventory and a failed send can retry.
let lastExcessWethWei: bigint | null = null;
let unwindSentRound = -1;
let unwindRetryCount = 0;
const UNWIND_IN_FLIGHT_BLOCKS = 2;
const RED_UNWIND_MAX_SLIPPAGE_BPS = num(process.env.ASCON_RED_UNWIND_MAX_SLIPPAGE_BPS, 500);
type GapPosition = {
  dir: "long" | "short";
  refFair: number;
  entryRound: number;
  entries: number;
  sizeUsd: number;
};
let gapPos: GapPosition | null = null;
let gapClosedRound: number | null = null;
let gapClosedDir: "long" | "short" | null = null;
let gapExitRound: number | null = null;
// eUSD amount (18dp ≈ USD) → WETH wei at the fair price, with a 2% haircut so the estimate
// stays below the real proceeds.
function usdWeiToWethWei(usdWei: bigint, wethFairUsdc: number): bigint {
  // usdWei is 18dp USD; price is dollars per WETH. WETH wei = usdWei * 0.98 / price.
  const priceE6 = BigInt(Math.max(1, Math.round(wethFairUsdc * 1e6)));
  return (usdWei * 98n * 10n ** 6n) / (priceE6 * 100n);
}

// Aave liquidation module (lending-incident): the environment hands out victim addresses via
// ERIS_LIQUIDATION_VICTIMS (unset = no victims this run). Each decide scans their health factors;
// below 1 we repay their USDC debt via liquidationCall and seize WETH collateral at the protocol
// bonus — a guaranteed-edge trade. The seized WETH is unwound by the redemption module's
// sell-above-baseline path. ASCON_LIQUIDATION=0 disables.
const LIQUIDATION_ON = process.env.ASCON_LIQUIDATION !== "0";
const LIQUITY_LIQ_ON = process.env.ASCON_LIQUITY_LIQ !== "0";
const LIQ_MIN_BLOCKS_LEFT = Math.floor(num(process.env.ASCON_LIQ_MIN_BLOCKS, 2));
const LIQ_MIN_USDC_UNITS = 100n * 10n ** 6n;
const liquidationVictims = (process.env.ERIS_LIQUIDATION_VICTIMS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter((s): s is `0x${string}` => /^0x[0-9a-fA-F]{40}$/.test(s));
const aavePoolAbi = [
  {
    type: "function",
    name: "getUserAccountData",
    stateMutability: "view",
    inputs: [{ name: "user", type: "address" }],
    outputs: [
      { name: "totalCollateralBase", type: "uint256" },
      { name: "totalDebtBase", type: "uint256" },
      { name: "availableBorrowsBase", type: "uint256" },
      { name: "currentLiquidationThreshold", type: "uint256" },
      { name: "ltv", type: "uint256" },
      { name: "healthFactor", type: "uint256" },
    ],
  },
] as const;
const erc20ApproveAbi = [
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ type: "bool" }],
  },
] as const;
const erc20AllowanceAbi = [
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ type: "uint256" }],
  },
] as const;
const HF_ONE = 10n ** 18n;
// Attempt band: only liquidate clearly-liquidatable victims. Between observation and execution
// (~1 block) a borderline HF can drift above 1 (price tick) or a competitor's 50% close factor
// can cure the position — either way the call reverts with Aave error 45 for ~700k gas. The
// 0.99–1.0 band is exactly where that conversion happens; deeper victims don't recover in one
// block, so the margin trades a thin band of marginal attempts for the reverts they produce.
const HF_ATTEMPT = (99n * HF_ONE) / 100n;
// Discovered-pool module (vuln regime): mid-epoch the environment spawns base/USDC pools —
// roughly half are rigged to skim the USDC side, and the honest bait is a ~3-6% discount vs fair.
// obs.discoveredPools carries the implied quote but not whether the pool is rigged, so the module
// verifies before it spends: approve, then next block dry-run the intended swap at the intended
// size (simulateContract) and compare it to the pool's own getAmountOut quote — simOut below 99.5%
// of the quote means a skim. Measured: unverified trading loses ~5.6k/run, verified capture gains
// ~+500/run. A revised executor body does receive a read-only ctx.publicClient, but this module's
// helpers, ABI and state live at module scope — none of that carries into a revision body, so a
// rewrite silently drops the verified-capture path (revertTo restores it). ASCON_VULN_DISCOVERY=0
// disables.
const VULN_ON = process.env.ASCON_VULN_DISCOVERY !== "0";
const VULN_GAP_BPS = num(process.env.ASCON_VULN_GAP_BPS, 100); // implied quote below fair by this much
const VULN_PROBE_BPS = num(process.env.ASCON_VULN_PROBE_BPS, 2000); // share of USDC balance per pool
const VULN_VERIFY_RETRIES = Math.floor(
  num(process.env.ASCON_VULN_VERIFY_RETRIES, 4),
);
const VULN_MIN_USDC_UNITS = 50n * 10n ** 6n;
const VULN_SWAP_GAS_UNITS = 250_000n;
const vulnPoolState = new Map<string, "approving" | "traded" | "avoided">();
const vulnVerifyRetries = new Map<string, number>();

// Launch regime: an official launch token is only identifiable through the verified registry
// trail (verified erc20 + same creator + unchanged AgentERC20 codehash). A positive Swap-tape
// block is the start of the environment's demand wave; the profitable action is to land the
// next block ahead of that wave, not to wait for three confirming blocks. The operator's own
// calibration still leaves this front-run positive (~$8.4k/epoch at the published [1.5,4] secret
// ceiling range), so this module intentionally uses a one-print trigger plus an EV-sized buy.
const LAUNCH_ON = process.env.ASCON_LAUNCH !== "0";
const LAUNCH_MIN_FLOW_BPS = num(process.env.ASCON_LAUNCH_MIN_FLOW_BPS, 25);
const LAUNCH_ENTRY_MIN_FLOW_BPS = num(process.env.ASCON_LAUNCH_ENTRY_MIN_FLOW_BPS, 90);
const LAUNCH_EXIT_FLOW_BPS = num(process.env.ASCON_LAUNCH_EXIT_FLOW_BPS, 10);
const LAUNCH_EXIT_BLOCKS = Math.floor(num(process.env.ASCON_LAUNCH_EXIT_BLOCKS, 20));
const LAUNCH_ENTRY_SLIPPAGE_BPS = Math.floor(num(process.env.ASCON_LAUNCH_ENTRY_SLIPPAGE_BPS, 500));
const LAUNCH_EXIT_SLIPPAGE_BPS = Math.floor(num(process.env.ASCON_LAUNCH_EXIT_SLIPPAGE_BPS, 1500));
const LAUNCH_MIN_USDC_UNITS = 1_000_000n;
const LAUNCH_MAX_WATCHES = 4;
const LAUNCH_GRACE_BLOCKS = 8;
const LAUNCH_BID_FLOOR_WEI = 20_000_000_000n;
const LAUNCH_GAS_UNITS = 500_000n;
const LAUNCH_WETH_CONVERT_GAS_UNITS = 180_000n;
const LAUNCH_WETH_CONVERT_SLIPPAGE_BPS = 150;
const LAUNCH_WETH_CONVERT_ON = process.env.ASCON_LAUNCH_WETH_CONVERSION !== "0";
const LAUNCH_WBTC_CONVERT_ON = process.env.ASCON_LAUNCH_WBTC_CONVERSION !== "0";
const LAUNCH_STOP_PROB = 0.04;
const LAUNCH_RAMP_CAP = 75;
const LAUNCH_CEILING_LO = 1.5;
const LAUNCH_CEILING_HI = 4.0;
const LAUNCH_CEILING_POINTS = 12;
const LAUNCH_SIZE_STEP_USD = 500;
const LAUNCH_TOKEN_DECIMALS = 18;
const LAUNCH_MEAN_WAVE_LENGTH = (1 - (1 - LAUNCH_STOP_PROB) ** LAUNCH_RAMP_CAP) / LAUNCH_STOP_PROB;
const LAUNCH_MAX_WAVE_BLOCK_FRAC = 1 / LAUNCH_MEAN_WAVE_LENGTH;

type LaunchWatch = {
  pool: LaunchPool;
  fee: number;
  readThrough: number;
  state: LaunchPoolState | null;
  lastNetUnits: bigint;
  lastFlowBps: number;
  zeroFlowBlocks: number;
  lastZeroFlowBlock: number | null;
  heldUnits: bigint | undefined;
  enteredBlock: number | null;
  entrySentBlock: number | null;
  exitSentBlock: number | null;
  done: boolean;
};
const launchWatches = new Map<string, LaunchWatch>();
type LaunchPersistedWatch = {
  enteredBlock?: number;
  entrySentBlock?: number;
  exitSentBlock?: number;
  zeroFlowBlocks?: number;
  lastZeroFlowBlock?: number;
  done?: boolean;
};
let launchPersisted: Record<string, LaunchPersistedWatch> = {};
let launchStateLoaded = false;
let launchDisabledReason: string | null = null;
let launchCodehashFails = 0;

function stateRunId(runId: string): string {
  // Test doubles sometimes omit the required observation field; production
  // observations always carry it. Normalize only for persistence scoping.
  return runId || "";
}

function stateRunIdMatches(stored: string | undefined, runId: string): boolean {
  const current = stateRunId(runId);
  // A missing current id occurs only in chain-free test doubles. There is no
  // epoch boundary to discriminate in that degenerate case, so legacy files
  // keep their previous meaning; production ids are non-empty and strict.
  return stored === current || (current === "" && stored === undefined);
}

function launchStatePath(): string | null {
  const dir = process.env.ERIS_AGENT_STATE_DIR;
  return dir === undefined || dir === "" ? null : join(dir, "launch-watches.json");
}

function launchLoadState(runId: string): void {
  if (launchStateLoaded) return;
  launchStateLoaded = true;
  const path = launchStatePath();
  if (path === null) return;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as {
      runId?: string;
      watches?: Record<string, LaunchPersistedWatch>;
    };
    // Chain-local launch state is valid only within this epoch. The state
    // directory carries across epochs while the chain resets, so an unscoped
    // or foreign-run file is deliberately ignored rather than restored.
    if (stateRunIdMatches(raw.runId, runId) && raw.watches && typeof raw.watches === "object")
      launchPersisted = raw.watches;
  } catch {
    launchPersisted = {};
  }
}

function launchSaveState(runId: string): void {
  const path = launchStatePath();
  if (path === null) return;
  try {
    const out = { ...launchPersisted };
    for (const [key, w] of launchWatches) {
      out[key] = {
        enteredBlock: w.enteredBlock ?? undefined,
        entrySentBlock: w.entrySentBlock ?? undefined,
        exitSentBlock: w.exitSentBlock ?? undefined,
        zeroFlowBlocks: w.zeroFlowBlocks || undefined,
        lastZeroFlowBlock: w.lastZeroFlowBlock ?? undefined,
        done: w.done || undefined,
      };
    }
    writeFileSync(path, JSON.stringify({ runId: stateRunId(runId), watches: out }) + "\n");
    launchPersisted = out;
  } catch {
    // Persistence protects against rare worker restarts; never fail the decide for it.
  }
}

async function rpcBounded<T>(p: Promise<T>, ms = 1800): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function decideReadBudgetMs(decideStartedAt: number | undefined, deadlineMs: number, floorMs = 150): number {
  if (decideStartedAt === undefined) return Math.min(700, deadlineMs);
  return Math.max(floorMs, deadlineMs - (Date.now() - decideStartedAt));
}

function decidePast(decideStartedAt: number | undefined, elapsedMs: number): boolean {
  return decideStartedAt !== undefined && Date.now() - decideStartedAt > elapsedMs;
}

function launchPoolBuy(pool: { x: number; y: number }, usdc: number): number {
  if (!(usdc > 0)) return 0;
  const nextY = (pool.x * pool.y) / (pool.x + usdc * 0.997);
  const out = pool.y - nextY;
  pool.x += usdc;
  pool.y = nextY;
  return out;
}
function launchPoolSell(pool: { x: number; y: number }, tokens: number): number {
  if (!(tokens > 0)) return 0;
  const nextX = (pool.x * pool.y) / (pool.y + tokens * 0.997);
  const out = pool.x - nextX;
  pool.y += tokens;
  pool.x = nextX;
  return out;
}

// Expected profit for a buy placed before the next wave buy. `futureBuys` is the number of
// blocks the wave continues after ours; a buy that pushes the pool over its hidden ceiling ends it.
export function launchProfitFor(
  x: number,
  y: number,
  waveUsd: number,
  sizeUsd: number,
  futureBuys: number,
  ceiling: number,
): number {
  const pool = { x, y };
  const tokens = launchPoolBuy(pool, sizeUsd);
  for (let i = 0; i < futureBuys; i++) {
    if (pool.x / pool.y > ceiling) break;
    launchPoolBuy(pool, waveUsd);
  }
  return launchPoolSell(pool, tokens) - sizeUsd;
}

export function launchFutureWeights(): number[] {
  // Index n is "n wave buys remain after ours". Total length is the first observed buy plus n,
  // capped at LAUNCH_RAMP_CAP, so the last index is n = cap - 1 and carries the truncation mass.
  const q = 1 - LAUNCH_STOP_PROB;
  const futureCap = LAUNCH_RAMP_CAP - 1;
  const out: number[] = [];
  let mass = 0;
  for (let i = 0; i <= futureCap; i++) {
    const p = i === futureCap ? Math.max(0, 1 - mass) : q ** i * LAUNCH_STOP_PROB;
    out.push(p);
    mass += p;
  }
  return out;
}
const launchLengths = launchFutureWeights();
const launchCeilings = Array.from({ length: LAUNCH_CEILING_POINTS }, (_, i) => ({
  ceiling:
    LAUNCH_CEILING_LO +
    ((LAUNCH_CEILING_HI - LAUNCH_CEILING_LO) * (i + 0.5)) / LAUNCH_CEILING_POINTS,
  weight: 1 / LAUNCH_CEILING_POINTS,
}));

export function launchExpectedProfit(
  state: LaunchPoolState,
  waveUsd: number,
  sizeUsd: number,
): number {
  const x = Number(state.usdcReserveUnits) / 1e6;
  const y = Number(state.tokenReserveUnits) / 10 ** LAUNCH_TOKEN_DECIMALS;
  if (!(x > 0 && y > 0 && waveUsd > 0 && sizeUsd > 0)) return 0;
  let gross = 0;
  for (const { ceiling, weight } of launchCeilings) {
    gross += weight * launchLengths.reduce(
      (acc, p, n) => acc + p * launchProfitFor(x, y, waveUsd, sizeUsd, n, ceiling),
      0,
    );
  }
  return gross;
}

export function bestLaunchSize(
  state: LaunchPoolState,
  waveUsd: number,
  maxUsd: number,
  roundTripCostUsd = 0,
): { sizeUsd: number; expectedUsd: number } {
  if (!(maxUsd >= LAUNCH_SIZE_STEP_USD)) return { sizeUsd: 0, expectedUsd: 0 };
  let best = 0;
  let bestExpected = 0;
  for (let size = LAUNCH_SIZE_STEP_USD; size <= maxUsd; size += LAUNCH_SIZE_STEP_USD) {
    const expected = launchExpectedProfit(state, waveUsd, size) - roundTripCostUsd;
    if (expected > bestExpected) [best, bestExpected] = [size, expected];
  }
  return { sizeUsd: best, expectedUsd: bestExpected };
}

// Jointly allocate one scarce USDC budget across simultaneous launch waves. Equal-splitting the
// wallet over every confirmed pool over-sizes thin/slow waves and under-sizes deep/fast ones;
// because impact is convex and hidden ceilings truncate upside, the optimum is the marginal-EV
// allocation, not an equal one. The DP is tiny (at most 4 watches x budget/500) and stays inside
// the decide budget even on the 2s practice chain.
export function allocateLaunchSizes(
  candidates: Array<{ state: LaunchPoolState; waveUsd: number }>,
  budgetUsd: number,
  roundTripCostUsd = 0,
  minExpectedUsd = 25,
): Array<{ sizeUsd: number; expectedUsd: number }> {
  const empty = candidates.map(() => ({ sizeUsd: 0, expectedUsd: 0 }));
  const units = Math.floor(budgetUsd / LAUNCH_SIZE_STEP_USD);
  if (candidates.length === 0 || units <= 0) return empty;
  const negative = -1e90;
  const curves = candidates.map((c) => {
    const curve: number[] = [0];
    for (let u = 1; u <= units; u++) {
      const expected =
        launchExpectedProfit(c.state, c.waveUsd, u * LAUNCH_SIZE_STEP_USD) -
        roundTripCostUsd;
      curve.push(expected > minExpectedUsd ? expected : negative);
    }
    return curve;
  });
  let dp: number[] = Array.from({ length: units + 1 }, (_, u) => (u === 0 ? 0 : negative));
  const parents: number[][] = [];
  for (const curve of curves) {
    const next = Array.from({ length: units + 1 }, () => negative);
    const parent = Array.from({ length: units + 1 }, () => 0);
    for (let used = 0; used <= units; used++) {
      if (!(dp[used] > negative / 2)) continue;
      for (let take = 0; take + used <= units; take++) {
        const value = dp[used] + curve[take];
        if (value > next[used + take]) {
          next[used + take] = value;
          parent[used + take] = take;
        }
      }
    }
    dp = next;
    parents.push(parent);
  }
  let bestUnits = 0;
  for (let u = 1; u <= units; u++) if (dp[u] > dp[bestUnits]) bestUnits = u;
  if (!(dp[bestUnits] > 0)) return empty;
  const takes = Array.from({ length: candidates.length }, () => 0);
  let rest = bestUnits;
  for (let i = candidates.length - 1; i >= 0; i--) {
    takes[i] = parents[i][rest];
    rest -= takes[i];
  }
  return candidates.map((c, i) => {
    const sizeUsd = takes[i] * LAUNCH_SIZE_STEP_USD;
    return {
      sizeUsd,
      expectedUsd: sizeUsd > 0
        ? launchExpectedProfit(c.state, c.waveUsd, sizeUsd) - roundTripCostUsd
        : 0,
    };
  });
}

function launchRoundTripCostUsd(wethFair: number): number {
  if (!(wethFair > 0)) return 0;
  const gasWei = LAUNCH_GAS_UNITS * 2n * LAUNCH_BID_FLOOR_WEI;
  return (Number(gasWei) / 1e18) * wethFair;
}

// Launch is rare enough that a few bounded reads are acceptable only while registry pools exist.
export async function launchModule(
  obs: AgentObservation,
  ctx: AgentContext,
  signals: Record<string, number>,
  revertSuppressed = false,
  decideStartedAt?: number,
): Promise<{ action: AgentAction | Record<string, unknown>; reason: string } | null> {
  if (!LAUNCH_ON || launchDisabledReason) return null;
  if (decideStartedAt !== undefined && Date.now() - decideStartedAt > 3_000) return null;
  launchLoadState(obs.runId);
  const entries = obs.registry?.entries ?? [];
  if (!entries.some((e) => e.kind === "uniswapV3Pool")) return null;
  const tokenCodehash = await rpcBounded(
    launchTokenCodehash(ctx.publicClient),
    decideReadBudgetMs(decideStartedAt, 3_500),
  );
  if (!tokenCodehash) {
    launchCodehashFails += 1;
    if (launchCodehashFails >= 4)
      launchDisabledReason = "launch disabled: AgentERC20 artifact/codehash unavailable";
    return null;
  }
  launchCodehashFails = 0;
  const block = Number(obs.blockNumber);
  const self = ctx.address as Address;
  const newPools = launchPools(obs, { tokenCodehash }).filter(
    (pool) => !pool.mine && !launchWatches.has(pool.pool.toLowerCase()),
  );
  const fees = await Promise.all(
    newPools
      .slice(0, Math.max(0, LAUNCH_MAX_WATCHES - launchWatches.size))
      .map((pool) => rpcBounded(
        poolFee(ctx.publicClient, pool.pool),
        decideReadBudgetMs(decideStartedAt, 3_700),
      )),
  );
  for (const [i, pool] of newPools.entries()) {
    const fee = fees[i];
    if (fee === null || fee === undefined || launchWatches.size >= LAUNCH_MAX_WATCHES) continue;
    const key = pool.pool.toLowerCase();
    const persisted = launchPersisted[key] ?? {};
    launchWatches.set(key, {
      pool,
      fee,
      readThrough: Math.max(pool.registeredAtBlock, block - 1),
      state: null,
      lastNetUnits: 0n,
      lastFlowBps: 0,
      zeroFlowBlocks: persisted.zeroFlowBlocks ?? 0,
      lastZeroFlowBlock: persisted.lastZeroFlowBlock ?? null,
      heldUnits: undefined,
      enteredBlock: persisted.enteredBlock ?? null,
      entrySentBlock: persisted.entrySentBlock ?? null,
      exitSentBlock: persisted.exitSentBlock ?? null,
      done: persisted.done === true,
    });
  }
  if (launchWatches.size === 0) return null;

  const remaining = obs.blocksRemaining ?? Number.POSITIVE_INFINITY;
  const live = [...launchWatches.values()];

  if (decideStartedAt !== undefined && Date.now() - decideStartedAt > 3_500) return null;
  // Refresh all launch tapes in parallel so the total RPC time is bounded by the slowest pool,
  // not multiplied by tokenCount. Quotes still serialize below because only one action can be sent.
  const tapeReadMs = decideReadBudgetMs(decideStartedAt, 4_000);
  await Promise.all(
    live.map(async (w) => {
      const [state, flow, held] = await Promise.all([
        rpcBounded(launchPoolState(ctx.publicClient, w.pool), tapeReadMs),
        rpcBounded(poolFlow(ctx.publicClient, w.pool, block, block), tapeReadMs),
        rpcBounded(tokenBalance(ctx.publicClient, w.pool.token, self), tapeReadMs),
      ]);
      if (!state || !flow || held == null) return;
      w.state = state;
      w.readThrough = block;
      w.lastNetUnits = flow.usdcInUnits - flow.usdcOutUnits;
      w.lastFlowBps = state.usdcReserveUnits > 0n
        ? Number((w.lastNetUnits * 10_000n) / state.usdcReserveUnits)
        : 0;
      w.heldUnits = held;
      if (w.lastFlowBps < LAUNCH_MIN_FLOW_BPS) {
        if (w.lastZeroFlowBlock !== block) {
          w.zeroFlowBlocks += 1;
          w.lastZeroFlowBlock = block;
        }
      } else {
        w.zeroFlowBlocks = 0;
        w.lastZeroFlowBlock = null;
      }
      signals[`launchFlow_${w.pool.pool.slice(2, 8)}`] = Math.round(w.lastFlowBps);
    }),
  );

  // A zero confirmed balance proves the exit landed. Clear the entry marker immediately so a
  // false-positive stop can be re-entered on the next positive tape instead of forfeiting the wave.
  for (const w of live) {
    if (w.heldUnits === 0n && w.exitSentBlock !== null) {
      w.enteredBlock = null;
      w.entrySentBlock = null;
      w.exitSentBlock = null;
      w.done = false;
    }
  }

  // Exit before any entry: the token is worth zero at the bell, and the wave's hold window means
  // selling on the first dead tape still lands ahead of the environment's sell-back. In a
  // competitive field the cost of exiting one block late is larger than the bounded round-trip
  // cost of a rare false positive, especially because the re-entry marker above preserves upside.
  // Simultaneous launches usually stop together too, so bundle every due exit.
  const exitCandidates = [];
  for (const w of live) {
    const held = w.heldUnits;
    if (held === undefined || held <= 0n) continue;
    if (w.enteredBlock === null) w.enteredBlock = block;
    const waveStopped = w.zeroFlowBlocks >= 1;
    const sellSignal = w.lastNetUnits < 0n && -w.lastFlowBps >= LAUNCH_EXIT_FLOW_BPS;
    const due = waveStopped || sellSignal || remaining <= LAUNCH_EXIT_BLOCKS;
    const retryGraceBlocks = remaining <= LAUNCH_EXIT_BLOCKS ? 2 : LAUNCH_GRACE_BLOCKS;
    if (
      !due ||
      (w.exitSentBlock !== null && block - w.exitSentBlock < retryGraceBlocks)
    )
      continue;
    if (w.exitSentBlock !== null) w.exitSentBlock = null; // first exit reverted or never landed: retry
    exitCandidates.push({ w, held });
  }
  const preparedExits = (await Promise.all(
    exitCandidates.map(async ({ w, held }) => {
      const quoted = await rpcBounded(quoteLaunch(ctx.publicClient, {
        tokenIn: w.pool.token,
        tokenOut: TOKENS.USDC.address,
        fee: w.fee,
        amountIn: held,
      }), decideReadBudgetMs(decideStartedAt, 4_300));
      if (!quoted || quoted < LAUNCH_MIN_USDC_UNITS) return null;
      w.exitSentBlock = block;
      const bid = competitiveBid(
        obs,
        Number(quoted) / 1e6,
        obs.fairPriceUsdcPerWeth,
        signals,
        LAUNCH_GAS_UNITS,
      );
      const maxPriorityFeePerGasWei = bid > LAUNCH_BID_FLOOR_WEI ? bid : LAUNCH_BID_FLOOR_WEI;
      return {
        w,
        held,
        quoted,
        maxPriorityFeePerGasWei,
        bundle: swapBundle({
          tokenIn: w.pool.token,
          tokenOut: TOKENS.USDC.address,
          fee: w.fee,
          recipient: self,
          amountIn: held,
          minOut: applySlippage(quoted, LAUNCH_EXIT_SLIPPAGE_BPS),
          reason: "launch front-run exit",
          maxPriorityFeePerGasWei: maxPriorityFeePerGasWei.toString(),
        }),
      };
    }),
  )).filter((x): x is NonNullable<typeof x> => x !== null);
  if (preparedExits.length > 0) {
    launchSaveState(obs.runId);
    const first = preparedExits[0];
    if (preparedExits.length === 1) {
      return {
        action: first.bundle,
        reason: `launch exit ${first.w.pool.pool.slice(0, 8)} after flow ${first.w.lastFlowBps.toFixed(0)}bps`,
      };
    }
    const aggregateBid = competitiveBid(
      obs,
      preparedExits.reduce((sum, x) => sum + Number(x.quoted) / 1e6, 0),
      obs.fairPriceUsdcPerWeth,
      signals,
      LAUNCH_GAS_UNITS * BigInt(preparedExits.length),
    );
    const maxPriorityFeePerGasWei = aggregateBid > LAUNCH_BID_FLOOR_WEI
      ? aggregateBid
      : LAUNCH_BID_FLOOR_WEI;
    return {
      action: {
        type: "rawBundle",
        txs: preparedExits.flatMap((x) => x.bundle.txs as RawTx[]),
        maxPriorityFeePerGasWei: maxPriorityFeePerGasWei.toString(),
      },
      reason: `launch exit ${preparedExits.length} pools after stopped wave`,
    };
  }

  if (decideStartedAt !== undefined && Date.now() - decideStartedAt > 3_800) return null;
  // Size all confirmed first-wave prints against the same wallet, then quote only the best EV.
  // Liquid base inventory is scoring capital too: when the marginal-EV allocation exhausts USDC,
  // convert just the incremental WETH/WBTC needed in the same ordered bundle instead of leaving
  // the wave under-sized while liquid inventory sits idle.
  const usdcBudget = Number(BigInt(obs.balances.usdcUnits)) / 1e6;
  const entryCandidates = live
    .map((w) => {
      if (
        w.entrySentBlock !== null &&
        block - w.entrySentBlock >= LAUNCH_GRACE_BLOCKS &&
        w.heldUnits === 0n
      )
        w.done = true;
      if (
        w.done ||
        w.entrySentBlock !== null ||
        !w.state ||
        w.heldUnits !== 0n ||
        revertSuppressed ||
        block < w.pool.registeredAtBlock + 1 || // the wave starts after listing+registry publication
        w.lastFlowBps < LAUNCH_ENTRY_MIN_FLOW_BPS ||
        remaining <= LAUNCH_EXIT_BLOCKS
      )
        return null;
      const waveUsd = Math.min(
        Number(w.lastNetUnits) / 1e6,
        Number(w.state.usdcReserveUnits) / 1e6 * LAUNCH_MAX_WAVE_BLOCK_FRAC,
      );
      return { w, waveUsd };
    })
    .filter((x): x is { w: LaunchWatch; waveUsd: number } => x !== null);
  const allocationInput = entryCandidates.map((x) => ({
    state: x.w.state as LaunchPoolState,
    waveUsd: x.waveUsd,
  }));
  const roundTripCostUsd = launchRoundTripCostUsd(obs.fairPriceUsdcPerWeth);
  const usdcAllocated = allocateLaunchSizes(allocationInput, usdcBudget, roundTripCostUsd);
  let allocated = usdcAllocated;
  type LaunchConversion = {
    symbol: string;
    amountIn: bigint;
    quoted: bigint;
    txs: RawTx[];
    sizeUsd: number;
    coverageUsd: number;
    costUsd: number;
  };
  let conversions: LaunchConversion[] = [];
  const totalOf = (xs: Array<{ sizeUsd: number; expectedUsd: number }>) => xs.reduce(
    (sum, x) => sum + x.sizeUsd,
    0,
  );
  const expectedOf = (xs: Array<{ sizeUsd: number; expectedUsd: number }>) => xs.reduce(
    (sum, x) => sum + x.expectedUsd,
    0,
  );
  const uni = obs.protocols?.uniswap;
  const conversionSources: Array<{
    symbol: string;
    token: Address;
    balance: bigint;
    decimals: number;
    fairUsd: number;
    fee: number;
    valueUsd: number;
  }> = [];
  const wethWei = obs.balances.wethWei === undefined ? 0n : BigInt(obs.balances.wethWei);
  const wethFair = obs.fairPriceUsdcPerWeth;
  if (LAUNCH_WETH_CONVERT_ON && wethWei > 0n && wethFair > 0 && uni && !uni.stale) {
    const valueUsd = (Number(wethWei) / 1e18) * wethFair;
    if (valueUsd >= 500) {
      conversionSources.push({
        symbol: "WETH",
        token: TOKENS.WETH.address,
        balance: wethWei,
        decimals: 18,
        fairUsd: wethFair,
        fee: uni.pool.fee,
        valueUsd,
      });
    }
  }
  const wbtcBalance = balanceOf(obs, "WBTC");
  const wbtcFair = obs.fairPricesUsd?.WBTC ?? 0;
  const wbtcLeg = MARKET_LEGS.uniswap?.WBTC;
  const wbtcToken = TOKENS.WBTC as { address: Address; decimals: number } | undefined;
  const wbtcDecimals = obs.baseDecimals?.WBTC ?? wbtcToken?.decimals ?? 8;
  if (
    LAUNCH_WBTC_CONVERT_ON &&
    wbtcBalance > 0n &&
    wbtcFair > 0 &&
    wbtcLeg &&
    wbtcToken &&
    uni &&
    !uni.stale
  ) {
    const valueUsd = (Number(wbtcBalance) / 10 ** wbtcDecimals) * wbtcFair;
    if (valueUsd >= 500) {
      conversionSources.push({
        symbol: "WBTC",
        token: wbtcToken.address,
        balance: wbtcBalance,
        decimals: wbtcDecimals,
        fairUsd: wbtcFair,
        fee: wbtcLeg.fee,
        valueUsd,
      });
    }
  }
  // Size the conversion target by source prefix rather than by the entire liquid basket.
  // WBTC can make the all-in marginal EV negative even when a smaller WETH-only conversion is
  // profitable, so an all-or-nothing rough gate would incorrectly suppress that WETH conversion.
  let plannedConversion: { end: number; shortfallUsd: number; netUsd: number } | null = null;
  let cumulativeConvertibleUsd = 0;
  for (let end = 1; end <= conversionSources.length; end++) {
    cumulativeConvertibleUsd += conversionSources[end - 1].valueUsd * 0.99;
    const augmentedAllocated = allocateLaunchSizes(
      allocationInput,
      usdcBudget + cumulativeConvertibleUsd,
      roundTripCostUsd,
    );
    const augmentedSize = totalOf(augmentedAllocated);
    const shortfallUsd = Math.max(0, augmentedSize - usdcBudget);
    const incrementalEv = expectedOf(augmentedAllocated) - expectedOf(usdcAllocated);
    const roughConversionGasUsd =
      (Number(LAUNCH_WETH_CONVERT_GAS_UNITS * BigInt(end) * LAUNCH_BID_FLOOR_WEI) / 1e18) * wethFair;
    const netUsd = incrementalEv - shortfallUsd * 0.01 - roughConversionGasUsd;
    if (
      shortfallUsd >= 500 &&
      netUsd > 25 &&
      (plannedConversion === null || netUsd > plannedConversion.netUsd)
    ) {
      plannedConversion = { end, shortfallUsd, netUsd };
    }
  }
  if (plannedConversion !== null) {
    let remainingUsd = plannedConversion.shortfallUsd;
      const quotedConversions: LaunchConversion[] = [];
      for (const source of conversionSources) {
        if (remainingUsd < 500) break;
        const targetUsd = Math.min(remainingUsd, source.valueUsd * 0.99);
        if (targetUsd < 500) continue;
        const targetUnits = BigInt(Math.ceil(targetUsd * 1.005 * 1e6));
        const unitScale = 10 ** source.decimals;
        let amountIn = BigInt(Math.ceil((targetUsd * 1.03 / source.fairUsd) * unitScale));
        if (amountIn > source.balance) amountIn = source.balance;
        let quoted = await rpcBounded(quoteLaunch(ctx.publicClient, {
          tokenIn: source.token,
          tokenOut: TOKENS.USDC.address,
          fee: source.fee,
          amountIn,
        }), decideReadBudgetMs(decideStartedAt, 4_500));
        if (quoted && quoted < targetUnits) {
          const scaled = (amountIn * targetUnits * 102n) / (quoted * 100n) + 1n;
          amountIn = scaled > source.balance ? source.balance : scaled;
          quoted = await rpcBounded(quoteLaunch(ctx.publicClient, {
            tokenIn: source.token,
            tokenOut: TOKENS.USDC.address,
            fee: source.fee,
            amountIn,
          }), decideReadBudgetMs(decideStartedAt, 4_500));
        }
        if (!quoted) continue;
        const inputValueUnits = BigInt(
          Math.ceil(((Number(amountIn) / unitScale) * source.fairUsd) * 1e6),
        );
        // Measure execution cost directly against the scorer's fair mark. A hard
        // one-percent reject is too blunt: deep waves can justify paying more than one
        // percent, while weak waves should not pay even that much.
        const inputValueUsd = Number(inputValueUnits) / 1e6;
        const costUsd = inputValueUsd - Number(quoted) / 1e6;
        const minOut = applySlippage(quoted, LAUNCH_WETH_CONVERT_SLIPPAGE_BPS);
        const coveredUsd = Number(minOut) / 1e6;
        quotedConversions.push({
          symbol: source.symbol,
          amountIn,
          quoted,
          sizeUsd: Number(quoted) / 1e6,
          coverageUsd: coveredUsd,
          costUsd,
          txs: [
            approveTx(source.token, UNISWAP.swapRouter, amountIn),
            exactInputSingleTx({
              tokenIn: source.token,
              tokenOut: TOKENS.USDC.address,
              fee: source.fee,
              recipient: self,
              amountIn,
              minOut,
            }),
          ],
        });
        remainingUsd = Math.max(0, remainingUsd - coveredUsd);
      }
      // Quotes are ordered WETH then WBTC, but paying two conversion legs is not always
      // worthwhile when the first leg already captures most of the incremental EV. Score each
      // prefix independently and keep the best positive subset rather than all-or-nothing.
      let bestConversion: {
        allocated: ReturnType<typeof allocateLaunchSizes>;
        conversions: LaunchConversion[];
        netUsd: number;
      } | null = null;
      for (let end = 1; end <= quotedConversions.length; end++) {
        const prefix = quotedConversions.slice(0, end);
        const coveredTotalUsd = prefix.reduce((sum, x) => sum + x.coverageUsd, 0);
        if (coveredTotalUsd < 500) continue;
        const conversionAllocated = allocateLaunchSizes(
          allocationInput,
          usdcBudget + coveredTotalUsd,
          roundTripCostUsd,
        );
        const conversionSize = totalOf(conversionAllocated);
        const conversionShortfallUsd = Math.max(0, conversionSize - usdcBudget);
        const incrementalEv = expectedOf(conversionAllocated) - expectedOf(usdcAllocated);
        const conversionGasUsd =
          (Number(
            LAUNCH_WETH_CONVERT_GAS_UNITS * BigInt(end) * LAUNCH_BID_FLOOR_WEI,
          ) / 1e18) * wethFair;
        const conversionCostUsd = prefix.reduce((sum, x) => sum + x.costUsd, 0) + conversionGasUsd;
        const netUsd = incrementalEv - conversionCostUsd;
        if (
          conversionShortfallUsd >= 500 &&
          netUsd > 25 &&
          (bestConversion === null || netUsd > bestConversion.netUsd)
        ) {
          bestConversion = {
            allocated: conversionAllocated,
            conversions: prefix,
            netUsd,
          };
        }
      }
      if (bestConversion !== null) {
        allocated = bestConversion.allocated;
        conversions = bestConversion.conversions;
      }
  }
  const sized = entryCandidates
    .map((x, i) => ({ ...x, sized: allocated[i] }))
    .filter((x) => x.sized.sizeUsd > 0 && x.sized.expectedUsd > 25)
    .sort((a, b) => b.sized.expectedUsd - a.sized.expectedUsd);
  if (sized.length === 0) return null;

  // Simultaneous launches print in the same first tape block. Entering only the best one and
  // waiting a block per token forfeits most of the front-run edge on the others, so quote all
  // positive-EV entries together and land them as one ordered rawBundle.
  const preparedEntries = (await Promise.all(
    sized.map(async (x) => {
      const amountIn = BigInt(Math.floor(x.sized.sizeUsd)) * 10n ** 6n;
      const quoted = await rpcBounded(quoteLaunch(ctx.publicClient, {
        tokenIn: TOKENS.USDC.address,
        tokenOut: x.w.pool.token,
        fee: x.w.fee,
        amountIn,
      }), decideReadBudgetMs(decideStartedAt, 4_500));
      if (!quoted) return null;
      x.w.entrySentBlock = block;
      x.w.enteredBlock = block;
      const bid = competitiveBid(
        obs,
        x.sized.expectedUsd,
        obs.fairPriceUsdcPerWeth,
        signals,
        LAUNCH_GAS_UNITS,
      );
      const maxPriorityFeePerGasWei = bid > LAUNCH_BID_FLOOR_WEI ? bid : LAUNCH_BID_FLOOR_WEI;
      return {
        x,
        amountIn,
        quoted,
        maxPriorityFeePerGasWei,
        bundle: swapBundle({
          tokenIn: TOKENS.USDC.address,
          tokenOut: x.w.pool.token,
          fee: x.w.fee,
          recipient: self,
          amountIn,
          minOut: applySlippage(quoted, LAUNCH_ENTRY_SLIPPAGE_BPS),
          reason: "launch wave front-run",
          maxPriorityFeePerGasWei: maxPriorityFeePerGasWei.toString(),
        }),
      };
    }),
  )).filter((x): x is NonNullable<typeof x> => x !== null);
  if (preparedEntries.length === 0) return null;
  launchSaveState(obs.runId);

  const first = preparedEntries[0];
  if (preparedEntries.length === 1 && conversions.length === 0) {
    return {
      action: first.bundle,
      reason: `launch front-run pool=${first.x.w.pool.pool.slice(0, 8)} size=$${first.x.sized.sizeUsd.toFixed(0)} ev=$${first.x.sized.expectedUsd.toFixed(0)} flow=${first.x.w.lastFlowBps.toFixed(0)}bps`,
    };
  }
  const aggregateBid = competitiveBid(
    obs,
    preparedEntries.reduce((sum, x) => sum + x.x.sized.expectedUsd, 0),
    obs.fairPriceUsdcPerWeth,
    signals,
    LAUNCH_GAS_UNITS * BigInt(preparedEntries.length) +
      LAUNCH_WETH_CONVERT_GAS_UNITS * BigInt(conversions.length),
  );
  const maxPriorityFeePerGasWei = aggregateBid > LAUNCH_BID_FLOOR_WEI
    ? aggregateBid
    : LAUNCH_BID_FLOOR_WEI;
  const entryTxs = preparedEntries.flatMap((x) => x.bundle.txs as RawTx[]);
  const conversionNote = conversions.length === 0
    ? ""
    : ` convert=$${conversions.reduce((sum, x) => sum + x.sizeUsd, 0).toFixed(0)}`;
  return {
    action: {
      type: "rawBundle",
      txs: [...conversions.flatMap((x) => x.txs), ...entryTxs],
      maxPriorityFeePerGasWei: maxPriorityFeePerGasWei.toString(),
    },
    reason: `launch front-run ${preparedEntries.length} pools size=$${preparedEntries.reduce((sum, x) => sum + x.x.sized.sizeUsd, 0).toFixed(0)} ev=$${preparedEntries.reduce((sum, x) => sum + x.x.sized.expectedUsd, 0).toFixed(0)}${conversionNote}`,
  };
}

export function resetLaunchModuleForTest(): void {
  launchWatches.clear();
  launchPersisted = {};
  launchStateLoaded = false;
  launchDisabledReason = null;
  launchCodehashFails = 0;
}

const baseSymbolByAddress = new Map<string, string>();
for (const [sym, t] of Object.entries(TOKENS)) {
  baseSymbolByAddress.set(t.address.toLowerCase(), sym);
}

// Rolling fair-price history per base. Module state persists across decides inside one worker;
// a worker restart (after a timeout) clears it, which is safe — the window just refills.
const fairHist = new Map<string, number[]>();
function pushFair(base: string, price: number): void {
  const h = fairHist.get(base) ?? [];
  h.push(price);
  if (h.length > Math.max(CRASH_WINDOW, GAP_FAST_BLOCKS + 2)) h.shift();
  fairHist.set(base, h);
}
// Return (fraction) of the fair price over the history window; null until the window is full.
function crashReturn(base: string): number | null {
  const h = fairHist.get(base);
  if (!h || h.length < CRASH_WINDOW) return null;
  const first = h[h.length - CRASH_WINDOW];
  return first > 0 ? h[h.length - 1] / first - 1 : null;
}
const SPREAD_GAIN = 200_000;
const GAP_GAIN = 200_000;
const LEG_SLIPPAGE_BPS = 120;
const SINGLE_SLIPPAGE_BPS = 75;
let nonAtomicModesLogged = false;

async function withinDecideBudget<T>(
  startedAt: number,
  run: () => Promise<T>,
): Promise<T | null> {
  if (Date.now() - startedAt > 2_500) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<null>((resolve) => {
        timer = setTimeout(
          () => resolve(null),
          Math.max(0, 2_500 - (Date.now() - startedAt)),
        );
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Bidding: bid competitorMax + margin, but never more than BID_PROFIT_CEIL of expected profit
// converted to a per-gas ceiling. Gas estimate is rough on purpose — it only bounds the bid.
// The profit ceiling is also the manipulation bound: a rival can only raise the observed
// competitorMax by paying that tip on a mined tx, and even fully inflated the bid never
// exceeds a fraction of what the trade itself earns.
const GAS_UNITS_ESTIMATE = 400_000n; // bundle of two swaps
const LIQ_SWEEP_GAS_UNITS = 2_000_000n; // liquidateTroves(≤4): deliberately high so the
// ceiling still caps the worst-case revert cost inside the profit estimate
const AAVE_LIQ_GAS_UNITS = 700_000n; // approve + liquidationCall bundle
const REDEEM_GAS_UNITS = 800_000n; // redeem walks several troves
const REDEEM_SWAP_GAS_UNITS = 150_000n; // one Curve stableswap exchange

// Atomic redemption path (contracts/AtomicRedeem.sol): the buy->redeem->unwind loop inside one
// Aave flash loan. Flash sizing uncaps the take (Aave's USDC liquidity rather than the wallet's
// balance) and the whole loop either completes or reverts, so the redemption race and the unwind
// window disappear. The contract's `usdcMinOut` is set to owed+minProfit — a window that closed
// since observation costs only gas, never realizes a loss. ASCON_ATOMIC_REDEEM=0 disables.
const ATOMIC_ON = process.env.ASCON_ATOMIC_REDEEM !== "0";
const ATOMIC_MAX_USDC_UNITS =
  BigInt(Math.floor(num(process.env.ASCON_ATOMIC_MAX_USDC, 400_000))) * 10n ** 6n;
const ATOMIC_GAS_UNITS = 1_500_000n; // flash + 2 swaps + redeem walk + wrap
const ATOMIC_MAX_ITER = 30n;
const ATOMIC_SCAN_ROUNDS = 12;
let atomicAddr: Address | null = null;
let atomicDeploySent = false;
let atomicDeployAttempts = 0;
let atomicNonceFrom = 0;
let atomicScanLeft = 0;
let atomicVerified = false;
let flashPremiumBps = 9n; // Aave V3 default; read from the pool once the contract is live
let atomicStateLoaded = false;
let eusdWaveUntilRound = 0;
let lastEusdPriceUsdc: number | null = null;
let lastEusdRound: number | null = null;
let eusdPremiumFlatBlocks = 0;

type AtomicPersistedState = {
  runId?: string;
  atomicAddr?: string;
};

function atomicStatePath(): string | null {
  const dir = process.env.ERIS_AGENT_STATE_DIR;
  return dir === undefined || dir === "" ? null : join(dir, "atomic-redeem.json");
}

function atomicLoadState(runId: string): void {
  if (atomicStateLoaded) return;
  atomicStateLoaded = true;
  const path = atomicStatePath();
  if (path === null) return;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as AtomicPersistedState;
    // Only a verified contract address is restored, and only from this epoch's
    // run. An in-flight deploy is deliberately not resumed: chain resets can
    // otherwise look exactly like a deploy that has not landed yet.
    if (
      stateRunIdMatches(raw.runId, runId) &&
      typeof raw.atomicAddr === "string" &&
      /^0x[0-9a-fA-F]{40}$/.test(raw.atomicAddr)
    )
      atomicAddr = raw.atomicAddr as Address;
  } catch {
    // A missing/corrupt state file must never disable the fallback path.
  }
}

function atomicSaveState(runId: string): void {
  const path = atomicStatePath();
  if (path === null) return;
  try {
    writeFileSync(
      path,
      JSON.stringify({ runId: stateRunId(runId), atomicAddr }) + "\n",
    );
  } catch {
    // Persistence protects against rare worker restarts; never fail the decide for it.
  }
}

const atomicIdentityAbi = [
  {
    type: "function",
    name: "owner",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address" }],
  },
  {
    type: "function",
    name: "helper",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address" }],
  },
] as const;

// Nonce scans can see unrelated executor contracts deployed by earlier actions. Only trust an
// address whose immutable owner and redemption helper match this exact AtomicRedeem deployment.
async function verifyAtomicContract(
  ctx: AgentContext,
  candidate: Address,
  budgetMs: number,
): Promise<boolean | null> {
  if (!ctx.publicClient || !LIQUITY?.redemptionHelper) return null;
  const client = ctx.publicClient;
  // Split the single verification budget: an empty getCode rejects immediately (even if identity
  // reads would hang), while non-empty code is then checked against AtomicRedeem's immutables.
  // The two legs share one total budget instead of each consuming a full decide-sized window.
  const codeBudget = Math.max(75, Math.floor(budgetMs / 2));
  const code = await rpcBounded(client.getCode({ address: candidate }).catch(() => null), codeBudget);
  if (code === null) return null;
  if (!code || code.length <= 2) return false;
  const identityBudget = Math.max(75, budgetMs - codeBudget);
  const identity = await rpcBounded(
    Promise.all([
      client
        .readContract({
          address: candidate,
          abi: atomicIdentityAbi,
          functionName: "owner",
        })
        .catch(() => null),
      client
        .readContract({
          address: candidate,
          abi: atomicIdentityAbi,
          functionName: "helper",
        })
        .catch(() => null),
    ]),
    identityBudget,
  );
  if (identity === null) return null;
  const [owner, helper] = identity;
  if (owner === null && helper === null) return null;
  if (owner !== null && owner.toLowerCase() !== ctx.address.toLowerCase()) return false;
  if (owner !== null && helper === null) return false;
  if (helper !== null && helper.toLowerCase() !== LIQUITY.redemptionHelper.toLowerCase()) return false;
  return owner !== null && helper !== null;
}

async function refreshAtomicFlashPremium(ctx: AgentContext, budgetMs: number): Promise<void> {
  if (!ctx.publicClient) return;
  const premium = await rpcBounded(
    ctx.publicClient.readContract({
      address: AAVE.Pool as Address,
      abi: [
        {
          type: "function",
          name: "FLASHLOAN_PREMIUM_TOTAL",
          stateMutability: "view",
          inputs: [],
          outputs: [{ type: "uint128" }],
        },
      ],
      functionName: "FLASHLOAN_PREMIUM_TOTAL",
    }) as Promise<bigint>,
    budgetMs,
  );
  if (premium !== null) flashPremiumBps = premium;
}

export function resetRedemptionModuleForTest(): void {
  baselineEthWei = null;
  baselineWethWei = null;
  pendingProceedsWeth = 0n;
  lastExcessWethWei = null;
  unwindSentRound = -1;
  unwindRetryCount = 0;
  atomicAddr = null;
  atomicDeploySent = false;
  atomicDeployAttempts = 0;
  atomicNonceFrom = 0;
  atomicScanLeft = 0;
  atomicVerified = false;
  atomicStateLoaded = false;
  flashPremiumBps = 9n;
  eusdWaveUntilRound = 0;
  lastEusdPriceUsdc = null;
  lastEusdRound = null;
  eusdPremiumFlatBlocks = 0;
}

const LIQ_BONUS_FRAC_EST = 0.04; // Aave seizes repaid×(1+bonus), ~5% on WETH — 4% is a
// conservative estimate; under-estimating lowers the bid ceiling, it can't overpay
const BID_PROFIT_CEIL_FRAC = 0.8;
const BID_MARGIN_NUM = 20n; // +20% over the top competitor …
const BID_MARGIN_NUM_STRESSED = 60n; // … or +60% when we keep getting front-run (reverts)
// Low-competition blocks do not need a full 1 gwei escalation. Practice ordering data puts
// ~98% of same-block competitor maxima at or below 0.5 gwei, while the percentage margin still
// takes over once a real competitor appears. The smaller floor preserves ordering without
// donating another ~0.5 gwei × gas on otherwise uncontested atomic routes.
const BID_MARGIN_FLOOR_WEI = BigInt(
  Math.max(0, Math.floor(num(process.env.ASCON_BID_MARGIN_FLOOR_WEI, 500_000_000))),
);
const ONE_GWEI = 1_000_000_000n;

function baseToFloat(amountBaseWei: bigint, decimals: number): number {
  return Number(amountBaseWei) / 10 ** decimals;
}
function floatToBase(amount: number, decimals: number): bigint {
  return BigInt(Math.max(0, Math.floor(amount * 10 ** decimals)));
}

type TwoLeg = {
  base: string;
  spread: number;
  netEdge: number;
  cheap: MarketView["venues"][number];
  rich: MarketView["venues"][number];
  usdcIn: bigint;
  baseSell: bigint;
  profitUsdc: number;
};

type SingleLeg = {
  base: string;
  venue: MarketView["venues"][number];
  gapAbs: number;
  costFrac: number;
  tokenIn: string;
  amountIn: bigint;
  profitUsdc: number;
  fair: number;
  baseDecimals: number;
};

function closeGap(round: number, dir: "long" | "short"): void {
  gapClosedRound = round;
  gapClosedDir = dir;
  gapPos = null;
}

const USD_1E30 = 1e30;

function usdTo1e30(usd: number): string {
  return BigInt(Math.max(0, Math.floor(usd * 1e6))).toString() + "0".repeat(24);
}

// When every gap on offer needs inventory we don't hold (USDC-only funding starts with no base),
// buy the base on the cheapest venue — but only when the cross-venue spread still pays the round
// trip. Below that it's naked beta with extra fees.
type StableView = { symbol: string; balance: bigint; decimals: number; discountBps: number };

function quotedStables(obs: AgentObservation): StableView[] {
  const out: StableView[] = [];
  for (const [symbol, s] of Object.entries(obs.balances.stables ?? {})) {
    if (symbol === "USDC" || symbol === "EUSD" || !s.marketQuoted) continue;
    out.push({
      symbol,
      balance: BigInt(s.balance),
      decimals: s.decimals,
      discountBps: (1 - s.priceUsdc) * 10_000,
    });
  }
  return out;
}

function pegModule(
  obs: AgentObservation,
  signals: Record<string, number>,
  revertSuppressed: boolean,
): { action: Record<string, unknown>; reason: string } | null {
  const stables = quotedStables(obs);
  if (stables.length === 0) return null;
  const widest = [...stables].sort((a, b) => b.discountBps - a.discountBps)[0];
  signals.pegWidestBps = widest.discountBps;

  const fee = obs.limits.defaultPriorityFeePerGasWei;
  // Sell first: a holding back at/above par has played out its thesis.
  const rich = stables
    .filter((s) => s.balance >= 10n ** BigInt(s.decimals) && s.discountBps <= PEG_SELL_BPS)
    .sort((a, b) => a.discountBps - b.discountBps)[0];
  if (rich) {
    return {
      action: {
        type: "stableSwap",
        stable: rich.symbol,
        tokenIn: rich.symbol,
        amountIn: rich.balance.toString(),
        slippageBps: STABLE_SLIPPAGE_BPS,
        maxPriorityFeePerGasWei: fee,
      },
      reason: `sell ${rich.symbol} at ${rich.discountBps.toFixed(1)}bps from par`,
    };
  }

  // Sells above stay reachable under the breaker — only new buys are suppressed.
  if (revertSuppressed) return null;

  // Too close to the end to open: whatever the pool pays at the last block is the mark.
  if (obs.blocksRemaining !== undefined && obs.blocksRemaining < PEG_MIN_BLOCKS_LEFT)
    return null;

  const cheap = stables
    .filter((s) => s.discountBps >= PEG_BUY_BPS)
    .sort((a, b) => b.discountBps - a.discountBps)[0];
  if (!cheap) return null;
  const usdc = BigInt(obs.balances.usdcUnits || "0");
  const size = (usdc * BigInt(Math.floor(PEG_SIZE_BPS))) / 10_000n;
  if (size < 1_000_000n) return null;
  return {
    action: {
      type: "stableSwap",
      stable: cheap.symbol,
      tokenIn: "USDC",
      amountIn: size.toString(),
      slippageBps: STABLE_SLIPPAGE_BPS,
      maxPriorityFeePerGasWei: fee,
    },
    reason: `buy ${cheap.symbol} at ${cheap.discountBps.toFixed(1)}bps from par`,
  };
}

function gapRecoveryModule(
  obs: AgentObservation,
  views: MarketView[],
  signals: Record<string, number>,
  revertSuppressed: boolean,
): { action: Record<string, unknown>; reason: string } | null {
  if (!GAP_ON) return null;
  const gmx = obs.protocols?.gmx;
  if (!gmx) return null;
  const view = views.find((v) => v.base === "WETH");
  if (!view) return null;

  const stalled = (h: number[]): boolean => {
    if (h.length < GAP_FAST_BLOCKS + 2) return false;
    const move = (a: number, b: number) => (a > 0 ? b / a - 1 : 0);
    return (
      Math.abs(move(h[h.length - 2], h[h.length - 1])) * 10_000 < GAP_STALL_BPS &&
      Math.abs(move(h[h.length - 3], h[h.length - 2])) * 10_000 < GAP_STALL_BPS
    );
  };
  const emitEntry = (
    dir: "long" | "short",
    refFair: number,
    entries: number,
  ): { action: Record<string, unknown>; reason: string } | null => {
    const isLong = dir === "long";
    const position = gmx.position;
    if (
      position &&
      BigInt(position.sizeUsd) > 0n &&
      position.isLong !== isLong
    )
      return null;
    const usdcBal = balanceOf(obs, "USDC");
    const collateralUsdc = bpsOf(usdcBal, GAP_COLLATERAL_BPS);
    const collateralUsd = Number(collateralUsdc) / 1e6;
    if (collateralUsd < 500 || !(GAP_LEVERAGE > 0)) return null;
    const sizeUsd = collateralUsd * GAP_LEVERAGE;
    const expectedProfit = sizeUsd * Math.abs(refFair / view.fair - 1);
    const fee = competitiveBid(obs, expectedProfit, view.fair, signals);
    const previousGap = gapPos;
    if (!previousGap) gapExitRound = null;
    gapPos = {
      dir,
      refFair,
      entryRound: previousGap?.entryRound ?? obs.round,
      entries,
      sizeUsd: (previousGap?.sizeUsd ?? 0) + sizeUsd,
    };
    return {
      action: {
        type: "gmxIncrease",
        isLong,
        base: "WETH",
        collateral: "USDC",
        collateralAmount: collateralUsdc.toString(),
        sizeDeltaUsd: usdTo1e30(sizeUsd),
        maxPriorityFeePerGasWei: fee.toString(),
      },
      reason: `gap gmx ${dir} WETH ref ${refFair.toFixed(0)} fair ${view.fair.toFixed(0)} (${((view.fair / refFair - 1) * 100).toFixed(1)}%) size ${sizeUsd.toFixed(0)}`,
    };
  };

  if (gapPos) {
    signals.gap = 1;
    signals.gapRefFair = gapPos.refFair;
    const position = gmx.position;
    const positionSize = BigInt(position?.sizeUsd ?? "0");
    if (!position || positionSize <= 0n) {
      if (obs.round >= gapPos.entryRound + 3) closeGap(obs.round, gapPos.dir);
      return null;
    }
    if (position.isLong !== (gapPos.dir === "long")) {
      closeGap(obs.round, gapPos.dir);
      return null;
    }
    const fair = view.fair;
    const recovered =
      gapPos.dir === "long"
        ? fair >= gapPos.refFair * (1 - GAP_EXIT_BPS / 10_000)
        : fair <= gapPos.refFair * (1 + GAP_EXIT_BPS / 10_000);
    const timedOut =
      obs.round >= gapPos.entryRound + GAP_MAX_HOLD_BLOCKS ||
      (obs.blocksRemaining !== undefined && obs.blocksRemaining <= 6);
    if (recovered || timedOut) {
      const { dir, refFair, sizeUsd } = gapPos;
      if (gapExitRound !== null && obs.round < gapExitRound + 3) return null;
      const action: Record<string, unknown> = {
        type: "gmxDecrease",
        isLong: position.isLong,
        base: "WETH",
        collateral: position.collateral,
        collateralDeltaAmount: position.collateralAmount,
        sizeDeltaUsd: position.sizeUsd,
        maxPriorityFeePerGasWei: obs.limits.defaultPriorityFeePerGasWei,
      };
      gapExitRound = obs.round;
      closeGap(obs.round, dir);
      return {
        action,
        reason: `gap gmx ${dir} exit WETH ref ${refFair.toFixed(0)} size ${sizeUsd.toFixed(0)}`,
      };
    }
    if (
      !revertSuppressed &&
      gapPos.entries < GAP_MAX_ENTRIES &&
      stalled(fairHist.get("WETH") ?? []) &&
      (gapPos.dir === "long"
        ? fair <= gapPos.refFair * (1 - GAP_MIN_BPS / 20_000)
        : fair >= gapPos.refFair * (1 + GAP_MIN_BPS / 20_000)) &&
      (obs.blocksRemaining === undefined || obs.blocksRemaining >= GAP_MIN_BLOCKS_LEFT)
    )
      return emitEntry(gapPos.dir, gapPos.refFair, gapPos.entries + 1);
    return null;
  }

  if (
    gmx.position &&
    BigInt(gmx.position.sizeUsd) > 0n &&
    (gapExitRound === null || obs.round >= gapExitRound + 3)
  )
    {
      gapExitRound = obs.round;
      return {
        action: {
          type: "gmxDecrease",
          isLong: gmx.position.isLong,
          base: "WETH",
          collateral: gmx.position.collateral,
          collateralDeltaAmount: gmx.position.collateralAmount,
          sizeDeltaUsd: gmx.position.sizeUsd,
          maxPriorityFeePerGasWei: obs.limits.defaultPriorityFeePerGasWei,
        },
        reason: `gap gmx stranded exit WETH size ${(Number(gmx.position.sizeUsd) / USD_1E30).toFixed(0)}`,
      };
    }

  if (revertSuppressed) return null;
  if (obs.blocksRemaining !== undefined && obs.blocksRemaining < GAP_MIN_BLOCKS_LEFT) return null;
  // Record the detected direction before emission so its recovery leg cannot trigger the opposite side.
  const h = fairHist.get("WETH");
  if (!h || h.length < GAP_FAST_BLOCKS + 2 || !stalled(h)) return null;
  let fastestDown = 0;
  let fastestUp = 0;
  for (let k = 1; k <= GAP_FAST_BLOCKS; k++) {
    const start = h[h.length - 1 - k];
    if (!(start > 0)) continue;
    const move = h[h.length - 1] / start - 1;
    fastestDown = Math.min(fastestDown, move);
    fastestUp = Math.max(fastestUp, move);
  }
  const window = h.slice(-(GAP_FAST_BLOCKS + 2));
  if (
    fastestDown <= -GAP_MIN_BPS / 10_000 &&
    !(gapClosedDir === "short" &&
      gapClosedRound !== null &&
      obs.round < gapClosedRound + GAP_REARM_BLOCKS)
  ) {
    gapClosedDir = "long";
    gapClosedRound = obs.round;
    return emitEntry("long", Math.max(...window), 1);
  }
  if (
    fastestUp >= GAP_MIN_BPS / 10_000 &&
    !(gapClosedDir === "long" &&
      gapClosedRound !== null &&
      obs.round < gapClosedRound + GAP_REARM_BLOCKS)
  ) {
    gapClosedDir = "short";
    gapClosedRound = obs.round;
    return emitEntry("short", Math.min(...window), 1);
  }
  return null;
}

function minBI(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
function bpsOf(amount: bigint, bps: number): bigint {
  return (amount * BigInt(Math.max(0, Math.round(bps)))) / 10_000n;
}

function waveBuyFractionBps(discountBps: number): number {
  if (discountBps >= RED_WAVE_DEEP_BPS) return 4_000;
  if (discountBps >= RED_WAVE_MID_BPS) return 3_000;
  return RED_WAVE_BUY_FRACTION_BPS;
}

// The eUSD closed loop. Order is load-bearing: unwind redemption proceeds first (stranded ETH is
// a price bet never taken), then exit eUSD through the better door (pool at premium vs protocol at
// par minus fee), then buy the discount sized so the fill itself doesn't close the dislocation.
export async function redemptionModule(
  obs: AgentObservation,
  ctx: AgentContext,
  signals: Record<string, number>,
  revertSuppressed: boolean,
  views?: MarketView[],
  decideStartedAt?: number,
): Promise<{ action: Record<string, unknown>; reason: string } | null> {
  atomicLoadState(obs.runId);
  // Persistent state can survive an epoch reset while the chain does not. Trust a persisted
  // address only after the current chain actually has code there; otherwise a restart would
  // send the flash-loop calldata to an empty account and silently waste the block.
  if (atomicAddr && !atomicVerified && ctx.publicClient) {
    const verified = await verifyAtomicContract(
      ctx,
      atomicAddr,
      decideReadBudgetMs(decideStartedAt, 3_600),
    );
    if (verified === true) {
      atomicVerified = true;
      await refreshAtomicFlashPremium(ctx, decideReadBudgetMs(decideStartedAt, 3_700));
    } else if (verified === false) {
      atomicAddr = null;
      atomicDeploySent = false;
      atomicDeployAttempts = 0;
      atomicScanLeft = 0;
      atomicSaveState(obs.runId);
    }
  }
  const l = obs.protocols.liquity;
  if (!l) return null;
  const riskiestIcr = l.riskiestTrove?.icr;
  const rescueZone =
    riskiestIcr !== undefined &&
    riskiestIcr < RED_RESCUE_ICR &&
    (obs.blocksRemaining === undefined || obs.blocksRemaining > RED_MIN_BLOCKS_LEFT);
  const buyEdge = l.discountBps - l.redemptionRateBps - RED_EXIT_COST_BPS - RED_SAFETY_BPS;
  const waveEntry =
    RED_WAVE_ON &&
    l.marketQuoted &&
    l.discountBps >= RED_WAVE_MIN_DISCOUNT_BPS &&
    (obs.blocksRemaining === undefined || obs.blocksRemaining >= RED_WAVE_MIN_BLOCKS_LEFT);
  if (waveEntry && eusdWaveUntilRound <= obs.round) eusdWaveUntilRound = obs.round + RED_WAVE_HOLD_BLOCKS;
  const terminalSoon = obs.blocksRemaining !== undefined && obs.blocksRemaining <= RED_MIN_BLOCKS_LEFT;

  // Atomic path: deploy the loop contract once, resolve its address by scanning nonces around the
  // deploy, then prefer it over the sequential loop whenever it is live. The deploy is a rawTx
  // with no `to`; the address is found rather than assumed because the runtime owns the nonce.
  // Deploy is lazy — only on the first observed positive edge — so regimes that never discount
  // eUSD don't spend the ~1M gas deploy. The block spent deploying costs one sequential shot.
  if (REDEMPTION_ON && ATOMIC_ON && !atomicAddr && LIQUITY?.eusdUsdcPool && LIQUITY?.redemptionHelper) {
    if (
      !atomicDeploySent &&
      atomicDeployAttempts < 2 &&
      buyEdge > 0 &&
      !rescueZone &&
      !revertSuppressed &&
      !decidePast(decideStartedAt, 3_800) &&
      (obs.blocksRemaining === undefined || obs.blocksRemaining > 20)
    ) {
      const client = ctx.publicClient;
      let haveNonce = true;
      if (client) {
        const nonce = await rpcBounded(
          currentNonce(client, ctx.address as Address),
          decideReadBudgetMs(decideStartedAt, 3_600),
        );
        if (nonce === null) haveNonce = false;
        else atomicNonceFrom = nonce;
      }
      if (haveNonce) {
        atomicDeploySent = true;
        atomicDeployAttempts++;
        atomicScanLeft = ATOMIC_SCAN_ROUNDS;
        atomicSaveState(obs.runId);
        try {
          return {
            action: deployAction("AtomicRedeem", [
              AAVE.Pool,
              LIQUITY.eusdUsdcPool,
              LIQUITY.usdcIndex ?? 1,
              LIQUITY.eusdIndex ?? 0,
              CURVE.pool,
              CURVE.wethIndex,
              CURVE.usdtIndex,
              LIQUITY.redemptionHelper,
              LIQUITY.eusd,
              TOKENS.USDC.address,
              TOKENS.WETH.address,
            ]),
            reason: "deploy AtomicRedeem (eUSD loop in one flash-borrowed tx)",
          };
        } catch {
          // Docker self-test images omit forge artifacts even though submission
          // bundles carry them. Disable only the atomic path in that environment;
          // the sequential redemption fallback below must keep running.
          signals.atomicArtifactMissing = 1;
          atomicDeploySent = false;
          atomicDeployAttempts = 2;
          atomicSaveState(obs.runId);
        }
      }
    }
    if (atomicDeploySent && atomicScanLeft > 0 && ctx.publicClient && !decidePast(decideStartedAt, 3_800)) {
      const now = await rpcBounded(
        currentNonce(ctx.publicClient, ctx.address as Address),
        decideReadBudgetMs(decideStartedAt, 3_700),
      );
      if (now !== null) {
        const found = await rpcBounded(
          findDeployedContracts(ctx.publicClient, ctx.address as Address, {
            fromNonce: atomicNonceFrom,
            toNonce: now,
          }),
          decideReadBudgetMs(decideStartedAt, 3_900),
        );
        if (found !== null) {
          let verifiedCandidate: Address | null = null;
          let verificationUnknown = false;
          for (const candidate of found.slice(0, 4)) {
            const verified = await verifyAtomicContract(
              ctx,
              candidate,
              decideReadBudgetMs(decideStartedAt, 3_900),
            );
            if (verified === true) {
              verifiedCandidate = candidate;
              break;
            }
            if (verified === null) verificationUnknown = true;
          }
          if (!verificationUnknown || verifiedCandidate) atomicScanLeft--;
          if (verifiedCandidate) {
            atomicAddr = verifiedCandidate;
            atomicVerified = true;
            atomicSaveState(obs.runId);
            signals.atomicRedeem = 1;
            ctx.log({ round: obs.round, reason: `atomic redeem contract live at ${atomicAddr}`, signals });
            await refreshAtomicFlashPremium(ctx, decideReadBudgetMs(decideStartedAt, 4_000));
          } else if (atomicScanLeft === 0) {
            atomicDeploySent = false; // deploy lost — allow one retry per module state
            atomicSaveState(obs.runId);
          }
        }
      }
    }
  }
  signals.redDiscountBps = l.discountBps;
  signals.redRateBps = l.redemptionRateBps;
  const fee = obs.limits.defaultPriorityFeePerGasWei;
  const ethWei = BigInt(obs.balances.ethWei || "0");
  const wethWei = BigInt(obs.balances.wethWei || "0");
  if (baselineEthWei === null) baselineEthWei = ethWei;
  if (baselineWethWei === null) baselineWethWei = wethWei;
  // Sell redemption collateral into the best executable WETH bid, not always Uniswap. In a
  // crash the venues diverge by several percent; in the seed-101 incident Uniswap was the worst
  // of the three while Curve still bid near the pre-gap price. marketViews carries executable
  // two-sided quotes for balancer/curve; approximate Uniswap's sell side as mid minus one fee.
  const wethView = views?.find((v) => v.base === "WETH");
  const sellVenue = wethView?.venues.reduce((best, v) => {
    if (!best) return v;
    const proceeds = (x: typeof v) => x.sellPrice ?? x.price * (1 - x.feeBps / 10_000);
    return proceeds(v) > proceeds(best) ? v : best;
  }, wethView.venues[0] as (typeof wethView.venues)[number] | undefined);
  const canSellEth = sellVenue !== undefined || obs.enabledProtocols.includes("uniswap");

  // 1) unwind proceeds: sell WETH we earned via redemption/liquidation, then wrap surplus ETH.
  if (canSellEth) {
    const excessWeth = wethWei > baselineWethWei ? wethWei - baselineWethWei : 0n;
    if (lastExcessWethWei !== null && excessWeth < lastExcessWethWei) {
      const decline = lastExcessWethWei - excessWeth;
      pendingProceedsWeth = pendingProceedsWeth > decline ? pendingProceedsWeth - decline : 0n;
      unwindSentRound = -1;
      unwindRetryCount = 0;
    }
    lastExcessWethWei = excessWeth;
    const sellableWeth = minBI(excessWeth, pendingProceedsWeth);
    const inFlight = unwindSentRound >= 0 && obs.round - unwindSentRound < UNWIND_IN_FLIGHT_BLOCKS;
    if (sellableWeth >= RED_MIN_WETH_WEI && !inFlight) {
      if (unwindSentRound >= 0) unwindRetryCount++;
      unwindSentRound = obs.round;
      const slippageBps = unwindRetryCount === 0
        ? RED_SLIPPAGE_BPS
        : Math.min(RED_UNWIND_MAX_SLIPPAGE_BPS, RED_SLIPPAGE_BPS + unwindRetryCount * 150);
      return {
        action: {
          type: sellVenue?.swapType ?? "swap",
          tokenIn: "WETH",
          amountIn: sellableWeth.toString(),
          slippageBps,
          maxPriorityFeePerGasWei: fee,
        },
        reason: "unwind redemption proceeds WETH->USDC",
      };
    }
    const reserve =
      baselineEthWei > BigInt(l.suggestedGasReserveWei)
        ? baselineEthWei
        : BigInt(l.suggestedGasReserveWei);
    if (ethWei > reserve + RED_MIN_WETH_WEI) {
      return {
        action: {
          type: "rawTx",
          tx: { to: TOKENS.WETH.address, data: "0xd0e30db0", value: (ethWei - reserve).toString() },
          maxPriorityFeePerGasWei: fee,
        },
        reason: "wrap surplus ETH from redemption",
      };
    }
  }

  if (!l.marketQuoted) return null;

  if (lastEusdRound !== obs.round) {
    if (lastEusdPriceUsdc !== null) {
      if (l.marketPriceUsdc > lastEusdPriceUsdc + 0.0002) eusdPremiumFlatBlocks = 0;
      else eusdPremiumFlatBlocks++;
    }
    lastEusdPriceUsdc = l.marketPriceUsdc;
    lastEusdRound = obs.round;
  }
  const ridingWave = obs.round < eusdWaveUntilRound && !terminalSoon;
  signals.redWave = ridingWave ? 1 : 0;

  // 2) exit eUSD: pool above par pays more than the protocol; below it redeem when the edge
  //    survives the exit cost. The premium sell is a pool swap — not the redeem leg — so it
  //    stays open under ASCON_REDEMPTION=0; without it SP/liquidation-earned eUSD strands.
  const eusd = BigInt(l.eusdBalanceWei);
  if (eusd >= RED_MIN_EUSD_WEI) {
    if (l.discountBps <= 0) {
      if (ridingWave && eusdPremiumFlatBlocks < 2) {
        signals.redWavePremiumBps = -l.discountBps;
        return null; // ride the operator buyback while the premium is still expanding
      }
      eusdWaveUntilRound = 0;
      return {
        action: {
          type: "liquitySwapEusd",
          tokenIn: "EUSD",
          amountIn: eusd.toString(),
          slippageBps: RED_SLIPPAGE_BPS,
          maxPriorityFeePerGasWei: fee,
        },
        reason: `sell eUSD at ${(-l.discountBps).toFixed(1)}bps premium`,
      };
    }
    // ASCON_REDEMPTION gates the redeem leg and the discount-buy below; the exits above
    // still run so earned proceeds are never stranded when redemption is disabled.
    if (!REDEMPTION_ON) return null;
    const redeemEdge = l.redemptionEdgeBps - RED_EXIT_COST_BPS;
    if (redeemEdge > 0 && !rescueZone && !ridingWave) {
      // Track expected WETH proceeds so step 1 unwinds only this redemption's collateral.
      // Cap at (observed surplus + this estimate): if the redeem reverts, the surplus never
      // grew, so re-emitting would otherwise compound phantom proceeds and the unwind leg
      // would sell arb-bought WETH — the churn this counter exists to prevent.
      const eusdNetOfFee = (eusd * (10_000n - BigInt(Math.max(0, Math.round(l.redemptionRateBps))))) / 10_000n;
      const est = usdWeiToWethWei(eusdNetOfFee, obs.fairPriceUsdcPerWeth);
      const surplus = wethWei > baselineWethWei ? wethWei - baselineWethWei : 0n;
      pendingProceedsWeth = minBI(pendingProceedsWeth + est, surplus + est);
      // Redemption is a fee-curve race: each earlier redeemer raises the baseRate for the next,
      // so ordering is worth paying for — capped at a share of the captured edge.
      const redeemProfitUsdc = (Number(eusdNetOfFee) / 1e18) * (redeemEdge / 10_000);
      const redeemBid = competitiveBid(obs, redeemProfitUsdc, obs.fairPriceUsdcPerWeth, signals, REDEEM_GAS_UNITS);
      return {
        action: {
          type: "liquityRedeem",
          amountEusdWei: eusd.toString(),
          maxPriorityFeePerGasWei: redeemBid.toString(),
        },
        reason: `redeem eUSD, edge ${redeemEdge.toFixed(1)}bps`,
      };
    }
    if (!waveEntry) {
      return null; // hold: discount narrowed but not closed; pool exit pays the spread for nothing
    }
    // Deep operator-driven discounts are the buyback-carry entry even when liquidation/SP flow
    // already left some eUSD in the wallet. Fall through and top the position up to the same cap;
    // otherwise a 200 eUSD liquidation-compensation balance would block the entire carry.
  }

  // ASCON_REDEMPTION gates the buy leg as well — buying the discount without the redeem door
  // would be a naked price bet, not the measured loop.
  if (!REDEMPTION_ON) return null;

  // 3) buy the discount — but not near the end: the loop needs a few more blocks to close, and an
  //    open discount at the last block marks at the pool price (depeg-persist never comes back).
  if (obs.blocksRemaining !== undefined && obs.blocksRemaining < RED_MIN_BLOCKS_LEFT)
    return null;
  const usdcUnits = BigInt(obs.balances.usdcUnits || "0");
  if (buyEdge <= 0 && !waveEntry) return null;
  // Wallet-bounded size (sequential path) vs unbounded size (atomic path): the flash loan funds
  // the leg, so the wallet fraction drops out and only the market-impact caps remain.
  const poolEusd = l.poolReserves ? BigInt(l.poolReserves.eusd) : 0n;
  let marketCap = maxUint256;
  if (poolEusd > 0n) {
    const capUsdc = bpsOf(poolEusd, RED_MAX_POOL_SHARE_BPS) / 10n ** 12n;
    if (capUsdc > 0n) marketCap = minBI(marketCap, capUsdc);
  }
  const room = l.discountBps - l.redemptionRateBps - RED_EXIT_COST_BPS - RED_SAFETY_BPS;
  const imbalanceUsdc = (() => {
    if (!l.poolReserves) return 0n;
    const e = BigInt(l.poolReserves.eusd) / 10n ** 12n;
    const u = BigInt(l.poolReserves.usdc);
    return e > u ? (e - u) / 2n : 0n;
  })();
  let closedLoopMarketCap = marketCap;
  if (imbalanceUsdc > 0n && l.discountBps > 0) {
    const affordable =
      room > 0
        ? (imbalanceUsdc * BigInt(Math.floor(room * 1000))) /
          BigInt(Math.ceil(2 * RED_IMPACT_CONVEXITY * l.discountBps * 1000))
        : 0n;
    closedLoopMarketCap = minBI(closedLoopMarketCap, affordable);
  }
  if (!waveEntry) marketCap = closedLoopMarketCap;
  if (waveEntry) marketCap = minBI(marketCap, RED_WAVE_MAX_USDC_UNITS);
  if (marketCap < RED_MIN_USDC_UNITS) return null;
  const priceMicroUsdc = BigInt(Math.max(0, Math.round(l.marketPriceUsdc * 1e6)));
  const heldUsdc = (eusd * priceMicroUsdc) / 10n ** 18n;
  const capitalBase = waveEntry ? usdcUnits + heldUsdc : usdcUnits;
  const walletCap = bpsOf(
    capitalBase,
    waveEntry ? waveBuyFractionBps(l.discountBps) : RED_BUY_FRACTION_BPS,
  );
  const targetCap = waveEntry ? minBI(walletCap, RED_WAVE_MAX_USDC_UNITS) : walletCap;
  const uncappedSize = waveEntry ? (targetCap > heldUsdc ? targetCap - heldUsdc : 0n) : targetCap;
  const size = minBI(uncappedSize, marketCap);

  // Atomic path: when the loop contract is live, the flash-borrowed single tx replaces
  // buy->redeem->unwind. Size is capped by pool share and the impact bound as before, but not by
  // the wallet's USDC — Aave lends the leg. `usdcMinOut = owed + EV floor` means the whole loop
  // reverts rather than realizing a loss; a revert here costs gas only.
  const eusdPool = LIQUITY?.eusdUsdcPool;
  if (
    REDEMPTION_ON &&
    ATOMIC_ON &&
    atomicAddr &&
    atomicVerified &&
    ctx.publicClient &&
    eusdPool &&
    !rescueZone &&
    !revertSuppressed &&
    !decidePast(decideStartedAt, 4_200)
  ) {
    const maxFlashSize = minBI(closedLoopMarketCap, ATOMIC_MAX_USDC_UNITS);
    const halfFlashSize = maxFlashSize / 2n;
    const flashSizes = [maxFlashSize];
    if (halfFlashSize >= RED_MIN_USDC_UNITS && halfFlashSize !== maxFlashSize)
      flashSizes.push(halfFlashSize);
    for (const flashSize of flashSizes) {
      if (flashSize < RED_MIN_USDC_UNITS || decidePast(decideStartedAt, 4_200)) break;
      try {
        const quotedEusd = await rpcBounded(
          ctx.publicClient.readContract({
            address: eusdPool,
            abi: curveStableSwapNgAbi,
            functionName: "get_dy",
            args: [BigInt(LIQUITY?.usdcIndex ?? 1), BigInt(LIQUITY?.eusdIndex ?? 0), flashSize],
          }) as Promise<bigint>,
          decideReadBudgetMs(decideStartedAt, 4_200),
        );
        if (quotedEusd === null) break;
        const eusdMinDy =
          (quotedEusd * (10_000n - BigInt(Math.floor(RED_SLIPPAGE_BPS)))) / 10_000n;
        // Quote the whole loop, not just the discounted buy: redemption pays ETH at oracle
        // value minus the fee, and the final WETH->USDC unwind pays Curve's impact. Pricing only
        // the first leg otherwise emits an unfillable transaction every block and starves the
        // fallback trades behind this module.
        const supply = BigInt(l.totalDebtEusdWei || "0");
        const ownBumpWad = supply === 0n ? 0n : ((quotedEusd * 10n ** 18n) / supply) / 2n;
        const currentFeeWad = BigInt(Math.max(0, Math.round(l.redemptionRateBps * 1e14)));
        const maxFeeWad = minBI(currentFeeWad + ownBumpWad + 10n ** 16n, 10n ** 18n);
        const priceWad = BigInt(Math.max(1, Math.round(l.priceUsd * 1e18)));
        const grossEthWei = (quotedEusd * 10n ** 18n) / priceWad;
        const ethOutEstimate = (grossEthWei * (10n ** 18n - maxFeeWad)) / 10n ** 18n;
        if (ethOutEstimate === 0n) break;
        const quotedUsdcOut = await rpcBounded(
          ctx.publicClient.readContract({
            address: CURVE.pool as Address,
            abi: curveTricryptoAbi,
            functionName: "get_dy",
            args: [BigInt(CURVE.wethIndex), BigInt(CURVE.usdtIndex), ethOutEstimate],
          }) as Promise<bigint>,
          decideReadBudgetMs(decideStartedAt, 4_500),
        );
        if (quotedUsdcOut === null) break;
        // +2bps premium headroom: usdcMinOut is the loop's profit bound, so a premium read that
        // landed low must not let a fill through at less than the real repayment.
        const owed = flashSize + (flashSize * (flashPremiumBps + 2n)) / 10_000n;
        const usdcMinOut = owed + BigInt(Math.floor(EV_MIN_USD)) * 10n ** 6n;
        // Price impact is convex: the capped size can miss the EV floor while half of it is
        // still profitable. Try one halving before falling back to the carry.
        if (quotedUsdcOut < usdcMinOut) continue;
        const atomicProfitUsdc = Number(quotedUsdcOut - owed) / 1e6;
        const atomicBid = competitiveBid(
          obs,
          atomicProfitUsdc,
          obs.fairPriceUsdcPerWeth,
          signals,
          ATOMIC_GAS_UNITS,
        );
        return {
          action: {
            type: "rawTx",
            tx: {
              to: atomicAddr,
              data: encodeFunctionData({
                abi: artifactAbi("AtomicRedeem"),
                functionName: "run",
                args: [
                  flashSize,
                  {
                    eusdMinDy,
                    maxIterations: ATOMIC_MAX_ITER,
                    usdcMinOut,
                    profitTo: ctx.address,
                  },
                ],
              }),
            },
            maxPriorityFeePerGasWei: atomicBid.toString(),
          },
          reason: `atomic redeem: flash ${(Number(flashSize) / 1e6).toFixed(0)} USDC -> eUSD -> redeem -> unwind (edge ${buyEdge.toFixed(1)}bps)`,
        };
      } catch {
        // Quote construction failed this block — fall through to the sequential buy.
        break;
      }
    }
  }

  if (size < RED_MIN_USDC_UNITS) return null;
  if (revertSuppressed) return null;
  // The buy itself is the race: once the operator buyback or another participant moves the
  // pool, the discount is gone. The default priority fee loses that ordering almost every
  // block, so bid from the conservative closed-loop edge just like the redeem leg does.
  // `discountBps` is a fixed-probe mid, while this order can be several times that probe.
  // When the chain client is available, re-quote the exact intended size and derive the bidding
  // edge from that executable price; otherwise stay with the conservative mid-based edge. A quote
  // timeout is treated as no measurable edge for bidding only — the trade itself still uses the
  // adapter's fresh quote and minDy protection.
  let bidEdge = buyEdge;
  if (ctx.publicClient && LIQUITY?.eusdUsdcPool) {
    // The exact quote only improves ordering; never let it consume the tail of the decide
    // budget needed to assemble and send the action itself.
    const quoteSkippable =
      decideStartedAt !== undefined && Date.now() - decideStartedAt > 3_500;
    const quotedEusd = quoteSkippable
      ? null
      : await rpcBounded(
        ctx.publicClient.readContract({
          address: LIQUITY.eusdUsdcPool,
          abi: curveStableSwapNgAbi,
          functionName: "get_dy",
          args: [BigInt(LIQUITY.usdcIndex ?? 1), BigInt(LIQUITY.eusdIndex ?? 0), size],
        }).catch(() => null) as Promise<bigint | null>,
        decideReadBudgetMs(decideStartedAt, 4_500),
      );
    if (quotedEusd === null || quotedEusd <= 0n) bidEdge = 0;
    else {
      const executablePrice = (Number(size) / 1e6) / (Number(quotedEusd) / 1e18);
      bidEdge =
        (1 - executablePrice) * 10_000 -
        // A wave carry exits back into the buyback rather than redeeming, so the redemption
        // fee is not its cost. The sequential closed-loop buy still pays it.
        (waveEntry ? 0 : l.redemptionRateBps) -
        RED_EXIT_COST_BPS -
        RED_SAFETY_BPS;
    }
  }
  const buyProfitUsdc = (Number(size) / 1e6) * (Math.max(0, bidEdge) / 10_000);
  const buyFee = bidEdge > 0
    ? competitiveBid(
        obs,
        buyProfitUsdc,
        obs.fairPriceUsdcPerWeth,
        signals,
        REDEEM_SWAP_GAS_UNITS,
      )
    : BigInt(fee);
  return {
    action: {
      type: "liquitySwapEusd",
      tokenIn: "USDC",
      amountIn: size.toString(),
      slippageBps: RED_SLIPPAGE_BPS,
      maxPriorityFeePerGasWei: buyFee.toString(),
    },
    reason: waveEntry
      ? `carry eUSD through buyback at ${l.discountBps.toFixed(1)}bps discount`
      : `buy eUSD at ${l.discountBps.toFixed(1)}bps discount (edge ${buyEdge.toFixed(1)}bps)`,
  };
}

function acquireInventory(
  obs: AgentObservation,
  views: MarketView[],
  usdcBal: bigint,
  crashing: Set<string>,
  signals: Record<string, number>,
): Record<string, unknown> | null {
  if (TWO_LEG_MODE !== "spot") return null;
  if (usdcBal <= 0n) return null;
  for (const view of views) {
    if (crashing.has(view.base)) continue;
    if (view.venues.length < 2) continue;
    let cheap = view.venues[0];
    let rich = view.venues[0];
    for (const v of view.venues) {
      if (v.price < cheap.price) cheap = v;
      if (v.price > rich.price) rich = v;
    }
    if (cheap.price <= 0 || rich.price <= 0) continue;
    const spread = rich.price / cheap.price - 1;
    const roundtripCost = (cheap.feeBps + rich.feeBps + SAFETY_2LEG_BPS) / 10000;
    if (spread <= roundtripCost) continue;
    const sizeBps = Math.min(MAX_SIZE_BPS, Math.max(MIN_SIZE_BPS, Math.floor(spread * SPREAD_GAIN)));
    const amountIn = (usdcBal * BigInt(sizeBps)) / 10000n;
    if (amountIn <= 0n) continue;
    if (baseToFloat(amountIn, 6) * (spread - roundtripCost) < EV_MIN_USD) continue;
    const action: Record<string, unknown> = {
      type: cheap.swapType,
      tokenIn: "USDC",
      amountIn: amountIn.toString(),
      maxPriorityFeePerGasWei: obs.limits.defaultPriorityFeePerGasWei,
      slippageBps: SINGLE_SLIPPAGE_BPS,
    };
    if (view.base !== "WETH") action.base = view.base;
    signals.acquireSpreadBps = spread * 10_000;
    return action;
  }
  return null;
}

// Per-gas bid ceiling derived from the trade's expected profit in USD.
function bidCeilingPerGas(profitUsdc: number, wethFair: number, gasUnits = GAS_UNITS_ESTIMATE): bigint {
  if (!(profitUsdc > 0) || !(wethFair > 0)) return 0n;
  const profitWei = BigInt(Math.floor((profitUsdc / wethFair) * 1e9)) * ONE_GWEI;
  const ceilNum = BigInt(Math.floor(BID_PROFIT_CEIL_FRAC * 10_000));
  return (profitWei * ceilNum) / 10_000n / gasUnits;
}

// ---- production LP/maker layer ----------------------------------------------
// Faithful obs-only port of band-taker's LP decision layer. It is disabled by
// default because measured epoch alpha was higher when the same wallet capital
// stayed available for sweep, redemption and liquidation entries. When enabled
// for measurement, the layer itself remains pure obs math: no additional RPC
// reads are added to the 5s decide budget.
const LP = lpConfigFromEnv(process.env);
let lpLane: LpLaneState | null = null;
let lpStatePath: string | null = null;
let lpPending: LpPending | null = null;
let lpPendingLoaded = false;
const lpSeenAt = new Map<string, bigint>();
let lpLastFair = -1;
let lpFairStreak = 0;
let capitalBusyUntilRound = -1;
type LstPendingSend = {
  round: number;
  wethBalanceWei: string;
  lstBalanceWei: string;
  claimableWithdrawalWethWei: string;
};
const lstPending = new Map<LstPendingKind, LstPendingSend>();
let lstPendingLoaded = false;

function lstPendingPath(): string | null {
  const dir = process.env.ERIS_AGENT_STATE_DIR;
  return dir === undefined || dir === "" ? null : join(dir, "lst-pending.json");
}

function lstSavePending(runId: string): void {
  const path = lstPendingPath();
  if (path === null) return;
  try {
    writeFileSync(
      path,
      JSON.stringify({ runId: stateRunId(runId), pending: Object.fromEntries(lstPending) }) + "\n",
    );
  } catch {
    // Pending persistence is a duplicate-action guard, not a correctness dependency.
  }
}

function lstLoadPending(runId: string): void {
  if (lstPendingLoaded) return;
  lstPendingLoaded = true;
  const path = lstPendingPath();
  if (path === null) return;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as {
      runId?: string;
      pending?: Record<string, unknown>;
    };
    // A pending send is chain-local. Ignore state written by a prior epoch
    // even when its round numbers happen to overlap this epoch's.
    if (!stateRunIdMatches(raw.runId, runId)) return;
    for (const [kind, value] of Object.entries(raw.pending ?? {})) {
      if (
        kind !== "claim" &&
        kind !== "queue" &&
        kind !== "premium" &&
        kind !== "buy"
      ) continue;
      if (!value || typeof value !== "object") continue;
      const p = value as Record<string, unknown>;
      if (typeof p.round !== "number" || !Number.isFinite(p.round)) continue;
      lstPending.set(kind, {
        round: p.round,
        wethBalanceWei: String(p.wethBalanceWei ?? "0"),
        lstBalanceWei: String(p.lstBalanceWei ?? "0"),
        claimableWithdrawalWethWei: String(
          p.claimableWithdrawalWethWei ?? "0",
        ),
      });
    }
  } catch {
    lstPending.clear();
  }
}

function lstCurrentPendingState(
  obs: AgentObservation,
  lst: NonNullable<AgentObservation["protocols"]["lst"]>,
): LstPendingSend {
  return {
    round: obs.round,
    wethBalanceWei: obs.balances.wethWei,
    lstBalanceWei: lst.lstBalanceWei,
    claimableWithdrawalWethWei: lst.claimableWithdrawalWethWei,
  };
}

function lstPendingAmount(value: string): bigint {
  try {
    const amount = BigInt(value);
    return amount >= 0n ? amount : 0n;
  } catch {
    return 0n;
  }
}

function lstPendingKinds(
  obs: AgentObservation,
  lst: NonNullable<AgentObservation["protocols"]["lst"]>,
  pendingRounds = LST_OPPORTUNISTIC.pendingRounds,
): Set<LstPendingKind> {
  lstLoadPending(obs.runId);
  const current = lstCurrentPendingState(obs, lst);
  let changedState = false;
  for (const [kind, pending] of lstPending) {
    const expired = obs.round > pending.round + pendingRounds;
    const changed =
      kind === "claim"
        ? lstPendingAmount(current.claimableWithdrawalWethWei) <
          lstPendingAmount(pending.claimableWithdrawalWethWei)
        : kind === "queue"
          ? lstPendingAmount(current.lstBalanceWei) <
            lstPendingAmount(pending.lstBalanceWei)
          : kind === "premium"
            ? lstPendingAmount(current.wethBalanceWei) !==
              lstPendingAmount(pending.wethBalanceWei)
            : lstPendingAmount(current.wethBalanceWei) <
                lstPendingAmount(pending.wethBalanceWei) ||
              lstPendingAmount(current.lstBalanceWei) >
                lstPendingAmount(pending.lstBalanceWei);
    if (expired || changed) {
      lstPending.delete(kind);
      changedState = true;
    }
  }
  if (changedState) lstSavePending(obs.runId);
  return new Set(lstPending.keys());
}

function lstMarkPending(
  kind: LstPendingKind,
  obs: AgentObservation,
  lst: NonNullable<AgentObservation["protocols"]["lst"]>,
): void {
  lstPending.set(kind, lstCurrentPendingState(obs, lst));
  lstSavePending(obs.runId);
}

export function resetLstPendingForTest(): void {
  lstPending.clear();
  lstPendingLoaded = false;
}

function lpLaneState(runId: string): LpLaneState {
  if (lpLane !== null) return lpLane;
  lpLane = lpLaneStateParse("{}");
  const dir = process.env.ERIS_AGENT_STATE_DIR;
  if (dir !== undefined && dir !== "") {
    lpStatePath = join(dir, "lp-breaker.json");
    try {
      const raw = JSON.parse(readFileSync(lpStatePath, "utf8")) as {
        runId?: string;
        lane?: string;
      };
      if (stateRunIdMatches(raw.runId, runId) && typeof raw.lane === "string")
        lpLane = lpLaneStateParse(raw.lane);
    } catch {
      // No saved ledger starts clean.
    }
  }
  return lpLane;
}

function lpSaveLane(runId: string): void {
  if (lpStatePath === null || lpLane === null) return;
  try {
    writeFileSync(
      lpStatePath,
      JSON.stringify({ runId: stateRunId(runId), lane: lpLaneStateSerialize(lpLane) }) + "\n",
    );
  } catch {
    // State persistence is best-effort; never wedge a decide on it.
  }
}

function lpPendingPath(): string | null {
  const dir = process.env.ERIS_AGENT_STATE_DIR;
  return dir === undefined || dir === "" ? null : join(dir, "lp-pending.json");
}

function lpSavePending(runId: string): void {
  const path = lpPendingPath();
  if (path === null) return;
  try {
    writeFileSync(
      path,
      JSON.stringify(
        lpPending === null
          ? { runId: stateRunId(runId), pending: null }
          : {
              runId: stateRunId(runId),
              pending: {
                ...lpPending,
                block: lpPending.block.toString(),
                feesUsd8: lpPending.feesUsd8.toString(),
                exposureUsd8: lpPending.exposureUsd8?.toString(),
              },
            },
      ) + "\n",
    );
  } catch {
    // Pending persistence is a duplicate-mint guard, not a correctness dependency.
  }
}

function lpLoadPending(runId: string): void {
  if (lpPendingLoaded) return;
  lpPendingLoaded = true;
  const path = lpPendingPath();
  if (path === null) return;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as {
      runId?: string;
      pending?: unknown;
    };
    if (!stateRunIdMatches(raw.runId, runId)) return;
    const p = raw.pending as Record<string, unknown> | null | undefined;
    if (!p || typeof p !== "object") return;
    const kind = p.kind;
    if (kind !== "mint" && kind !== "rebalance" && kind !== "collect") return;
    lpPending = {
      kind,
      tokenId: typeof p.tokenId === "string" ? p.tokenId : undefined,
      block: BigInt(String(p.block ?? "0")),
      feesUsd8: BigInt(String(p.feesUsd8 ?? "0")),
      exposureUsd8: p.exposureUsd8 === undefined ? undefined : BigInt(String(p.exposureUsd8)),
      rungHalfTicks: typeof p.rungHalfTicks === "number" ? p.rungHalfTicks : undefined,
    };
  } catch {
    lpPending = null;
  }
}

function lpPriorityFee(obs: AgentObservation): string {
  let base = 0n;
  try {
    base = BigInt(obs.limits.defaultPriorityFeePerGasWei);
  } catch {}
  // LP mints are large multi-call transactions; the runtime default fee was
  // observed landing 20+ blocks late on the practice gateway, which made the
  // pending window expire and produced a duplicate mint. Half a gwei matches
  // the proven devnet LP lane cap and is small versus the minted notional.
  return (base > 500_000_000n ? base : 500_000_000n).toString();
}

function productionLpAction(
  obs: AgentObservation,
  signals: Record<string, number>,
): { action: AgentAction; reason: string } | null {
  if (!LP.enabled) return null;
  // LP mints/rebalances are positive only through future fee capture. Near
  // epoch end the position and uncollected fees are already scored, so paying
  // gas to transform wallet tokens into the same scored LP value is negative.
  if (obs.blocksRemaining !== undefined && obs.blocksRemaining < 20) return null;
  const uni = obs.protocols.uniswap;
  if (!uni || uni.stale) return null;
  const block = BigInt(obs.blockNumber);
  const fair =
    obs.fairPricesUsd?.WETH ??
    (obs.fairPriceUsdcPerWeth > 0 ? obs.fairPriceUsdcPerWeth : 0);
  const fairUsd8 = BigInt(fair > 0 ? Math.round(fair * 1e8) : 0);
  lpFairStreak = fair === lpLastFair ? lpFairStreak + 1 : 0;
  lpLastFair = fair;
  const positions = uni.positions
    .filter((p) => p.market === undefined || p.market === "WETH/USDC")
    .map((p) => ({
      tokenId: p.tokenId,
      tickLower: p.tickLower,
      tickUpper: p.tickUpper,
      liquidity: BigInt(p.liquidity || "0"),
      feesUsd8: lpPositionFeesUsd8(p, fairUsd8),
    }));
  for (const p of positions) {
    if (!lpSeenAt.has(p.tokenId)) lpSeenAt.set(p.tokenId, block);
  }
  lpLoadPending(obs.runId);
  // A taker action sent in the previous observation round can still be
  // in-flight because observations lag the mempool. Do not commit the same
  // liquid wallet balance to a fresh mint; drains/collects remain allowed.
  const capitalBusy = obs.round <= capitalBusyUntilRound;
  const out = lpEvaluate(
    {
      block,
      poolTick: uni.pool.tick,
      tickSpacing: uni.pool.tickSpacing,
      poolUsdcPerWeth: uni.pool.priceUsdcPerWeth,
      fairUsdcPerWeth: fair > 0 ? fair : 0,
      fairFrozen: lpFairFrozen(lpFairStreak, LP.feedFreezeRounds),
      wethWei: capitalBusy ? 0n : balanceOf(obs, "WETH"),
      usdcUnits: capitalBusy ? 0n : balanceOf(obs, "USDC"),
      positions,
      seenAtBlock: lpSeenAt,
      pending: lpPending,
      sleeveStopped: false,
    },
    LP,
    lpLaneState(obs.runId),
  );
  lpLane = out.state;
  lpSaveLane(obs.runId);
  if (out.resolved !== undefined || out.pending !== undefined) {
    lpPending = out.pending ?? null;
    lpSavePending(obs.runId);
  }
  const plan = out.plan;
  if (plan.kind === "noop") {
    if (plan.reason.startsWith("in-range")) signals.lpInRange = 1;
    return null;
  }
  signals.lpAction = plan.kind === "mint" ? 1 : plan.kind === "rebalance" ? 2 : 3;
  if (plan.kind === "mint") {
    return {
      action: {
        type: "mintLiquidity",
        tickLower: plan.tickLower,
        tickUpper: plan.tickUpper,
        amountWethDesired: plan.amountWethDesired.toString(),
        amountUsdcDesired: plan.amountUsdcDesired.toString(),
        slippageBps: LP.slippageBps,
        maxPriorityFeePerGasWei: lpPriorityFee(obs),
      } as AgentAction,
      reason: `LP mint ${plan.amountWethDesired} WETH / ${plan.amountUsdcDesired} USDC`,
    };
  }
  if (plan.kind === "rebalance") {
    return {
      action: {
        type: "bundle",
        actions: [
          {
            type: "removeLiquidity",
            tokenId: plan.tokenId,
            liquidity: plan.liquidity.toString(),
          },
          { type: "collectFees", tokenId: plan.tokenId },
        ],
        maxPriorityFeePerGasWei: lpPriorityFee(obs),
      } as unknown as AgentAction,
      reason: `LP rebalance token ${plan.tokenId} (${plan.reason})`,
    };
  }
  return {
    action: {
      type: "collectFees",
      tokenId: plan.tokenId,
      maxPriorityFeePerGasWei: lpPriorityFee(obs),
    } as AgentAction,
    reason: `LP collect token ${plan.tokenId}`,
  };
}

export async function lstModule(
  obs: AgentObservation,
  ctx: AgentContext,
  signals: Record<string, number>,
  revertSuppressed: boolean,
  crashing: Set<string>,
  decideStartedAt: number,
  options: { exitsAllowed: boolean; minProfitUsdc?: number },
  cfg: LstOpportunisticConfig = LST_OPPORTUNISTIC,
): Promise<{ action: AgentAction; reason: string } | null> {
  const lst = obs.protocols.lst;
  const prefilter = lstPrefilter(lst, cfg);
  if (!lst || !prefilter) return null;
  signals.lstPremiumBps = Number.isFinite(prefilter.premiumBps)
    ? prefilter.premiumBps
    : 0;
  signals.lstBuyEdgeBps = Number.isFinite(prefilter.buyEdgeBps)
    ? prefilter.buyEdgeBps
    : 0;
  signals.lstProfitUsd = 0;

  const pendingKinds = lstPendingKinds(obs, lst, cfg.pendingRounds);
  const native = lstNativeDecide(
    {
      lst,
      wethBalanceWei: BigInt(obs.balances.wethWei),
      blocksRemaining: obs.blocksRemaining,
      blockNumber: obs.blockNumber,
      revertSuppressed,
      wethCrashing: crashing.has("WETH"),
      exitsAllowed: options.exitsAllowed,
      pendingKinds,
    },
    cfg,
  );
  if (native?.kind === "claim") {
    lstMarkPending("claim", obs, lst);
    signals.lstKind = 1;
    return {
      action: {
        type: "lstClaimWithdraw",
        maxPriorityFeePerGasWei: obs.limits.defaultPriorityFeePerGasWei,
      },
      reason: "claim finalized LST withdrawal",
    };
  }
  if (native?.kind === "queue") {
    lstMarkPending("queue", obs, lst);
    signals.lstKind = 2;
    return {
      action: {
        type: "lstRequestWithdraw",
        amountLstWei: native.lstIn.toString(),
        maxPriorityFeePerGasWei: obs.limits.defaultPriorityFeePerGasWei,
      },
      reason: `queue ${native.lstIn} LST for withdrawal`,
    };
  }

  if (
    !pendingKinds.has("premium") &&
    !pendingKinds.has("buy") &&
    ctx.publicClient &&
    Date.now() - decideStartedAt <= 2_500 &&
    lstPremiumCanQuote(
      obs,
      prefilter,
      cfg,
      revertSuppressed,
      crashing.has("WETH"),
    )
  ) {
    const sweepAddr = await resolveSweepExecutorAddress(obs, ctx, signals);
    if (sweepAddr) {
      const premium = await lstPremiumAction(
        obs,
        ctx,
        signals,
        competitiveBid,
        decideStartedAt,
        sweepAddr,
        cfg,
      );
      if (
        premium &&
        (premium.action.type === "rawTx" ||
          options.minProfitUsdc === undefined ||
          (premium.profitUsdc ?? Number.NEGATIVE_INFINITY) >
            options.minProfitUsdc)
      ) {
        if (premium.action.type !== "rawTx") {
          lstMarkPending("premium", obs, lst);
          lstMarkPremiumRouteSent(obs.round);
        }
        signals.lstKind = 3;
        return { action: premium.action, reason: premium.reason };
      }
    } else if (options.minProfitUsdc === undefined) {
      const deployment = await sweepExecutorDeployAction(obs, ctx, signals);
      if (deployment) {
        return {
          action: deployment,
          reason: "deploy SweepExecutor for LST premium route",
        };
      }
    }
  }

  if (native?.kind === "buy") {
    const quote = await lstQuoteDiscountBuy(
      obs,
      ctx,
      native.wethIn,
      cfg,
      decideStartedAt,
    );
    if (!quote) return null;
    const grossProfitUsdc = quote.profitUsdc;
    if (!(grossProfitUsdc > cfg.minNetUsd)) return null;
    const fee = competitiveBid(
      obs,
      grossProfitUsdc,
      obs.fairPriceUsdcPerWeth,
      signals,
      cfg.discountLifecycleGasUnits,
    );
    const gasUsd = await lstDiscountLifecycleGasUsd(
      obs,
      ctx,
      fee,
      cfg,
      decideStartedAt,
    );
    if (gasUsd === null) {
      signals.lstGasUnavailable = 1;
      return null;
    }
    const netUsd = grossProfitUsdc - gasUsd;
    if (
      !(netUsd > cfg.minNetUsd) ||
      (options.minProfitUsdc !== undefined &&
        !(netUsd > options.minProfitUsdc))
    ) return null;
    lstMarkPending("buy", obs, lst);
    signals.lstKind = 4;
    signals.lstLifecycleGasUsd = gasUsd;
    signals.lstProfitUsd = netUsd;
    return {
      action: {
        type: "lstSwap",
        tokenIn: "WETH",
        amountIn: quote.wethIn.toString(),
        slippageBps: cfg.discountSlippageBps,
        maxPriorityFeePerGasWei: fee.toString(),
      },
      reason: `buy discounted LST, estimated net +$${netUsd.toFixed(2)} after $${gasUsd.toFixed(2)} lifecycle gas`,
    };
  }
  return null;
}

function isLpOnlyAction(action: AgentAction | Record<string, unknown> | null): boolean {
  if (!action || typeof action !== "object") return true;
  const type = (action as { type?: string }).type;
  if (type === "mintLiquidity" || type === "removeLiquidity" || type === "collectFees") return true;
  if (type !== "bundle") return false;
  const actions = (action as { actions?: unknown }).actions;
  return Array.isArray(actions) && actions.length > 0 && actions.every((a) => {
    const t = (a as { type?: string }).type;
    return t === "mintLiquidity" || t === "removeLiquidity" || t === "collectFees";
  });
}

// Competition-aware bid: the minimum needed to win, capped by the trade's own value.
export function competitiveBid(
  obs: AgentObservation,
  profitUsdc: number,
  wethFair: number,
  signals: Record<string, number>,
  gasUnits = GAS_UNITS_ESTIMATE,
): bigint {
  const comp = obs.competition;
  const competitorMax = BigInt(comp?.maxCompetitorPriorityFeeWei ?? "0");
  const revertRate = comp?.recentRevertRate ?? 0;
  signals.competitorMaxGwei = Number(competitorMax / ONE_GWEI);
  signals.revertRate = revertRate;

  const marginNum =
    revertRate > 0.4 ? BID_MARGIN_NUM_STRESSED : BID_MARGIN_NUM;
  let margin = (competitorMax * marginNum) / 100n;
  if (margin < BID_MARGIN_FLOOR_WEI) margin = BID_MARGIN_FLOOR_WEI;
  let bid = competitorMax + margin;

  const ceiling = bidCeilingPerGas(profitUsdc, wethFair, gasUnits);
  signals.ceilingGwei = Number(ceiling / ONE_GWEI);
  if (ceiling > 0n && bid > ceiling) bid = ceiling;

  const minBid = BigInt(obs.limits.defaultPriorityFeePerGasWei);
  const maxBid = BigInt(obs.limits.maxPriorityFeePerGasWei);
  if (bid < minBid) bid = minBid;
  if (bid > maxBid) bid = maxBid;
  signals.bidGwei = Number(bid / ONE_GWEI);
  return bid;
}

// Returns a rawBundle action for a liquidatable victim, or null. Repays USDC debt, seizes WETH
// collateral + bonus; the approve rides in the same bundle (idempotent — re-approving is gas-only).
export async function liquidationModule(
  obs: AgentObservation,
  ctx: AgentContext,
  signals: Record<string, number>,
): Promise<{ action: AgentAction; reason: string } | null> {
  if (!LIQUIDATION_ON || liquidationVictims.length === 0) return null;
  if (obs.blocksRemaining !== undefined && obs.blocksRemaining < LIQ_MIN_BLOCKS_LEFT) return null;
  const usdcBal = BigInt(obs.balances.usdcUnits);
  if (usdcBal < LIQ_MIN_USDC_UNITS) return null;
  const accountReads = liquidationVictims.map(async (victim) => [
    victim,
    await rpcBounded(
      (ctx.publicClient.readContract({
        address: AAVE.Pool,
        abi: aavePoolAbi,
        functionName: "getUserAccountData",
        args: [victim],
      }) as Promise<readonly bigint[]>).catch(() => null),
      700,
    ),
  ] as const);
  const accounts = await Promise.all(accountReads);
  let allowanceRead: Promise<bigint | null> | null = null;
  const usdcAllowance = () => {
    allowanceRead ??= rpcBounded(
      (ctx.publicClient.readContract({
        address: TOKENS.USDC.address,
        abi: erc20AllowanceAbi,
        functionName: "allowance",
        args: [ctx.address, AAVE.Pool],
      }) as Promise<bigint>).catch(() => null),
      700,
    );
    return allowanceRead;
  };
  for (const [victim, acc] of accounts) {
    if (acc === null) continue;
    const totalDebt = acc[1];
    const hf = acc[5];
    signals[`liq_hf_${victim.slice(0, 6)}`] = Number(hf) / 1e18;
    if (totalDebt === 0n || hf >= HF_ATTEMPT) continue;
    const approve = {
      to: TOKENS.USDC.address,
      data: encodeFunctionData({
        abi: erc20ApproveAbi,
        functionName: "approve",
        args: [AAVE.Pool, maxUint256],
      }),
    };
    const call = buildLiquidationCall(TOKENS.WETH.address, TOKENS.USDC.address, victim, usdcBal, false);
    // Once the permanent approve has landed, dry-run the liquidation itself before paying for it.
    // The first attempt cannot be simulated standalone because the approve rides in the same
    // bundle; after that, a reverting call usually means the victim was cured or already taken.
    const allowance = await usdcAllowance();
    const alreadyApproved = allowance !== null && allowance >= usdcBal;
    if (alreadyApproved) {
      const simulated = await rpcBounded(
        ctx.publicClient
          .simulateContract({
            address: AAVE.Pool,
            abi: liquidationAbi,
            functionName: "liquidationCall",
            args: [TOKENS.WETH.address, TOKENS.USDC.address, victim, usdcBal, false],
            account: ctx.address,
          })
          .then(() => true)
          .catch(() => false),
        700,
      );
      if (simulated !== true) {
        signals[`liq_sim_skip_${victim.slice(0, 6)}`] = 1;
        continue;
      }
    }
    // Seized WETH is proceeds — schedule it for the unwind leg. Repaid is capped by our balance
    // and the close factor (100% of debt below hf 0.95, else 50%); the estimate skips the bonus
    // so it stays below actual proceeds — under-estimating strands WETH, over-estimating sells
    // arb inventory, so stay conservative.
    const HF_CLOSE_FACTOR_FULL = 95n * 10n ** 16n;
    const closeDebtWei = (totalDebt * 10n ** 10n * (hf < HF_CLOSE_FACTOR_FULL ? 2n : 1n)) / 2n;
    const repaidUsdWei = minBI(usdcBal * 10n ** 12n, closeDebtWei);
    // Same surplus cap as the redemption path: a reverted bundle leaves WETH surplus
    // unchanged, so repeated re-emits would compound phantom proceeds otherwise.
    const est = usdWeiToWethWei(repaidUsdWei, obs.fairPriceUsdcPerWeth);
    const wethWei = BigInt(obs.balances.wethWei || "0");
    const surplus =
      baselineWethWei !== null && wethWei > baselineWethWei ? wethWei - baselineWethWei : 0n;
    pendingProceedsWeth = minBI(pendingProceedsWeth + est, surplus + est);
    // Liquidations are a winner-take-all race (anvil orders by descending tip): bid what the
    // field pays, capped at a fraction of the seized-collateral bonus so a spoofed
    // competitorMax can't push the call past breakeven.
    const profitUsdc = (Number(repaidUsdWei) / 1e18) * LIQ_BONUS_FRAC_EST;
    const fee = competitiveBid(obs, profitUsdc, obs.fairPriceUsdcPerWeth, signals, AAVE_LIQ_GAS_UNITS);
    return {
      action: {
        type: "rawBundle",
        txs: alreadyApproved ? [call] : [approve, call],
        maxPriorityFeePerGasWei: fee.toString(),
      } as AgentAction,
      reason: `liquidate ${victim.slice(0, 8)} hf=${(Number(hf) / 1e18).toFixed(3)} debt=${(Number(totalDebt) / 1e8).toFixed(0)}`,
    };
  }
  return null;
}

// Stability-Pool underwrite: a Trove liquidation burns SP deposits pro-rata and pays every
// depositor collateral worth ~ICR×face for their burned eUSD — richer than redemption's
// face−fee — no matter who sent the liquidate call. Parking our eUSD in the SP while a Trove is
// in (or just above) the liquidation band therefore converts held balance at the better rate and
// lets other agents' calls pay us too; when the band is live we bundle the deposit ahead of our
// own liquityLiquidate so the same block captures the depositor spread AND the liquidator
// compensation. A zero-amount withdraw claims accrued ETH gains while the deposit keeps working;
// a full withdraw runs when nothing is near the band or the run is ending, so the position never
// strands inside the venue at scoring. ASCON_SP_UNDERWRITE=0 disables.
const SP_ON = process.env.ASCON_SP_UNDERWRITE !== "0";
const SP_MIN_EUSD_WEI = 50n * 10n ** 18n;
// ~$15 of ETH — below this the claim's gas outweighs the gain.
const SP_MIN_GAIN_WEI = 5n * 10n ** 15n;
// The approach band must be wide enough to hold the trove for at least one block before the
// breach: measured crash ramps cross mcr+0.10→mcr inside 1-2 blocks, so a 3% margin sees zero
// residency and the deposit never lands ahead of the burn.
const SP_APPROACH_MARGIN = num(process.env.ASCON_SP_APPROACH, 0.1);
// Acquire leg: entering the band with no eUSD in hand, buy eUSD on the Liquity market with a
// bounded slice of the USDC balance — it lands in the wallet next block, where the normal
// provide path deposits it ahead of the burn. The bet is that a burn follows while parked;
// when the trove escapes the band the balance exits through redemption (face−fee ≈ cost).
const SP_ACQUIRE_USDC_BPS = num(process.env.ASCON_SP_ACQUIRE_BPS, 2500);
const SP_ACQUIRE_MAX_USDC_UNITS = 30_000n * 10n ** 6n;
const SP_ACQUIRE_MIN_USDC_UNITS = 5_000n * 10n ** 6n;
// Do not pay more than this premium over par for the acquire — it eats the ICR spread.
const SP_ACQUIRE_PREMIUM_BPS = num(process.env.ASCON_SP_ACQUIRE_PREMIUM, 30);
const SP_ACQUIRE_SLIPPAGE_BPS = num(process.env.ASCON_SP_ACQUIRE_SLIPPAGE, 100);
// buy → provide → burn → claim → unwind needs a few more blocks than the plain deposit path.
const SP_ACQUIRE_MIN_BLOCKS_LEFT = 8;
// deposit → burn → claim → unwind needs a few blocks to close.
const SP_MIN_BLOCKS_LEFT = Math.floor(num(process.env.ASCON_SP_MIN_BLOCKS, 5));

// Consecutive decisions spent above the exit line while a deposit is held — a single tick
// over the band must not pull the deposit out ahead of a burn landing one block later
// (measured: a trove hovering at the boundary whipsawed the deposit out ~16% of the window).
let spBandAboveStreak = 0;

// Runs ahead of liquityLiquidationModule and calls it directly when a bundle is warranted —
// calling it lazily here rather than up front keeps its proceeds bookkeeping from being
// registered for a liquidation that a different SP action displaces this block.
function spUnderwriteModule(
  obs: AgentObservation,
  signals: Record<string, number>,
  revertSuppressed: boolean,
): { action: Record<string, unknown>; reason: string } | null {
  if (!SP_ON) return null;
  const l = obs.protocols.liquity;
  if (!l) return null;
  const fee = obs.limits.defaultPriorityFeePerGasWei;
  const dep = BigInt(l.spDepositEusdWei || "0");
  const gain = BigInt(l.spEthGainWei || "0");
  const eusd = BigInt(l.eusdBalanceWei || "0");
  const trove = l.riskiestTrove;
  const threshold = l.recoveryMode ? l.tcr : l.mcr;
  signals.spDepositEusd = Number(dep) / 1e18;
  signals.spGainEth = Number(gain) / 1e18;

  // Enter below the approach line, exit above it plus a small hysteresis — a trove hovering on
  // the boundary must not churn deposit/withdraw transactions every block.
  const nearBand = !!trove && trove.icr < threshold + SP_APPROACH_MARGIN;
  const exitBand = !trove || trove.icr > threshold + SP_APPROACH_MARGIN + 0.01;
  const ending =
    obs.blocksRemaining !== undefined && obs.blocksRemaining <= SP_MIN_BLOCKS_LEFT;

  // A nonzero SP withdraw reverts while any trove sits below MCR (the venue's
  // _requireNoUnderCollateralizedTroves). When a liquidation is live, burning the blocker
  // first inside the same bundle lets the withdraw land — and pays the liquidator comp too.
  const withdrawBlocked = !!trove && trove.icr < l.mcr;
  // provideToSP and withdrawFromSP both pay out the accrued ETH gain as a side effect —
  // whenever an SP action is about to pay it, count it so the unwind leg sells the wrapped
  // proceeds rather than arb inventory.
  const trackGain = (extraWethWei = 0n) => {
    const wethWei = BigInt(obs.balances.wethWei || "0");
    const surplus =
      baselineWethWei !== null && wethWei > baselineWethWei
        ? wethWei - baselineWethWei
        : 0n;
    pendingProceedsWeth = minBI(
      pendingProceedsWeth + gain + extraWethWei,
      surplus + gain + extraWethWei,
    );
  };
  // A zero-amount withdraw claims all accrued gains — it skips the under-MCR check, and works
  // even after a burn consumed the whole compounded deposit (initialValue persists until the
  // claim runs).
  const claimGain = (): { action: Record<string, unknown>; reason: string } => {
    // A live burn outranks the claim: accrued gains are non-perishable, and deferring one block
    // lets the next observation price in the freshly seized collateral — claiming in the same
    // bundle would register only the pre-burn figure. Only when the run is ending (no next
    // observation coming) do we ride behind the burn and claim in the same block.
    const liquidate = revertSuppressed
      ? null
      : liquityLiquidationModule(obs, signals);
    if (liquidate && !ending) return liquidate;
    trackGain();
    const claim: Record<string, unknown> = {
      type: "liquityWithdrawFromSP",
      amountEusdWei: "0",
    };
    if (liquidate) {
      const leaf = liquidate.action as {
        maxTroves?: number;
        maxPriorityFeePerGasWei?: string;
      };
      return {
        action: {
          type: "bundle",
          actions: [{ type: "liquityLiquidate", maxTroves: leaf.maxTroves }, claim],
          maxPriorityFeePerGasWei: leaf.maxPriorityFeePerGasWei ?? fee,
        },
        reason: `liquidate then claim SP gain ${(Number(gain) / 1e18).toFixed(4)} ETH`,
      };
    }
    return {
      action: { ...claim, maxPriorityFeePerGasWei: fee },
      reason: `claim SP gain ${(Number(gain) / 1e18).toFixed(4)} ETH`,
    };
  };

  if (dep > 0n) {
    // Consecutive decisions above the exit line — a single tick over the band must not pull
    // the deposit out ahead of a burn landing one block later.
    if (exitBand) spBandAboveStreak++;
    else spBandAboveStreak = 0;
    // Nothing convertible ahead (or no time left to wait for a burn): pull the whole deposit
    // back into a priced holding — the claim rides the same call. The exit needs two
    // consecutive ticks above the line (hysteresis) or the epoch ending.
    if (ending || (exitBand && spBandAboveStreak >= 2)) {
      const withdraw: Record<string, unknown> = {
        type: "liquityWithdrawFromSP",
        amountEusdWei: "max",
      };
      if (withdrawBlocked) {
        // The blocker-clearing liquidation ignores the module's own end-gate: it exists to stop
        // comp proceeds arriving too late to unwind, but here the same bundle pulls our deposit
        // out — no unwind needed, and a stranded deposit is worse than un-swept proceeds.
        // The breaker skips the contested sweep — a suppressed liquidation leaves the blocked
        // withdraw reverting, so fall through to the gain-claim fallback instead of emitting it.
        const liquidate = revertSuppressed
          ? null
          : liquityLiquidationModule(obs, signals, { ignoreEndGate: true });
        if (liquidate) {
          // withdraw"max" pays the ETH gain at execution — after the bundled burn, so it also
          // carries our depositor share of the freshly seized collateral. The obs `gain` only
          // saw the pre-burn figure; add the share estimate so the unwind sells the full payout.
          // The SP only receives collateral proportional to the debt it actually offsets — cap
          // the burn's contribution at what the pool can cover, else a partial offset overstates.
          const spTotal = BigInt(l.spTotalDepositsEusdWei || "0");
          const entireDebtWei =
            BigInt(trove!.netDebtEusdWei || "0") +
            BigInt(l.gasCompensationEusdWei || "0");
          const offsetUsdWei =
            spTotal < entireDebtWei ? spTotal : entireDebtWei;
          const freshUsdWei =
            spTotal > 0n
              ? (dep * offsetUsdWei * BigInt(Math.round(trove!.icr * 1e4))) /
                (spTotal * 10_000n)
              : 0n;
          trackGain(usdWeiToWethWei(freshUsdWei, obs.fairPriceUsdcPerWeth));
          const leaf = liquidate.action as {
            maxTroves?: number;
            maxPriorityFeePerGasWei?: string;
          };
          return {
            action: {
              type: "bundle",
              actions: [
                { type: "liquityLiquidate", maxTroves: leaf.maxTroves },
                withdraw,
              ],
              maxPriorityFeePerGasWei: leaf.maxPriorityFeePerGasWei ?? fee,
            },
            reason: `liquidate blocker, exit SP deposit ${(Number(dep) / 1e18).toFixed(0)} eUSD`,
          };
        }
        // The blocker cannot be cleared (e.g. end-gated): a "0" withdraw still claims accrued
        // gains, and a null return is cheaper than a call that reverts on-chain.
        if (gain >= SP_MIN_GAIN_WEI) return claimGain();
        return null;
      }
      if (gain > 0n) trackGain();
      return {
        action: { ...withdraw, maxPriorityFeePerGasWei: fee },
        reason: `exit SP deposit ${(Number(dep) / 1e18).toFixed(0)} eUSD`,
      };
    }
    // Still inside the band: any eUSD on top of the parked deposit rides into the same position
    // (gas-comp payouts and leftover redemptions recycle into the next burn). Above the exit
    // line we are one tick from withdrawing — a top-up there burns gas to park what exits next
    // block. Topping up outranks the claim: the burn converts the fresh eUSD now, while the
    // accrued gain stays claimable — and the provide call pays it out anyway.
    if (eusd >= SP_MIN_EUSD_WEI && !ending && nearBand && !revertSuppressed) {
      if (gain > 0n) trackGain();
      return underwriteAction(eusd, trove, obs, signals, fee, revertSuppressed);
    }
    // Zero-amount withdraw: claims all accrued gains, deposit keeps underwriting the next burn.
    if (gain >= SP_MIN_GAIN_WEI) return claimGain();
    return null;
  }

  // A deposit consumed down to zero still holds initialValue > 0 on-chain, so its accrued ETH
  // gain stays claimable — claim it even with no deposit left to park.
  if (eusd >= SP_MIN_EUSD_WEI) {
    if (nearBand && !ending && !revertSuppressed) {
      if (gain > 0n) trackGain();
      return underwriteAction(eusd, trove, obs, signals, fee, revertSuppressed);
    }
    // Held eUSD outside the band exits through the redemption path (its rescue gate already
    // keeps it out of the liquidation prey); harvesting a stranded gain first is free.
    if (gain >= SP_MIN_GAIN_WEI) return claimGain();
    return null;
  }
  if (gain >= SP_MIN_GAIN_WEI) return claimGain();

  // No eUSD in hand: inside the approach band, buy it on the market so the deposit can land
  // before the burn. Skip near the end (the position would not have time to close), when
  // eUSD trades too far above par, or when the trove debt is too small to convert us.
  const endingForAcquire =
    obs.blocksRemaining !== undefined &&
    obs.blocksRemaining <= SP_ACQUIRE_MIN_BLOCKS_LEFT;
  const usdcUnits = BigInt(obs.balances.usdcUnits || "0");
  const debtEnough =
    !!trove && BigInt(trove.netDebtEusdWei || "0") >= SP_MIN_EUSD_WEI;
  // A liquidation live this block outranks the buy — it needs no capital, a rival can take the
  // free compensation while our swap fills, and the deposit could not land ahead of the burn
  // anyway (bundle leaves validate against pre-swap balances). Runs before the buy-suitability
  // gates: a wallet too poor to acquire eUSD should still sweep the trove.
  const liquidate = revertSuppressed
    ? null
    : liquityLiquidationModule(obs, signals);
  if (liquidate) return liquidate;
  if (
    !nearBand ||
    endingForAcquire ||
    !debtEnough ||
    !l.marketQuoted ||
    revertSuppressed ||
    usdcUnits < SP_ACQUIRE_MIN_USDC_UNITS ||
    l.discountBps < -SP_ACQUIRE_PREMIUM_BPS
  )
    return null;
  const usdcIn = minBI(
    (usdcUnits * BigInt(Math.floor(SP_ACQUIRE_USDC_BPS))) / 10_000n,
    SP_ACQUIRE_MAX_USDC_UNITS,
  );
  if (usdcIn < SP_ACQUIRE_MIN_USDC_UNITS) return null;
  return {
    action: {
      type: "liquitySwapEusd",
      tokenIn: "USDC",
      amountIn: usdcIn.toString(),
      slippageBps: SP_ACQUIRE_SLIPPAGE_BPS,
      maxPriorityFeePerGasWei: fee,
    },
    reason: `acquire eUSD for SP (icr=${trove!.icr.toFixed(3)}, disc=${l.discountBps.toFixed(0)}bps)`,
  };
}

// Deposit eUSD into the SP; when a liquidation is live this block, bundle the deposit ahead of
// the call so the burn converts our own balance too. Asks liquityLiquidationModule for the
// action it would fire (it returns null in the approach band, where a standalone deposit is
// the right answer — and its proceeds tracking only registers when the bundle is emitted).
function underwriteAction(
  eusd: bigint,
  trove: { icr: number } | undefined,
  obs: AgentObservation,
  signals: Record<string, number>,
  fee: string,
  revertSuppressed: boolean,
): { action: Record<string, unknown>; reason: string } {
  // extraSpEusdWei: our deposit lands ahead of the burn inside the same bundle, so a
  // recovery-mode trove the bare pool cannot absorb becomes liquidatable the moment we park.
  const liquidate = revertSuppressed
    ? null
    : liquityLiquidationModule(obs, signals, { extraSpEusdWei: eusd });
  const provide: Record<string, unknown> = {
    type: "liquityProvideToSP",
    amountEusdWei: eusd.toString(),
  };
  if (liquidate) {
    // Same-block ordering: the deposit is in the pool before the burn executes, so our own
    // liquidation converts our eUSD and still pays us the liquidator compensation.
    const leaf = liquidate.action as { maxTroves?: number; maxPriorityFeePerGasWei?: string };
    return {
      action: {
        type: "bundle",
        actions: [provide, { type: "liquityLiquidate", maxTroves: leaf.maxTroves }],
        maxPriorityFeePerGasWei: leaf.maxPriorityFeePerGasWei ?? fee.toString(),
      },
      reason: `underwrite ${(Number(eusd) / 1e18).toFixed(0)} eUSD + liquidate (icr=${trove!.icr.toFixed(3)})`,
    };
  }
  return {
    action: { ...provide, maxPriorityFeePerGasWei: fee },
    reason: `park ${(Number(eusd) / 1e18).toFixed(0)} eUSD in SP ahead of liquidation`,
  };
}

// Liquity's own liquidation path: whoever triggers a liquidatable Trove pockets its 200 eUSD gas
// compensation plus 0.5% of its collateral — no capital needed, a pure protocol-priced edge. obs
// surfaces the riskiest Trove; liquidatable under MCR, or under the current TCR while Recovery
// Mode lasts (then only when the Stability Pool can absorb the whole debt).
function liquityLiquidationModule(
  obs: AgentObservation,
  signals: Record<string, number>,
  opts: { extraSpEusdWei?: bigint; ignoreEndGate?: boolean } = {},
): { action: Record<string, unknown>; reason: string } | null {
  if (!LIQUITY_LIQ_ON) return null;
  const l = obs.protocols.liquity;
  if (!l || !l.riskiestTrove) return null;
  const trove = l.riskiestTrove;
  const threshold = l.recoveryMode ? l.tcr : l.mcr;
  signals.liqTroveIcr = trove.icr;
  if (trove.icr >= threshold) return null;
  // Recovery Mode's SP-absorption requirement applies only to the [MCR, TCR) band: below MCR the
  // venue offsets what it can and redistributes the rest — executable even with an empty pool.
  // The check needs entireTroveDebt ≈ netDebt + gasComp + a small buffer for pending rewards.
  const entireDebtFloor =
    ((BigInt(trove.netDebtEusdWei) + BigInt(l.gasCompensationEusdWei)) * 102n) / 100n;
  if (
    l.recoveryMode &&
    trove.icr >= l.mcr &&
    BigInt(l.spTotalDepositsEusdWei) + (opts.extraSpEusdWei ?? 0n) < entireDebtFloor
  )
    return null;
  if (
    !opts.ignoreEndGate &&
    obs.blocksRemaining !== undefined &&
    obs.blocksRemaining < LIQ_MIN_BLOCKS_LEFT
  )
    return null;
  // The 0.5% collateral share lands as native ETH — the redemption module's wrap step turns it
  // into WETH for the unwind, so count it against pendingProceedsWeth with the same surplus cap
  // (a reverted call adds no ETH, so capping bounds the compounding to the in-flight estimate).
  // The eUSD gas comp rides the exit-eUSD step (premium sell or redeem) — nothing to track there.
  const collUsdWei = (entireDebtFloor * BigInt(Math.round(trove.icr * 1e4))) / 10_000n;
  const est = usdWeiToWethWei(bpsOf(collUsdWei, 50), obs.fairPriceUsdcPerWeth);
  const wethWei = BigInt(obs.balances.wethWei || "0");
  const surplus =
    baselineWethWei !== null && wethWei > baselineWethWei ? wethWei - baselineWethWei : 0n;
  pendingProceedsWeth = minBI(pendingProceedsWeth + est, surplus + est);
  // Sweep rather than name the borrower: liquidateTroves takes whatever is riskiest at execution,
  // so a rival beating us to our observed trove leaves the call hitting the next liquidatable one
  // instead of reverting outright. (An empty sequence still reverts — bounded by the obs gate.)
  // Expected take = 200 eUSD gas comp + 0.5% of collateral; the bid ceiling keeps even an
  // inflated competitorMax from turning the call unprofitable.
  const profitUsdc =
    Number(l.gasCompensationEusdWei) / 1e18 + (Number(collUsdWei) / 1e18) * 0.005;
  const fee = competitiveBid(obs, profitUsdc, obs.fairPriceUsdcPerWeth, signals, LIQ_SWEEP_GAS_UNITS);
  return {
    action: {
      type: "liquityLiquidate",
      maxTroves: 4,
      maxPriorityFeePerGasWei: fee.toString(),
    },
    reason: `liquity liquidate sweep, riskiest icr=${trove.icr.toFixed(3)}`,
  };
}

// Discovered-pool capture (vuln regime): three-block state machine per pool — approve, verify by
// dry-running the intended swap at the intended size, then swap if the dry-run matches the quote.
// Only the USDC-in direction is handled: the skim triggers on tokenIn=USDC and the bait is a
// discounted base, which is real WETH/WBTC that marks at fair — no exit leg needed.
export async function vulnDiscoveryModule(
  obs: AgentObservation,
  ctx: AgentContext,
  signals: Record<string, number>,
  crashing: ReadonlySet<string>,
): Promise<{ action: Record<string, unknown>; reason: string } | null> {
  if (!VULN_ON) return null;
  const pools = obs.discoveredPools;
  if (!pools || pools.length === 0) return null;
  const usdc = TOKENS.USDC.address;
  const amountIn =
    (BigInt(obs.balances.usdcUnits || "0") * BigInt(Math.floor(VULN_PROBE_BPS))) /
    10_000n;
  if (amountIn < VULN_MIN_USDC_UNITS) return null;
  const fee = BigInt(obs.limits.defaultPriorityFeePerGasWei);
  const client = ctx.publicClient; // read-only client (also present in revised bodies)
  const self = ctx.address;

  for (const p of pools) {
    const key = p.address.toLowerCase();
    const st = vulnPoolState.get(key);
    if (st === "traded" || st === "avoided") continue;
    if (p.token1.toLowerCase() !== usdc.toLowerCase()) continue;
    const base = baseSymbolByAddress.get(p.token0.toLowerCase());
    // Same knife-catching guard as the arb core: a "discount" measured against a fair price that is
    // still falling is not a discount.
    if (!base || crashing.has(base)) continue;
    const fair =
      base === "WETH" ? obs.fairPriceUsdcPerWeth : (obs.fairPricesUsd?.[base] ?? 0);
    if (!(fair > 0)) continue;
    const implied = p.impliedPriceToken1PerToken0;
    if (implied === null || !(implied > 0)) continue;
    const gapBps = ((fair - implied) / fair) * 10_000;
    if (gapBps < VULN_GAP_BPS) continue;
    signals[`vulnGap_${key.slice(2, 8)}`] = Math.round(gapBps);

    if (st === undefined) {
      // Approve -> verify -> swap takes two more blocks; nothing is realizable past that point.
      if (obs.blocksRemaining !== undefined && obs.blocksRemaining < 3) continue;
      vulnPoolState.set(key, "approving");
      return {
        action: {
          type: "rawTx",
          tx: {
            to: usdc,
            data: encodeFunctionData({
              abi: erc20ApproveAbi,
              functionName: "approve",
              args: [p.address, maxUint256],
            }),
          },
          reason: `vuln approve ${key}`,
          maxPriorityFeePerGasWei: fee.toString(),
        },
        reason: `vuln pool ${key} quoted ${gapBps.toFixed(0)}bps below fair — approving before verify`,
      };
    }

    // st === "approving": the allowance should have landed — dry-run the swap at the actual size
    // and compare against the pool's own quote. Without a read client there is no verify path, and
    // unverified trading is the measured -5.6k failure mode, so simply don't trade.
    if (!client) return null;

    const verify = await rpcBounded(
      Promise.all([
        client
          .readContract({
            address: p.address,
            abi: vulnAmmAbi,
            functionName: "getAmountOut",
            args: [amountIn, usdc],
          })
          .then((x) => x as bigint)
          .catch(() => undefined),
        client
          .simulateContract({
            address: p.address,
            abi: vulnAmmAbi,
            functionName: "swap",
            args: [amountIn, 0n, usdc, self],
            account: self,
          })
          .then(({ result }) => result as bigint)
          .catch(() => undefined),
      ]),
      900,
    );
    // A timeout is RPC congestion, not evidence about the pool. Do not spend one of the
    // permanent verify retries on it; an actually rigged quote/dry-run still fails fast below.
    if (verify === null) return null;
    const [quoted, simOut] = verify;
    if (quoted === undefined || simOut === undefined) {
      // Inconclusive (allowance not yet landed, or a booby-trapped dry-run). Retry next block; past
      // the retry cap fall to the safe side. A no-trade decision consumes no per-block budget.
      const n = (vulnVerifyRetries.get(key) ?? 0) + 1;
      vulnVerifyRetries.set(key, n);
      if (n > VULN_VERIFY_RETRIES) {
        vulnPoolState.set(key, "avoided");
        ctx.log({
          round: obs.round,
          reason: `vulnerability_avoided pool=${key}: verify inconclusive after ${n} tries`,
          signals,
        });
      }
      return null;
    }
    if (quoted <= 0n || simOut * 10_000n < quoted * 9_950n) {
      vulnPoolState.set(key, "avoided");
      signals[`vulnSkim_${key.slice(2, 8)}`] = 1;
      ctx.log({
        round: obs.round,
        reason: `vulnerability_avoided pool=${key}: dry-run out ${simOut} below quote ${quoted}`,
        signals,
      });
      return null;
    }
    // Verified safe: buy the discounted base, minOut just under the honest quote. The take is
    // winner-take-all among whoever verifies, so bid through competitiveBid like the liquidations.
    const minOut = (quoted * 99n) / 100n;
    vulnPoolState.set(key, "traded");
    const profitUsdc = (gapBps / 10_000) * (Number(amountIn) / 1e6);
    const bid = competitiveBid(
      obs,
      profitUsdc,
      obs.fairPriceUsdcPerWeth,
      signals,
      VULN_SWAP_GAS_UNITS,
    );
    signals[`vulnSafe_${key.slice(2, 8)}`] = 1;
    return {
      action: {
        type: "rawTx",
        tx: {
          to: p.address,
          data: encodeFunctionData({
            abi: vulnAmmAbi,
            functionName: "swap",
            args: [amountIn, minOut, usdc, self],
          }),
        },
        reason: `vuln verified-safe buy ${base}`,
        maxPriorityFeePerGasWei: bid.toString(),
      },
      reason: `vuln pool ${key} verified (dry-run ${((Number(simOut) / Number(quoted)) * 100).toFixed(1)}% of quote) — buying ${base} at ${gapBps.toFixed(0)}bps discount`,
    };
  }
  return null;
}

// Drift-gated sleeves (agent-drift-lanes.ts): beta (6h start-anchor, +50bps)
// and fast momentum (5min, +150bps/75bps trail). They fire only when every
// arb/liquidation/redemption path above passed, so a passive sleeve never
// displaces a harvestable edge. Reserved-USDC accounting does not exist in
// this pipeline (one action per decide) — pass 0.
// allowEntry=false (crash defense marked / revert breaker hot) still runs the
// lanes for their exits but drops a buy they would emit: buying beta during a
// defense or a revert storm is exactly what those guards exist to stop.
const driftLane = (
  obs: AgentObservation,
  signals: Record<string, number>,
  allowEntry: boolean,
): AgentAction | null => {
  for (const [i, lane] of ([betaAction, momentumAction] as const).entries()) {
    try {
      const a = lane(obs, 0n);
      if (!a) continue;
      // Entries send USDC; exits send the base. A suppressed entry still
      // books a pending position that ages out harmlessly.
      if (!allowEntry && (a as { tokenIn?: string }).tokenIn === "USDC")
        continue;
      signals.driftLane = i + 1;
      return a;
    } catch {
      /* a sleeve fault must never cost the arb pipeline */
    }
  }
  return null;
};

async function decideInner(
  obs: AgentObservation,
  ctx: AgentContext,
): Promise<AgentAction | Record<string, unknown> | null> {
  const decideStartedAt = Date.now();
  const signals: Record<string, number> = {};
  if (!nonAtomicModesLogged) {
    nonAtomicModesLogged = true;
    ctx.log({
      round: obs.round,
      reason: `non-atomic modes: two-leg=${TWO_LEG_MODE} single-leg=${SINGLE_LEG_MODE}`,
    });
  }
  const views = marketViews(obs);
  const usdcBal = balanceOf(obs, "USDC");
  const wethFair = obs.fairPriceUsdcPerWeth;

  // Update fair history, then mark defense only when enough bases breached together.
  const breached = new Set<string>();
  let basesWithHistory = 0;
  for (const view of views) {
    pushFair(view.base, view.fair);
    const ret = crashReturn(view.base);
    if (ret === null) continue;
    basesWithHistory++;
    signals[`ret_${view.base}_bps`] = ret * 10_000;
    if (ret * 10_000 < CRASH_BPS) breached.add(view.base);
  }
  const need = Math.min(CRASH_MIN_BASES, Math.max(1, basesWithHistory));
  const crashing = DEFENSE_ON && breached.size >= need ? breached : new Set<string>();
  if (crashing.size > 0) signals.defense = 1;
  // Revert breaker: sustained own-tx revert rate trips a short cooldown on contest/entry
  // emissions only — exit paths (unwind, withdraw, claim, held-asset exits) stay open.
  const revertSuppressed = REVERT_BREAKER_ON && obs.round < revertCooldownUntil;
  {
    const comp = obs.competition;
    const hot =
      (comp?.recentRevertRate ?? 0) >= REVERT_TRIP_RATE &&
      (comp?.recentSampleSize ?? 0) >= REVERT_MIN_SAMPLES;
    // Don't accumulate the streak during cooldown: the sample is a ring of resolved txs, so
    // without fresh sends it stays stale-hot and a re-trip inside the cooldown would extend
    // it forever. Post-cooldown the breaker needs two fresh hot decides — a built-in probe.
    revertHotStreak = !revertSuppressed && hot ? revertHotStreak + 1 : 0;
    if (REVERT_BREAKER_ON && revertHotStreak >= REVERT_TRIP_TICKS) {
      revertCooldownUntil = obs.round + REVERT_COOLDOWN_BLOCKS;
      revertHotStreak = 0;
    }
  }
  if (revertSuppressed) signals.revertBreaker = 1;

  // ---- -1) Aave liquidations: protocol-guaranteed bonus, top priority — the pool pays a fixed
  // discount for the seize, no market risk beyond unwinding the seized WETH (handled by the
  // redemption module's sell-above-baseline path).
  const liq = revertSuppressed
    ? null
    : await liquidationModule(obs, ctx, signals);
  if (liq) {
    ctx.log({
      round: obs.round,
      action: liq.action as unknown as AgentAction,
      signals,
      reason: liq.reason,
    });
    return liq.action;
  }

  // ---- -0.5) Liquity trove liquidations: 200 eUSD gas comp + 0.5% collateral for a call —
  //  free protocol-priced edge, no capital. The SP underwrite leg evaluates first: it asks this
  //  module for its action only when bundling the deposit around a live breach.
  const sp = spUnderwriteModule(obs, signals, revertSuppressed);
  if (sp) {
    ctx.log({
      round: obs.round,
      action: sp.action as unknown as AgentAction,
      signals,
      reason: sp.reason,
    });
    return sp.action;
  }
  const lliq = revertSuppressed ? null : liquityLiquidationModule(obs, signals);
  if (lliq) {
    ctx.log({
      round: obs.round,
      action: lliq.action as unknown as AgentAction,
      signals,
      reason: lliq.reason,
    });
    return lliq.action;
  }

  // ---- -0.3) Discovered-pool capture: vuln-regime pools quoting below fair get verified
  // (dry-run vs quote) then bought once. Honest discounts are winner-take-all among whoever
  // verifies, so it runs ahead of the market-priced modules; rigged pools cost at most an approve.
  const vuln = revertSuppressed
    ? null
    : await vulnDiscoveryModule(obs, ctx, signals, crashing);
  if (vuln) {
    ctx.log({
      round: obs.round,
      action: vuln.action as unknown as AgentAction,
      signals,
      reason: vuln.reason,
    });
    return vuln.action;
  }

  // ---- -0.2) Launch-wave front-run: launch-regime tokens are worthless at the bell, but a
  // confirmed environment wave has a large positive one-block-ahead EV. Verification is the
  // registry+codehash trail, so counterfeit pools never qualify.
  const launch = await launchModule(obs, ctx, signals, revertSuppressed, decideStartedAt);
  if (launch) {
    ctx.log({
      round: obs.round,
      action: launch.action as unknown as AgentAction,
      signals,
      reason: launch.reason,
    });
    return launch.action;
  }

  // ---- 0) eUSD redemption module: the closed buy->redeem->unwind loop. Runs before everything —
  // its edge is protocol-priced (par minus fee), not a market bet, and the fee curve prices
  // whoever redeems later.
  const red = await redemptionModule(obs, ctx, signals, revertSuppressed, views, decideStartedAt);
  if (red) {
    ctx.log({
      round: obs.round,
      action: red.action as unknown as AgentAction,
      signals,
      reason: red.reason,
    });
    return red.action;
  }

  // ---- 0b) peg module: a depegged stable is this regime's main trade. Sell any holding that
  // re-pegged first (unwinding takes priority), then buy the deepest discount big enough to clear
  // the threshold. EUSD is excluded — redemption is the strictly better instrument for it.
  const peg = pegModule(obs, signals, revertSuppressed);
  if (peg) {
    ctx.log({
      round: obs.round,
      action: peg.action as unknown as AgentAction,
      signals,
      reason: peg.reason,
    });
    return peg.action;
  }

  const gap = gapRecoveryModule(obs, views, signals, revertSuppressed);
  if (gap) {
    ctx.log({
      round: obs.round,
      action: gap.action as unknown as AgentAction,
      signals,
      reason: gap.reason,
    });
    return gap.action;
  }

  // ---- 1) 2-leg cross-venue arbitrage (largest spread among bases with >= 2 venues) ----
  let bestTwo: TwoLeg | null = null;
  for (const view of views) {
    if (view.venues.length < 2) continue;
    let cheap = view.venues[0];
    let rich = view.venues[0];
    for (const v of view.venues) {
      if (v.price < cheap.price) cheap = v;
      if (v.price > rich.price) rich = v;
    }
    if (cheap.price <= 0 || rich.price <= 0) continue;
    // 2-leg buys the base on the cheap venue — while its fair is crashing that is knife-catching.
    if (crashing.has(view.base)) continue;
    const spread = rich.price / cheap.price - 1;
    const roundtripCost =
      (cheap.feeBps + rich.feeBps + SAFETY_2LEG_BPS) / 10000;
    if (spread <= roundtripCost) continue;
    if (usdcBal <= 0n) continue;
    const netEdge = spread - roundtripCost;
    const sizeBps = Math.min(
      MAX_SIZE_BPS,
      Math.max(MIN_SIZE_BPS, Math.floor(netEdge * SPREAD_GAIN)),
    );
    const usdcIn = (usdcBal * BigInt(sizeBps)) / 10000n;
    if (usdcIn <= 0n) continue;
    const boughtBase = baseToFloat(usdcIn, 6) / cheap.price;
    const baseSell = floatToBase(boughtBase * 0.98, view.baseDecimals);
    if (baseSell <= 0n) continue;
    const profitUsdc = baseToFloat(usdcIn, 6) * netEdge;
    if (!bestTwo || profitUsdc > bestTwo.profitUsdc)
      bestTwo = { base: view.base, spread, netEdge, cheap, rich, usdcIn, baseSell, profitUsdc };
  }

  let profitTwoUsdc = 0;
  if (bestTwo) {
    profitTwoUsdc = bestTwo.profitUsdc; // spread minus round-trip cost
    if (profitTwoUsdc < EV_MIN_USD) bestTwo = null;
  }

  // Flash-funded cross-venue arbitrage: the same contemporaneous 2-leg edge,
  // but delta-neutral inside one transaction and sized by Aave liquidity rather
  // than wallet USDC. Quoted in-tx and minProfit-gated; fall back to the wallet
  // bundle whenever the borrowed route is not positive.
  const flash = await flashCrossVenueAction(
    obs,
    ctx,
    views,
    signals,
    revertSuppressed,
    competitiveBid,
    { decideStartedAt },
  );
  if (flash) {
    ctx.log({
      round: obs.round,
      action: flash.action as unknown as AgentAction,
      signals,
      reason: flash.reason,
    });
    return flash.action;
  }

  const inventorySweep = Date.now() - decideStartedAt > 2_500
    ? null
    : await inventorySweepAction(
      obs,
      ctx,
      views,
      signals,
      revertSuppressed,
      competitiveBid,
      decideStartedAt,
    );
  if (inventorySweep) {
    ctx.log({
      round: obs.round,
      action: inventorySweep.action as unknown as AgentAction,
      signals,
      reason: inventorySweep.reason,
    });
    return inventorySweep.action;
  }

  let exactTwoLegAccepted = false;
  let exactTwoLegBid: bigint | undefined;
  if (bestTwo && TWO_LEG_MODE === "exact" && !revertSuppressed) {
    const candidate = bestTwo;
    const rejectExact = (): void => {
      signals.twoLegExactReject = 1;
      bestTwo = null;
    };
    const baseToken = TOKENS[candidate.base]?.address;
    const publicClient = ctx.publicClient;
    if (!baseToken || !publicClient || Date.now() - decideStartedAt > 2_500) {
      rejectExact();
    } else {
      const buyOut = await withinDecideBudget(decideStartedAt, () =>
        quoteVenueExact(
          ctx,
          candidate.base,
          candidate.cheap.protocol as VenueKind,
          TOKENS.USDC.address,
          baseToken,
          candidate.usdcIn,
        ),
      );
      if (buyOut === null || Date.now() - decideStartedAt > 2_500) {
        rejectExact();
      } else {
        const minBuy = twoLegMinBuy(buyOut, LEG_SLIPPAGE_BPS);
        const sellOut = minBuy <= 0n
          ? null
          : await withinDecideBudget(decideStartedAt, () =>
              quoteVenueExact(
                ctx,
                candidate.base,
                candidate.rich.protocol as VenueKind,
                baseToken,
                TOKENS.USDC.address,
                minBuy,
              ),
            );
        if (sellOut === null || Date.now() - decideStartedAt > 2_500) {
          rejectExact();
        } else {
          const quoted = twoLegExactDecision({
            buyOut,
            sellOut,
            usdcIn: candidate.usdcIn,
            slippageBps: LEG_SLIPPAGE_BPS,
            evMinUsd: EV_MIN_USD,
            gasUsd: 0,
          });
          if (!quoted.ok) {
            rejectExact();
          } else {
            const bid = competitiveBid(obs, quoted.profitUsd, wethFair, signals);
            exactTwoLegBid = bid;
            const latestBlock = await withinDecideBudget(
              decideStartedAt,
              () => publicClient.getBlock(),
            );
            if (!latestBlock || Date.now() - decideStartedAt > 2_500) {
              rejectExact();
            } else {
              const gasUsd =
                (Number(GAS_UNITS_ESTIMATE * (bid + (latestBlock.baseFeePerGas ?? 0n))) /
                  1e18) *
                wethFair;
              const exact = twoLegExactDecision({
                buyOut,
                sellOut,
                usdcIn: candidate.usdcIn,
                slippageBps: LEG_SLIPPAGE_BPS,
                evMinUsd: EV_MIN_USD,
                gasUsd,
              });
              if (!exact.ok) {
                rejectExact();
                exactTwoLegBid = undefined;
              } else {
                candidate.baseSell = exact.baseSell;
                profitTwoUsdc = exact.profitUsd;
                signals.twoLegExactProfitUsd = exact.profitUsd;
                exactTwoLegAccepted = true;
              }
            }
          }
        }
      }
    }
  }

  if (bestTwo && TWO_LEG_MODE !== "off" && !revertSuppressed) {
    const fee =
      exactTwoLegBid ?? competitiveBid(obs, profitTwoUsdc, wethFair, signals);
    signals.spreadBps = bestTwo.spread * 10_000;
    const withBase = (a: Record<string, unknown>): Record<string, unknown> =>
      bestTwo!.base === "WETH" ? a : { ...a, base: bestTwo!.base };
    const bundle = {
      type: "bundle",
      actions: [
        withBase({
          type: bestTwo.cheap.swapType,
          tokenIn: "USDC",
          amountIn: bestTwo.usdcIn.toString(),
          slippageBps: LEG_SLIPPAGE_BPS,
        }),
        withBase({
          type: bestTwo.rich.swapType,
          tokenIn: bestTwo.base,
          amountIn: bestTwo.baseSell.toString(),
          slippageBps: LEG_SLIPPAGE_BPS,
        }),
      ],
      maxPriorityFeePerGasWei: fee.toString(),
    };
    ctx.log({
      round: obs.round,
      action: bundle as unknown as AgentAction,
      signals,
      reason: `${bestTwo.base} 2-leg spread ${(bestTwo.spread * 10_000).toFixed(1)}bps ${bestTwo.cheap.protocol}->${bestTwo.rich.protocol}${exactTwoLegAccepted ? " exact" : ""}`,
    });
    return bundle;
  }

  // ---- 2) single-leg fallback on the most deviated fundable (base, venue) ----
  let bestOne: SingleLeg | null = null;
  if (SINGLE_LEG_MODE !== "off") {
    for (const view of views) {
      for (const venue of view.venues) {
        const gap = view.fair / venue.price - 1;
        const gapAbs = Math.abs(gap);
        const singleLegCost = (venue.feeBps + SAFETY_1LEG_BPS) / 10000;
        if (gapAbs <= singleLegCost) continue;
        const buyBase = gap > 0;
        // In defense mode only the sell side runs (tokenIn = base): it unwinds exposure into USDC.
        // Same for the revert breaker: buy legs are entry emissions, sell legs are exits.
        if ((crashing.has(view.base) || revertSuppressed) && buyBase) continue;
        const tokenIn = buyBase ? "USDC" : view.base;
        if (!canFund(obs, tokenIn)) continue;
        const cap = balanceOf(obs, tokenIn);
        const sizeBps = Math.min(
          MAX_SIZE_BPS,
          Math.max(MIN_SIZE_BPS, Math.floor(gapAbs * GAP_GAIN)),
        );
        const amountIn = (cap * BigInt(sizeBps)) / 10000n;
        if (amountIn <= 0n) continue;
        const fair = view.fair ?? wethFair;
        const baseDecimals =
          view.base === "WETH" ? 18 : (obs.baseDecimals?.[view.base] ?? 18);
        const sizeUsdc = tokenIn === "USDC"
          ? baseToFloat(amountIn, 6)
          : baseToFloat(amountIn, baseDecimals) * fair;
        // gapAbs is venue-relative. That is the right edge fraction for a USDC
        // buy, but a base sell is valued here at the smaller fair notional; convert
        // it back to the fair-relative markup or profitable sells are underrated.
        const edgeFrac = tokenIn === "USDC" ? gapAbs : gapAbs / Math.max(1e-12, 1 - gapAbs);
        const profitUsdc = tokenIn === "USDC"
          ? sizeUsdc * Math.max(0, edgeFrac - singleLegCost)
          : sizeUsdc * edgeFrac - (sizeUsdc / Math.max(1e-12, 1 - gapAbs)) * singleLegCost;
        if (!bestOne || profitUsdc > bestOne.profitUsdc)
          bestOne = {
            base: view.base,
            venue,
            gapAbs,
            costFrac: singleLegCost,
            tokenIn,
            amountIn,
            profitUsdc,
            fair,
            baseDecimals,
          };
      }
    }
  }

  let exactSingleLegAccepted = false;
  let exactSingleLegBid: bigint | undefined;
  let exactSingleLegSlippageBps: number | null = null;
  if (bestOne && SINGLE_LEG_MODE === "exact") {
    const candidate = bestOne;
    const rejectExact = (): void => {
      signals.singleLegExactReject = 1;
      bestOne = null;
    };
    const baseToken = TOKENS[candidate.base]?.address;
    const publicClient = ctx.publicClient;
    const tokenInIsUsdc = candidate.tokenIn === "USDC";
    const tokenIn = tokenInIsUsdc ? TOKENS.USDC.address : baseToken;
    const tokenOut = tokenInIsUsdc ? baseToken : TOKENS.USDC.address;
    if (
      !baseToken ||
      !publicClient ||
      !tokenIn ||
      !tokenOut ||
      Date.now() - decideStartedAt > 2_500
    ) {
      rejectExact();
    } else {
      const sizes = [...new Set([
        candidate.amountIn,
        candidate.amountIn / 2n,
        candidate.amountIn / 4n,
      ])].filter((size) => size > 0n);
      let baseFeePerGas: bigint | undefined;
      let blockFeeRead = false;
      for (const size of sizes) {
        const out = await withinDecideBudget(decideStartedAt, () =>
          quoteVenueExact(
            ctx,
            candidate.base,
            candidate.venue.protocol as VenueKind,
            tokenIn,
            tokenOut,
            size,
          ),
        );
        if (out === null || Date.now() - decideStartedAt > 2_500) {
          rejectExact();
          break;
        }
        const preGas = singleLegExactDecision({
          tokenInIsUsdc,
          amountIn: size,
          out,
          fair: candidate.fair,
          baseDecimals: candidate.baseDecimals,
          evMinUsd: 0,
          gasUsd: 0,
        });
        if (!(preGas.profitUsd > 0) || !Number.isFinite(preGas.profitUsd)) {
          continue;
        }
        const bid = competitiveBid(obs, preGas.profitUsd, wethFair, signals);
        if (!blockFeeRead) {
          const latestBlock = await withinDecideBudget(
            decideStartedAt,
            () => publicClient.getBlock(),
          );
          if (!latestBlock || Date.now() - decideStartedAt > 2_500) {
            rejectExact();
            break;
          }
          baseFeePerGas = latestBlock.baseFeePerGas ?? 0n;
          blockFeeRead = true;
        }
        const gasUsd =
          (Number(GAS_UNITS_ESTIMATE * (bid + (baseFeePerGas ?? 0n))) / 1e18) *
          wethFair;
        const exact = singleLegExactDecision({
          tokenInIsUsdc,
          amountIn: size,
          out,
          fair: candidate.fair,
          baseDecimals: candidate.baseDecimals,
          evMinUsd: EV_MIN_USD,
          gasUsd,
        });
        if (exact.ok) {
          candidate.amountIn = size;
          candidate.profitUsdc = exact.profitUsd;
          exactSingleLegBid = bid;
          signals.singleLegExactProfitUsd = exact.profitUsd;
          exactSingleLegSlippageBps = singleLegExactSlippageBps(
            exact.profitUsd,
            gasUsd,
            exact.outputUsd,
            SINGLE_SLIPPAGE_BPS,
          );
          signals.singleLegExactSlippageBps = exactSingleLegSlippageBps;
          exactSingleLegAccepted = true;
          break;
        }
      }
      if (!exactSingleLegAccepted && bestOne) rejectExact();
    }
  }

  if (!bestOne) {
    const lst = await lstModule(
      obs,
      ctx,
      signals,
      revertSuppressed,
      crashing,
      decideStartedAt,
      { exitsAllowed: true },
    );
    if (lst) {
      ctx.log({ round: obs.round, action: lst.action, signals, reason: lst.reason });
      return lst.action;
    }
    const lp = productionLpAction(obs, signals);
    if (lp) {
      ctx.log({ round: obs.round, action: lp.action, signals, reason: lp.reason });
      return lp.action;
    }
    // Inventory acquisition (venue-arb pattern): when the widest gaps all need base inventory we
    // don't hold, buying base on the cheapest venue is the entry ticket — but only when the
    // cross-venue spread pays the round trip, otherwise it's naked beta with extra fees.
    const acquire = revertSuppressed || TWO_LEG_MODE !== "spot"
      ? null
      : acquireInventory(obs, views, usdcBal, crashing, signals);
    if (acquire) {
      ctx.log({ round: obs.round, action: acquire as unknown as AgentAction, signals, reason: "acquire inventory on cheapest venue" });
      return acquire;
    }
    const lane = driftLane(
      obs,
      signals,
      !revertSuppressed && crashing.size === 0,
    );
    if (lane) {
      ctx.log({ round: obs.round, action: lane, signals, reason: "drift lane (no funded venue gap)" });
      return lane;
    }
    const action: AgentAction = { type: "noop", reason: "no funded venue gap" };
    ctx.log({ round: obs.round, action, signals });
    return action;
  }

  const profitUsdc = bestOne.profitUsdc;
  if (profitUsdc < EV_MIN_USD) {
    const lst = await lstModule(
      obs,
      ctx,
      signals,
      revertSuppressed,
      crashing,
      decideStartedAt,
      { exitsAllowed: true },
    );
    if (lst) {
      ctx.log({ round: obs.round, action: lst.action, signals, reason: lst.reason });
      return lst.action;
    }
    const lp = productionLpAction(obs, signals);
    if (lp) {
      ctx.log({ round: obs.round, action: lp.action, signals, reason: lp.reason });
      return lp.action;
    }
    const lane = driftLane(
      obs,
      signals,
      !revertSuppressed && crashing.size === 0,
    );
    if (lane) {
      ctx.log({ round: obs.round, action: lane, signals, reason: "drift lane (edge below EV floor)" });
      return lane;
    }
    const action: AgentAction = { type: "noop", reason: "edge below EV floor" };
    ctx.log({ round: obs.round, action, signals });
    return action;
  }
  if (
    lstEstimatedProfitUsdc(obs, LST_OPPORTUNISTIC) >
    bestOne.profitUsdc * 1.5
  ) {
    const lst = await lstModule(
      obs,
      ctx,
      signals,
      revertSuppressed,
      crashing,
      decideStartedAt,
      { exitsAllowed: false, minProfitUsdc: bestOne.profitUsdc },
    );
    if (lst) {
      ctx.log({ round: obs.round, action: lst.action, signals, reason: lst.reason });
      return lst.action;
    }
  }
  const fee = exactSingleLegBid ?? competitiveBid(obs, profitUsdc, wethFair, signals);
  signals.gapBps = bestOne.gapAbs * 10_000;

  const action: Record<string, unknown> = {
    type: bestOne.venue.swapType,
    tokenIn: bestOne.tokenIn,
    amountIn: bestOne.amountIn.toString(),
    maxPriorityFeePerGasWei: fee.toString(),
    slippageBps: exactSingleLegSlippageBps ?? SINGLE_SLIPPAGE_BPS,
  };
  if (bestOne.base !== "WETH") action.base = bestOne.base;
  ctx.log({
    round: obs.round,
    action: action as unknown as AgentAction,
    signals,
    reason: `${bestOne.base} single-leg gap ${(bestOne.gapAbs * 10_000).toFixed(1)}bps on ${bestOne.venue.protocol}${exactSingleLegAccepted ? " exact" : ""}`,
  });
  return action;
}

// Track capital-spending emissions centrally. The LP layer uses this as a
// one-observation reservation so a still-in-flight taker/sweep transaction
// cannot have its wallet principal double-committed into a fresh mint.
export async function decide(
  obs: AgentObservation,
  ctx: AgentContext,
): Promise<AgentAction | Record<string, unknown> | null> {
  const action = await decideInner(obs, ctx);
  if (
    action &&
    typeof action === "object" &&
    (action as { type?: string }).type !== "noop" &&
    !isLpOnlyAction(action)
  ) {
    capitalBusyUntilRound = obs.round + 1;
  }
  return action;
}
