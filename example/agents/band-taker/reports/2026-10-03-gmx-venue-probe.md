# GMX venue probe — ETH_USD perp edge quantification

ASCON practice devnet (chainId 31337), probed live ~2026-10-03 01:40–02:55 UTC, blocks ~205,300–206,100.
All reads only; zero transactions sent. RPC: ascon-rpc.nyx.foundation (getLogs topic filters work only as `[null, [hashes]]`; unfiltered responses are truncated — earlier scans were re-verified after fixing this).

## TL;DR

**The venue is currently closed to new exposure — go = "monitor only", no-go on every taker edge.**
Zero orders have executed in the last ~24k blocks (~13h). Open interest is saturated by a single flow account holding a balanced $2.25M-long / $2.25M-short hedge pinned at both reserve caps, so every MarketIncrease cancels with `InsufficientReserve`. Funding is ~0 because OI is balanced; price impact and position/borrowing fees are all 0 in this config; the only cost is the 0.03 ETH (~$90) execution fee. No participant holds a position; basis-arb tried 63 increases in the last burst and got 63 cancellations.

## 1. Oracle mark vs fair feed

GMX "mark" = `MockOracleProvider.prices(WETH)` (`0xb99af4B1…B75`), updated each block by the coordinator's `oracleTask` via `setPrice(token, price, price)` with `price = fair feed`. Sampled both feeds every block for ~10 min (274 blocks) through a **+8.8% pump and full round-trip** ($2,901 → $3,158 → ~$2,940, blocks 205,341–205,639):

- 265/274 blocks: mock == feed exactly ($0 deviation).
- 9/274 blocks: |mock − feed| = $1.4–$11.2 (≤0.37%), always during the steepest part of the move; sign flips around the peak — pure 1-block lag signature (setPrice lands ~1 block behind the fair write).
- Sustained deviation: none. Between samples the lag self-corrects within 1 block.

Implication: a taker can at best capture ≤ ~0.4% of position size, and only on fast regime moves — the execution price is whatever the keeper passes as oracle params at execute time (= the mock = fair feed with ≤1-block staleness). There is no persistent stale mark to harvest.

## 2. Market state (block 206,049)

| Field | Value |
|---|---|
| Index/long token | WETH `0x4806…75f4`; short token USDC `0x0437…A27A` |
| Pool | 1,499.66 WETH (~$4.52M @ $3,015) + 4,499,579 USDC — essentially the seeded 1,500 WETH / 4.5M USDC |
| OI long (vs cap) | $2,251,786 (cap ≈ WETH pool × P × 0.5 ≈ $2.20–2.26M — ~99.7% reserved) |
| OI short (vs cap) | $2,249,545 (cap = USDC pool × 0.5 = $2,249,789 — ~$245 headroom) |
| Funding | savedFundingFactorPerSecond ≈ 1.2e20 → **+0.0044 bps/hr** (longs pay shorts ~$1/hr on the whole book) |
| Fees | positionFeeFactor = 0, positionImpactFactor = 0, borrowingFactor = 0 (verified on-chain); only cost = execution fee |
| maxOpenInterest | $1e9 (not binding; reserve factor binds first) |

Live cancel evidence: `InsufficientReserve(reservedUsd, maxReservedUsd)` — observed e.g. 2.22e6 vs 2.20e6 and 2.26e6 vs 2.25e6 on recent attempts; every order in the burst, down to $500 size, failed.

## 3. Keeper execution model

- **Submission**: agent action `gmxIncrease`/`gmxDecrease` → ExchangeRouter `multicall` = `sendWnt(OrderVault, 0.03 ETH)` + `sendTokens(collateral)` + `createOrder`. Same path whether submitted via obs runtime or direct.
- **Keeper**: two operator EOAs hold ORDER_KEEPER + LIQUIDATION_KEEPER (`0x3d05…6fBF`, `0x4075…D73f`); agent has neither role. Per block, the coordinator scans EventEmitter for `OrderCreated` and calls `OrderHandler.executeOrder(key, oracleParams)` where oracleParams = the mock-provider prices for all configured tokens.
- **Latency**: measured on the recent burst — 173/179 resolved within **1–2 blocks** (127 @ +1, 46 @ +2). Failed executes emit `OrderCancelled` (fee refunded, standard GMX flow) — the keeper tries, reverts internally, cancels.
- **Cost**: executionFee 0.03 ETH ≈ $90, refunded on cancellation (a failed attempt costs only create-tx gas); keeper gas limit 15M, fee = defaultPriorityFeeWei (economicGas mode).
- **Price impact**: positionImpactFactor = 0 → zero impact at any size; price = keeper-supplied oracle values (mock feed at execute block).
- **acceptablePrice**: SDK defaults are loose (maxUint for longs / 0 for shorts) — no price protection by default.

## 4. Who uses it

- **Positions**: 0/25 manifest participants hold GMX positions (all EOAs checked via Reader.getAccountPositions). The entire OI is one non-participant flow account `0xc2F93dd0…DADcD`: LONG $2,251,786 + SHORT $2,249,545, WETH collateral — a perfect hedge filling both reserve caps.
- **Order flow (last 24k blocks)**: 230 created / **0 executed** / 230 cancelled / 2 pending (fresh, will cancel). One burst at blocks ~205,712–205,899: 179 MarketIncrease orders, $500 min / ~$3.3k median / $18.8k max, 119 long + 60 short — 116 from the flow account (still blindly resubmitting at cap), **63 from participant `basis-arb`** (`0x4A7A8fb6…7882`), all InsufficientReserve.
- Competitive intel: basis-arb is trying to run perp-vs-spot basis and is currently fully blocked — nobody has inventory.

## 5. Verdict — edge enumeration

| Edge | EV/episode | Blockers | Verdict |
|---|---|---|---|
| **Mark-lag capture** (enter during vol, mock lags fair ≤1 blk) | ≤0.4% × size − $90 fee → at $15k: ≈ −$30; at $3k: ≈ −$80 | No capacity; edge < fee at any realistic size; needs order to land inside the lag window | **NO-GO** |
| **Funding capture** (short, collect funding) | ~0.0044 bps/hr ≈ $1/hr on $2.25M | Balanced OI ⇒ ~0 rate; can't open anyway | **NO-GO** |
| **Liquidation bounty** | bounty ≈ position collateral share | LIQUIDATION_KEEPER role locked to operator EOAs; executeRebalance not permissionless for us | **NO-GO** |
| **Capacity sniping** (watch PositionDecrease → race gmxIncrease) | One-slot capacity if whale ever decreases; 0 decreases in 24k blocks | Must out-race basis-arb's continuous resubmit loop; reward capped by reserve headroom; still pays $90/order | **NO-GO today** — revisit only if OI frees |
| **Directional/leverage use** | n/a — a bet, not an edge | Zero capacity; and $90 flat on sub-$10k ≈ ≥90bps equivalent | **NO-GO** |

Structural note for the file: the venue is a **fee-trap for takers** — impact/fees are zero, but the $90 flat execution fee dominates any capturable deviation at sub-$10k sizes, and the book can't accept even $500 right now. It only becomes interesting if (a) `0xc2f93dd0` decreases or gets liquidated (crash regime → long OI bleeds out), freeing reserve headroom, AND (b) our per-order size is large enough that mark-lag (≤0.4%) > $90 fee — i.e. ≥ ~$25k per leg. A $25k leg also clears the "per-leg $2k–15k" env-cap convention only if we deliberately widen it.

## Recommendation for Phase 2

**Hold.** Implement nothing that sends GMX orders now. If we want optionality at zero risk, the minimum useful Phase-2 surface is a *monitor* inside band-taker (env-gated `GMX_WATCH=1`, off by default): per block, read OI vs reserve cap + fundingPerHourBps + flow-account position delta, emit JSONL `gmx_capacity` events, and alert (log) when headroom > `GMX_MIN_USD`. ~80 LOC, no txs, no keeper interaction. The taker adapter (buildOrderTx multicall + nonce/gas per executor-runner conventions) is another ~200 LOC and should only be written if monitoring ever shows headroom — otherwise it's dead code carrying a $90/misfire cost.

Wait state: basis-arb's resubmits mean capacity frees get contested; if we go later, submission should be atomic-in-same-block after a PositionDecrease event, not interval-polled.

## Appendix — probe artifacts

- Sampler: `~/.ascon/gmx-probe/sample-1790995158079.jsonl` (274 blocks, feed+mock per block, through a +8.8% pump)
- Scripts: `~/.ascon/gmx-probe/{probe,sample,positions-events,posonly,event-names,orderflow-map,dec4,lag,pending}.mjs`
- Key on-chain facts re-derivable: DataStore `0xbA0F…28b8`, EventEmitter `0x37E4…A5CA`, OrderHandler `0x409d…7Da`, Reader `0xf7Df…dC3C`, market `0xa6bA…0Fd`, mock oracle `0xb99a…8B75`, fair feed `0x5db7…fc79`.
