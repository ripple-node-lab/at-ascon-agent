# TCA — run `2026-09-29T11-07-02-723Z` (scorer window blocks 1192→1552)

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

mined tx blocks: 34 · reverted: 0 · pre-send rejections: 0

reconciliation: Σ flows @ alphaRefFair − gas = 6044 vs summary alpha 6043 (Δ 1, within 0.2%)

| module | n | rev | realized $ | delay $ | gas $ | net $ | expected $ (n) | IS = exp−net $ |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| defense-sell | 6 | 0 | 1722 | -41 | 9.55 | 1712 | 1661 (6) | -52 |
| venue-arb | 23 | 0 | 1465 | -12 | 44.20 | 1420 | 2026 (21) | 743 |
| gap(GMX) | 4 | 0 | 1250 | 2 | 12.33 | 1238 |  |  |
| redemption | 1 | 0 | 1187 | -22 | 0.03 | 1187 |  |  |
| aave-liquidation | 2 | 0 | 1125 | 36 | 9.36 | 1116 |  |  |
| presend-rejected | 0 | 0 | 0 | 0 | 0.00 | 0 |  |  |
| **total** | | | 6749 | -37 | 75.47 | 6673 | | |

## ascon-hedge (0x4110c29532306e61550dba8419f583ac253c17fd)

mined tx blocks: 34 · reverted: 3 · pre-send rejections: 0

reconciliation: Σ flows @ alphaRefFair − gas = 3392 vs summary alpha 3391 (Δ 1, within 0.2%)

| module | n | rev | realized $ | delay $ | gas $ | net $ | expected $ (n) | IS = exp−net $ |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| gap(GMX) | 4 | 0 | 2391 | 19 | 12.34 | 2379 |  |  |
| venue-arb | 28 | 1 | 1978 | -203 | 55.89 | 1922 | 2366 (23) | 726 |
| presend-rejected | 0 | 0 | 0 | 0 | 0.00 | 0 |  |  |
| aave-liquidation | 2 | 0 | 0 | 0 | 4.13 | -4 |  |  |
| redemption | 2 | 0 | -96 | -6 | 0.06 | -96 |  |  |
| **total** | | | 4272 | -191 | 72.41 | 4200 | | |
