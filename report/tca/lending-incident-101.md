# TCA — run `2026-09-27T15-44-31-802Z` (scorer window blocks 1193→1551)

fair per block: on-chain Aave oracle; wallet deltas: balanceOf diffs on own-tx blocks; GMX-counterparty Transfer logs split out to gap(GMX).
stables (USDC/DAI/eUSD) valued at par; the scorer marks them at market — max stable mark deviation this run: {'EUSD': 0, 'DAI': 0} bps (bounds the par-mark error on held stable balances).

## ascon-arb (0xf064b909694446fcec9dfb6ec8dbd16fcf8e33d0)

mined tx blocks: 29 · reverted: 3 · pre-send rejections: 1

reconciliation: Σ flows @ alphaRefFair − gas = 3543 vs summary alpha 3540 (Δ 3, within 0.2%)

| module | n | rev | realized $ | delay $ | gas $ | net $ | expected $ (n) | IS = exp−net $ |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| defense-sell | 6 | 1 | 1827 | 158 | 9.54 | 1818 | 2292 (6) | 475 |
| venue-arb | 17 | 0 | 1308 | -181 | 30.82 | 1277 | 1549 (15) | 368 |
| gap(GMX) | 4 | 0 | 790 | 4 | 12.54 | 777 |  |  |
| aave-liquidation | 2 | 0 | 563 | -1 | 6.81 | 556 |  |  |
| redemption | 2 | 1 | 93 | 3 | 0.05 | 93 |  |  |
| presend-rejected | 1 | 0 | 0 | 0 | 0.00 | 0 |  |  |
| **total** | | | 4580 | -17 | 59.76 | 4520 | | |

## ascon-hedge (0x4110c29532306e61550dba8419f583ac253c17fd)

mined tx blocks: 34 · reverted: 1 · pre-send rejections: 1

reconciliation: Σ flows @ alphaRefFair − gas = 4446 vs summary alpha 4443 (Δ 3, within 0.2%)

| module | n | rev | realized $ | delay $ | gas $ | net $ | expected $ (n) | IS = exp−net $ |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| gap(GMX) | 4 | 0 | 1825 | 3 | 12.50 | 1812 |  |  |
| venue-arb | 21 | 0 | 1754 | -157 | 38.68 | 1716 | 1930 (17) | 439 |
| aave-liquidation | 2 | 0 | 563 | 464 | 6.81 | 556 |  |  |
| redemption | 9 | 0 | 340 | -27 | 0.25 | 340 |  |  |
| presend-rejected | 1 | 0 | 0 | 0 | 0.00 | 0 |  |  |
| **total** | | | 4482 | 283 | 58.25 | 4423 | | |
