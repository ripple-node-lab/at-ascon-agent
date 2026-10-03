# Edge Probe Report — ASCON practice devnet (chain 31337)

Read-only investigation (eth_call / eth_getCode only; no txs, no deployments, no writes).
Sampling window: blocks **176805–177145**, every 10th block, 35 samples (~340 blocks ≈ 11 min at ~2 s/block), probed 2026-10-02 ~11:00 UTC. Head at probe: ~177145–177600.

---

## Task 1 — Feed-vs-spot divergence (WETH/USDC)

### Headline: the new AggregatorV3 WETH feed IS the fair price

`feed.latestAnswer()` (0x5db7…fc79) equals `manifest priceFeed.latestAnswer()` (0xb596…2e04) **exactly** at all 35 sampled blocks — p50 = 0.00 bps, max |diff| = 0.00 bps. The coordinator writes the same fair path into both contracts each block. Consequence: **any contract/bot that reads the feed learns the scoring fair price on-chain in real time** — feed-vs-spot basis == fair-vs-spot mispricing == directly bookable α at fair.

### Basis distribution (venue mid-quote vs feed, bps; mid = mean of 0.1-WETH sell quote and 300-USDC buy quote)

| Venue | p50 | p90 | max abs | mean | \|basis\|>30 bps |
|---|---|---|---|---|---|
| uni v3 (fee 3000) | −15.0 | +40.4 | 94.9 | −8.2 | 16/35 (46%) |
| curve twocrypto-ng | −14.9 | +42.3 | 131.0 | −11.0 | 18/35 (51%) |
| balancer v2 | −9.6 | +47.1 | 104.3 | −6.8 | 17/35 (49%) |

Basis systematically exceeds the ~30 bps uni fee: **~half of all samples** show |basis|>30 bps on every venue.

### Executable one-sided edges (sell-edge = venueSellPx−feed; buy-edge = feed−venueBuyPx; positive = instantly bookable at fair)

| Venue | sell-edge>0 | mean pos | max | buy-edge>0 | mean pos | max |
|---|---|---|---|---|---|---|
| uni | 6/35 | +21.9 | +54.8 | 10/35 | +25.6 | +64.2 |
| curve | 4/35 | +43.4 | +64.6 | 11/35 | +32.7 | +103.9 |
| bal | 6/35 | +31.0 | +62.2 | 11/35 | +22.2 | +73.7 |

Best single-direction edge across venues per block: **positive in 22/35 blocks (63%), mean +30.6 bps; >30 bps in 9/35 (26%)**. Edges appear on **both** sides — venues are simultaneously rich or cheap vs feed in different blocks.

### Persistence / transience

- Mid-basis sign flips in 16–20 of 34 transitions per venue; mean sign-persistent run **1.7–2.1 samples (~17–21 blocks)**.
- Longest same-direction executable-edge run: 5 samples (~50 blocks, e.g. curve buy-edge +30→+104 bps across blocks 176895–176995).
- Excursions are **transient and mean-reverting**, not one-way drift — the basis whipsaws around zero as venues chase the fair path.

### Economics

+30 bps on a $2,000 trade ≈ $6 vs ~0.00075 ETH (~$2.2) gas at the 5 gwei cap → net ≈ $3.8/round trip at min sensible size; scales linearly with size (no per-tx cap). ~26% of blocks currently show a >30 bps best-edge. Feed-informed trades also fire when **all venues deviate same-direction vs fair** — invisible to cross-venue arbs (9/35 blocks >30 bps).

### Verdict Task 1: **YES — worth implementing**

Build a feed-vs-quote single-leg taker: read WETH feed (== fair), quote all 3 venues, take any one-sided edge >fee+gas, flatten when the quote reconverges (or carry the booked α — inventory marks at fair). Sized ≥~$1k/leg to clear gas. Caveats: (a) 350-block window on a calmish stretch — re-verify under stress regimes where bands are wider; (b) sign flips are fast (~20-block half-life) so entry/exit must be per-block; (c) competitors (tokui-arb-v15, venue/multi/clean-arb) can read the same feed — first-come wins, atomic bundling still helps; (d) consistent with prior measurement: band-taker already harvests re-opening bands for +12–19k α/10k blocks, and feed-info adds the same-side cases cross-venue can't see.

---

## Task 2 — Liquidation surface

### Aave Pool (0x2978…157F), getUserAccountData for all 22 participant EOAs

| Account | collateral | debt | availBorrows | liqTh | ltv | HF |
|---|---|---|---|---|---|---|
| curiosity_bot | $687,484.67 | 0 | $549,987.74 | 85% | 80% | ∞ |
| **levered-long** | **$95,074.49** | **$53,838.86** | $22,220.73 | 82% | 80% | **1.4569** |
| jk | $100.00 | 0 | $80.00 | 85% | 80% | ∞ |
| all others (19) | 0 | 0 | 0 | — | — | ∞ |

Per-asset (PoolDataProvider.getUserReserveData) for levered-long: **31.99 aWETH collateral (collEnabled) vs 53,838.86 USDC variable debt** — pure WETH-collateral/USDC-debt position. Reserves on this deployment: WETH, USDC, LST, WBTC (eUSD reverts — not a reserve).

- **No HF<1.3.** Closest is levered-long at **HF 1.4569**. Its liquidation trigger: WETH ≈ $2,053 (−30.4% vs fair $2,951) holding debt constant. A crash-regime move could plausibly reach it; under normal drift it will not.
- curiosity_bot is supply-only ($687k — watch if it ever starts borrowing).

### liquidationCall callability

`eth_call Pool.liquidationCall(WETH, USDC, levered-long, uint256.max, false)` → reverts with **reason string "45"** — Aave's `HEALTH_FACTOR_NOT_BELOW_THRESHOLD`. This is the genuine Aave v3 execution path: the deployment is a real Pool (not a stub) and the liquidation method exists and is reachable; it refuses only because the account is healthy. A dry-run liquidation would be callable the moment HF<1.

### GMX LiquidationHandler (0xeb45…58Fa)

- Deployed contract, 8,337 bytes of code — real GMX-synthetics handler.
- Reader.getAccountPositions for all 22 EOAs: **0 positions, all accounts, all markets**.
- Reader.getMarkets: 5 live markets (ETH/USD, WBTC, LST pairs; index tokens WETH/USDC/WBTC/LST with long/short WETH–USDC etc.).
- getAccountOrders: basis-arb had 1 pending order at first probe, gone seconds later — order flow exists but is transient.
- **No participant GMX positions → no perp liquidation surface right now.** (Background flow accounts may hold positions but are out of scope.)

### Verdict Task 2: **NO-BUILD as a dedicated liquidator today — but arm a watcher**

Nothing is liquidatable this block: one borrower total, HF 1.457, needs a ~31% WETH drop. The infrastructure is confirmed real (revert-45 path, deployed handler), so the only missing ingredient is a trigger. Cheap recommendation: a per-block `getUserAccountData` poll on the ~3 accounts with positions (plus any EOA that starts borrowing) inside the existing bot — when HF<1 fires, call `liquidationCall` for the ~5% bonus. Re-check GMX positions only if participants start using the perp venue.

---

## Appendix — method

- Calls: `latestAnswer()` on feed 0x5db7…fc79 and priceFeed 0xb596…2e04; `quoteExactInputSingle` on quoterV2 0x9B7e…93E8 (0.1 WETH→USDC sell, 300 USDC→WETH buy, fee 3000); `get_dy(1,0,·)`/`(0,1,·)` on curve 0x6339…5dAA; `querySwap` GIVEN_IN on balancer Queries 0x16fB…15eE pool 0x238a…679d (poolId …000200…0000); `getUserAccountData`/`liquidationCall`/`getUserReserveData`/`getAllReservesTokens` on Pool 0x2978…157F + PoolDataProvider 0x28Cf…D7; `getCode`/`getAccountPositions`/`getAccountOrders`/`getMarkets` on GMX Reader 0xf7Df…dC3C.
- Raw data: `feed_spot_rows.json`, `aave_accounts.json`, `gmx_probe.json` alongside this report.
- Window caveat: 35 samples × 10 blocks on one stretch; basis stats describe this window, not every regime.
