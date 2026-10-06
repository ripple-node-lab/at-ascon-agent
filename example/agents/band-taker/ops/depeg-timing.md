# eusdDepeg redemption timing — decay model + persist detection

Segment `2026-10-05-s00` (run `2026-10-05T13-03-18-334Z`, chainId 31337) data,
measured via the coordinator's `events.jsonl` (`liquity_block` telemetry every
block, `liquity_redemption` per landed redeem) and live `eth_call` reads.

## 1. What the fee actually does

`getRedemptionRateWithDecay()` = `floor + baseRate · decay^minutes` where
`decay = 0.999037758833783` per minute and `floor = 0.5%` (vendored
TroveManager.sol: `MINUTE_DECAY_FACTOR`, `REDEMPTION_FEE_FLOOR`).

- **Our own redeems are the ratchet.** The six landed AtomicRedeem calls
  walked the rate **0.93% → 8.79%** in ~10 blocks (7918, 8708, 19326/29/31/33;
  per-tx effective fees 0.93%, 1.34%, 2.25%, 5.20%, 8.30%, 8.79%). Each ~20k
  eUSD redeem on a ~295k supply adds `fraction/2 ≈ 3.4%` to baseRate
  (`BETA=2`), applied *before* the fee in the same tx — so laddered fires pay
  a strictly worse rate each block.
- **Decay is days-scale, not episode-scale.** 585 min after the last redeem,
  the live read was **5.202%** vs the model's 5.22% — a ~0.0963%/min
  multiplicative decay, ~12h half-life, ~48h to the floor from 8.8%.

## 2. Break-even: wait for decay vs. fire now

Waiting Δ blocks saves `(rate − floor) · (1 − decay^(Δ·2s/60s))` — at an 8.8%
rate and 2s blocks ≈ **0.0028 bps per block** (≈0.08bps over a whole
26-block episode). Against that:

- the episode shape (`core/src/practiceEpisodes.ts`, `eusdDepeg`): ramp 4 +
  hold 10 + decay 12 blocks ≈ 52 s, bounded by the actor's own buyback;
- rival redeems/atomics *raise* the fee (each 20k eUSD = +3.4% to the rate) —
  waiting when net>0 has a strictly negative carry.

**Conclusion: fire at the first block where net ≥ floor.** There is no
discount deep enough to make waiting optimal — the savings are ~3 orders of
magnitude below window-erosion. The only wait that exists is the *forced*
one: net < floor today. For that case the runner now logs `depeg-watch` with
`etaMinutes` = minutes until the decayed rate makes the quote clear (the
slack linearization: `feeSlackWad(net, floor, size)` maps the USDC gap to a
rate gap, `minutesToFeeWad` inverts the decay curve; `"never"` when the
target sits under the 0.5% floor).

## 3. What actually fired this segment (surprise)

Zero `stress_eusd_depeg` events ran — the pool's mid stayed at par→premium
(`discountBps ≤ 0` for all 35,853 blocks). The six redeems profited on the
**ETH crash at block 19324**: the Liquity oracle repriced ~−14% per
`price_submitted` while the twocrypto unwind pool still quoted stale-high,
so redeem-at-oracle→unwind-at-pool captured the lag. That is why the atomic
leg keeps a deep-single-block override (`EUSD_DEPEG_ATOMIC_DEEP_NET_USD`,
default $25): its flicker cost is a reverted tx's gas, and this segment's
only realized alpha fired at ~zero persistence.

## 4. Persist-type detection

`depeg-math.ts` `DepegState`: rolling K-of-M window over the pool-implied
discount. Every successful buy quote in a block feeds it, and the *smallest*
size's `eusdDiscountBps` is the recorded sample — least impact-biased,
closest to the coordinator's mid probe, and order-independent: it never
depends on the env ladder's order or which leg's concurrent quote wave
landed first (a better quote reconciles that block's hit, including
un-earning a premature same-block arm).

- **Arm**: ≥ `EUSD_DEPEG_K` (3) hit blocks inside the last `EUSD_DEPEG_M` (8)
  blocks, each with `discBps > EUSD_DEPEG_MIN_BPS` (20). A real ramp arms in
  ~2–3 blocks; a single-block flicker cannot.
- **Stay armed**: while any hit remains in the window — the fade case: a
  shallow-but-persistent discount keeps the legs evaluating while the fee is
  still decaying toward the crossing.
- **Disarm**: M consecutive discount-free blocks — stops for real after a
  sustained re-peg. `K=1, M=1` degenerates to the old single-block trigger.

Gating:

- **slow leg** (`eusd-redeem-slow`): armed required — it commits real USDC
  across 2–3 sequential txs, so persistence is its safety condition. Once
  armed, the per-size gate relaxes to `min(EUSD_SLOW_MIN_BPS, EUSD_DEPEG_MIN_BPS)`
  so the shallow edge it was built for is actually reachable.
- **atomic leg** (`eusd-redeem`): armed **or** net ≥ deep override. Atomicity
  bounds flicker cost to a revert (~gas), and the crash-spread evidence says
  deep sudden windows are worth taking without waiting for confirmation.

## 5. Thresholds chosen (and why)

| knob | default | rationale |
|---|---|---|
| `EUSD_DEPEG_MIN_BPS` | 20 | observed noise floor sits ≤±6bps at par; the niche "shallow discount" band starts ~20bps |
| `EUSD_DEPEG_K` / `_M` | 3 / 8 | arms ~2–3 blocks into a 4-block ramp; flicker (1 block) can never arm |
| `EUSD_DEPEG_ATOMIC_DEEP_NET_USD` | 25 | segment crash harvests landed at nets ≫$25; a 1-block quote this deep is a real dislocation, not quote noise |
| `STABLE_MIN_NET_USD` (existing) | 5 | unchanged — the armed path's profit floor |

## 6. Remaining risks / contract-side notes

- The persist sample is the smallest configured size's quote — if all quotes
  fail in a block the detector sees nothing that block (hits just age; armed
  decays lazily by the same boundary). A same-block lane check can still run
  before a smaller quote lands — the recorded state converges to the min-size
  sample, but one leg's one-block gate decision may see the coarser value.
- `depeg-watch` ETA assumes the current quote persists — it is a logged
  estimate for ops, not a scheduler (evaluation re-runs every block anyway).
  `never` means the break-even target sits under the 0.5% fee floor;
  `>10080` means decay reaches it eventually, just beyond the search cap.
- Local-backtest fixture gotcha (verified 2026-10-06): the dump's Aave USDC
  reserve ships with flashLoaning DISABLED — every atomic cand reverts at
  estimateGas with `reason: 91`. Per epoch:
  `cast send <PoolConfigurator> "setReserveFlashLoaning(address,bool)" <USDC>
  true --private-key <anvil account0>` (addresses in
  `deployer/deployments/deployments.json`).
- AtomicRedeem itself is unchanged (no redeploy per constraints). The
  contract-side gap worth noting: `usdcMinOut` bounds only the unwind total —
  a still-deeper contract could bound the *eUSD leg* separately to also
  revert on mid-loop discount flicker, but that only saves revert gas.
- Rate ratchet asymmetry is structural: our redeems *raise* the fee for every
  later fire (own-bump is modeled in `redeemFeeWad`); the per-block greedy
  already laddered the 19.3k series 8k→20k→20k→3k as the ratchet climbed.
