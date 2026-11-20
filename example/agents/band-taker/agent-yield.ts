// agent-yield.ts — pure idle-balance yield layer for band-taker's decide().
//
// Parks wallet inventory that the taker/LP layers are not using this tick in
// the two near-riskless venues the devnet exposes:
//   - aaveSupply:        idle USDC / WETH above a floor earns supply yield;
//                        aaveWithdraw pulls it back when a planned action
//                        needs it or the balance falls under the floor.
//   - liquityProvideToSP: idle eUSD above a floor enters the Stability Pool,
//                        earning liquidation collateral at a discount plus
//                        LQTY issuance. Skipped entirely during Recovery
//                        Mode — an SP strained by system stress is exactly
//                        when deposits and withdrawals are least reliable.
//
// Like agent-lp.ts the layer is a pure function of projected obs values: the
// caller hands it balances already net of every in-flight reservation
// (pendingSends, including the just-emitted taker bundle), so a supply can
// never double-commit inventory a same-tick action plans to spend. Aave
// withdraws are capped by the observed pool liquidity when the observation
// carries it.
//
// Nothing here touches the gas earmark: the caller passes wethReserveWei so
// the WETH the fuel guard relies on for its unwrap rescue is never supplied.
//
// Env (parsed by yieldConfigFromEnv; both lanes OFF by default):
//   YIELD_AAVE            "1" enables the Aave supply/withdraw lane.
//   YIELD_AAVE_MIN_USD    idle USDC floor in whole-dollar units (default 5000).
//   YIELD_AAVE_MIN_WETH_WEI  idle WETH floor; integer = wei, decimal = ETH
//                         (default 0.5e18).
//   YIELD_AAVE_STEP_USD   hysteresis around the USDC floor (default 1000):
//                         supply only fires on an excess >= step and withdraw
//                         only on a deficit >= step, so a wallet oscillating
//                         at the floor does not ping-pong supply<->withdraw
//                         every few blocks. The effective step floors at the
//                         dust guard (1 USDC), so even a zero step suppresses
//                         sub-1-USDC supply AND deficit triggers — a deliberate
//                         change from the old any-deficit-withdraws rule
//                         (sub-$1 refills burn gas for nothing).
//   YIELD_AAVE_STEP_WETH_WEI same band for the WETH leg (default 0.5e18);
//                         integer = wei, decimal = ETH; effective step floors
//                         at 0.001 WETH for the same reason.
//   YIELD_SP              "1" enables the Stability Pool lane.
//   YIELD_SP_MIN_EUSD     idle eUSD floor in decimal eUSD (default 5000).
//   YIELD_SUPPLY_MIN_INTERVAL_BLOCKS
//                         minimum rounds between supply-side emits
//                         (aaveSupply / liquityProvideToSP; default 0 = every
//                         decide may supply). Withdraws always pass: a
//                         deficit is spendable capital the pipeline needs
//                         back, while parking idle funds can always wait a
//                         few blocks. Devnet 2026-11-21: supply/withdraw
//                         ping-pong at ~0% pool APY ran ~3800 yield sends/day
//                         (≈60% of all sends), each burning gas and a slot in
//                         the per-sender mempool FIFO ahead of arb txs.

export interface YieldConfig {
  aaveEnabled: boolean;
  spEnabled: boolean;
  // Minimum rounds between supply-side emits; 0 = unthrottled.
  supplyMinIntervalRounds: number;
  // Keep this much spendable inventory per asset; only the excess is parked.
  aaveMinUsdcUnits: bigint;
  aaveMinWethWei: bigint;
  // Dead band around each floor: deltas smaller than this emit nothing.
  aaveStepUsdcUnits: bigint;
  aaveStepWethWei: bigint;
  spMinEusdWei: bigint;
}

export function yieldConfigFromEnv(
  env: Record<string, string | undefined>,
): YieldConfig {
  // Decimal-string parser (same convention as lpConfigFromEnv's `units`).
  const units = (name: string, fallback: string, decimals: number): bigint => {
    const raw = env[name];
    const s = raw === undefined || raw.trim() === "" ? fallback : raw.trim();
    const [whole, frac = ""] = s.split(".");
    const fracPadded = (frac + "0".repeat(decimals)).slice(0, decimals);
    const w = whole === "" ? "0" : whole;
    if (!/^[0-9]+$/.test(w) || !/^[0-9]*$/.test(frac)) return 0n;
    return BigInt(w) * 10n ** BigInt(decimals) + BigInt(fracPadded || "0");
  };
  // _WEI-suffixed knobs accept a raw wei integer, or a decimal ETH amount
  // for readability ("0.5" = 0.5e18).
  const wei = (name: string, fallbackWei: string): bigint => {
    const raw = env[name];
    const s = raw === undefined || raw.trim() === "" ? fallbackWei : raw.trim();
    if (/^[0-9]+$/.test(s)) return BigInt(s);
    return units(name, "0", 18);
  };
  const int = (name: string, fallback: number): number => {
    const raw = env[name];
    const s = raw === undefined || raw.trim() === "" ? "" : raw.trim();
    const v = Number(s);
    return s !== "" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
  };
  return {
    aaveEnabled: env.YIELD_AAVE === "1",
    spEnabled: env.YIELD_SP === "1",
    supplyMinIntervalRounds: int("YIELD_SUPPLY_MIN_INTERVAL_BLOCKS", 0),
    aaveMinUsdcUnits: units("YIELD_AAVE_MIN_USD", "5000", 6),
    aaveMinWethWei: wei("YIELD_AAVE_MIN_WETH_WEI", "500000000000000000"),
    aaveStepUsdcUnits: units("YIELD_AAVE_STEP_USD", "1000", 6),
    aaveStepWethWei: wei("YIELD_AAVE_STEP_WETH_WEI", "500000000000000000"),
    spMinEusdWei: units("YIELD_SP_MIN_EUSD", "5000", 18),
  };
}

// ---- input projection --------------------------------------------------------

// Everything the layer reads, already projected by the caller. `avail` values
// are the wallet balance minus ALL in-flight reservations (pendingSends,
// including any taker/LP spend emitted this same tick), so a supply can never
// double-commit inventory a pending action plans to consume, and a send that
// reserved more than the floor shows up as a deficit triggering a withdraw.
export interface YieldEvalInput {
  wethAvailWei: bigint;
  usdcAvailUnits: bigint;
  eusdAvailWei: bigint;
  // WETH the layer must leave liquid for fuel/gas (the fuel guard's unwrap
  // target when enabled; 0 otherwise). The WETH keep-floor is
  // floor + reserve.
  wethReserveWei: bigint;
  // Already-parked balances (0 or undefined when the venue obs is absent).
  // USDC amounts are 6-decimal units; WETH amounts are wei.
  aaveSuppliedUsdcUnits?: bigint;
  aaveSuppliedWethWei?: bigint;
  // Pool-side withdraw liquidity; undefined = unknown (attempt anyway).
  aavePoolLiquidityUsdc?: bigint;
  aavePoolLiquidityWeth?: bigint;
  spDepositEusdWei?: bigint;
  // Withdraws already emitted but not yet landed (the caller's inbound
  // tracker). An in-flight pull is deducted from what a repeat emit may
  // still draw: once it covers the whole parked position the cap is <= 0
  // and no duplicate goes out. Not crediting it into `avail` is what keeps
  // a pending withdraw from flipping a deficit into a fake excess and
  // ping-ponging supply<->withdraw on the same funds.
  aaveWithdrawInflightUsdc?: bigint;
  aaveWithdrawInflightWeth?: bigint;
  spWithdrawInflightEusd?: bigint;
  // Supply-throttle clock: the caller's current decide round and the round of
  // the most recent supply emit. Either being absent disables the throttle.
  roundNow?: number;
  lastSupplyEmitRound?: number;
  // True = Liquity is in Recovery Mode: skip ALL SP actions this tick.
  recoveryMode?: boolean;
  // Explicit `false` = the venue is not in this run (its protocol obs is
  // absent): no leaf for that venue may be emitted — a disabled action type
  // in a bundle gets the WHOLE bundle rejected, taking taker legs with it.
  aaveAvailable?: boolean;
  liquityAvailable?: boolean;
}

export type YieldLeaf =
  | { type: "aaveSupply"; asset: "USDC" | "WETH"; amount: string }
  | { type: "aaveWithdraw"; asset: "USDC" | "WETH"; amount: string }
  | { type: "liquityProvideToSP"; amountEusdWei: string }
  | { type: "liquityWithdrawFromSP"; amountEusdWei: string };

export type YieldPlan = { kind: "noop" } | { kind: "plan"; leaves: YieldLeaf[] };

// Dust guards: below these an excess is not worth a transaction.
const MIN_SUPPLY_USDC = 1_000_000n; // 1 USDC
const MIN_SUPPLY_WETH = 1_000_000_000_000_000n; // 0.001 WETH
const MIN_SUPPLY_EUSD = 1_000_000_000_000_000_000n; // 1 eUSD

const clamp = (v: bigint, lo: bigint, hi: bigint): bigint =>
  v < lo ? lo : v > hi ? hi : v;

export function yieldEvaluate(input: YieldEvalInput, cfg: YieldConfig): YieldPlan {
  const leaves: YieldLeaf[] = [];
  // Supply throttle: suppress parking emits inside the interval. Withdraws
  // are exempt — they return spendable capital, not discretionary parking.
  const supplyThrottled =
    cfg.supplyMinIntervalRounds > 0 &&
    input.roundNow !== undefined &&
    input.lastSupplyEmitRound !== undefined &&
    input.roundNow - input.lastSupplyEmitRound < cfg.supplyMinIntervalRounds;

  if (cfg.aaveEnabled && input.aaveAvailable !== false) {
    // USDC leg.
    {
      const keep = cfg.aaveMinUsdcUnits;
      const supplied = input.aaveSuppliedUsdcUnits ?? 0n;
      const step =
        cfg.aaveStepUsdcUnits > MIN_SUPPLY_USDC
          ? cfg.aaveStepUsdcUnits
          : MIN_SUPPLY_USDC;
      if (input.usdcAvailUnits >= keep) {
        const excess = input.usdcAvailUnits - keep;
        if (excess >= step && !supplyThrottled) {
          leaves.push({
            type: "aaveSupply",
            asset: "USDC",
            amount: excess.toString(),
          });
        }
      } else if (supplied > 0n) {
        const deficit = keep - input.usdcAvailUnits;
        const liq = input.aavePoolLiquidityUsdc;
        const cap =
          liq === undefined ? supplied : supplied < liq ? supplied : liq;
        const inFlight = input.aaveWithdrawInflightUsdc ?? 0n;
        const pullable = cap - inFlight;
        // The in-flight pull already serves the deficit: emit only for the
        // part it does not cover, capped by what the position still holds.
        const amt = clamp(
          deficit - inFlight,
          0n,
          pullable > 0n ? pullable : 0n,
        );
        // Gate on the deficit, not the clamped amount: a large deficit
        // must still pull whatever the supplied/liquidity cap allows.
        if (deficit >= step && amt > 0n) {
          leaves.push({ type: "aaveWithdraw", asset: "USDC", amount: amt.toString() });
        }
      }
    }
    // WETH leg (reserve covers the fuel earmark).
    {
      const keep = cfg.aaveMinWethWei + input.wethReserveWei;
      const supplied = input.aaveSuppliedWethWei ?? 0n;
      const step =
        cfg.aaveStepWethWei > MIN_SUPPLY_WETH
          ? cfg.aaveStepWethWei
          : MIN_SUPPLY_WETH;
      if (input.wethAvailWei >= keep) {
        const excess = input.wethAvailWei - keep;
        if (excess >= step && !supplyThrottled) {
          leaves.push({
            type: "aaveSupply",
            asset: "WETH",
            amount: excess.toString(),
          });
        }
      } else if (supplied > 0n) {
        const deficit = keep - input.wethAvailWei;
        const liq = input.aavePoolLiquidityWeth;
        const cap =
          liq === undefined ? supplied : supplied < liq ? supplied : liq;
        const inFlight = input.aaveWithdrawInflightWeth ?? 0n;
        const pullable = cap - inFlight;
        const amt = clamp(
          deficit - inFlight,
          0n,
          pullable > 0n ? pullable : 0n,
        );
        if (deficit >= step && amt > 0n) {
          leaves.push({ type: "aaveWithdraw", asset: "WETH", amount: amt.toString() });
        }
      }
    }
  }

  if (
    cfg.spEnabled &&
    input.liquityAvailable !== false &&
    !input.recoveryMode
  ) {
    const keep = cfg.spMinEusdWei;
    const deposited = input.spDepositEusdWei ?? 0n;
    if (input.eusdAvailWei >= keep) {
      const excess = input.eusdAvailWei - keep;
      if (excess >= MIN_SUPPLY_EUSD && !supplyThrottled) {
        leaves.push({ type: "liquityProvideToSP", amountEusdWei: excess.toString() });
      }
    } else if (deposited > 0n) {
      const deficit = keep - input.eusdAvailWei;
      const inFlight = input.spWithdrawInflightEusd ?? 0n;
      const pullable = deposited - inFlight;
      const amt = clamp(
        deficit - inFlight,
        0n,
        pullable > 0n ? pullable : 0n,
      );
      if (amt > 0n) {
        leaves.push({ type: "liquityWithdrawFromSP", amountEusdWei: amt.toString() });
      }
    }
  }

  if (leaves.length === 0) return { kind: "noop" };
  return { kind: "plan", leaves };
}
