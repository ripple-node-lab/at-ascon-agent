# Scaled-sweep drill + fill-drift analysis

2026-10-07 · branch `devin/1791378436-scaled-sweep-followup` · scope `example/agents/band-taker/`

Two follow-ups to the opt-in scaled sweep rungs (`SWEEP_SCALE_SIZES_USD` /
`SWEEP_SCALE_ARM_BPS` / `SWEEP_SCALE_MAX_USD`): a deterministic fault-injection
drill of the scaled-attempt → gate-fail → base-fallback path on a local anvil
fork of the devnet, and a quantification of fill drift on scaled round trips
leading to one bounded, env-gated guard (`SWEEP_SCALE_DRIFT_BPS_PER_KUSD`,
default 0 = off).

## Task A — drill setup

- **Chain**: `anvil --fork-url https://ascon-rpc.nyx.foundation/ --fork-header …`
  `--block-time 2 --port 8545`. All drill transactions went to the local fork
  only; the live devnet was never sent a transaction (RPC used read-only).
- **Runner**: the real `executor-runner.ts` (tsx) at `RPC_URL=127.0.0.1:8545`,
  sweep-only env: `SWEEP_BASES=WETH`, `SWEEP_SIZES_USD=200,400,800`,
  `SWEEP_MAX_USD=800`, `SWEEP_SCALE_SIZES_USD=1600,3200`,
  `SWEEP_SCALE_ARM_BPS=50`, `SWEEP_SCALE_MAX_USD=3200`, `BAND_MAX_USDC=4000`,
  all other lanes disabled, `EDGE_FEED_STALE_SECS=7200` (feeds are frozen on a
  fork).
- **Dislocation induction**: a funded, impersonated whale
  (`0x…beef`, storage-written balances + max allowances) sold WETH into
  curve-weth and bought WETH on uniswap-weth, producing a persistent two-sided
  dislocation (~140–170 bps round-trip spread at base sizes) while keeping
  max venue-vs-fair divergence under the mode's 150 bps veto (`divBps` settled
  ~129–147). Persistence armed after ~3 samples (`calm-persistent`).
- **Injection used**: `anvil_setStorageAt` shrinking the EOA's USDC allowance
  to the **buy venue's pool** (curve-weth slot-5 allowance cell
  `0x4c6e…4512`) to ≈ $1,500 — above the $800 base rung and below every
  scaled rung — written while the runner was armed and quoting. This fails
  the scaled candidate at the allowance gate *after* it already won the
  quote wave, deterministically. (A zeroed venue payout slot was rejected:
  the runner's `approve-topup` self-heals grant faults within ~1 idle block
  and at startup, so only a mid-window value in the (base, scaled) gap
  separates the two candidates.)
- Evidence log: `~/drill/runner.jsonl` (3,718 events, 45 buy + 45 sell sends).

## Task A — verdicts

### (1) Scaled winner dropped at a gate → base still sends in the same eval block — PASS

Block **89389**:

```
sweep-mode  sizeUsd:3200.00 scaled:true  spreadBps:144   (scaledBest wins on gross)
sweep-skip  reason:"allowance" venue:"curve-weth" side:"buy" sizeUsd:"3200.00"
sweep-mode  sizeUsd:800.00  scaled:false spreadBps:154   (baseCand retried same block)
sweep-sent  leg:buy  tx 0xbe144292… sizeUsd:800 spreadBps:154 netUsd:12.24
sweep-sent  leg:sell tx 0x2b98c7df…
```

The fallback attempt runs in the same eval pass — no block is lost to the
scaled failure.

### (2) Both candidates fail → leg skipped, no send — PASS

Block **89394** (injected allowance now below even the $800 base rung after
earlier sends consumed the grant):

```
sweep-mode  scaled:true  sizeUsd:3200 spreadBps:138
sweep-skip  reason:"allowance" side:"buy" sizeUsd:"3200.00"
sweep-mode  scaled:false sizeUsd:800  spreadBps:147
sweep-skip  reason:"allowance" side:"buy" sizeUsd:"800.00"
(no sweep-sent in block 89394)
approve-topup token:USDC spender:curve-weth amountUnits:32000000000 status:success
```

Observed self-heal: `approve-topup` restored the grant the same block; scaled
sends resumed at block 89397. The fault model is transient by design — the
runner continuously maintains `usdcSweepTarget` grants.

### (3) Single-send invariant — PASS

Zero blocks contain more than one buy-leg `sweep-sent` across the whole run
(45 buy sends total). Scaled and base never both send; the attempt loop takes
the first surviving candidate only.

### (4) Reconcile records the fallback base trade correctly — PASS

The 89389 base round trip:

```
reconcile phase:buy  expectedUsd:12.24 realizedNetUsd:+12.31  (curve→uni, 800)
reconcile phase:sell expectedUsd:0.00  realizedNetUsd:−0.20
```

Round-trip realized ≈ $12.11 vs quoted $12.24 — attributed to the *base*
candidate's tx hashes, venues, and market, not the scaled winner's.

### (optional) `savedAtBlock > tip` stale-drop — PASS

Restarted the runner against a crafted journal
(`{"savedAtBlock":"99999999","residual":{…WETH…}}`, tip ~89,4xx):

```
sweep-residual base:"WETH" phase:"dropped" reason:"stale-chain"
```

A journal written by a chain that no longer reaches the recorded height is
discarded at startup instead of restoring phantom residual state.

**No real bug found** in the fallback path.

## Task B — fill drift on scaled round trips

### Data sources and one hard limit

- Parent's runner excerpt (1,272 sweep `reconcile` rows, 00:35–09:56 UTC):
  base rungs only. **Its tx hashes do not exist on the current devnet chain**
  (`eth_getTransactionByHash` → null on the live RPC *and* on the local fork,
  which captured upstream history to ~block 89,400) — the chain instance the
  excerpt ran against rotated out with the ~13:00 UTC restart, so the
  calldata→size join is impossible for that file. Reconcile rows also carry
  no `sizeUsd`; the excerpt therefore contributes *pooled* (unbucketed) base
  statistics only. Post-restart scaled-run reconcile rows would sharpen the
  numbers below.
- This drill's own log: 13 real scaled round trips at 3,200 USD + 32 base
  round trips at 800 USD on live-depth fork pools (induced dislocation
  regime, spreads 44–171 bps).
- PR author's cited live numbers: scaled ~3,200 round trips, entry quotes
  +7…55 bps, reconcile net −5…−25 USD.

### Findings

**Base sizes ≤ $800 (excerpt, pooled, 528 completed round trips):**

| market | n | exp mean | realized mean | drift mean | adverse p90 | neg-net |
|--------|---|----------|---------------|------------|-------------|---------|
| all    | 528 | +$1.27 | +$1.93 | **−$0.66 (favorable)** | +$0.66 ≈ ≤8bps | 5% |
| WBTC   | 419 | +$1.28 | +$1.81 | −$0.53 | +$0.66 | 22 |
| WETH   | 109 | +$1.23 | +$2.40 | −$1.17 | +$0.64 | 4 |

At base sizes the fill drift is roughly symmetric-to-favorable — venue
quoters are conservative and leg-2 often fills better than quoted. Reverted
legs cost only gas (~$0.03/leg, 65 buy + 36 sell reverts in the window).

**Scaled 3,200 (this drill, live-depth pools, induced 44–171 bps spreads):**
n=13, adverse drift **$3.18–3.26 every round trip ≈ 10 bps**, vs ~0.2 bps at
800 in the same run. Remarkably uniform — consistent with leg-1 own-impact
mean-reversion priced out of the instantaneous quoter.

**Scaled ~3,200 (author, live, competitive):** entry +7…55 bps → realized
−5…−25 ⇒ adverse drift ≈ **$12–43 ≈ 38–134 bps**.

**Interpretation:** adverse drift grows super-linearly *in bps terms* with
size (≈0–8 bps at ≤800 → ~10 bps at 3,200 quiet → ~38–134 bps competitive).
Mechanism: leg-1's own impact on the buy venue reverts within the ~2-block
fill window, and a bigger visible imbalance attracts more re-aligning flow
before leg-2 sells — neither is in the instantaneous quote. The flat
`SWEEP_MIN_EDGE_BPS` (10 bps) that suffices at $800 cannot cover even the
quiet-regime drift at $3,200.

**Implied break-even quoted edge vs size** (adverse-drift bps ≈ size-proportional):
~3 bps/$1,000 quiet, up to ~10–40 bps/$1,000 competitive. A 3,200 rung
therefore needs ≈ 10–130+ bps of quoted edge to break even depending on
regime — the author's −5…−25 round trips are exactly the low-quote end
(+7…30 bps entries) of that curve.

### Guard implemented

`SWEEP_SCALE_DRIFT_BPS_PER_KUSD` (default **0 = off = byte-identical
behavior**): adds a size-proportional term to the scaled rung's own min-edge
floor inside `scaledRungQualifies` — `floor = minEdgeBps + drift × size / 1e9`
(size in 6dp USDC; 1e9 = $1,000). At 5: floors 1600→18 bps, 3200→26 bps,
6400→42 bps.

- Pure bigint math in `sweep-size-math.ts` (`scaledRungMinEdgeBps`), optional
  option field — existing call sites and all defaults unchanged.
- No new RPC calls (uses the quote wave the arm already paid for); fee bid /
  cap knobs untouched; `[scaledBest, baseCand]` order and the single-send
  invariant preserved — the guard only narrows scaled qualification, so a
  rejected scaled rung *increases* base-fallback usage, never loses a block.
- New tests: flat floor when off, linear growth + truncation boundaries,
  qualify under the drift floor (3 tests, 517/517 suite green, `tsc --noEmit`
  clean).
- **Deployment suggestion**: start at 5 (covers the measured quiet-regime
  ~10 bps at 3,200 with margin); raise toward 10–15 if competitive-regime
  drift persists. No floor can cover ~130 bps extremes without disabling the
  lane — the knob bounds the bleed, it does not eliminate competitive drift.

### Caveats

- Drill induction regime ≠ organic live regime; the 10 bps figure is a
  lower-bound quiet estimate, the author's −5…−25 the competitive one.
- Post-restart scaled-run reconcile rows (the runner restarted ~13:00 UTC
  with scale knobs armed) would directly size the live coefficient — worth a
  follow-up pull once a few hundred land.
- Ops flag: `ops/scripts/run-executor2.sh` sets `BAND_MAX_USDC=500`, which
  caps `usdcIn` below every scaled rung — verify the deployed env actually
  passes a larger cap or scaled candidates can never clear `usdcIn`.
