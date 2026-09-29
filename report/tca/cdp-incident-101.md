# TCA — run `2026-09-29T10-54-32-636Z` (scorer window blocks 1188→1548)

fair per block: on-chain Aave oracle; wallet deltas: balanceOf diffs on own-tx blocks; GMX-counterparty Transfer logs split out to gap(GMX).
stables (USDC/DAI/eUSD) valued at par; the scorer marks them at market — max stable mark deviation this run: {'EUSD': 24.152768509763245, 'DAI': 0} bps (bounds the par-mark error on held stable balances).

## noop (0x8be96d2511d3d752969c6d15e63a6c164ba49e93)

mined tx blocks: 0 · reverted: 0 · pre-send rejections: 0

reconciliation: Σ flows @ alphaRefFair − gas = 0 vs summary alpha 0 (Δ 0, within 0.2%)

| module | n | rev | realized $ | delay $ | gas $ | net $ | expected $ (n) | IS = exp−net $ |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| presend-rejected | 0 | 0 | 0 | 0 | 0.00 | 0 |  |  |
| **total** | | | 0 | 0 | 0.00 | 0 | | |

## ascon-arb (0xf064b909694446fcec9dfb6ec8dbd16fcf8e33d0)

mined tx blocks: 50 · reverted: 0 · pre-send rejections: 2

reconciliation: Σ flows @ alphaRefFair − gas = 5605 vs summary alpha 5601 (Δ 4, within 0.2%)

| module | n | rev | realized $ | delay $ | gas $ | net $ | expected $ (n) | IS = exp−net $ |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| gap(GMX) | 4 | 0 | 3145 | -5 | 11.31 | 3134 |  |  |
| venue-arb | 30 | 0 | 2654 | -286 | 55.45 | 2598 | 3097 (27) | 654 |
| defense-sell | 3 | 0 | 780 | -10 | 5.39 | 775 | 783 (3) | 8 |
| atomic-redeem | 1 | 0 | 691 | 0 | 8.91 | 682 |  |  |
| eusd-premium-sell | 1 | 0 | 3 | 0 | 0.04 | 3 |  |  |
| presend-rejected | 2 | 0 | 0 | 0 | 0.00 | 0 |  |  |
| atomic-deploy | 1 | 0 | 0 | 0 | 0.29 | -0 |  |  |
| sp-underwrite | 7 | 0 | -7 | -2 | 0.39 | -8 |  |  |
| redemption | 5 | 0 | -298 | -18 | 3.83 | -302 |  |  |
| **total** | | | 6968 | -320 | 85.60 | 6883 | | |

## ascon-hedge (0x4110c29532306e61550dba8419f583ac253c17fd)

mined tx blocks: 52 · reverted: 0 · pre-send rejections: 0

reconciliation: Σ flows @ alphaRefFair − gas = 7201 vs summary alpha 7196 (Δ 6, within 0.2%)

| module | n | rev | realized $ | delay $ | gas $ | net $ | expected $ (n) | IS = exp−net $ |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| venue-arb | 34 | 0 | 3399 | -444 | 66.50 | 3333 | 3247 (29) | 364 |
| gap(GMX) | 4 | 0 | 3177 | -5 | 12.40 | 3165 |  |  |
| atomic-redeem | 1 | 0 | 908 | 0 | 9.12 | 899 |  |  |
| liquity-liquidation | 1 | 0 | 527 | 6 | 6.45 | 521 |  |  |
| eusd-premium-sell | 1 | 0 | 11 | 0 | 0.05 | 11 |  |  |
| sp-underwrite | 7 | 0 | 8 | -2 | 0.39 | 7 |  |  |
| presend-rejected | 0 | 0 | 0 | 0 | 0.00 | 0 |  |  |
| atomic-deploy | 1 | 0 | 0 | 0 | 0.29 | -0 |  |  |
| redemption | 5 | 0 | -302 | -7 | 4.17 | -306 |  |  |
| **total** | | | 7728 | -453 | 99.36 | 7629 | | |
