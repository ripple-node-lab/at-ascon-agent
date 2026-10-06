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

- Leg-2's `amountOutMinimum` is `leg2FloorUsdc = size + gasUsdc + SWEEP_MIN_NET_USD`
  — the same provable-profit bar the atomic assert enforces, expressed as a
  swap floor instead of a contract revert. If the venue moved past it, the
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

Worst-case open exposure = `SWEEP_MAX_USD` worth of base at fair, held until a
venue pays ≥ `fair × (1 + SWEEP_UNWIND_MIN_FAIR_BPS)` — the leg cannot be
forced to dump at a bad price; it waits (cooldown `SWEEP_UNWIND_RETRY_BLOCKS`
between attempts).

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
- `divergenceBps` — largest |best venue price − feed fair| across sizes
- `drawdownBps` — the market's rolling drawdown (the sleeve guard's shared
  tracker — `ddBps`)
- `depegArmed` — the runner's eUSD depeg detector (stress episode)
- `recentFailures` — this base's leg failures inside `SWEEP_MODE_FAIL_WINDOW`

Decision matrix (`SWEEP_MODE=auto`, in order — first match wins):

| condition | mode | why |
|---|---|---|
| `recentFailures ≥ SWEEP_MODE_MAX_FAILURES` | `neither` | leg-failure-rate |
| `spreadBps ≥ atomicBreakevenBps` | `atomic` | atomic-affordable — safety wins when the atomic route can pay for itself (the sweep stays out of the way) |
| `depegArmed` | `neither` | stress episode — directional risk |
| `divergenceBps ≥ SWEEP_MODE_MAX_DIV_BPS` | `neither` | venue–oracle divergence = broken or moving pool |
| `drawdownBps ≥ SWEEP_MODE_MAX_DD_BPS` | `neither` | market in drawdown |
| `drawdownBps` unknown (no tracker) | `neither` | signal-doubt — auto never sweeps blind |
| spread < `SWEEP_PERSIST_MIN_BPS` 3-of-8 unarmed | `neither` | not-persistent — flicker, not a regime |
| otherwise (calm, persistent, sub-breakeven spread) | `sweep` | calm-persistent |

`SWEEP_MODE` overrides: `off` → `neither` always; `atomic-only` → `atomic`
(sweep lane evaluates and logs but never trades — useful as a dry signal);
`sweep-only` → `sweep` (skips the stress gates — use only for drills).

## Env

| var | default | meaning |
|---|---|---|
| `SWEEP_ENABLED` | `1` | master switch for the lane (`0` removes every sweep read + send) |
| `SWEEP_MODE` | `auto` | `auto` / `atomic-only` / `sweep-only` / `off` |
| `SWEEP_BASES` | `WETH,WBTC` | comma-separated bases to sweep (market must have a feed in `EDGE_FEEDS`) |
| `SWEEP_SIZES_USD` | `200,400,800` | ladder probed per block per market (clipped at `SWEEP_MAX_USD` and the block's shared USDC cap) |
| `SWEEP_MAX_USD` | `800` | per-sweep notional ceiling — also the residual exposure bound |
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
| `SWEEP_MODE_MAX_DD_BPS` | `150` | rolling drawdown that counts as stress |
| `SWEEP_MODE_MAX_FAILURES` | `2` | recent leg failures that force `neither` |
| `SWEEP_MODE_FAIL_WINDOW` | `30` | blocks the recent-failure count looks back |
| `SWEEP_UNWIND_MIN_FAIR_BPS` | `-50` | fair floor for rescue + residual unwinds (−50 = accept 50 bps under fair) |
| `SWEEP_UNWIND_RETRY_BLOCKS` | `12` | blocks between residual unwind attempts |

`SWEEP_MODE=auto` is intentionally pessimistic: any doubt (missing drawdown
tracker, unarmed persistence, elevated revert rate) resolves to
`atomic`/`neither`, never to `sweep`.

Leg `minOut` bounds reuse the runner's shared `ARB_SLIPPAGE_BPS` haircut
(default 300) — it is only the stale-quote guard on each swap; the real
profit floor is leg-2's `leg2FloorUsdc` and the rescue/unwind fair floor.

## Events (JSONL, `ARB_LOG_PATH`)

`sweep-quote` (per size×market: buyPx/sellPx/spreadBps/divergence), 
`sweep-mode{chosen,why}` (per market per block with the full signal set),
`sweep-skip{reason}`, `sweep-sent{leg,tx}`, `sweep-landed{leg,tx,gasUsed,netUsd}`,
`sweep-reverted{leg,tx}`, `sweep-rescue{landed|reason}`, `sweep-residual{size,fairUsd,phase}`,
`sweep-approve`, `sweep-dry-run`. Both sent legs go through `reconcileSend`
(`kind:"sweep"`) so realized-vs-expected lands in the same reconcile stream as
the other legs.

## Paste-ready env (adds to `run-executor2.sh`'s `env` block)

```json
{
  "SWEEP_ENABLED": "1",
  "SWEEP_MODE": "auto",
  "SWEEP_BASES": "WETH,WBTC",
  "SWEEP_SIZES_USD": "200,400,800",
  "SWEEP_MAX_USD": "800",
  "SWEEP_MIN_EDGE_BPS": "10",
  "SWEEP_MIN_NET_USD": "0.25",
  "SWEEP_FEE_BID_WEI": "100000000",
  "SWEEP_FEE_CAP_WEI": "1000000000",
  "SWEEP_ATOMIC_GAS": "400000",
  "SWEEP_LEG2_GAS": "200000",
  "SWEEP_LEG_FAIL_TRIP": "3",
  "SWEEP_LEG_MUTE_BLOCKS": "60",
  "SWEEP_PERSIST_MIN_BPS": "10",
  "SWEEP_PERSIST_K": "3",
  "SWEEP_PERSIST_M": "8",
  "SWEEP_MODE_MAX_DIV_BPS": "150",
  "SWEEP_MODE_MAX_DD_BPS": "150",
  "SWEEP_MODE_MAX_FAILURES": "2",
  "SWEEP_MODE_FAIL_WINDOW": "30",
  "SWEEP_UNWIND_MIN_FAIR_BPS": "-50",
  "SWEEP_UNWIND_RETRY_BLOCKS": "12"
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
  spender ≤ `SWEEP_MAX_USD`×`ARB_APPROVAL_ROUNDS`; base → sell spender ≤ the
  same USD at fair). The sweep path never touches the executor's allowances.
