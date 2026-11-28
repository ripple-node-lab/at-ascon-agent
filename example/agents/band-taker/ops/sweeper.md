# Sweeper leg — direct EOA two-tx venue-spread arb

The `sweep` leg takes thin cross-venue spreads that the atomic ArbExecutor
route must skip: the atomic route pays for `transferFrom` + swapA + swapB +
profit assert + sweep (~200–400k gas + `BAND_MIN_PROFIT_USD` floor), so a
clean 10–40 bps spread on a few hundred dollars never clears it. The sweep
does the same round trip as two plain EOA swaps (buy on the cheap venue,
sell back on the rich one) at a deliberately low fee bid — the same shape
`clean-arb` runs every block at ~113k gas/leg, 0.1 gwei flat.

Everything is read-quoted from the same venues the `pair`/`edge` legs already
probe (`quoteSpec` / `getAmountsOut` / `quoteExactIn` / `queryBatchSwap`), in
its own eval lane — no extra RPC on the other legs' hot path.

## Shape of a round trip

```
leg-1  USDC -> base   on the best-buy venue   (UniV3 router / Curve pool / Balancer vault)
leg-2  base -> USDC   on the best-sell venue  (immediately after leg-1's receipt)
```

- Leg-1's `amountOutMinimum` is the *coupled* buy floor: the fill below which
  even a quote-perfect leg-2 can no longer cover principal+gas+minNet
  (`max(ARB_SLIPPAGE_BPS haircut, sweepBuyFloorBase(floor × baseOut /
  usdcBack))`). On thin spreads it sits just under the quote — a materially
  worse fill reverts leg-1 (gas only) instead of stranding a position leg-2's
  floor would reject anyway.
- Leg-2's `amountOutMinimum` is `leg2FloorUsdc = size + gasUsdc + SWEEP_MIN_NET_USD`
  — the same provable-profit bar the atomic assert enforces, expressed as a
  swap floor instead of a contract revert. At dispatch the floor is recomputed
  with leg-1's **landed** gas and leg-2's real estimate (not the modeled
  `SWEEP_LEG2_GAS`), so a sell that costs more than the model can never
  "clear" a floor that no longer covers it. If the venue moved past it, the
  send is skipped / the tx reverts, and the rescue path takes over.
- Leg-2 sells **the base amount leg-1's receipt actually moved** to the EOA
  (from `receiptDeltas`), never the quote estimate and never the whole
  sleeve — other legs' inventory is untouchable.

## Failure ladder (the core new risk vs atomic)

| stage | outcome | consequence |
|---|---|---|
| leg-1 reverts | gas only, no position | counts toward the leg-fail mute + revert-rate signal; block ends |
| leg-1 lands, leg-2 reverts / un-sendable | position held | **rescue**: re-quote the sell on every *other* venue in the same block; needs allowance ≥ received base AND `SWEEP_UNWIND_MIN_FAIR_BPS` vs the feed fair |
| rescue lands | round trip closed | `sweep-rescue{landed:true}`; leg-2's revert still counts in the failure window |
| rescue fails | bounded residual | `sweep-residual{size,fairUsd}`; **all new entries pause** while it's open; unwound next blocks by `advanceSweepResidual` at `min(fair-cleared quote)` guarded by the same fair floor |

Worst-case open exposure = the largest sendable rung — `SWEEP_MAX_USD`, or
`SWEEP_SCALE_MAX_USD` when the opt-in scaled rungs are configured — worth of
base at fair, held until a
venue pays ≥ `fair × (1 + SWEEP_UNWIND_MIN_FAIR_BPS)` — the leg cannot be
forced to dump at a bad price; it waits (cooldown `SWEEP_UNWIND_RETRY_BLOCKS`
between attempts). The residual journals to `SWEEP_RESIDUAL_PATH` so a crash +
watchdog relaunch resumes the unwind instead of forgetting the position (a
journal stamped above the current tip is dropped as stale — reset chain). The
journal is also stamped `phase:"open"` from leg-1's send until the round trip
closes, so a mid-trip stop still restores the unwind — the restore sells
`min(held balance, journaled amount)`, which self-corrects for a reverted or
partial leg-1 and for a leg-2 that landed just before the stop. The unwind is
protective: like the sleeve guard's own exit it still runs under low fuel
rather than waiting for a refuel.

Cooldowns mirror `agent.ts`'s missStreak/muteUntil: after
`SWEEP_LEG_FAIL_TRIP` consecutive degraded round trips on a base, that market
mutes for `SWEEP_LEG_MUTE_BLOCKS`. A clean or rescued landing resets the
streak; every failure stays in a trailing `SWEEP_MODE_FAIL_WINDOW` count that
feeds the mode decision.

## Mode switching — `sweep-mode.ts`

`decideSweepMode(mode, signals, thresholds)` is a **pure function**:
`(signals) → { mode, reasons }`, no I/O. The eval lane gathers the signals
from chain state and the runner's existing trackers, calls it, logs a
`sweep-mode{chosen,why}` event per market per block, and obeys the verdict.
A future strategy layer (env pin, LLM, scoring oracle) can override the
decision at that seam — the leg internals only see the verdict, never the
policy. That seam is the contract: change the inputs or the table, not the
sweep's plumbing.

Signals (all chain-derived, no LLM):

- `spreadBps` — quoted sell-now buy-later spread in USDC (bps of size)
- `atomicBreakevenBps` — atomic route's modeled cost (`SWEEP_ATOMIC_GAS` ×
  fee + `BAND_MIN_PROFIT_USD`) as bps of the same size
- `persistArmed` — `K-of-M` hit window on the spread ≥ `SWEEP_PERSIST_MIN_BPS`
  (reuses `depegObserve`/`depegArmed` from `depeg-math.ts`; defaults 3-of-8)
- `divergenceBps` — largest |best venue price − feed fair| across sizes,
  EXEMPTING the pair's single most-dislocated venue (a lone off-fair pool
  is the spread the round trip captures; two dislocated leg venues still
  count as stress). Logged as `divBpsExempt`; `divBps` keeps the raw max
- `drawdownBps` — the market's rolling drawdown (the sleeve guard's shared
  tracker — `ddBps`)
- `depegArmed` — the runner's eUSD depeg detector (stress episode)
- `recentFailures` — this base's leg failures inside `SWEEP_MODE_FAIL_WINDOW`

Decision matrix (`SWEEP_MODE=auto`, in order — first match wins):

| condition | mode | why |
|---|---|---|
| `recentFailures ≥ SWEEP_MODE_MAX_FAILURES` | `neither` | leg-failure-rate |
| `spreadBps ≥ atomicBreakevenBps` | `atomic` | atomic-affordable — safety wins when the atomic route can pay for itself (the sweep stays out of the way) |
| `spreadBps ≥ SWEEP_MODE_MAX_SPREAD_BPS` | `neither` | spread-too-wide — wide sub-atomic spreads are treated as informed-flow volatility, not thin spread capture |
| `depegArmed` | `neither` | stress episode — directional risk |
| `divergenceBps ≥ SWEEP_MODE_MAX_DIV_BPS` | `neither` | venue–oracle divergence = broken or moving pool |
| `drawdownBps ≥ SWEEP_MODE_MAX_DD_BPS` | `neither` | market in drawdown |
| `drawdownBps` unknown (no tracker) | `neither` | signal-doubt — auto never sweeps blind |
| spread < `SWEEP_PERSIST_MIN_BPS` 3-of-8 unarmed | `neither` | not-persistent — flicker, not a regime |
| otherwise (calm, persistent, sub-breakeven spread) | `sweep` | calm-persistent |

`SWEEP_MODE` overrides: `off` → `neither` always; `atomic-only` → `atomic`
(sweep lane evaluates and logs but never trades — useful as a dry signal);
`sweep-only` → `sweep` (skips the stress gates — use only for drills).

**The verdict is a routing decision for this lane's spread traffic, not a
market-wide switch.** `atomic` means "the spread is thick enough that the
pair scan's atomic route should take it — this leg stays out of the way";
`neither` means "this leg trades nothing". Other legs (pair, edge, lst-arb)
keep their own gates and still send on their own merits — `neither` does not
pause them.

## Env

| var | default | meaning |
|---|---|---|
| `SWEEP_ENABLED` | `1` | master switch for the lane (`0` removes every sweep read + send) |
| `SWEEP_MODE` | `auto` | `auto` / `atomic-only` / `sweep-only` / `off` |
| `SWEEP_BASES` | `WETH,WBTC` | comma-separated bases to sweep (market must have a feed in `EDGE_FEEDS`) |
| `SWEEP_SIZES_USD` | `200,400,800` | ladder probed per block per market (clipped at `SWEEP_MAX_USD` and the block's shared USDC cap) |
| `SWEEP_MAX_USD` | `800` | per-sweep notional ceiling — also the residual exposure bound |
| `SWEEP_SCALE_SIZES_USD` | `""` (off) | extra rungs quoted only when the base ladder's winning spread-at-size ≥ `SWEEP_SCALE_ARM_BPS`; empty = byte-identical base behavior |
| `SWEEP_SCALE_ARM_BPS` | `0` (off) | base-ladder spread that arms the extra quote wave — thin blocks pay no extra reads |
| `SWEEP_SCALE_MAX_USD` | = `SWEEP_MAX_USD` | ceiling for the extra rungs; when SIZES+ARM are set it also widens the approve-grant envelope and the residual bound |
| `SWEEP_SCALE_MIN_EDGE_BPS` | `0` (off) | absolute spread floor for scaled rungs. Use the measured band floor (the deployed lane uses `18`): exact-size quotes already include own-impact, while the adaptive drift term can still tighten above this after fills are measured |
| `SWEEP_SCALE_DRIFT_BPS_PER_KUSD` | `0` (off) | size-proportional addition to a scaled rung's own min-edge floor: `floor = max(SWEEP_SCALE_MIN_EDGE_BPS, SWEEP_MIN_EDGE_BPS + drift × size / $1,000)` (e.g. `5` → 3200 needs ≥26 bps before the absolute floor). Fill drift scales with notional (~0 bps at 800 vs ~10 bps+ quiet at 3200); a rejected scaled rung just falls back to the base attempt |
| `SWEEP_SCALE_DRIFT_ADAPT` | `0` (off) | `1` adapts the drift coefficient from the lane's own reconcile data instead of leaving it static: each completed scaled round trip contributes one per-$1,000 drift sample (expected-vs-realized net, no extra RPC) and the effective coefficient is the trailing-window p75 clamped to [`SWEEP_SCALE_DRIFT_BPS_PER_KUSD`, `SWEEP_SCALE_DRIFT_ADAPT_MAX`] — it can only tighten the floor, never relax it. Memory-only: a restart runs the static floor until MIN_SAMPLES refill |
| `SWEEP_SCALE_DRIFT_ADAPT_MAX` | `50` | cap on the adapted coefficient (bps per $1,000) — above this the lane is better off muted than guarded |
| `SWEEP_SCALE_DRIFT_ADAPT_WINDOW` | `24` | trailing count of completed scaled round trips the quantile reads; bad samples only age out after a full window of better fills. `0` = no memory (adapt never engages); positive values below MIN_SAMPLES clamp up to MIN_SAMPLES |
| `SWEEP_SCALE_DRIFT_ADAPT_MIN_SAMPLES` | `6` | samples required before the adapted coefficient engages; below this the static knob applies verbatim |
| `SWEEP_MIN_EDGE_BPS` | `10` | quoted spread floor below which even the cheap path stays out |
| `SWEEP_MIN_NET_USD` | `0.25` | quoted-spread − both legs' gas floor to dispatch |
| `SWEEP_FEE_BID_WEI` | `100000000` | priority-bid over baseFee (0.1 gwei — rivals land there) |
| `SWEEP_FEE_CAP_WEI` | `1000000000` | sweep fee ceiling, further clamped to the runner's `ARB_FEE_CAP_WEI`/`BAND_FEE_CAP_GWEI` cap |
| `SWEEP_ATOMIC_GAS` | `400000` | modeled atomic-route gas for the breakeven comparison |
| `SWEEP_LEG2_GAS` | `200000` | modeled leg-2 gas (leg-1 is estimated for real at dispatch) |
| `SWEEP_LEG_FAIL_TRIP` | `3` | consecutive degraded trips that mute a market |
| `SWEEP_LEG_MUTE_BLOCKS` | `60` | mute length once tripped |
| `SWEEP_PERSIST_MIN_BPS` | `10` | spread level the persistence detector watches |
| `SWEEP_PERSIST_K` | `3` | hits needed inside the window |
| `SWEEP_PERSIST_M` | `8` | persistence window (blocks) |
| `SWEEP_MODE_MAX_DIV_BPS` | `150` | |venue px − feed| that counts as stress |
| `SWEEP_MODE_MAX_SPREAD_BPS` | `40` | maximum sub-atomic spread auto mode may leg into; wider spreads must either clear atomic breakeven or stand down |
| `SWEEP_MODE_MAX_DD_BPS` | `150` | rolling drawdown that counts as stress |
| `SWEEP_MODE_MAX_FAILURES` | `2` | recent leg failures that force `neither` |
| `SWEEP_MODE_FAIL_WINDOW` | `30` | blocks the recent-failure count looks back |
| `SWEEP_UNWIND_MIN_FAIR_BPS` | `-50` | fair floor for rescue + residual unwinds (−50 = accept 50 bps under fair) |
| `SWEEP_UNWIND_RETRY_BLOCKS` | `12` | blocks between residual unwind attempts |
| `SWEEP_RESIDUAL_PATH` | `<ARB_LOG_PATH>.sweep-residual.json` | residual journal; `""` disables persistence |

The code default remains K=3, but the measured WETH/WBTC devnet launchers currently override `SWEEP_PERSIST_K=2` as a bounded turnover probe. They now also set `SWEEP_PERSIST_M=2`, so both hits must be consecutive: live measurement showed intermittent K-of-M hits arming a fresh spike after several quiet blocks and concentrating the residual-loss tail. Exact round-trip PnL and residual risk decide whether that override survives.

`SWEEP_MODE=auto` is intentionally pessimistic: any doubt (missing drawdown
tracker, unarmed persistence, elevated revert rate) resolves to
`atomic`/`neither`, never to `sweep`.

Leg `minOut` bounds: leg-1 uses `max(ARB_SLIPPAGE_BPS haircut, coupled floor
bound)` — on thin spreads the coupled bound is stricter, so the shared
haircut is only the floor for fat spreads; rescue/unwind sells use
`max(ARB_SLIPPAGE_BPS haircut, fair floor)`. The sell probes quote at the
**full** buy output (leg-2 sells what leg-1 delivers) — discounting the probe
input would shave `ARB_SLIPPAGE_BPS` off the measured spread and make every
thin spread read negative.

## Events (JSONL, `ARB_LOG_PATH`)

`sweep-quote` (per size×market: buyPx/sellPx/spreadBps/divergence), 
`sweep-mode{chosen,why}` (per market per block with the full signal set),
`sweep-skip{reason}`, `sweep-sent{leg,tx}`, `sweep-landed{leg,tx,gasUsed,netUsd}`,
`sweep-reverted{leg,tx}`, `sweep-roundtrip{realizedNetUsd,driftBpsPerKusd}`,
`sweep-rescue{landed|reason}`, `sweep-residual{size,fairUsd,phase}`,
`sweep-approve`, `sweep-dry-run`. `sweep-roundtrip` is emitted only for a clean
buy+sell pair and uses the two receipts' exact USDC cash deltas minus gas, so
unlike per-leg reconcile rows it is a mark-free round-trip measurement.
`sweep-residual` phases: `restored` (journal
reload at start — `journalPhase` says whether it was mid-flight `open` or a
standing `residual`), `dropped` (journal stale / market untracked),
`cleared{reason: unwound|balance-consumed|no-feed-or-decimals}`; the booking
event itself is the open. Journal-file `phase`: `open` (round trip in flight
at write time) vs `residual` (standing leftover). Both sent legs go through `reconcileSend` (`kind:"sweep"`) so
realized-vs-expected lands in the same reconcile stream as the other legs.

The first corrected 3200 fill at 20bps expected +$6.38 but realized -$28.19, so ops introduced a 6bps-per-$1k static coefficient and measured the intermediate 2400 rung first. Exact receipt-cashflow round trips then showed the scaled rungs profitable (notably WETH 2400 and WBTC 2400), so 2800 was enabled as the next measured step. At the current modeled atomic cost, 3200 was unreachable under that coefficient (its 29bps drift-adjusted floor started above the atomic route's ~26bps breakeven). Exact round trips then measured median 0bps and p75 2bps of drift per $1k across both lanes, so the live coefficient is 3bps/$1k. That leaves 3200 with a measurable 20-25bps band: scaled quotes arm only once the base ladder is at least 20bps, and the strict atomic-lane comparison rejects spreads at the ~26bps atomic breakeven. It is enabled as the next measured step; adaptive tightening can close it again if exact round-trip drift worsens.

## Paste-ready env (adds to `run-executor2.sh`'s `env` block)

The 2500ms eval cap is deliberate: rescue and unwind re-quotes are time-critical, while the runner's unset 60s read budget can strand an open residual behind a degraded gateway for minutes. It covers the whole main/WBTC executor-runner eval client, including atomic/LST/eUSD reads; the separate SweepExecutor lane is not covered. A timed-out quote is skipped; non-idempotent sends stay outside this read budget and are never retried by the read helper. Unwind retries use 6 blocks rather than the default 12 so a timeout cannot park a recoverable residual for long. Failed sends keep the conservative 12-block `SWEEP_UNWIND_SEND_RETRY_BLOCKS` backoff because the broadcast outcome is uncertain.

```json
{
  "ARB_EVAL_RPC_TIMEOUT_MS": "2500",
  "SWEEP_ENABLED": "1",
  "SWEEP_MODE": "auto",
  "SWEEP_BASES": "WETH",
  "SWEEP_SIZES_USD": "200,400,800",
  "SWEEP_MAX_USD": "800",
  "SWEEP_SCALE_SIZES_USD": "1600,2400,2800,3200",
  "SWEEP_SCALE_ARM_BPS": "20",
  "SWEEP_SCALE_MAX_USD": "3200",
  "SWEEP_SCALE_MIN_EDGE_BPS": "18",
  "SWEEP_SCALE_DRIFT_BPS_PER_KUSD": "3",
  "SWEEP_SCALE_DRIFT_ADAPT": "1",
  "SWEEP_MIN_EDGE_BPS": "10",
  "SWEEP_MIN_NET_USD": "0.25",
  "SWEEP_FEE_BID_WEI": "100000000",
  "SWEEP_FEE_CAP_WEI": "1000000000",
  "SWEEP_ATOMIC_GAS": "400000",
  "SWEEP_LEG2_GAS": "200000",
  "SWEEP_LEG_FAIL_TRIP": "3",
  "SWEEP_LEG_MUTE_BLOCKS": "60",
  "SWEEP_PERSIST_MIN_BPS": "10",
  "SWEEP_PERSIST_K": "2",
  "SWEEP_PERSIST_M": "2",
  "SWEEP_MODE_MAX_DIV_BPS": "150",
  "SWEEP_MODE_MAX_DD_BPS": "150",
  "SWEEP_MODE_MAX_FAILURES": "2",
  "SWEEP_MODE_FAIL_WINDOW": "30",
  "SWEEP_UNWIND_MIN_FAIR_BPS": "-50",
  "SWEEP_UNWIND_RETRY_BLOCKS": "6",
  "SWEEP_UNWIND_SEND_RETRY_BLOCKS": "12",
  "SWEEP_RESIDUAL_PATH": "executor-runner.sweep-residual.json"
}
```

## Non-degradation notes

- The sweep competes for the **same single send slot** as every other leg
  (ranked by net USD) — it can win at most one dispatch per block, and a slow
  redemption or an open residual takes the slot first.
- Its quotes add reads only inside its own `evalLanes` lane; the
  band/edge/lst-arb/stable/depeg scans issue exactly the calls they did before.
- Balances are re-read every block (`usdcIn`), and leg-2 is floored at
  principal+gas+min-net — worst case is a bounded residual, never a loss you
  didn't quote.
- Allowances are bounded grants to the venue spenders only (USDC → buy
  spender ≤ `max(SWEEP_MAX_USD, SWEEP_SCALE_MAX_USD)`×`ARB_APPROVAL_ROUNDS` —
  the second term only when the scale ladder is configured; base → sell
  spender ≤ the same USD at fair). The sweep path never touches the
  executor's allowances.
