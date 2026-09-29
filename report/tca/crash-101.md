# TCA — run `2026-09-29T11-19-34-021Z` (scorer window blocks 1184→1544)

fair per block: on-chain Aave oracle; wallet deltas: balanceOf diffs on own-tx blocks; GMX-counterparty Transfer logs split out to gap(GMX).
stables (USDC/DAI/eUSD) valued at par; the scorer marks them at market — max stable mark deviation this run: {'EUSD': 0, 'DAI': 0} bps (bounds the par-mark error on held stable balances).

## noop (0x8be96d2511d3d752969c6d15e63a6c164ba49e93)

mined tx blocks: 0 · reverted: 0 · pre-send rejections: 0

reconciliation: Σ flows @ alphaRefFair − gas = 0 vs summary alpha 0 (Δ 0, within 0.2%)

| module | n | rev | realized $ | delay $ | gas $ | net $ | expected $ (n) | IS = exp−net $ |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| presend-rejected | 0 | 0 | 0 | 0 | 0.00 | 0 |  |  |
| **total** | | | 0 | 0 | 0.00 | 0 | | |

## ascon-arb (0xf064b909694446fcec9dfb6ec8dbd16fcf8e33d0)

mined tx blocks: 29 · reverted: 0 · pre-send rejections: 0

reconciliation: Σ flows @ alphaRefFair − gas = 1569 vs summary alpha 1572 (Δ -3, within 0.2%)

| module | n | rev | realized $ | delay $ | gas $ | net $ | expected $ (n) | IS = exp−net $ |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| venue-arb | 25 | 0 | 2376 | -272 | 51.40 | 2325 | 2521 (24) | 274 |
| defense-sell | 2 | 0 | 342 | -137 | 3.32 | 338 | 303 (2) | -36 |
| gap(GMX) | 4 | 0 | 224 | -0 | 16.78 | 207 |  |  |
| presend-rejected | 0 | 0 | 0 | 0 | 0.00 | 0 |  |  |
| **total** | | | 2942 | -410 | 71.50 | 2870 | | |

## ascon-hedge (0x4110c29532306e61550dba8419f583ac253c17fd)

mined tx blocks: 29 · reverted: 0 · pre-send rejections: 2

reconciliation: Σ flows @ alphaRefFair − gas = 1005 vs summary alpha 1007 (Δ -2, **EXCEEDS** 0.2%)

| module | n | rev | realized $ | delay $ | gas $ | net $ | expected $ (n) | IS = exp−net $ |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| venue-arb | 27 | 0 | 2115 | -242 | 54.21 | 2061 | 2775 (26) | 726 |
| gap(GMX) | 4 | 0 | 297 | -0 | 15.22 | 281 |  |  |
| presend-rejected | 2 | 0 | 0 | 0 | 0.00 | 0 |  |  |
| **total** | | | 2412 | -242 | 69.43 | 2342 | | |
