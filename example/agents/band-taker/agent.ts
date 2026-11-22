// band-taker: harvests the *persistent executable* no-arb band that ascon-arb ignores.
//
// The coordinator's no_arb_persistent_warning (core/src/realtime/noArb.ts) fires when a
// fee/impact-inclusive cross-venue round trip stays above 50 bps for >=10 consecutive blocks.
// This agent replicates that same executable-profit check on the agent side — uniswap quoted as
// mid +/- pool fee, balancer/curve via their measured two-sided quotes — and takes the band at a
// capped size (probe-sized on purpose, to test whether the warning band is real at agent scale or
// only a quote illusion). The threshold sits above the monitor's 50bps warning floor; it does not
// gate on persistence, so it also clears transient >60bps bands before they could accumulate the
// 10 consecutive blocks the warning needs — that is the intended harvest mechanism.
//
// env:
//   BAND_MIN_BPS           minimum executable round-trip profit to trade (bps, default 60)
//   BAND_MAX_USDC          max USDC notional per round trip (default 6000)
//   BAND_SELL_FILL_BPS     fraction of the estimated new-buy fill the same-bundle sell
//                          leg may claim (default 9300 = minOut slack + drift margin)
//   BAND_PENDING_BLOCKS    blocks a sent leg's outflows stay reserved (default 3)
//   BAND_SETTLE_BLOCKS     blocks before an unmoved pending send is judged a
//                          miss and its reservation released (default 15). The
//                          mempool can sit on a send longer than PENDING_BLOCKS;
//                          releasing at 3 let the next decide re-spend the same
//                          inventory, and the late-landing first send turned the
//                          re-spend into an insufficient-balance/STF revert.
//                          Landed detection is unchanged (settles on balance
//                          movement any round) — this only widens the
//                          assumed-reverted horizon.
//   BAND_FAIL_TRIP         consecutive expired-no-effect sends that mute a pair (default 3)
//   BAND_FAIL_MUTE_BLOCKS  mute duration after a trip (default 60)
//   MICRO_ARB_ENABLED      "1" enables the thin-band micro-arb tier (default off =
//                          identical behavior to before; see below)
//   MICRO_ARB_MIN_BPS      micro-arb entry threshold, executable round-trip bps
//                          (default 30; only spreads BELOW BAND_MIN_BPS route here)
//   MICRO_ARB_SIZE_BPS     micro buy size as a fraction of the band-tier size
//                          (default 5000 = 50%)
//   MICRO_ARB_MAX_USDC     hard USDC notional cap per micro round trip (default 500)
//   MICRO_ARB_MARGIN_BPS   required profit-over-gas margin (default 2000 = the
//                          expected profit must exceed 1.2x the emitted gas bid cost)
//   MICRO_ARB_MAX_PER_100BLK  max micro sends per rolling 100-block window
//                          (default 4 — caps gas bleed in dead markets)
//   MICRO_ARB_ADAPTIVE     "1" scales micro volume by observed opportunity
//                          quality (default off = fixed cap + flat sizing,
//                          byte-for-byte identical to the un-adapted tier)
//   MICRO_ARB_ADAPT_MAX_PER_100BLK  hard ceiling for the adaptive cap
//                          (default 12; below MAX_PER_100BLK it is inert —
//                          adaptive never tightens below the configured base)
//   MICRO_ARB_ADAPT_STEP_SKIPS     margin-qualified rate-cap skips per +1 cap
//                          step (default 2)
//   MICRO_ARB_ADAPT_DECAY_BLOCKS   quiet blocks before the cap steps back down
//                          one notch toward the base (default 50)
//   MICRO_ARB_ADAPT_DOWN_REJECTS   margin-gate rejections in the window that
//                          also force a step down (default 3 — margins
//                          compressing means give back the raised cap)
//   MICRO_ARB_PROFIT_SIZE_MULT     adaptive-only sizing: expected flat-size
//                          profit x this multiplier, clamped
//                          (default 100; 0 keeps flat SIZE_BPS sizing)
//   MICRO_ARB_SIZE_FLOOR_USDC      floor for profit-proportional sizing
//                          (default 25)
//   MICRO_ARB_FAIL_TRIP            consecutive micro send misses that trip the
//                          tier-wide revert brake (default 3)
//   MICRO_ARB_MUTE_BLOCKS          brake mute duration in blocks (default 60)
//   MICRO_ARB_THIN_SUPPRESS        default 1: skip micro sends while the thin
//                          regime holds (60-block peak < BAND_THIN_BPS). Thin
//                          windows are where the micro tier's fills keep
//                          landing below their quoted edge — the spread is
//                          real but the realized round trip loses to staleness
//                          and spread costs (devnet bleed observed ~-8% of
//                          micro volume). "0" restores the old posture.
//   STEALTH_DIRECT_SWAPS   default 1 = current behavior. "0" suppresses the
//                          decide-side direct-swap bundles for the tiers the
//                          executor-runner covers atomically (the band tier
//                          >BAND_MIN_BPS and the micro tier) — those spreads
//                          then only execute inside ArbExecutor /
//                          ArbFlashExecutor contract calls, which are not
//                          visible as venue swaps on the EOA. Protective
//                          exits (the sleeve stop) still fire: they are risk
//                          management, not a harvest lane, and the runner has
//                          no equivalent.
//   ATOMIC_BAND_ENABLED    "1" routes the band/micro harvest through ONE
//                          ArbExecutor.execute rawTx instead of the
//                          two-action bundle (default off = byte-for-byte
//                          current emit). The executor pulls the USDC
//                          principal, runs [approve, swap, approve, swap],
//                          asserts USDC delta >= minProfit, and sweeps every
//                          token back — a leg that would fail reverts the
//                          whole tx atomically (gas only) instead of leg0
//                          landing and stranding bought base on the EOA.
//   ATOMIC_EXECUTOR_ADDRESS  ArbExecutor deployed by this agent's EOA
//                          (the contract's owner). Required when enabled:
//                          unset/invalid falls back to the bundle path.
//   ATOMIC_BAND_MIN_PROFIT_USDC  USDC floor on the execute() profit assert
//                          (default 0 = non-negative settle; the computed
//                          floor is expected profit net of the emitted
//                          fee's gas cost, and this knob only raises it).
//                          Venue addresses come from ARB_VENUES /
//                          DEFAULT_SEGMENT, same as executor-runner.
//   ATOMIC_MIN_EST_USD     emit-time $ floor for the atomic path (default
//                          0): live miss telemetry shows the expired-send
//                          cohort concentrated at sub-$50 estimates — clips
//                          the executor's profit assert always rejects mid-
//                          flight, so sending them only feeds mutes.
//   ATOMIC_THIN_SUPPRESS   default 1: decline atomic emits while the thin
//                          regime holds (same 60-block peak < BAND_THIN_BPS
//                          window as MICRO_ARB_THIN_SUPPRESS). Thin atomic
//                          clips keep landing below their quote — live
//                          telemetry shows the landed cohort bleeding a
//                          few dollars per send for hours at a time — so
//                          the lane sleeps until a fat band returns. "0"
//                          restores sends.
//   ATOMIC_DEADLINE_S      swap deadline offset in seconds from wall time
//                          (default 1209600 = 14d; the devnet chain clock
//                          runs ~11d ahead of wall time, so a nominal
//                          seconds window reverts 'Transaction too old').
//   ATOMIC_SETTLE_ROUNDS   rounds a pending atomic send holds its USDC
//                          reservation (default 150 ≈ 5min; NOT tied to the
//                          days-long on-chain deadline — a tx still pending
//                          past ~5min is evicted, not queued, and a reverted
//                          send must free its funds for miss accounting).
//   ATOMIC_SELL_MINOUT_BPS slippage bps off the expected sell proceeds
//                          for the sell leg's swap bound (default 700 =
//                          settle at >=93% of estimate). The execute()
//                          profit assert is the real economic bound — the
//                          swap-level bound only needs to catch outright
//                          bad fills, not re-assert the floor.
//   LP_ENABLED             "1" enables the LP/maker layer (default OFF —
//                          a submission without LP config changes nothing).
//                          Ports lp-lane.ts's Uniswap fee lane into decide()
//                          form: one WETH/USDC range position centered on the
//                          oracle fair, rebalanced on drift, collected past a
//                          fee bound, mint-gated on feed/venue health and a
//                          drawdown breaker. Decision logic lives in the pure
//                          agent-lp.ts module; all inputs come from the
//                          observation (pool tick/spacing/price, LP positions
//                          with uncollected fees, fair, balances), so the
//                          layer adds zero RPC reads to the decide budget.
//                          LP actions merge into the emitted bundle when the
//                          taker pipeline fires the same block, or emit
//                          standalone on otherwise-noop blocks.
//   LP_BUDGET_BPS          fraction of each wallet balance per mint (default 3500)
//   LP_MAX_NOTIONAL_WETH   per-mint WETH cap, decimal (default 0.5; 0 = uncapped)
//   LP_MAX_NOTIONAL_USDC   per-mint USDC cap (default 2000; 0 = uncapped)
//   LP_HALF_WIDTH_SPACING  range half-width in spacings (default 60)
//   LP_EDGE_BUFFER_SPACING edge buffer before rebalance (default 8)
//   LP_MAX_HOLD_BLOCKS     force rebalance every N blocks (default 0 = drift only)
//   LP_COLLECT_MIN_USD     collect threshold on pending fees (default 5)
//   LP_FULL_RANGE          "1" mints the protocol-wide range; also the fallback
//                          when the fair feed is unusable (default off = skip)
//   LP_MAX_DIV_BPS         pool-vs-fair divergence mint gate (default 500)
//   LP_FEED_FREEZE_ROUNDS  consecutive decides with an unchanged fair mark
//                          that read as a stopped feed (default 600; 0 disables)
//   LP_MIN_WETH / LP_MIN_USDC  per-leg dust floors (default 0.005 / 10)
//   (no position cap knob: a live position is always the managed one, so at
//    most one live position exists; drained shells are collected then inert)
//   LP_PENDING_BLOCKS      landing window for an emitted LP send (default 3)
//   LP_HALT_USD / LP_HALT_BLOCKS / LP_RESUME_USD / LP_SEND_LOSS_USD
//                          drawdown breaker (default 250 / 150 / 0 / 5)
//   LP_SLIPPAGE_BPS        mint slippage (default 100 — mins come from the
//                          simulated mint, per sdk buildLpActionData)
//   LP_MAX_BASE_USD        skip fresh mints while the spendable WETH holding
//                          marked at fair exceeds this (default 15000 — the
//                          EDGE_MAX_BASE_USD inventory-fence posture)
//   LP_SLEEVE_GUARD        default 1: skip mints while the WETH sleeve is
//                          stopped (crash exit unwinding / re-entry
//                          pending). "0" disables
//   LP_MAX_USD             per-market LP exposure cap on a mint's combined
//                          two-leg notional (default 20000; mints shrink to
//                          the headroom; 0 = uncapped)
//   LP_BUY_DRAWDOWN_BPS    rolling-window peak-drawdown floor that suppresses
//                          mints (default 150; 0 disables) — the runner's
//                          EDGE_BUY_DRAWDOWN_BPS regime gate on the same
//                          observeFair/drawdownBps signal
//   LP_BUY_RESUME_BPS      mints stay suppressed until the drawdown recovers
//                          below this (default 60; 0 = hold until a new
//                          window high; clamps to < trigger)
//   LP_DD_LOOKBACK_BLOCKS  rolling fair window size for the drawdown signal
//                          (default 30, = SLEEVE_GUARD_LOOKBACK_BLOCKS)
//   LP_LADDER_RUNGS        >1 turns the single position into a multi-range
//                          LP ladder — one live position per rung, matched
//                          to rungs by aligned half-width (default 1 = the
//                          single-position behavior, byte-for-byte).
//   LP_LADDER_WIDTHS_TICKS comma list of per-rung half-widths in TICKS
//                          (e.g. "60,120,240,480"), each aligned down to a
//                          tickSpacing multiple; a short list repeats its
//                          last entry, empty derives every rung from
//                          LP_HALF_WIDTH_SPACING.
//   LP_LADDER_WEIGHTS_BPS  comma list of per-rung shares of the LP budget
//                          (bps of the lpSize result); empty = equal split,
//                          a short list splits the rest equally.
//   LP_LADDER_REBAL_BAND_BPS  re-center a rung only once the pool tick
//                          enters the outer <bps> of its range (fraction of
//                          the rung's half-width; default 2500). Mints stay
//                          one-send-per-decide; all LP_* fences (breaker,
//                          sleeve, drawdown, base cap, feed/divergence)
//                          halt mints on EVERY rung and LP_MAX_USD caps the
//                          summed exposure across rungs.
//
//   YIELD_AAVE            "1" parks idle USDC/WETH in Aave (default OFF).
//                         agent-yield.ts; supplies only the excess above a
//                         floor net of every in-flight reservation, withdraws
//                         on deficit. YIELD_AAVE_MIN_USD (default 5000) and
//                         YIELD_AAVE_MIN_WETH_WEI (default 0.5e18) set the
//                         floors; the fuel guard's unwrap target is never
//                         supplied. YIELD_SETTLE_BLOCKS (default 180) holds
//                         an emitted supply/withdraw's reservation: these
//                         low-fee sends can pend far past the taker window.
//                         YIELD_AAVE_STEP_USD (default 1000) /
//                         YIELD_AAVE_STEP_WETH_WEI (default 0.5e18) dead-band
//                         the floor: a balance oscillating a few hundred
//                         dollars around it no longer ping-pongs a supply
//                         and a withdraw every few blocks.
//   YIELD_SP              "1" parks idle eUSD in the Liquity Stability Pool
//                         (default OFF). YIELD_SP_MIN_EUSD (default 5000)
//                         sets the floor; all SP actions are skipped while
//                         the observation reports Recovery Mode.
//   AGENT_FUEL_GUARD       in-bundle fuel self-guard, default ON ("0"
//                          disables = byte-for-byte prior behavior).
//   AGENT_FUEL_FLOOR_WEI   native-ETH floor, default 0.01e18. Below it the
//                          decide short-circuits: every discretionary action
//                          (taker bundles, LP mint/collect, even protective
//                          exits — kept simple deliberately, see below) is
//                          suppressed and, when the wallet holds WETH, a
//                          rawTx WETH.withdraw is returned instead. The
//                          action vocabulary has no named unwrap action;
//                          rawTx is the supported escape hatch (same class
//                          of call sibling agents already emit). Without it
//                          the EOA keeps emitting fee-bearing actions into a
//                          zero-balance wall — a guaranteed pre-send failure
//                          at best, a bricked agent at worst.
//   AGENT_FUEL_TARGET_WEI  unwrap goal, default 0.02e18 (clamped >= floor).
//   AGENT_FUEL_COOLDOWN_BLOCKS  min blocks between emitted unwraps, default
//                          3 — the obs balance only moves when the unwrap
//                          lands, and duplicate 0-bid unwraps burn the very
//                          fuel being rescued.
//
// The fuel guard gates BEFORE taker+LP evaluation and reads only
// obs.balances.ethWei / wethWei (both already in the observation — zero
// added RPC reads). Suppressing protective exits too is the deliberate
// choice: a stop-exit that can't pay its own fee can't land anyway, and the
// unwrap must be the only spend while fuel is scarce.
//
// Breaker persistence: the ledger lands in $ERIS_AGENT_STATE_DIR/lp-breaker.json
// when the runtime mounts a state dir; otherwise it is a module-level
// (per-process) ledger like pendingSends/sleeveState — a respawned worker
// re-seeds from the observation, which is the documented degrade for every
// in-process ledger this agent keeps.
//
// Micro-arb tier: when no pair clears BAND_MIN_BPS, the SAME quote evaluation
// (fee/impact-inclusive venue buyPx/sellPx, sell-fair floor, pair mute) is
// re-scored against MICRO_ARB_MIN_BPS. A micro send must additionally clear an
// honest cost check: expected profit (fee-inclusive quotes x size) has to exceed
// the gas the emitted bid would burn times (1 + MARGIN_BPS), so thin spreads
// that only cover the tx fee never fire. Sizing reuses the band sizing path
// scaled down by SIZE_BPS and capped by MAX_USDC; the rate limiter drops sends
// once MAX_PER_100BLK micro bundles went out in the trailing 100 blocks.
//
// Under MICRO_ARB_ADAPTIVE the cap and the size scale with observed
// opportunity quality: sends that clear the cost-margin gate but are shed by
// the rate cap step the cap up (bounded by ADAPT_MAX_PER_100BLK), dead
// windows and margin rejections step it back down, sizing becomes
// proportional to expected profit, and a tier-wide revert brake
// (FAIL_TRIP consecutive micro misses) mutes all micro sends for
// MUTE_BLOCKS so raised volume can never become gas bleed. The margin gate
// stays the hard filter and the band tier still wins every block it finds.
//
// Sizing: the two-sided venue quotes this check consumes are probed at 0.1 base in the sdk
// readers (balancer PROBE_BASE_FRACTION / curve probeBaseAmount), so the round trip is further
// capped to that probe notional — a larger fill would face impact the check never priced.
// Sell leg: sweeps the leftover from previous bundles (balance minus the lowest balance seen
// per base, which approximates the endowment basket) so base inventory does not accumulate
// across trades and P&L stays a round-trip measure rather than terminal base drift.
import type { AgentAction, AgentObservation, TokenSymbol } from "@eris/sdk";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { marketViews } from "../lib/markets.js";
import {
  lpConfigFromEnv,
  lpEvaluate,
  lpFairFrozen,
  lpLaneStateParse,
  lpLaneStateSerialize,
  lpPositionFeesUsd8,
  type LpLaneState,
  type LpPending,
} from "./agent-lp.js";
import {
  yieldConfigFromEnv,
  yieldEvaluate,
  type YieldLeaf,
} from "./agent-yield.js";
import { TOKENS } from "@eris/sdk/constants.js";
import { fuelGuard, fuelUnwrapData } from "./agent-fuel.js";
import { bandFeeWei, competitionBidWei } from "./band-math.js";
import { feeCapKnobWei, feeCapWei } from "./fee-cap-math.js";
import { noteObservation, posture } from "./epoch-adaptive.js";
import { readPendingLegs } from "./pending-legs.js";
import { discoveryAction } from "./discovery-verify.js";
import { launchAction } from "./agent-launch.js";
import { betaAction, momentumAction } from "./agent-beta.js";
import {
  applySlippage,
  encodeExecute,
  legCalls,
} from "./atomic-calls.js";
import {
  DEFAULT_SEGMENT,
  parseSegmentConfig,
  type SegmentConfig,
  type Venue,
} from "./segment-config.js";
import { isAddress, type Address } from "viem";

// No intervalMs: the runtime then drives decide once per fresh block observation
// (~500ms after seal) instead of on a 2s timer that can fire on a stale obs up to
// ~2s late. Earlier submission = better position in same-bid races.
export const config = {};

const MIN_BPS = intEnv("BAND_MIN_BPS", 60);
const MAX_USDC_UNITS = BigInt(intEnv("BAND_MAX_USDC", 6000)) * 1_000_000n;
const BALANCE_BPS = 2500n; // never commit more than 25% of the USDC balance
const SLIPPAGE_BPS = 75;
// Probe-fraction caps: the check's venue quotes are probed at 0.1 base, and a
// send is kept inside PROBE_BASE_FRACTION of one base's notional — raised to
// 1.0 so the probe bound (~1 base ≈ $3k WETH) no longer pins clips below the
// new BAND_MAX_USDC. Deeper clips need deeper probing — out of scope here.
const PROBE_BASE_FRACTION = numEnv("BAND_PROBE_FRAC", 1.0);
// Quotes are only priced at 0.1 base; clips beyond the old probe bound
// (0.35 base notional) face unpriced price impact. They send with a tighter
// buy-leg slippage so a band the deeper fill erased reverts instead of
// executing a loss.
const PRICED_CLIP_FRACTION = 0.35;
const DEEP_CLIP_SLIPPAGE_BPS = intEnv("BAND_DEEP_SLIPPAGE_BPS", 40);
// Fraction of the expected round-trip profit spent on the priority bid, and the gas
// total a 2-leg bundle burns. The chain charges the whole bid (bid x gas), so a
// profit-proportional bid keeps thin bands cheap while fat bands still win the race.
const BID_SHARE = numEnv("BAND_BID_SHARE", 0.3);
// Thin-regime cap: flat maxFee wins every race but observed rivals bid ~0.1-0.17 gwei
// on thin bands, so a 3 gwei ceiling beats them while costing ~40% less per fill.
const THIN_CAP_WEI = BigInt(
  Math.round(numEnv("BAND_THIN_CAP_GWEI", 3) * 1e9),
);
// Global fee ceiling (BAND_FEE_CAP_GWEI, float gwei; unset/0 = disabled, i.e.
// current behavior byte-for-byte). Blocks order by maxFeePerGas but the chain
// CHARGES THE WHOLE BID — fee x gas is fully collected, not market-clearing —
// so every wei the cap allows is paid on every send even when rivals clear at
// ~0.1-0.2 gwei. The knob layers over the existing cap logic (protocol max, or
// THIN_CAP_WEI when the thin regime makes that lower): the effective ceiling is
// min(existing cap, knob), never a raise, and it hard-caps the emitted fee —
// including below defaultPriorityFeePerGasWei. It bounds the bid's ceiling
// only — orthogonal to the bandFeeWei affordability clamp, which bounds what a
// send can fund.
const FEE_CAP_WEI = feeCapKnobWei(numEnv("BAND_FEE_CAP_GWEI", 0));
// Margin over the observed top competitor priority fee when shaving the bid
// to the auction (BAND_COMP_OVERBID_BPS; default 10%). intEnv rejects 0, but
// 0 is a legitimate setting here (outbid the rival by exactly 1 wei), so the
// knob parses non-negative integers itself.
const COMP_OVERBID_BPS = (() => {
  const raw = process.env.BAND_COMP_OVERBID_BPS;
  const v = Number(raw);
  // Number("")/Number(" ") is 0 — an empty setting must fall back, not zero
  // the margin. An explicit "0" is the valid "+1 wei over the top bid" case.
  return BigInt(
    raw !== undefined && raw.trim() !== "" && Number.isInteger(v) && v >= 0
      ? v
      : 1000,
  );
})();
const GAS_ESTIMATE = BigInt(intEnv("BAND_GAS_EST", 250_000));
// Affordability reserve, in gas units: the bundle's worst-case burn including
// send.ts's ~1.3x estimate buffer and slack for the executor runner sharing
// this key. The devnet node's eth_estimateGas caps the simulation at
// balance/feePerGas and mempool admission enforces gas*fee <= balance, so the
// highest fee the wallet can fund is ethWei / GAS_RESERVE -- signing above it
// is a guaranteed pre-send failure (see band-math.ts).
const GAS_RESERVE = GAS_ESTIMATE * BigInt(intEnv("BAND_GAS_RESERVE_X", 3));
// decide() is a pure function of obs and obs carries no base fee, so the
// affordability clamp assumes one. The signed fee is min(baseFee + bid, cap)
// (sdk/src/feeRule.ts participantFees) — baseFee consumes part of the
// affordability bound whenever the protocol cap doesn't already bind. 0.1
// gwei is the Arbitrum-style L2 baseFee floor — the smallest value this chain
// can charge (the devnet's observed baseFee is ~0). Assuming the floor keeps
// the clamp correct anywhere in the floor's band while losing at most a
// floor's width of bid headroom; an actual baseFee above it degrades to the
// same bounded estimate failure the pre-clamp code produced every block, not
// a new mode.
const ASSUMED_BASE_FEE_WEI = BigInt(
  intEnv("BAND_ASSUMED_BASE_FEE_WEI", 100_000_000),
);

// Lowest observed balance per base ≈ the endowment basket (never sold intentionally). If a
// strategy worker is respawned mid-run the floor re-seeds from the then-current balance, which
// leaves prior leftovers parked but still stops new accumulation.
const baseFloor: Record<string, bigint> = {};
let lastSeenBlock = "";

// Recent best cross-venue spread per block (bps), regardless of whether it cleared the
// trade floor. When nothing in the window exceeded THIN_FAT_BPS the market is thin and
// profits are small, so bids are capped at THIN_CAP_WEI (~3 gwei — above observed rival
// bids of ~0.1-0.17 gwei, below the 5 gwei protocol cap). In fat regime the share bid
// already reaches the protocol cap where it matters.
const recentPeakBps: number[] = [];
const THIN_WINDOW = intEnv("BAND_THIN_WINDOW", 60);
const THIN_MIN_SAMPLES = intEnv("BAND_THIN_MIN_SAMPLES", 30);
const THIN_FAT_BPS = intEnv("BAND_THIN_BPS", 120);

// Profit sleeve: a small slice of each buy stays in base instead of round-tripping,
// so part of the harvest rides base appreciation (onebridge-style). A trailing stop
// on the fair price exits the sleeve early in a crash episode, and re-entry waits
// for a bounce off the trough (or a timeout) so bounce-then-crash whipsaws don't
// churn. The sleeve never touches the endowment floor.
const KEEP_BPS = BigInt(intEnv("BAND_KEEP_BPS", 1500)); // 15% of each buy kept
const SLEEVE_CAP_BPS = intEnv("BAND_SLEEVE_CAP_BPS", 1500); // sleeve ≤ 15% of portfolio
const STOP_BPS = intEnv("BAND_STOP_BPS", 200); // dump sleeve at -2% off peak
const REENTRY_BPS = intEnv("BAND_REENTRY_BPS", 250); // re-enter at trough +2.5%
const REENTRY_BLOCKS = intEnv("BAND_REENTRY_BLOCKS", 1800); // or after ~60 min
const STOP_MIN_USD = intEnv("BAND_STOP_MIN_USD", 100); // dust residuals ride the crash
// Blocks between stop-exit attempts while the sleeve is still held. The
// observation cannot tell a pending exit from a reverted one — residual stays
// put either way — so a short wait keeps a still-in-flight attempt from being
// duplicated into a guaranteed revert, while a landed-and-reverted one is
// retried soon after.
const STOP_RETRY_BLOCKS = intEnv("BAND_STOP_RETRY_BLOCKS", 5);
// Per-emission USD cap on the stop-exit tranche. The stop used to dump the
// whole residual in one fill, but a venue's sellPx is probed at a small
// size — on 2026-10-30 a 77.5 WETH unwind into the thin curve pool filled
// ~35% under fair ($143k back for ~$220k marked). Chunk the unwind instead:
// stopped mode re-arms each tranche after STOP_RETRY_BLOCKS, so the bag
// still exits in ~minutes but every fill is pool-sized. 0 disables the cap
// (whole residual, the old behavior). Parsed by hand so ONLY an explicit
// "0" disables — blank/negative/non-integer keep the tranche default
// (signedIntEnv maps "" to 0, intEnv would have masked a real 0).
const _stopMaxRaw = process.env.BAND_STOP_MAX_SELL_USD;
const _stopMaxUsd = Number(_stopMaxRaw);
const STOP_MAX_SELL_USD =
  _stopMaxRaw !== undefined &&
  _stopMaxRaw.trim() !== "" &&
  Number.isInteger(_stopMaxUsd) &&
  _stopMaxUsd >= 0
    ? _stopMaxUsd
    : 20000;
// Sell-leg floor vs the oracle fair: a sell executed below fair converts
// inventory marked at fair into less than its mark — the mark fiction
// unwinds into a booked loss on every fill (the realization leg of the
// phantom-edge bleed). Require the sell venue to pay at least
// fair x (1 + BAND_SELL_MIN_FAIR_BPS/1e4); at the default 0 the band's sell
// leg only fires at/above fair. A negative tolerance allows slightly
// under-fair sales (e.g. -50 lets a sell go 50bps under fair to absorb
// probe-vs-fill impact); a missing fair feed leaves the gate inert. The
// sleeve stop exit stays unrestricted — it is protective, not a harvest.
const SELL_MIN_FAIR_BPS = signedIntEnv("BAND_SELL_MIN_FAIR_BPS", 0);
// Thin-band micro-arb tier (opt-in; see header). MICRO_ARB_ENABLED gates the
// whole tier — unset/0 keeps the single-threshold behavior byte-for-byte.
const MICRO_ARB = intEnv("MICRO_ARB_ENABLED", 0) === 1;
const MICRO_MIN_BPS = intEnv("MICRO_ARB_MIN_BPS", 30);
const MICRO_SIZE_BPS = BigInt(intEnv("MICRO_ARB_SIZE_BPS", 5000));
const MICRO_MAX_USDC_UNITS =
  BigInt(intEnv("MICRO_ARB_MAX_USDC", 500)) * 1_000_000n;
const MICRO_MARGIN_BPS = intEnv("MICRO_ARB_MARGIN_BPS", 2000);
const MICRO_MAX_PER_100BLK = intEnv("MICRO_ARB_MAX_PER_100BLK", 4);
// Rolling window of obs rounds on which a micro send was emitted (rate limit).
const microSentAt: number[] = [];
// Adaptive volume scaling (opt-in via MICRO_ARB_ADAPTIVE). Three bounded
// controllers, all in-process state:
//   cap   — margin-qualified sends shed by the rate cap count toward a
//           step-up (ADAPT_STEP_SKIPS per +1, hard ceiling
//           ADAPT_MAX_PER_100BLK); ADAPT_DECAY_BLOCKS without such a skip
//           steps down one notch, and ADAPT_DOWN_REJECTS margin-gate
//           rejections in the window force a step down too.
//   size  — PROFIT_SIZE_MULT > 0 replaces the flat SIZE_BPS cut with
//           clamp(flat-size profit x MULT, SIZE_FLOOR_USDC, MAX_USDC),
//           still inside the probe-notional and balance bounds.
//   brake — FAIL_TRIP consecutive micro misses (same expiry/no-movement
//           judgment as the pair mute) mute the whole tier for MUTE_BLOCKS.
const MICRO_ADAPTIVE = MICRO_ARB && intEnv("MICRO_ARB_ADAPTIVE", 0) === 1;
const MICRO_ADAPT_MAX_PER_100BLK = intEnv("MICRO_ARB_ADAPT_MAX_PER_100BLK", 12);
const MICRO_ADAPT_STEP_SKIPS = intEnv("MICRO_ARB_ADAPT_STEP_SKIPS", 2);
const MICRO_ADAPT_DECAY_BLOCKS = intEnv("MICRO_ARB_ADAPT_DECAY_BLOCKS", 50);
const MICRO_ADAPT_DOWN_REJECTS = intEnv("MICRO_ARB_ADAPT_DOWN_REJECTS", 3);
const MICRO_PROFIT_SIZE_MULT = (() => {
  const v = Number(process.env.MICRO_ARB_PROFIT_SIZE_MULT);
  return Number.isFinite(v) ? v : 100;
})();
const MICRO_SIZE_FLOOR_UNITS =
  BigInt(intEnv("MICRO_ARB_SIZE_FLOOR_USDC", 25)) * 1_000_000n;
const MICRO_FAIL_TRIP = intEnv("MICRO_ARB_FAIL_TRIP", 3);
const MICRO_MUTE_BLOCKS = intEnv("MICRO_ARB_MUTE_BLOCKS", 60);
// Thin-regime suppression (see header): the micro tier only ever sees spreads
// below BAND_MIN_BPS, and in a sustained thin window its realized fills bleed
// on staleness/spread rather than earn the quoted edge. Suppressing there is
// the same posture the fee cap takes — stop paying to probe a regime that
// measured negative.
const MICRO_THIN_SUPPRESS = process.env.MICRO_ARB_THIN_SUPPRESS !== "0";
const ATOMIC_THIN_SUPPRESS = process.env.ATOMIC_THIN_SUPPRESS !== "0";
// Stealth switch (see header): "0" suppresses every direct-swap bundle this
// decide emits for the harvest tiers — band and micro — leaving only
// protective exits. Everything upstream of the emit (picks, sizing, fee
// math, rate/mute accounting) stays untouched so the suppressed noops still
// record what would have fired. Unset/1 keeps byte-for-byte behavior.
const DIRECT_SWAPS = process.env.STEALTH_DIRECT_SWAPS !== "0";
// Atomic band harvest (opt-in; see header). The round trip becomes ONE
// ArbExecutor.execute rawTx — pull USDC -> buy -> sell -> assert USDC delta
// >= minProfit -> sweep — so a leg that would fail reverts the whole tx
// atomically and costs only gas, instead of leg0 landing and stranding base
// inventory on the EOA for minutes. Unset, an invalid executor, or an
// unparseable venue map all fall back to the two-action bundle below
// byte-for-byte (no crash).
const ATOMIC_BAND = intEnv("ATOMIC_BAND_ENABLED", 0) === 1;
const ATOMIC_EXECUTOR: Address | null = (() => {
  const v = process.env.ATOMIC_EXECUTOR_ADDRESS;
  return v !== undefined && isAddress(v) ? v : null;
})();
// USDC floor on the execute() profit assert. 0 = only require a
// non-negative settle; ops should size it at the emitted profit expectation
// minus a small margin (same floor idiom as the runner's lanes: the sell
// leg's minOut is principal + floor).
const ATOMIC_MIN_PROFIT_UNITS =
  BigInt(intEnv("ATOMIC_BAND_MIN_PROFIT_USDC", 0)) * 1_000_000n;
const ATOMIC_MIN_EST_USD = numEnv("ATOMIC_MIN_EST_USD", 0);
// Gas priced into the atomic floor: pull + approve+swap x2 + sweep is
// heavier than the bundle's GAS_ESTIMATE (250k), so the margin prices its
// own estimate until a live epoch measures the real consumption.
const ATOMIC_GAS_ESTIMATE = BigInt(intEnv("ATOMIC_GAS_EST", 450_000));
// The devnet chain clock runs ~11 days ahead of wall time (observed
// 2026-11-01: chain ts +10.7d), so a wall-clock deadline reads 'Transaction
// too old' on-chain. decide() is pure and obs carries no block timestamp,
// so the deadline must be wall time plus a drift margin larger than the
// skew. 14 days covers the observed ~10.7d with headroom; ops can tune it.
// The deadline only bounds how long the tx may sit pending — the
// minProfit assert guards the economics regardless of when it lands.
const ATOMIC_DEADLINE_S = BigInt(intEnv("ATOMIC_DEADLINE_S", 1_209_600));
// signedIntEnv so an explicit "0" (minOut = full estimated proceeds) is
// honored; intEnv would silently restore 700. Clamp to [0, 10000]: a
// bps > 10000 would encode a negative minOut.
const ATOMIC_SELL_MINOUT_BPS = BigInt(
  Math.min(10_000, Math.max(0, signedIntEnv("ATOMIC_SELL_MINOUT_BPS", 700))),
);
// An atomic send's USDC reservation should outlive a realistic pending
// window, not the on-chain deadline (drift-inflated to days — holding
// the reservation that long would freeze the band lane, and a reverted
// send's funds must release fast enough for miss/mute accounting to work
// inside an epoch). On this devnet a pending tx either lands within a few
// blocks or is evicted; ~5min of rounds (~2s/round) covers it. Residual:
// a landing after this window can double-spend USDC a later decide
// recommitted — the execute() would then revert on the pull (gas-only
// loss, no stranded inventory).
const ATOMIC_SETTLE_ROUNDS = intEnv("ATOMIC_SETTLE_ROUNDS", 150);
// Venue/quote-token map for the atomic legs — the same ARB_VENUES override
// / DEFAULT_SEGMENT the runner quotes against. Parsed lazily only when the
// lane is on; a malformed override disables the atomic emit rather than
// killing decide at load.
const ATOMIC_SEGMENT: SegmentConfig | null = (() => {
  if (!ATOMIC_BAND) return null;
  try {
    return process.env.ARB_VENUES
      ? parseSegmentConfig(process.env.ARB_VENUES)
      : DEFAULT_SEGMENT;
  } catch {
    return null;
  }
})();
// obs swapType -> segment venue kind (marketViews' three protocols are the
// runner's three Venue variants).
const ATOMIC_KIND: Record<string, Venue["kind"]> = {
  swap: "uniswapV3",
  curveSwap: "curveTwocrypto",
  balancerSwap: "balancerV2",
};
function atomicVenue(base: string, swapType: string): Venue | null {
  const kind = ATOMIC_KIND[swapType];
  const market = ATOMIC_SEGMENT?.markets.find((m) => m.base === base);
  return market?.venues.find((v) => v.kind === kind) ?? null;
}
// In-bundle fuel self-guard (see header). decide()-side counterpart of the
// ops runner's MIN_ETH_WEI/MIN_ETH_REFUEL: the bundle has no direct send
// path, so rescue comes back as a returned action — a 0-bid rawTx
// WETH.withdraw capped at min(deficit-to-target, wethWei).
const FUEL_GUARD = process.env.AGENT_FUEL_GUARD !== "0";
// Wei-denominated knobs can't go through intEnv: the defaults exceed
// Number.MAX_SAFE_INTEGER, so a Number round-trip would silently shift the
// floor/target by a few wei.
const FUEL_FLOOR_WEI = weiEnv("AGENT_FUEL_FLOOR_WEI", "10000000000000000");
const FUEL_TARGET_WEI = weiEnv("AGENT_FUEL_TARGET_WEI", "20000000000000000");
const FUEL_COOLDOWN_BLOCKS = intEnv("AGENT_FUEL_COOLDOWN_BLOCKS", 3);
// Round the last unwrap was emitted (module-level like pendingSends — a
// respawned worker re-seeds to 0 and may emit one duplicate, which is
// idempotent and burns no gas beyond its ~0-baseFee floor).
let fuelUnwrapAt = -Infinity;
// Cap headroom above the base rate limit — the adaptive cap can never
// exceed MAX_PER_100BLK + this bonus = ADAPT_MAX_PER_100BLK. When the
// configured ceiling sits below the base the bonus range is empty and the
// base cap still applies: adaptive loosens only, never tightens below the
// configured base.
const MICRO_CAP_MAX_BONUS = Math.max(
  0,
  MICRO_ADAPT_MAX_PER_100BLK - MICRO_MAX_PER_100BLK,
);
let microCapBonus = 0;
// Round the cap last moved or saw shed demand — the decay clock. Qualified
// skips and margin rejections refresh it; sends that pass inside the cap do
// not, so a raise decays once demand stops exceeding the cap.
let microCapTouchedAt = 0;
const microSkipAt: number[] = []; // qualified rate-cap skips in the window
const microRejectAt: number[] = []; // margin-gate rejections in the window
let microMissStreak = 0; // consecutive micro send misses (revert brake)
let microMutedUntil = 0; // tier-wide brake horizon
const sleeveState: Record<
  string,
  { peak: number; mode: "hold" | "stopped"; trough: number; stoppedAt: number }
> = {};

// In-flight spend accounting + repeat-failure suppression. decide() fires on
// a fresh obs each block but a bundle's legs land a block or two later — an
// un-accounted pending spend lets the next decision size a buy or a sell off
// inventory that is already committed, and the later tx then reverts on-chain
// (the shared-EOA `insufficient balance` / land-revert churn: 132 reverted
// txs over the phantom-edge window). Every emitted action reserves its
// outflows for PENDING_BLOCKS blocks; when a reservation expires the send is
// judged by balance movement — a send that produced none is a miss (an
// RPC-rejected submit and a landed revert look identical from here) and
// FAIL_TRIP consecutive misses on the same venue pair mute that pair for
// FAIL_MUTE_BLOCKS blocks instead of retrying into the same revert.
const PENDING_BLOCKS = intEnv("BAND_PENDING_BLOCKS", 3);
const PENDING_SETTLE_BLOCKS = intEnv("BAND_SETTLE_BLOCKS", 15);
const FAIL_TRIP = intEnv("BAND_FAIL_TRIP", 3);
const FAIL_MUTE_BLOCKS = intEnv("BAND_FAIL_MUTE_BLOCKS", 60);
// Fraction of the ESTIMATED new-buy output the same-bundle sell leg may
// claim. The buy guarantees only minOut = send-quote x (1 - SLIPPAGE_BPS),
// and the send-time quote can sit below the decide-time one whenever the
// pool moves — a 98% haircut reverted whenever drift exceeded ~1.25%. ~93%
// leaves drift headroom; the unsold remainder rides into the next bundle as
// residual instead of reverting this leg.
const SELL_FILL_BPS = BigInt(intEnv("BAND_SELL_FILL_BPS", 9300));
type Pending = {
  key: string; // venue pair ("base:buyType->sellType") or "base:stop"
  block: number; // obs round the send was emitted on
  usdcOut: bigint; // buy leg's committed USDC
  base: string; // base symbol the sell leg spends
  baseOut: bigint; // sell leg's committed base
  usdcBal: bigint; // observed balances at emit (landing check)
  baseBal: bigint;
  // Per-asset ambiguity latches: an obs inside the window differed from
  // emit-time for that token. Movement on a side that isn't spent must not
  // mask a miss on the side that is (the shared EOA's other process moves
  // balances all the time; the longer settle horizon would otherwise stall
  // mute for the whole window).
  movedUsdc: boolean;
  movedBase: boolean;
  // Telemetry only (never gates reservation release): the round trip's sell
  // leg can never be seen by the emit-baseline drop test — the buy refill
  // keeps the base balance at or above p.baseBal — so landing evidence on
  // the sell side is a >=half drop from the highest base balance observed
  // inside the window (peak would not exist if the buy leg never landed).
  peakBase?: bigint;
  sampled?: boolean; // landing sample already recorded for this send
  micro?: boolean; // sent by the micro-arb tier (revert-brake accounting)
  // Emit-time estimate for miss telemetry: when a send expires unlanded,
  // the quoted margin rides the next noop's reason so the revert reason in
  // the mempool stream can be weighed against what the emit expected.
  estBps?: number;
  estUsd?: number;
  // Atomic round trip (ArbExecutor.execute): the EOA spends USDC only — the
  // executor sells its own buy output and sweeps the leftovers back, so the
  // entry reserves no base and ANY balance movement means it landed.
  atomic?: boolean;
  // Atomic entries hold their reservation for ATOMIC_SETTLE_ROUNDS — the
  // realistic pending window (~1h ≫ PENDING_SETTLE_BLOCKS), deliberately
  // decoupled from the drift-inflated on-chain deadline: releasing earlier
  // would let a later decide recommit USDC a still-queued tx can pull.
  // Post-revert hold doubles as a soft back-off.
  settleBlocks?: number;
};
const pendingSends: Pending[] = [];
const missStreak: Record<string, number> = {};
const muteUntil: Record<string, number> = {};
// Landing-delay telemetry: a pending send that confirms (every spend side
// observed moved inside its settle window) records the obs-round count it
// took to land. decide() has no ctx.log, so samples ride the next noop's
// reason into the agent log; bundle actions carry no reason field, so
// samples queue behind one. Measurement only — no behavior change.
const landSamples: string[] = [];

// ---- LP/maker layer (opt-in; see header + agent-lp.ts) -----------------------
// Env is read once at module load like every other knob above. Default OFF:
// a submission with no LP_* config behaves byte-for-byte as before.
const LP = lpConfigFromEnv(process.env);
// Lane state survives between decides. The breaker ledger persists to
// $ERIS_AGENT_STATE_DIR/lp-breaker.json when a state dir is mounted
// (fail-soft: a missing/unwritable dir leaves it module-level).
let lpLane: LpLaneState | null = null;
let lpStatePath: string | null = null;
let lpPending: LpPending | null = null;
// First-seen block per LP tokenId — the position's age input for
// maxHoldBlocks. The observation carries no mint timestamp, so a respawned
// worker re-seeds on first sight (lp-lane's mintBlocks convention).
const lpSeenAt = new Map<string, bigint>();
// Stale-feed streak: consecutive decides whose fair mark was identical.
// obs.history retains only ~20 rounds, far under the ~10-20min stale bound,
// so the streak lives here instead (a respawned worker re-seeds it).
let lpLastFair = -1;
let lpFairStreak = 0;

// ---- Idle-balance yield layer (opt-in; see header + agent-yield.ts) ----------
// Same opt-in posture as LP: YIELD_AAVE=0 / YIELD_SP=0 submissions behave
// byte-for-byte as before.
const YIELD = yieldConfigFromEnv(process.env);
// Yield txs are unhurried low-fee sends: they can sit in the mempool well
// past PENDING_SETTLE_BLOCKS, and an expiring reservation re-emits the same
// supply/withdraw each tick until the balance moves (devnet 2026-11-18:
// ~10 duplicate aaveSupply emits, tail ones reverting on balance). Hold
// yield reservations for a realistic landing window instead.
const YIELD_SETTLE_BLOCKS = intEnv("YIELD_SETTLE_BLOCKS", 180);
// Supply-side emit throttle clock (YIELD_SUPPLY_MIN_INTERVAL_BLOCKS in
// agent-yield.ts): the most recent round that carried an aaveSupply or
// liquityProvideToSP leaf. Withdraws don't consume the budget.
let yieldLastSupplyRound = Number.NEGATIVE_INFINITY;

function lpLaneState(): LpLaneState {
  if (lpLane !== null) return lpLane;
  lpLane = lpLaneStateParse("{}");
  const dir = process.env.ERIS_AGENT_STATE_DIR;
  if (dir !== undefined && dir !== "") {
    lpStatePath = join(dir, "lp-breaker.json");
    try {
      lpLane = lpLaneStateParse(readFileSync(lpStatePath, "utf8"));
    } catch {
      // No saved ledger (or an unreadable one) starts clean.
    }
  }
  return lpLane;
}

function lpSaveLane(): void {
  if (lpStatePath === null || lpLane === null) return;
  try {
    writeFileSync(lpStatePath, lpLaneStateSerialize(lpLane));
  } catch {
    // A failed write keeps the in-memory ledger; never wedge a decide on it.
  }
}

// Leaf actions for an emitted LP plan, or null when the layer has nothing
// this block. All inputs come from the observation — the pool's tick,
// tickSpacing, priceUsdcPerWeth and the agent's positions (which carry
// tokensOwed + uncollectedFees) — so the evaluation is pure obs math with
// no ctx.publicClient reads and stays far inside the decide budget.
function lpLeaves(
  obs: AgentObservation,
): { leaves: Record<string, unknown>[]; usdcOut: bigint; wethOut: bigint } | null {
  const uni = obs.protocols.uniswap;
  // A stale-marked section is a last-good read from an earlier block (sdk
  // StaleMark): the pool tick/price it carries is not this block's, so an LP
  // plan quoted off it can be mispriced. Skip the layer for the block.
  if (!uni || uni.stale) return null;
  const block = BigInt(obs.blockNumber);
  const fair =
    obs.fairPricesUsd?.WETH ??
    (obs.fairPriceUsdcPerWeth > 0 ? obs.fairPriceUsdcPerWeth : 0);
  const fairUsd8 = BigInt(fair > 0 ? Math.round(fair * 1e8) : 0);
  lpFairStreak = fair === lpLastFair ? lpFairStreak + 1 : 0;
  lpLastFair = fair;
  // Only the default WETH/USDC pair is this layer's business — a position
  // from another uniswap market would carry market: "<BASE>/USDC".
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
  // Spendable balances are net of every in-flight reservation — a mint
  // sized off committed inventory is a guaranteed revert.
  const extLegs = readPendingLegs(Number(block));
  const pendingUsdc =
    pendingSends.reduce((a, p) => a + p.usdcOut, 0n) +
    (extLegs.get("USDC") ?? 0n);
  const pendingWeth =
    pendingSends.reduce(
      (a, p) => (p.base === "WETH" ? a + p.baseOut : a),
      0n,
    ) + (extLegs.get("WETH") ?? 0n);
  const wethAvail = BigInt(obs.balances.wethWei || "0") - pendingWeth;
  const usdcAvail = BigInt(obs.balances.usdcUnits || "0") - pendingUsdc;
  const out = lpEvaluate(
    {
      block,
      poolTick: uni.pool.tick,
      tickSpacing: uni.pool.tickSpacing,
      poolUsdcPerWeth: uni.pool.priceUsdcPerWeth,
      fairUsdcPerWeth: fair > 0 ? fair : 0,
      fairFrozen: lpFairFrozen(lpFairStreak, LP.feedFreezeRounds),
      wethWei: wethAvail > 0n ? wethAvail : 0n,
      usdcUnits: usdcAvail > 0n ? usdcAvail : 0n,
      positions,
      seenAtBlock: lpSeenAt,
      pending: lpPending,
      // The WETH sleeve's stopped mode IS the sleeve cooldown this market
      // asks about: its crash exit is unwinding or re-entry is pending.
      sleeveStopped: sleeveState["WETH"]?.mode === "stopped",
    },
    LP,
    lpLaneState(),
  );
  lpLane = out.state;
  lpSaveLane();
  // A send judged at window expiry clears the slot; an emitted plan fills
  // it. Inside the window neither is set and the in-flight send stands.
  if (out.resolved !== undefined || out.pending !== undefined) {
    lpPending = out.pending ?? null;
  }
  const plan = out.plan;
  if (plan.kind === "noop") return null;
  if (plan.kind === "mint") {
    return {
      leaves: [
        {
          type: "mintLiquidity",
          tickLower: plan.tickLower,
          tickUpper: plan.tickUpper,
          amountWethDesired: plan.amountWethDesired.toString(),
          amountUsdcDesired: plan.amountUsdcDesired.toString(),
          slippageBps: LP.slippageBps,
        },
      ],
      usdcOut: plan.amountUsdcDesired,
      wethOut: plan.amountWethDesired,
    };
  }
  if (plan.kind === "rebalance") {
    return {
      leaves: [
        {
          type: "removeLiquidity",
          tokenId: plan.tokenId,
          liquidity: plan.liquidity.toString(),
        },
        { type: "collectFees", tokenId: plan.tokenId },
      ],
      usdcOut: 0n,
      wethOut: 0n,
    };
  }
  return {
    leaves: [{ type: "collectFees", tokenId: plan.tokenId }],
    usdcOut: 0n,
    wethOut: 0n,
  };
}

// Yield projection: same net-of-reservations avail math as lpLeaves, plus
// the layer's own in-flight bookkeeping — emitted supplies are pushed into
// pendingSends like any other spend (devin-review: without a reservation
// the next obs re-emits the same deposit against unchanged funds), and
// emitted withdraws sit in yieldInbound so an unchanged balance does not
// trigger a duplicate withdraw inside the landing window.
type YieldAsset = "USDC" | "WETH" | "EUSD";
const yieldInbound = new Map<
  YieldAsset,
  { bal: bigint; emits: { amount: bigint; round: number }[] }
>();

// WETH parked in Aave still counts toward the base floor's endowment
// reference: supplying lowers the wallet balance, and without the add-back
// the floor re-seeds low so a later withdraw reads as sleeve inventory the
// stop will sell (devin-review finding on PR #128).
function yieldParkedWei(obs: AgentObservation, base: string): bigint {
  if (!YIELD.aaveEnabled || base !== "WETH") return 0n;
  const s = obs.protocols.aave?.supplied?.WETH;
  return s !== undefined ? BigInt(s) : 0n;
}

function yieldLeaves(
  obs: AgentObservation,
):
  | {
      leaves: YieldLeaf[];
      outs: { asset: YieldAsset; amount: bigint }[];
      ins: { asset: YieldAsset; amount: bigint }[];
    }
  | null {
  // Stale-marked sections serve last-good values (sdk StaleMark): a stale
  // recoveryMode or eUSD market price flips the layer's gating on a block the
  // venue never actually reported. Drop only the stale side so a healthy
  // venue's supply/withdraw/SP work still runs while the other is unreadable.
  const aave = obs.protocols.aave?.stale ? undefined : obs.protocols.aave;
  const liquity = obs.protocols.liquity?.stale
    ? undefined
    : obs.protocols.liquity;
  if (aave === undefined && liquity === undefined) return null;
  const roundNow =
    typeof obs.round === "number" ? obs.round : Number(obs.blockNumber ?? 0);
  const wethBal = BigInt(obs.balances.wethWei || "0");
  const usdcBal = BigInt(obs.balances.usdcUnits || "0");
  const eusdBal = liquity ? BigInt(liquity.eusdBalanceWei || "0") : 0n;
  const extLegs = readPendingLegs(roundNow);
  const pendingUsdc =
    pendingSends.reduce((a, p) => a + p.usdcOut, 0n) +
    (extLegs.get("USDC") ?? 0n);
  const pendingWeth =
    pendingSends.reduce(
      (a, p) => (p.base === "WETH" ? a + p.baseOut : a),
      0n,
    ) + (extLegs.get("WETH") ?? 0n);
  const pendingEusd =
    pendingSends.reduce(
      (a, p) => (p.base === "EUSD" ? a + p.baseOut : a),
      0n,
    ) + (extLegs.get("EUSD") ?? 0n);
  // An in-flight withdraw keeps the wallet balance unchanged until it lands.
  // It is a pull, not spendable inventory: adding it to avail let a pending
  // withdraw flip a deficit into a fake excess and the layer ping-ponged
  // supply<->withdraw on the same funds (devnet: ~600 yield emits/day in a
  // flat market, mostly nonce-colliding with sibling senders). Pass the
  // in-flight amount through instead so the withdraw cap deducts what is
  // already being pulled — once it covers the parked position no duplicate
  // emits. A balance that moved (the withdraw landed, or the shared EOA's
  // other process touched it) drops the entry. Each emit expires on its OWN
  // clock: a single aggregate round either lets top-ups renew the oldest
  // pull's lease forever (failed withdraw never retried) or expires new
  // emits with the oldest (in-flight pull resent).
  const inFlight = (asset: YieldAsset, bal: bigint): bigint => {
    const e = yieldInbound.get(asset);
    if (e === undefined) return 0n;
    if (bal !== e.bal) {
      yieldInbound.delete(asset);
      return 0n;
    }
    e.emits = e.emits.filter(
      (x) => roundNow - x.round < YIELD_SETTLE_BLOCKS,
    );
    if (e.emits.length === 0) {
      yieldInbound.delete(asset);
      return 0n;
    }
    return e.emits.reduce((a, x) => a + x.amount, 0n);
  };
  const wethAvail = wethBal - pendingWeth;
  const usdcAvail = usdcBal - pendingUsdc;
  const eusdAvail = eusdBal - pendingEusd;
  const plan = yieldEvaluate(
    {
      wethAvailWei: wethAvail > 0n ? wethAvail : 0n,
      usdcAvailUnits: usdcAvail > 0n ? usdcAvail : 0n,
      eusdAvailWei: eusdAvail > 0n ? eusdAvail : 0n,
      wethReserveWei: FUEL_GUARD ? FUEL_TARGET_WEI : 0n,
      aaveSuppliedUsdcUnits:
        aave?.supplied?.USDC !== undefined
          ? BigInt(aave.supplied.USDC)
          : undefined,
      aaveSuppliedWethWei:
        aave?.supplied?.WETH !== undefined
          ? BigInt(aave.supplied.WETH)
          : undefined,
      aavePoolLiquidityUsdc:
        aave?.poolLiquidity?.USDC !== undefined
          ? BigInt(aave.poolLiquidity.USDC)
          : undefined,
      aavePoolLiquidityWeth:
        aave?.poolLiquidity?.WETH !== undefined
          ? BigInt(aave.poolLiquidity.WETH)
          : undefined,
      aaveWithdrawInflightUsdc: inFlight("USDC", usdcBal),
      aaveWithdrawInflightWeth: inFlight("WETH", wethBal),
      roundNow,
      lastSupplyEmitRound: yieldLastSupplyRound,
      spDepositEusdWei:
        liquity !== undefined ? BigInt(liquity.spDepositEusdWei || "0") : 0n,
      spWithdrawInflightEusd: inFlight("EUSD", eusdBal),
      recoveryMode: liquity?.recoveryMode === true,
      aaveAvailable: aave !== undefined,
      liquityAvailable: liquity !== undefined,
    },
    YIELD,
  );
  if (plan.kind !== "plan") return null;
  const outs: { asset: YieldAsset; amount: bigint }[] = [];
  const ins: { asset: YieldAsset; amount: bigint }[] = [];
  for (const leaf of plan.leaves) {
    if (leaf.type === "aaveSupply") {
      outs.push({ asset: leaf.asset, amount: BigInt(leaf.amount) });
    } else if (leaf.type === "aaveWithdraw") {
      ins.push({ asset: leaf.asset, amount: BigInt(leaf.amount) });
    } else if (leaf.type === "liquityProvideToSP") {
      outs.push({ asset: "EUSD", amount: BigInt(leaf.amountEusdWei) });
    } else {
      ins.push({ asset: "EUSD", amount: BigInt(leaf.amountEusdWei) });
    }
  }
  return { leaves: plan.leaves, outs, ins };
}

// decide = the taker pipeline, with the LP layer merged in when enabled.
// The taker result is computed first and returned untouched whenever the
// layer is disabled, the observation is a replay, or the layer has nothing
// to add — so LP_ENABLED=0 keeps the submitted artifact byte-for-byte.
export function decide(
  obs: AgentObservation,
): AgentAction | Record<string, unknown> | null {
  const freshObs = obs.blockNumber !== lastSeenBlock;
  // Landing-delay telemetry rides noop reasons (bundles have no reason
  // field, so samples hold until a noop round carries them). Declared
  // before the fuel-guard early return so that path flushes samples too.
  const withLand = <T extends AgentAction | Record<string, unknown> | null>(
    a: T,
  ): T => {
    if (
      landSamples.length > 0 &&
      a !== null &&
      (a as { type?: string }).type === "noop"
    ) {
      const n = a as { reason?: string };
      n.reason = `${n.reason ?? ""} land=${landSamples.join(",")}`.trim();
      landSamples.length = 0;
    }
    return a;
  };
  if (FUEL_GUARD) {
    const fuel = fuelGuard({
      ethWei: BigInt(obs.balances.ethWei || "0"),
      wethWei: BigInt(obs.balances.wethWei || "0"),
      floorWei: FUEL_FLOOR_WEI,
      targetWei: FUEL_TARGET_WEI,
    });
    if (fuel.suppress) {
      const round =
        typeof obs.round === "number"
          ? obs.round
          : Number(obs.blockNumber ?? 0);
      if (
        fuel.unwrapWei !== undefined &&
        round - fuelUnwrapAt >= FUEL_COOLDOWN_BLOCKS
      ) {
        fuelUnwrapAt = round;
        return {
          type: "rawTx",
          tx: {
            to: TOKENS.WETH.address,
            data: fuelUnwrapData(fuel.unwrapWei),
          },
          // 0 bid: the unwrap must not burn the fuel it rescues (the ops
          // runner's refuel sends at 0 gwei for the same reason). The
          // runtime's gas manager (send.ts maybeRefillGas) can queue its own
          // fee-bearing refill unwrap on the same block — both paths unwrap
          // into the same EOA and a duplicate withdraw is idempotent, so no
          // coordination is needed beyond the emit cooldown above.
          maxPriorityFeePerGasWei: "0",
        };
      }
      return withLand({
        type: "noop",
        reason: `fuel-guard: ethWei below floor ${FUEL_FLOOR_WEI}`,
      });
    }
  }
  const taker = decideTaker(obs);
  if (!freshObs) return withLand(taker);
  let out: AgentAction | Record<string, unknown> | null = taker;
  const roundNow =
    typeof obs.round === "number" ? obs.round : Number(obs.blockNumber ?? 0);
  const priorityFee = obs.limits.defaultPriorityFeePerGasWei;
  if (LP.enabled) {
    try {
      // A sleeve stop emitted this round means a crash exit is in flight:
      // never let an LP mint ride the same bundle — a combined overspend
      // rejection would drop the protective exit with it, and minting into
      // the crash is the wrong trade anyway.
      if (
        pendingSends.some(
          (p) => p.block === roundNow && p.key.endsWith(":stop"),
        )
      ) {
        return withLand(out);
      }
      const lpBlocked =
        out !== null &&
        ((out as Record<string, unknown>).type === "rawTx" ||
          (out as Record<string, unknown>).type === "rawBundle");
      // An unbundlable taker emit drops the mint leaves at mergeLeaves —
      // booking the reservation anyway locks balances for a send that
      // never went out (same guard as yieldBlocked below).
      const lp = lpBlocked ? null : lpLeaves(obs);
      if (lp !== null) {
        // A mint's spend joins the same reservation ledger as swap legs so the
        // next decision's band sizing cannot double-commit the inventory.
        if (lp.usdcOut > 0n || lp.wethOut > 0n) {
          pendingSends.push({
            key: "lp:mint",
            block: roundNow,
            usdcOut: lp.usdcOut,
            base: "WETH",
            baseOut: lp.wethOut,
            usdcBal: BigInt(obs.balances.usdcUnits || "0"),
            baseBal: BigInt(obs.balances.wethWei || "0"),
            movedUsdc: false,
            movedBase: false,
          });
        }
        out = mergeLeaves(out, lp.leaves, priorityFee);
      }
    } catch {
      // The LP layer must never take the taker pipeline down with it.
    }
  }
  // When the taker emitted an unbundlable action (rawTx/rawBundle) the
  // yield leaves would be dropped by mergeLeaves — don't book reservations
  // for actions that never went out (devin-review flag on PR #128).
  const outType =
    out !== null ? (out as Record<string, unknown>).type : undefined;
  const yieldBlocked = outType === "rawTx" || outType === "rawBundle";
  if ((YIELD.aaveEnabled || YIELD.spEnabled) && !yieldBlocked) {
    try {
      const y = yieldLeaves(obs);
      if (y !== null) {
        // Deposits reserve their outflows like any other spend: without this
        // the next obs sees unchanged funds and re-emits the same deposit.
        for (const o of y.outs) {
          pendingSends.push({
            key: `yield:${o.asset}`,
            block: roundNow,
            usdcOut: o.asset === "USDC" ? o.amount : 0n,
            base: o.asset === "USDC" ? "WETH" : o.asset,
            baseOut: o.asset === "USDC" ? 0n : o.amount,
            usdcBal: BigInt(obs.balances.usdcUnits || "0"),
            baseBal:
              o.asset === "WETH"
                ? BigInt(obs.balances.wethWei || "0")
                : o.asset === "EUSD"
                  ? BigInt(obs.protocols.liquity?.eusdBalanceWei || "0")
                  : 0n,
            movedUsdc: false,
            movedBase: false,
            settleBlocks: YIELD_SETTLE_BLOCKS,
          });
        }
        // Withdraws are inflows — they can't reserve via pendingSends. Track
        // them until the balance moves or the window expires. A follow-up
        // emit while the earlier pull is still unlanded ACCUMULATES: the
        // read-side in-flight total is what the withdraw cap deducts, so
        // dropping a covered remainder would let the next tick re-pull it.
        for (const i of y.ins) {
          const bal =
            i.asset === "USDC"
              ? BigInt(obs.balances.usdcUnits || "0")
              : i.asset === "WETH"
                ? BigInt(obs.balances.wethWei || "0")
                : BigInt(obs.protocols.liquity?.eusdBalanceWei || "0");
          const prev = yieldInbound.get(i.asset);
          const emits =
            prev !== undefined && prev.bal === bal ? prev.emits : [];
          emits.push({ amount: i.amount, round: roundNow });
          yieldInbound.set(i.asset, { bal, emits });
        }
        out = mergeLeaves(out, y.leaves, priorityFee);
        // Feed the supply throttle's clock — only when a supply leaf went
        // out (a dropped plan must not consume the interval).
        if (
          y.leaves.some(
            (l) =>
              l.type === "aaveSupply" || l.type === "liquityProvideToSP",
          )
        ) {
          yieldLastSupplyRound = roundNow;
        }
      }
    } catch {
      // Same containment: a yield-layer fault must not cost a taker emit.
    }
  }
  // Launch + discovered-pool lanes: only fire when the pipeline has nothing
  // to send — band captures outrank both. Launch goes first: an entry/exit
  // has a deadline (tokens score zero at the bell), a pool probe does not.
  // Each emits at most one rawBundle/rawTx per decide; see agent-launch.ts
  // (LAUNCH_LANE_ENABLED, default off) and discovery-verify.ts.
  if (
    out === null ||
    (out as Record<string, unknown>).type === "noop"
  ) {
    const reservedUsdc =
      pendingSends.reduce((a, p) => a + p.usdcOut, 0n) +
      (readPendingLegs(Number(obs.blockNumber)).get("USDC") ?? 0n);
    try {
      // Net the same reservations the taker subtracts — in-flight own sends
      // plus the cross-process pending-legs journal — so a launch entry
      // cannot re-spend USDC another lane already committed.
      const l = launchAction(obs, reservedUsdc);
      if (l !== null) out = l;
    } catch {
      // A launch-layer fault must never cost the taker pipeline.
    }
    if (
      out === null ||
      (out as Record<string, unknown>).type === "noop"
    ) {
      try {
        const d = discoveryAction(obs);
        if (d !== null) out = d;
      } catch {
        // A discovery-layer fault must never cost the taker pipeline.
      }
    }
    if (
      out === null ||
      (out as Record<string, unknown>).type === "noop"
    ) {
      try {
        // Drift-gated beta sleeve (agent-beta.ts): the production-side
        // counterpart of the ops beta lane — one EOA, inside the bundle.
        const b = betaAction(obs, reservedUsdc);
        if (b !== null) out = b;
      } catch {
        // A beta-layer fault must never cost the taker pipeline.
      }
    }
    if (
      out === null ||
      (out as Record<string, unknown>).type === "noop"
    ) {
      try {
        // Drift-gated momentum sleeve (agent-beta.ts factory): the
        // production-side counterpart of the ops momentum lane.
        const m = momentumAction(obs, reservedUsdc);
        if (m !== null) out = m;
      } catch {
        // A momentum-layer fault must never cost the taker pipeline.
      }
    }
  }
  return withLand(out);
}

// Append optional-layer leaves to the taker result: they ride inside an
// emitted bundle (ordered after the swap legs, sharing its fee bid), are
// emitted standalone when the taker had nothing, wrap a lone leaf action
// into a bundle, and are dropped — never displacing the trade — when the
// taker emitted an unbundlable rawTx/rawBundle.
function mergeLeaves(
  base: AgentAction | Record<string, unknown> | null,
  leaves: Record<string, unknown>[],
  priorityFee: string,
): AgentAction | Record<string, unknown> | null {
  const t =
    base !== null ? (base as Record<string, unknown>).type : undefined;
  if (t === "bundle") {
    const b = base as Record<string, unknown> & { actions: unknown[] };
    return {
      ...(b as Record<string, unknown>),
      actions: [...b.actions, ...leaves],
    } as Record<string, unknown>;
  }
  if (base === null || t === "noop") {
    if (leaves.length === 1) {
      return { ...leaves[0], maxPriorityFeePerGasWei: priorityFee };
    }
    return {
      type: "bundle",
      actions: leaves,
      maxPriorityFeePerGasWei: priorityFee,
    } as Record<string, unknown>;
  }
  if (t === "rawTx" || t === "rawBundle") return base;
  return {
    type: "bundle",
    actions: [base, ...leaves],
    maxPriorityFeePerGasWei: priorityFee,
  } as Record<string, unknown>;
}

function decideTaker(
  obs: AgentObservation,
): AgentAction | Record<string, unknown> | null {
  try {
    // Runtime replays of the same observation would resubmit the identical bundle
    // (dup submission bug); under per-block decide this never triggers.
    if (obs.blockNumber === lastSeenBlock) {
      return { type: "noop", reason: "same observation" };
    }
    lastSeenBlock = obs.blockNumber;
    type Pick = {
      base: string;
      decimals: number;
      baseBalanceWei: string;
      buy: { swapType: string; buyPx: number };
      sell: { swapType: string; sellPx: number };
      profitBps: number;
      // Sell venue quoted under the fair floor: the pair still trades as a
      // pure round-trip (buy and sell in one atomic step books only the
      // pool-to-pool spread, no fair-mark unwind) but the emit must not
      // attach held inventory to the sell leg.
      floorSell: boolean;
    };
    let pick: Pick | null = null;
    let microPick: Pick | null = null;
    let floorPick: Pick | null = null;
    let floorBlocked = false;
    let pairMuted = false;
    const views = marketViews(obs);
    // Epoch-adaptive posture (issue #148): the w_s ramp loosens the band
    // edge and raises the clip as epochs get heavier; the per-regime memory
    // nudges the edge by what this vol regime actually paid. Neutral
    // (identity) outside scenario matrices. Hoisted above the sleeve guard
    // so early exits can still record the regime sample.
    const pos = posture(obs);
    const minBpsEff = Math.max(1, Math.round(MIN_BPS * pos.minBpsMul));
    let peakBps = -Infinity;
    // Peak across pairs that survive the fair-floor and mute gates — the
    // opportunities the regime actually let us take. peakBps keeps the raw
    // max for thin-regime/noop reporting.
    let execPeakBps = -Infinity;
    for (const view of views) {
      // Parked funds are still endowment: a WETH aaveSupply lowers the
      // wallet balance without shrinking what the floor must protect — a
      // later withdraw would otherwise read as sellable sleeve inventory.
      const bal = BigInt(view.baseBalanceWei) + yieldParkedWei(obs, view.base);
      const floor = baseFloor[view.base];
      if (floor === undefined || bal < floor) baseFloor[view.base] = bal;
    }
    // Mid price per base for sleeve valuation; fair price (venue-independent oracle)
    // wins when present since the stop must not trip on one pool's noise.
    const basePx: Record<string, number> = {};
    for (const view of views) {
      for (const v of view.venues) {
        let px = 0;
        if (
          typeof v.sellPrice === "number" &&
          v.sellPrice > 0 &&
          typeof v.buyPrice === "number" &&
          v.buyPrice > 0
        ) {
          px = (v.sellPrice + v.buyPrice) / 2;
        } else if (v.price > 0) {
          px = v.price;
        }
        if (px > 0) {
          basePx[view.base] = px;
          break;
        }
      }
      const fp = obs.fairPricesUsd?.[view.base as TokenSymbol];
      if (typeof fp === "number" && fp > 0) basePx[view.base] = fp;
    }
    const roundNow =
      typeof obs.round === "number" ? obs.round : Number(obs.blockNumber ?? 0);
    const usdcBal = BigInt(obs.balances.usdcUnits || "0");
    // Retire pending sends whose reservation window closed and judge each by
    // balance movement. Entries inside the window keep reserving their
    // outflows (subtracted below); a confirmed landing resets the pair's miss
    // streak while FAIL_TRIP consecutive misses mute it.
    // Cross-process spends (pending-legs.ts, issue #59): the executor-runner
    // and the other owned senders on this EOA record each sent leg's
    // committed outflows until the receipt lands; decide() must not re-spend
    // them. TTL-expired entries drop out at read.
    const extLegs = readPendingLegs(roundNow);
    const pendingBaseOut = (base: string): bigint =>
      pendingSends.reduce((a, p) => (p.base === base ? a + p.baseOut : a), 0n) +
      (extLegs.get(base) ?? 0n);
    const pendingUsdcOut = (): bigint =>
      pendingSends.reduce((a, p) => a + p.usdcOut, 0n) +
      (extLegs.get("USDC") ?? 0n);
    // Sellable residual: the parked add-back keeps profits visible to the
    // floor, but aave-supplied funds cannot fund a swap — a sell leg must
    // never exceed what the wallet itself can send (devin-review on #128:
    // a stop sized on wallet+parked reverts instead of closing the sleeve).
    const sellableResidual = (
      base: string,
      walletWei: bigint,
      heldResidual: bigint,
    ): bigint => {
      const pendingOut = pendingBaseOut(base);
      const res = heldResidual > pendingOut ? heldResidual - pendingOut : 0n;
      const walletRes = walletWei > pendingOut ? walletWei - pendingOut : 0n;
      return res < walletRes ? res : walletRes;
    };
    const baseBalOf = (base: string): bigint =>
      base === "EUSD"
        ? // eUSD is not a traded base in marketViews — its balance lives
          // under protocols.liquity. Without this a yield:EUSD reservation
          // can never observe its spend land (baseNow reads 0 forever),
          // so a landed provide keeps reserving and the deficit read
          // ping-pongs provide -> withdraw (backtest evidence, PR #128).
          BigInt(obs.protocols.liquity?.eusdBalanceWei ?? "0")
        : BigInt(
            views.find((v) => v.base === base)?.baseBalanceWei ?? "0",
          );
    for (let i = pendingSends.length - 1; i >= 0; i--) {
      const p = pendingSends[i];
      const baseNow = baseBalOf(p.base);
      // Settle each side independently once its spend is reflected: a balance
      // that already dropped by half the committed amount has consumed the
      // reservation, so keeping it would double-count against inventory. A
      // balance that ROSE keeps its reservation — the spend may still be
      // in-flight (e.g. a sell whose buy output arrived but whose sell has
      // not executed yet).
      // Movement observed anywhere in the window counts as landing evidence
      // even if balances coincidentally return to the emit-time values by
      // expiry (a landed send's residue can be replenished or re-consumed by
      // the shared EOA's other process, restoring the exact figures). The
      // latches are per-asset so a spend side is masked only by movement in
      // its own token, not by noise elsewhere.
      const movedUsdc = usdcBal !== p.usdcBal;
      const movedBase = baseNow !== p.baseBal;
      p.movedUsdc ||= movedUsdc;
      p.movedBase ||= movedBase;
      const usdcSpent =
        p.usdcOut > 0n && p.usdcBal - usdcBal >= p.usdcOut / 2n;
      const baseSpent =
        p.baseOut > 0n && p.baseBal - baseNow >= p.baseOut / 2n;
      if (usdcSpent) p.usdcOut = 0n;
      if (baseSpent) p.baseOut = 0n;
      // Atomic round trips end with USDC back at the EOA (up, not down):
      // usdcSpent's >=half-drop test can never see it. Release the pull
      // reservation only once USDC nets ABOVE the emit-time balance — a
      // fill returning pull+margin; a mere balance wiggle could be the
      // shared EOA's other process and must not free committed USDC.
      // Without this, a landed fill holds its reservation for the whole
      // deadline window and consecutive fills starve the lane.
      if (p.atomic && usdcBal > p.usdcBal) p.usdcOut = 0n;
      if (roundNow - p.block < (p.settleBlocks ?? PENDING_SETTLE_BLOCKS)) {
        // Landing-delay telemetry inside the window: usdc-side evidence is
        // the spend test already applied above; the base side additionally
        // accepts a >=half drop from the window peak (a round trip's sell
        // can never drop the balance below the emit baseline). '~' marks
        // evidence-only samples where the strict release test stayed open.
        p.peakBase = baseNow > (p.peakBase ?? p.baseBal) ? baseNow : (p.peakBase ?? p.baseBal);
        if (!p.sampled) {
          const peak = p.peakBase ?? p.baseBal;
          const baseEvid =
            p.baseOut === 0n || peak - baseNow >= p.baseOut / 2n;
          if (p.usdcOut === 0n && baseEvid) {
            p.sampled = true;
            landSamples.push(
              `${p.baseOut === 0n ? "" : "~"}${p.key}+${roundNow - p.block}`,
            );
            if (landSamples.length > 8) landSamples.shift();
          }
        }
        // Fully settled before expiry: confirmed landing -> release and
        // reset the pair's miss streak.
        if (p.usdcOut === 0n && p.baseOut === 0n) {
          pendingSends.splice(i, 1);
          missStreak[p.key] = 0;
          if (p.micro) microMissStreak = 0;
        }
        continue;
      }
      pendingSends.splice(i, 1);
      // A settled side is confirmed landing evidence -> reset the streak.
      // Judging a miss needs the conservative identity test: BOTH balances
      // unchanged at expiry. A landed round trip nets ~+profit/+keep
      // residue, so it always differs from emit-time balances — counting
      // "balances didn't drop far enough" as failure would mute working
      // pairs. Noise moving a balance (the shared EOA's other process) is
      // ambiguous evidence — never a miss, never a reset.
      // An atomic send's evidence is movement anywhere (USDC returned
      // +/- the assert margin, base swept home); a revert moves nothing
      // and falls into the miss branch like any other send.
      if (p.atomic ? p.movedUsdc || p.movedBase : usdcSpent || baseSpent) {
        missStreak[p.key] = 0;
        if (p.micro) microMissStreak = 0;
      } else if (
        // A spend side whose own token never moved is a definite miss — it
        // cannot have landed. Movement on the other side is ambiguous (the
        // shared EOA's other process) and never a miss, but it no longer
        // masks this one.
        (p.usdcOut > 0n && !p.movedUsdc) ||
        (p.baseOut > 0n && !p.movedBase)
      ) {
        const streak = (missStreak[p.key] = (missStreak[p.key] ?? 0) + 1);
        // Miss telemetry: `x<pair>+<expiryAge> b<estBps> u<estUsd>` rides the
        // next noop reason like landing samples do, so a revert class in the
        // mempool stream (profit./Slippage/...) can be correlated with the
        // margin the emit had quoted.
        landSamples.push(
          `x${p.key}+${roundNow - p.block}b${(p.estBps ?? 0).toFixed(0)}u${(p.estUsd ?? 0).toFixed(0)}`,
        );
        if (landSamples.length > 8) landSamples.shift();
        if (streak >= FAIL_TRIP) {
          muteUntil[p.key] = roundNow + FAIL_MUTE_BLOCKS;
        }
        if (p.micro && MICRO_ADAPTIVE) {
          // Tier-wide revert brake: consecutive micro misses mute ALL micro
          // sends, not just this pair — raised volume must never become
          // gas bleed.
          microMissStreak++;
          if (microMissStreak >= MICRO_FAIL_TRIP) {
            microMutedUntil = roundNow + MICRO_MUTE_BLOCKS;
          }
        }
      }
    }
    // Adaptive micro-tier upkeep: prune the signal windows and decay the
    // raised cap one notch per quiet window back toward the base.
    if (MICRO_ADAPTIVE) {
      while (
        microSkipAt.length > 0 &&
        roundNow - microSkipAt[0] >= 100
      ) {
        microSkipAt.shift();
      }
      while (
        microRejectAt.length > 0 &&
        roundNow - microRejectAt[0] >= 100
      ) {
        microRejectAt.shift();
      }
      if (
        microCapBonus > 0 &&
        roundNow - microCapTouchedAt >= MICRO_ADAPT_DECAY_BLOCKS
      ) {
        microCapBonus--;
        microCapTouchedAt = roundNow;
      }
    }
    // Sleeve risk management runs before the band check: a crash during a thin
    // market still needs the exit.
    for (const view of views) {
      const px = basePx[view.base];
      if (!px || px <= 0) continue;
      const st = (sleeveState[view.base] ??= {
        peak: px,
        mode: "hold",
        trough: px,
        stoppedAt: 0,
      });
      const floor = baseFloor[view.base] ?? 0n;
      // Same add-back as the floor seeding: wallet+parked is the balance
      // the floor compares against, else parked WETH hides sleeve profits.
      const heldBase =
        BigInt(view.baseBalanceWei) + yieldParkedWei(obs, view.base);
      // heldResidual tracks what the wallet truly holds (peak/drawdown state);
      // residual subtracts outflows still reserved by pending sends so a
      // not-yet-landed exit or sell leg is never double-spent.
      const heldResidual = heldBase > floor ? heldBase - floor : 0n;
      const residual = sellableResidual(
        view.base,
        BigInt(view.baseBalanceWei),
        heldResidual,
      );
      const residualUsd =
        (Number(residual) / Number(10n ** BigInt(view.baseDecimals))) * px;
      if (st.mode === "stopped") {
        if (px < st.trough) st.trough = px;
        if (
          px >= st.trough * (1 + REENTRY_BPS / 10_000) ||
          roundNow - st.stoppedAt >= REENTRY_BLOCKS
        ) {
          st.mode = "hold";
          st.peak = px;
          continue;
        }
        // A stopped sleeve that is still held means the emitted exit never landed or
        // reverted on-chain; fall through and re-emit it instead of waiting out the
        // bounce with the position unsold. A clean stop leaves only dust and skips
        // this view as before.
        if (residualUsd < STOP_MIN_USD) continue;
        // Give the last attempt time to land before re-emitting — a still-pending
        // exit followed by a duplicate sells the same residual twice and the later
        // one reverts.
        if (roundNow - st.stoppedAt < STOP_RETRY_BLOCKS) continue;
      } else {
        // The peak only trails while a sleeve is held; while flat it follows the market
        // so the stop measures drawdown from entry, not a stale pre-entry high.
        if (heldResidual === 0n) st.peak = px;
        else if (px > st.peak) st.peak = px;
      }
      if (
        residual > 0n &&
        residualUsd >= STOP_MIN_USD &&
        // The unwind is already committed in stopped mode, so a retry fires
        // regardless of where the price rebounded — selling into strength beats
        // selling into the next leg down.
        (st.mode === "stopped" || px <= st.peak * (1 - STOP_BPS / 10_000))
      ) {
        let best: { swapType: string; sellPx: number } | null = null;
        for (const v of view.venues) {
          const sp =
            typeof v.sellPrice === "number" && v.sellPrice > 0
              ? v.sellPrice
              : v.price > 0 && v.feeBps > 0
                ? v.price * (1 - v.feeBps / 10_000)
                : 0;
          if (sp > 0 && (best === null || sp > best.sellPx))
            best = { swapType: v.swapType, sellPx: sp };
        }
        if (best !== null) {
          const stopKey = `${view.base}:stop`;
          // A muted stop stays held but unsent: consecutive reverts cost more
          // than the drawdown they're meant to escape, and the reservation
          // re-arms the moment the mute expires.
          if ((muteUntil[stopKey] ?? 0) <= roundNow) {
          // Only mark stopped once an exit is actually emitted — otherwise the sleeve
          // would sit unsold while the stopped branch skips every further attempt.
          if (st.mode !== "stopped") st.trough = px;
          st.mode = "stopped";
          // Emergency exit wants the cap so it lands ahead of other sellers,
          // clamped to what the wallet can actually fund: a bid above
          // ethWei/GAS_RESERVE dies at the estimate gate before broadcast, so
          // when even the default fee is unaffordable the emit is dead work.
          const exitMinFee = BigInt(obs.limits.defaultPriorityFeePerGasWei);
          const exitMaxFee = BigInt(obs.limits.maxPriorityFeePerGasWei);
          const exitFee = bandFeeWei({
            wantWei: exitMaxFee,
            // The gate compares the affordable bound against the cheapest fee
            // we'd emit — under BAND_FEE_CAP_GWEI that floor is the knob, not
            // minFee, or funded-at-knob exits die here as gas-gated dead work.
            minFeeWei: feeCapWei(exitMinFee, FEE_CAP_WEI),
            // The cap the signed fee clamps to in participantFees — the
            // protocol cap, not the strategy's bid cap.
            capWei: exitMaxFee,
            ethWei: BigInt(obs.balances.ethWei || "0"),
            reserveGas: GAS_RESERVE,
            baseFeeWei: ASSUMED_BASE_FEE_WEI,
          });
          if (!exitFee.ok) {
            // No stoppedAt stamp: nothing was sent, so there is no pending
            // exit to protect and no reason to wait out STOP_RETRY_BLOCKS --
            // leaving the previous stamp lets the retry fire the moment the
            // refill lands instead of after a dead wait.
            return {
              type: "noop",
              reason: `sleeve stop gas-gated: ${exitFee.reason}`,
            };
          }
          st.stoppedAt = roundNow;
          // Tranche the unwind to the pool-sized cap — the rest stays
          // residual and re-fires after STOP_RETRY_BLOCKS.
          let stopAmount = residual;
          if (STOP_MAX_SELL_USD > 0 && px > 0) {
            const capBase =
              (BigInt(STOP_MAX_SELL_USD) * 10n ** BigInt(view.baseDecimals)) /
              BigInt(Math.round(px));
            if (capBase < stopAmount) stopAmount = capBase;
          }
          pendingSends.push({
            key: stopKey,
            block: roundNow,
            usdcOut: 0n,
            base: view.base,
            baseOut: stopAmount,
            usdcBal,
            baseBal: heldBase,
            movedUsdc: false,
            movedBase: false,
          });
          const exit: Record<string, unknown> = {
            type: "bundle",
            actions: [
              {
                type: best.swapType,
                tokenIn: view.base,
                amountIn: stopAmount.toString(),
                slippageBps: SLIPPAGE_BPS,
                ...(view.base === "WETH" ? {} : { base: view.base }),
              },
            ],
            // BAND_FEE_CAP_GWEI still lowers the ceiling when set, since the
            // chain charges the whole bid on the exit too.
            maxPriorityFeePerGasWei: feeCapWei(
              exitFee.feeWei,
              FEE_CAP_WEI,
            ).toString(),
            reason: `sleeve stop ${view.base} at ${px.toFixed(2)} (-${STOP_BPS}bps off peak)`,
          };
          // The early return skips the band scan below; record the regime
          // sample here or crash blocks never reach epoch-adaptive stats.
          noteObservation(obs.round, obs.epoch, obs.history, 0, minBpsEff);
          return exit;
          }
        }
      }
    }
    for (const view of views) {
      const quotes: { swapType: string; buyPx: number; sellPx: number }[] = [];
      for (const v of view.venues) {
        if (
          typeof v.sellPrice === "number" &&
          v.sellPrice > 0 &&
          typeof v.buyPrice === "number" &&
          v.buyPrice > 0
        ) {
          quotes.push({ swapType: v.swapType, buyPx: v.buyPrice, sellPx: v.sellPrice });
        } else if (v.price > 0 && v.feeBps > 0) {
          const f = v.feeBps / 10_000;
          quotes.push({
            swapType: v.swapType,
            buyPx: v.price / (1 - f),
            sellPx: v.price * (1 - f),
          });
        }
      }
      if (quotes.length < 2) continue;
      // The fair floor on the sell venue: venues pricing the base under fair
      // are skipped as sell targets — selling there books (fair - pool) as an
      // immediate mark loss. When no fair is available the floor is 0 and
      // the gate cannot block (no feed = no measurable divergence to stop).
      const fp = obs.fairPricesUsd?.[view.base as TokenSymbol];
      const sellFloorPx =
        typeof fp === "number" && fp > 0
          ? Math.max(0, fp * (1 + SELL_MIN_FAIR_BPS / 10_000))
          : 0;
      for (const buy of quotes) {
        for (const sell of quotes) {
          if (buy.swapType === sell.swapType) continue;
          const profitBps = (sell.sellPx / buy.buyPx - 1) * 10_000;
          if (profitBps > peakBps) peakBps = profitBps;
          // A pair whose last FAIL_TRIP sends produced no balance movement is
          // muted rather than retried into the same revert.
          if (
            (muteUntil[`${view.base}:${buy.swapType}->${sell.swapType}`] ?? 0) >
            roundNow
          ) {
            if (profitBps > minBpsEff) pairMuted = true;
            continue;
          }
          const floorHit = sell.sellPx < sellFloorPx;
          if (floorHit) {
            // Keep the pair as a fallback candidate: the round-trip still
            // books the spread; only the residual-sell component is unsafe.
            // Micro-range candidates still skip — under-fair sells stay
            // out of the micro tier exactly as the veto intended.
            if (profitBps > minBpsEff) {
              floorBlocked = true;
              if (floorPick === null || profitBps > floorPick.profitBps) {
                floorPick = {
                  base: view.base,
                  decimals: view.baseDecimals,
                  baseBalanceWei: view.baseBalanceWei,
                  buy,
                  sell,
                  profitBps,
                  floorSell: true,
                };
              }
            }
            continue;
          }
          if (profitBps > execPeakBps) execPeakBps = profitBps;
          if (
            profitBps > minBpsEff &&
            (pick === null || profitBps > pick.profitBps)
          ) {
            pick = {
              base: view.base,
              decimals: view.baseDecimals,
              baseBalanceWei: view.baseBalanceWei,
              buy,
              sell,
              profitBps,
              floorSell: false,
            };
          } else if (
            MICRO_ARB &&
            profitBps > MICRO_MIN_BPS &&
            (microPick === null || profitBps > microPick.profitBps)
          ) {
            // Micro tier candidate: same pair, below the band threshold but
            // above the micro floor. Muted pairs and under-fair sell venues
            // were filtered above, so they never reach this branch either.
            microPick = {
              base: view.base,
              decimals: view.baseDecimals,
              baseBalanceWei: view.baseBalanceWei,
              buy,
              sell,
              profitBps,
              floorSell: false,
            };
          }
        }
      }
    }
    recentPeakBps.push(peakBps);
    if (recentPeakBps.length > THIN_WINDOW) recentPeakBps.shift();
    const thinRegime =
      recentPeakBps.length >= THIN_MIN_SAMPLES &&
      Math.max(...recentPeakBps) < THIN_FAT_BPS;
    // Record the epoch + sample the regime's pay rate at a fixed stride —
    // per-regime memory for later epochs (issue #148).
    noteObservation(
      obs.round,
      obs.epoch,
      obs.history,
      Number.isFinite(execPeakBps) ? execPeakBps : 0,
      minBpsEff,
    );
    // Micro tier activates only when the band tier found nothing: the wide
    // band always wins the block when present. Rate limit first — a saturated
    // window skips the rest of the pipeline cheaply. The adaptive path defers
    // that check until after the cost-margin gate so each shed send is
    // classified: qualified demand (steps the cap up) or margin-rejected
    // (steps it down).
    let micro = false;
    if (
      pick === null &&
      MICRO_ARB &&
      microPick !== null &&
      thinRegime &&
      MICRO_THIN_SUPPRESS
    ) {
      return {
        type: "noop",
        reason: `thin-regime micro suppressed (peak=${peakBps.toFixed(1)} < ${THIN_FAT_BPS}bps over ${recentPeakBps.length} blocks)`,
      };
    }
    if (pick === null && MICRO_ARB && microPick !== null) {
      while (microSentAt.length > 0 && roundNow - microSentAt[0] >= 100) {
        microSentAt.shift();
      }
      if (!MICRO_ADAPTIVE) {
        if (microSentAt.length < MICRO_MAX_PER_100BLK) {
          pick = microPick;
          micro = true;
        } else {
          return {
            type: "noop",
            reason: `micro-arb rate-limited (${microSentAt.length}/${MICRO_MAX_PER_100BLK} in 100 blocks, peak=${peakBps.toFixed(1)})`,
          };
        }
      } else if (microMutedUntil > roundNow) {
        // Revert brake: the whole tier pauses after consecutive misses —
        // unlike the pair mute this is micro-tier-wide.
        return {
          type: "noop",
          reason: `micro-arb muted after revert streak (until block ${microMutedUntil}, peak=${peakBps.toFixed(1)})`,
        };
      } else {
        pick = microPick;
        micro = true;
      }
    }
    if (pick === null) pick = floorPick;
    if (pick === null) {
      return {
        type: "noop",
        reason: pairMuted
          ? `band above ${minBpsEff}bps but venue pair muted after failed sends (peak=${peakBps.toFixed(1)})`
          : floorBlocked
            ? `band above ${minBpsEff}bps but no sell venue at/above fair (peak=${peakBps.toFixed(1)})`
            : `no band above ${minBpsEff}bps (peak=${peakBps.toFixed(1)})`,
      };
    }
    if (!DIRECT_SWAPS) {
      // Stealth posture: the executor-runner's atomic lanes cover both
      // tiers this point emits for — skip the direct swap entirely rather
      // than post visible venue calls on the EOA.
      return {
        type: "noop",
        reason: `stealth: direct swaps suppressed (STEALTH_DIRECT_SWAPS=0; ${micro ? "micro" : "band"} ${pick.base} ${pick.buy.swapType}->${pick.sell.swapType} ${pick.profitBps.toFixed(1)}bps)`,
      };
    }
    const probeUnits = BigInt(
      Math.max(1, Math.round(pick.buy.buyPx * PROBE_BASE_FRACTION * 1_000_000)),
    );
    // Spendable USDC = balance minus what in-flight sends already committed:
    // the runtime's estimate runs on the same stale balance we see, so an
    // unreserved double-fire dies at transferFrom.
    const availUsdc =
      usdcBal > pendingUsdcOut() ? usdcBal - pendingUsdcOut() : 0n;
    let usdcIn = [
      (availUsdc * BALANCE_BPS) / 10_000n,
      (MAX_USDC_UNITS * BigInt(Math.round(pos.sizeMul * 100))) / 100n,
      probeUnits,
    ].reduce(
      (a, b) => (a < b ? a : b),
    );
    if (micro) {
      // Micro trades are a fraction of the band-tier size with their own hard
      // cap — the venue quotes were probed at 0.1 base, so the probe bound
      // stays in force; the size cut is on top of it.
      const flat = [
        (usdcIn * MICRO_SIZE_BPS) / 10_000n,
        MICRO_MAX_USDC_UNITS,
      ].reduce((a, b) => (a < b ? a : b));
      if (MICRO_ADAPTIVE && MICRO_PROFIT_SIZE_MULT > 0) {
        // Profit-proportional sizing: the flat-size expected profit scaled by
        // PROFIT_SIZE_MULT, floored at SIZE_FLOOR_USDC and bounded by every
        // cap already applied (probe notional, balance fraction, MAX_USDC).
        // Better opportunities buy more, thin ones buy less.
        const flatProfitUsd =
          (Number(flat) / 1e6) * (pick.profitBps / 10_000);
        let sized = BigInt(
          Math.max(
            0,
            Math.round(flatProfitUsd * MICRO_PROFIT_SIZE_MULT * 1e6),
          ),
        );
        if (sized < MICRO_SIZE_FLOOR_UNITS) sized = MICRO_SIZE_FLOOR_UNITS;
        const upper =
          usdcIn < MICRO_MAX_USDC_UNITS ? usdcIn : MICRO_MAX_USDC_UNITS;
        usdcIn = sized > upper ? upper : sized;
      } else {
        usdcIn = flat;
      }
    }
    const baseScale = 10n ** BigInt(pick.decimals);
    const pxScaled = BigInt(Math.max(1, Math.round(pick.buy.buyPx * 100)));
    const boughtBase = (usdcIn * 100n * baseScale) / (pxScaled * 1_000_000n);
    const floor = baseFloor[pick.base] ?? 0n;
    const held = BigInt(pick.baseBalanceWei) + yieldParkedWei(obs, pick.base);
    const heldRes = held > floor ? held - floor : 0n;
    const residual = sellableResidual(
      pick.base,
      BigInt(pick.baseBalanceWei),
      heldRes,
    );
    // Sell leg stays inside the same probe fraction the sell quote was measured at — excess
    // residual waits for the next bundle rather than facing impact the check never priced.
    const probeBase = (baseScale * BigInt(Math.round(PROBE_BASE_FRACTION * 1000))) / 1000n;
    // Sleeve accounting. Total sleeve value is every base's residual (balance minus
    // endowment floor) marked at basePx; capped at SLEEVE_CAP_BPS of the portfolio.
    // hold + under cap: keep KEEP_BPS of the new buy, residual stays parked.
    // hold + over cap: sell only the excess residual down to the cap.
    // stopped: sweep everything as before (residual is ~0 after the exit anyway).
    // Parked base counts on BOTH sides of the sleeve cap: it is still
    // portfolio value (devin-review on #128: counting it in sleeveTotal
    // but not portfolio sells profitable inventory that fits the limit).
    const portfolioUsd =
      Number(usdcBal) / 1e6 +
      views.reduce(
        (acc, v) =>
          acc +
          ((Number(v.baseBalanceWei) + Number(yieldParkedWei(obs, v.base))) /
            Number(10n ** BigInt(v.baseDecimals))) *
            (basePx[v.base] ?? 0),
        0,
      );
    const sleeveTotalUsd = views.reduce((acc, v) => {
      const f = baseFloor[v.base] ?? 0n;
      const h = BigInt(v.baseBalanceWei) + yieldParkedWei(obs, v.base);
      const r = h > f ? h - f : 0n;
      return acc + (Number(r) / Number(10n ** BigInt(v.baseDecimals))) * (basePx[v.base] ?? 0);
    }, 0);
    const capUsd = (portfolioUsd * SLEEVE_CAP_BPS) / 10_000;
    const sleevePx = basePx[pick.base] ?? 0;
    // The cap is portfolio-wide: this base's slice is what the other bases' sleeves
    // leave of it, so combined sleeves cannot exceed capUsd.
    const pickResUsd = (Number(residual) / Number(baseScale)) * sleevePx;
    const capUsdForPick = Math.max(
      0,
      capUsd - Math.max(0, sleeveTotalUsd - pickResUsd),
    );
    const capBase =
      sleevePx > 0
        ? BigInt(Math.floor((capUsdForPick / sleevePx) * Number(baseScale)))
        : 0n;
    // A below-fair sell leg carries only the just-bought base: the residual
    // slice is inventory, and selling it under fair books the mark loss the
    // floor exists to prevent.
    const excessRes =
      !pick.floorSell && residual > capBase ? residual - capBase : 0n;
    // Keep the new buy's slice only inside the room the total sleeve still has —
    // a flat KEEP_BPS of a large buy could overshoot the cap.
    const roomBase =
      sleevePx > 0
        ? BigInt(
            Math.floor(
              (Math.max(0, capUsd - sleeveTotalUsd) / sleevePx) *
                Number(baseScale),
            ),
          )
        : 0n;
    const wantKeep = (boughtBase * KEEP_BPS) / 10_000n;
    // Micro round trips keep nothing — at micro size a sleeve slice is dust
    // that still costs sell-leg gas to unwind later.
    const keepAmt = micro
      ? 0n
      : sleeveState[pick.base]?.mode === "hold"
        ? wantKeep < roomBase
          ? wantKeep
          : roomBase
        : 0n;
    const swept = pick.floorSell
      ? ((boughtBase - keepAmt) * SELL_FILL_BPS) / 10_000n
      : sleeveState[pick.base]?.mode === "stopped"
        ? (boughtBase * SELL_FILL_BPS) / 10_000n + residual
        : ((boughtBase - keepAmt) * SELL_FILL_BPS) / 10_000n + excessRes;
    const baseIn = swept < probeBase ? swept : probeBase;
    if (usdcIn <= 0n || baseIn <= 0n) {
      return { type: "noop", reason: "computed size zero" };
    }
    // Blocks order by maxFeePerGas but charge the whole bid (bid x gas). Bid a share of
    // the expected profit so thin bands cost little while fat bands still outbid
    // same-band competitors, clamped to the protocol fee bounds.
    const wethVenue = views
      .find((v) => v.base === "WETH")
      ?.venues.find((v) => v.price > 0);
    const ethUsd = wethVenue?.price ?? 3000;
    const profitUsd = (Number(usdcIn) / 1e6) * (pick.profitBps / 10_000);
    const budgetWei = BigInt(
      Math.max(0, Math.round(((profitUsd * BID_SHARE) / ethUsd) * 1e18)),
    );
    const minFee = BigInt(obs.limits.defaultPriorityFeePerGasWei);
    const maxFee = BigInt(obs.limits.maxPriorityFeePerGasWei);
    // The knob lowers both ends of the clamp: the cap the bid can reach and
    // the cheapest fee we'd emit — bandFeeWei gates on the floor, so keeping
    // raw minFee there would gas-gate bids the wallet can fund at the knob.
    const lo = feeCapWei(minFee, FEE_CAP_WEI);
    // Existing cap logic (thin-regime ceiling over the protocol max) with the
    // optional global knob layered on top: it only ever tightens.
    const cap = feeCapWei(
      thinRegime && THIN_CAP_WEI < maxFee ? THIN_CAP_WEI : maxFee,
      FEE_CAP_WEI,
    );
    const bid = budgetWei / GAS_ESTIMATE;
    // Competition-aware bid: the obs competition signal carries last block's
    // top rival priority fee (economicGas auctions, ADR 0011). Pay only
    // compMax + overbidBps when that undercuts the profit-share bid — blocks
    // order by signed fee, so anything above it buys no ordering. Never
    // raises above the value bid (an overpriced auction is lost on purpose).
    const compMaxWei = BigInt(
      obs.competition?.maxCompetitorPriorityFeeWei ?? "0",
    );
    const compWant = competitionBidWei({
      wantWei: bid,
      competitorMaxWei: compMaxWei,
      overbidBps: COMP_OVERBID_BPS,
    });
    const want = compWant < lo ? lo : compWant > cap ? cap : compWant;
    // Affordability clamp: the submit path estimates every tx with the bid's
    // fee fields attached, and this node caps eth_estimateGas at
    // balance/feePerGas -- signing a fee the wallet cannot fund turned every
    // pair-leg estimate into "gas required exceeds allowance" (submit_failed,
    // never broadcast). Clamp the bid to what the observed balance can pay for
    // the bundle's worst-case gas; when even the default fee is unfundable the
    // emit is dead work, so skip it until the refill lands.
    const feeDec = bandFeeWei({
      wantWei: want,
      minFeeWei: lo,
      // The signed fee clamps to the protocol cap (participantFees), not to
      // the strategy's own bid cap — want already carries the thin/fat cap.
      capWei: maxFee,
      ethWei: BigInt(obs.balances.ethWei || "0"),
      reserveGas: GAS_RESERVE,
      baseFeeWei: ASSUMED_BASE_FEE_WEI,
    });
    if (!feeDec.ok) {
      return { type: "noop", reason: `gas-gated: ${feeDec.reason}` };
    }
    if (micro) {
      // Honest cost check for the thin tier: the chain charges the WHOLE bid
      // (fee x gas), so the emitted fee times the bundle gas is the real cost.
      // Send only when the fee-inclusive expected profit exceeds that cost by
      // the margin — a spread that merely covers its own gas is a bleed.
      const gasUsd =
        (Number(feeDec.feeWei) / 1e18) * Number(GAS_ESTIMATE) * ethUsd;
      // The sell leg only claims SELL_FILL_BPS of the buy output — the
      // retained fraction stays in base, marked at fair. When fair sits under
      // the buy quote that mark is a booked loss; profitUsd counts the full
      // round trip, so charge the retained slice's mark loss against the
      // gate instead of letting inventory depreciation masquerade as edge.
      // Only the oracle fair counts here — without it the mid fallback in
      // basePx prices the retained slice inside the very spread being
      // harvested, double-charging ~half the spread as a fictitious mark
      // loss. A missing fair feed leaves the term inert (same convention as
      // the sell-floor gate).
      const fp = obs.fairPricesUsd?.[pick.base as TokenSymbol];
      const fairPx = typeof fp === "number" && fp > 0 ? fp : 0;
      const retainedLossUsd =
        fairPx > 0 && fairPx < pick.buy.buyPx
          ? (1 - Number(SELL_FILL_BPS) / 10_000) *
            (Number(usdcIn) / 1e6) *
            (1 - fairPx / pick.buy.buyPx)
          : 0;
      const needUsd = gasUsd * (1 + MICRO_MARGIN_BPS / 10_000) + retainedLossUsd;
      if (profitUsd <= needUsd) {
        if (MICRO_ADAPTIVE) {
          // Margins are compressing — count rejections toward a cap
          // step-down. A rejection is also market activity, so it holds the
          // quiet-window decay clock too.
          microRejectAt.push(roundNow);
          microCapTouchedAt = roundNow;
          if (
            microRejectAt.length >= MICRO_ADAPT_DOWN_REJECTS &&
            microCapBonus > 0
          ) {
            microCapBonus--;
            microRejectAt.length = 0;
          }
        }
        return {
          type: "noop",
          reason: `micro-arb below cost margin: profit $${profitUsd.toFixed(2)} <= gas $${gasUsd.toFixed(2)} x ${(1 + MICRO_MARGIN_BPS / 10_000).toFixed(2)} + retained $${retainedLossUsd.toFixed(2)} (peak=${peakBps.toFixed(1)})`,
        };
      }
      if (MICRO_ADAPTIVE) {
        // Deferred rate check: only margin-qualified candidates reach it, so
        // a send the cap sheds here is proven demand — count it toward a
        // step-up.
        const cap = MICRO_MAX_PER_100BLK + microCapBonus;
        if (microSentAt.length >= cap) {
          microSkipAt.push(roundNow);
          microCapTouchedAt = roundNow;
          let step = "";
          if (
            microSkipAt.length >= MICRO_ADAPT_STEP_SKIPS &&
            microCapBonus < MICRO_CAP_MAX_BONUS
          ) {
            microCapBonus++;
            microSkipAt.length = 0;
            step = `, cap+1→${MICRO_MAX_PER_100BLK + microCapBonus}`;
          }
          return {
            type: "noop",
            reason: `micro-arb rate-limited (${microSentAt.length}/${cap} in 100 blocks${step}, peak=${peakBps.toFixed(1)})`,
          };
        }
      }
    }
    // Hard ceiling on the emitted fee: catches a knob below minFee too.
    const fee = feeCapWei(feeDec.feeWei, FEE_CAP_WEI).toString();
    const pricedClipUnits = BigInt(
      Math.max(1, Math.round(pick.buy.buyPx * PRICED_CLIP_FRACTION * 1_000_000)),
    );
    const buySlippageBps =
      usdcIn > pricedClipUnits ? DEEP_CLIP_SLIPPAGE_BPS : SLIPPAGE_BPS;
    const withBase = (a: Record<string, unknown>): Record<string, unknown> =>
      pick.base === "WETH" ? a : { ...a, base: pick.base };
    const bundle = {
      type: "bundle",
      actions: [
        withBase({
          type: pick.buy.swapType,
          tokenIn: "USDC",
          amountIn: usdcIn.toString(),
          slippageBps: buySlippageBps,
        }),
        withBase({
          type: pick.sell.swapType,
          tokenIn: pick.base,
          amountIn: baseIn.toString(),
          slippageBps: SLIPPAGE_BPS,
        }),
      ],
      maxPriorityFeePerGasWei: fee,
    };
    // Emit-time economics gate for the atomic path: miss telemetry
    // (x<PAIR>+<age>b<bps>u<usd>) shows the expired-send cohort concentrated
    // at sub-$50 estimates — clips the executor's profit assert always
    // rejects mid-flight, so sending them only feeds FAIL_TRIP mutes.
    // Decline before the reservation when the atomic emit would carry a
    // below-floor estimate.
    const atomicEligible =
      ATOMIC_BAND &&
      ATOMIC_EXECUTOR !== null &&
      ATOMIC_SEGMENT !== null &&
      excessRes === 0n &&
      sleeveState[pick.base]?.mode !== "stopped" &&
      atomicVenue(pick.base, pick.buy.swapType) !== null &&
      atomicVenue(pick.base, pick.sell.swapType) !== null &&
      ATOMIC_SEGMENT.markets.find((m) => m.base === pick.base)?.baseToken !==
        undefined;
    if (atomicEligible && profitUsd < ATOMIC_MIN_EST_USD) {
      return {
        type: "noop",
        reason: `atomic emit below $${ATOMIC_MIN_EST_USD} min estimate: profit $${profitUsd.toFixed(2)} (peak=${peakBps.toFixed(1)})`,
      };
    }
    // Regime sleep: while the peak window stays thin the landed atomic
    // clips bleed a few dollars per send (spread real, fills stale) —
    // decline the whole emit rather than only the sub-floor cohort.
    if (atomicEligible && thinRegime && ATOMIC_THIN_SUPPRESS) {
      return {
        type: "noop",
        reason: `thin-regime atomic suppressed (peak=${peakBps.toFixed(1)} < ${THIN_FAT_BPS}bps over ${recentPeakBps.length} blocks, profit $${profitUsd.toFixed(2)})`,
      };
    }
    // Reserve both legs' outflows: a still-pending send never feeds a
    // second decision the same inventory, and an expired reservation is
    // judged landed-or-missed on the next decide. The atomic path reserves
    // only the USDC it commits — the EOA never sends base, it RECEIVES the
    // executor's sweep — and its entry is flagged so the settle judge reads
    // any movement as landed (a revert moves nothing = miss).
    const pending: Pending = {
      key: `${pick.base}:${pick.buy.swapType}->${pick.sell.swapType}`,
      block: roundNow,
      usdcOut: usdcIn,
      base: pick.base,
      // A floor-sell round trip sells only the just-bought base — the
      // wallet's residual never leaves, so it must not be reserved against
      // inventory (a pending reservation would suppress the sleeve stop on
      // the real bag). The atomic flag reads any balance movement as the
      // landing evidence this send produces: reverts move nothing.
      baseOut: pick.floorSell ? 0n : baseIn,
      usdcBal,
      baseBal: held,
      movedUsdc: false,
      movedBase: false,
      micro,
      atomic: pick.floorSell,
      estBps: pick.profitBps,
      estUsd: profitUsd,
    };
    pendingSends.push(pending);
    if (micro) microSentAt.push(roundNow);
    if (
      ATOMIC_BAND &&
      ATOMIC_EXECUTOR !== null &&
      ATOMIC_SEGMENT !== null
    ) {
      const buyVenue = atomicVenue(pick.base, pick.buy.swapType);
      const sellVenue = atomicVenue(pick.base, pick.sell.swapType);
      const baseToken = ATOMIC_SEGMENT.markets.find(
        (m) => m.base === pick.base,
      )?.baseToken;
      // A base or swapType missing from the segment map falls back to the
      // bundle — an emit that cannot build its calls must not drop the
      // trade silently. So does a round trip that needs to sell EOA-held
      // residual (over-cap excess or a stopped sleeve's unwind): the
      // executor pulls USDC only and can never sell inventory it does not
      // receive, so residual exits keep the bundle path.
      const atomic =
        excessRes === 0n &&
        sleeveState[pick.base]?.mode !== "stopped" &&
        buyVenue !== null &&
        sellVenue !== null &&
        baseToken !== undefined;
      if (atomic) {
        const usdc = ATOMIC_SEGMENT.usdc;
        // Wall clock + drift margin — the devnet chain clock runs ~11
        // days ahead of wall time, so a nominal-seconds deadline reverts
        // as "Transaction too old" on every send (see ATOMIC_DEADLINE_S).
        const deadline =
          BigInt(Math.floor(Date.now() / 1000)) + ATOMIC_DEADLINE_S;
        // Floor = expected profit net of the emitted fee's gas cost (the
        // runner's net-aware floor: minProfit + gasUsdc on top of the gross
        // estimate). The knob can only raise it.
        const expectedUnits = BigInt(Math.max(0, Math.round(profitUsd * 1e6)));
        const gasUnits = BigInt(
          Math.max(
            0,
            Math.round(
              (Number(feeDec.feeWei) / 1e18) *
                Number(ATOMIC_GAS_ESTIMATE) *
                ethUsd *
                1e6,
            ),
          ),
        );
        const estNet = expectedUnits > gasUnits ? expectedUnits - gasUnits : 0n;
        const floor =
          estNet > ATOMIC_MIN_PROFIT_UNITS ? estNet : ATOMIC_MIN_PROFIT_UNITS;
        // The contract's profit assert counts the USDC delta vs the pull,
        // so the sell must cover ~all of the buy — keeping a slice unsold
        // (keepAmt/SELL_FILL haircut) would strand bought base AND leave
        // the delta short of principal, reverting every ordinary band.
        // Sell the buy leg's guaranteed output: the executor's balance can
        // never be below its own minOut, and the sweep returns the
        // over-fill to the owner — KEEP_BPS inventory simply never
        // accumulates while the atomic path is on.
        const buyMinOut = applySlippage(boughtBase, BigInt(buySlippageBps));
        const sellBase = buyMinOut < probeBase ? buyMinOut : probeBase;
        // The unsold slice's cost (the buy-slippage haircut + any probe
        // cap) returns home as swept base, not cash — deduct it from the
        // cash floor, else the assert demands more than the sell can
        // return and thin bands revert on every send.
        const unsoldCost =
          (usdcIn * (boughtBase - sellBase)) / boughtBase;
        // The knob is a hard operator floor — the unsold-cost deduction may
        // only lower the estimate-derived part of it.
        const adjFloor =
          floor > unsoldCost && floor - unsoldCost > ATOMIC_MIN_PROFIT_UNITS
            ? floor - unsoldCost
            : ATOMIC_MIN_PROFIT_UNITS;
        // Expected sell proceeds for the actually-sold amount, from the
        // band margin that priced this pick.
        const expectedSell =
          (usdcIn *
            sellBase *
            (10_000n + BigInt(Math.max(0, Math.round(pick.profitBps))))) /
          (boughtBase * 10_000n);
        const calls = [
          ...legCalls(
            usdc,
            buyVenue,
            usdc,
            baseToken,
            usdcIn,
            buyMinOut,
            ATOMIC_EXECUTOR,
            deadline,
          ),
          // Bound the sell swap by expected proceeds minus slippage,
          // NOT pull+floor: at inclusion-time prices the quote is stale,
          // and the assert already rejects a fill that settles below
          // pull+adjFloor — a tight swap bound just turns drift into
          // whole-tx reverts.
          ...legCalls(
            usdc,
            sellVenue,
            baseToken,
            usdc,
            sellBase,
            applySlippage(expectedSell, ATOMIC_SELL_MINOUT_BPS),
            ATOMIC_EXECUTOR,
            deadline,
          ),
        ];
        pending.baseOut = 0n;
        pending.atomic = true;
        pending.settleBlocks = Math.max(
          PENDING_SETTLE_BLOCKS,
          ATOMIC_SETTLE_ROUNDS,
        );
        return {
          type: "rawTx",
          tx: {
            to: ATOMIC_EXECUTOR,
            data: encodeExecute(
              calls,
              usdc,
              usdcIn,
              usdc,
              adjFloor,
              [baseToken],
            ),
          },
          maxPriorityFeePerGasWei: fee,
        };
      }
    }
    if (pick.floorSell) {
      // A non-atomic round trip cannot guarantee the sell leg touches only
      // the just-bought base: if the buy leg reverts and the sell lands,
      // it sells wallet inventory below fair — the loss the floor exists
      // to prevent. Emit only via the atomic executor and drop the
      // reservation taken above (nothing was sent).
      pendingSends.pop();
      return {
        type: "noop",
        reason: `floor round-trip skipped: atomic executor unavailable (${pick.base} ${pick.buy.swapType}->${pick.sell.swapType})`,
      };
    }
    return bundle;
  } catch (error) {
    return { type: "noop", reason: `error: ${error}` };
  }
}

function intEnv(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isInteger(v) && v > 0 ? v : fallback;
}

// BigInt env for wei-denominated knobs (intEnv's Number would round past
// 2^53). Same fall-through shape as intEnv: unset/non-integer -> fallback.
function weiEnv(name: string, fallback: string): bigint {
  const v = process.env[name];
  if (v === undefined || v.trim() === "") return BigInt(fallback);
  try {
    // Same >0 requirement as intEnv: 0/negative falls back (disabling is
    // AGENT_FUEL_GUARD's job). BigInt only takes decimal integers —
    // "1e17"-style input falls back rather than silently re-rounding.
    const parsed = BigInt(v);
    return parsed > 0n ? parsed : BigInt(fallback);
  } catch {
    return BigInt(fallback);
  }
}

function signedIntEnv(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isInteger(v) ? v : fallback;
}

function numEnv(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}
