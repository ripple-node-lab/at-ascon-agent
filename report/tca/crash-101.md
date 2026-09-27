# TCA — run `2026-09-27T15-59-08-985Z` (scorer window blocks 1182→1540)

fair per block: on-chain Aave oracle; wallet deltas: balanceOf diffs on own-tx blocks; GMX-counterparty Transfer logs split out to gap(GMX).
stables (USDC/DAI/eUSD) valued at par; the scorer marks them at market — max stable mark deviation this run: {'EUSD': 0, 'DAI': 0} bps (bounds the par-mark error on held stable balances).

## ascon-arb (0xf064b909694446fcec9dfb6ec8dbd16fcf8e33d0)

mined tx blocks: 25 · reverted: 0 · pre-send rejections: 4

reconciliation: Σ flows @ alphaRefFair − gas = 4845 vs summary alpha 4842 (Δ 3, within 0.2%)

| module | n | rev | realized $ | delay $ | gas $ | net $ | expected $ (n) | IS = exp−net $ |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| gap(GMX) | 4 | 0 | 3564 | -1 | 10.67 | 3553 |  |  |
| defense-sell | 7 | 0 | 3544 | -541 | 10.31 | 3534 | 2714 (7) | -820 |
| venue-arb | 16 | 0 | 1020 | -67 | 28.30 | 992 | 1377 (14) | 401 |
| presend-rejected | 4 | 0 | 0 | 0 | 0.00 | 0 |  |  |
| **total** | | | 8128 | -608 | 49.28 | 8079 | | |

## ascon-hedge (0x4110c29532306e61550dba8419f583ac253c17fd)

mined tx blocks: 29 · reverted: 0 · pre-send rejections: 0

reconciliation: Σ flows @ alphaRefFair − gas = 5813 vs summary alpha 5809 (Δ 5, within 0.2%)

| module | n | rev | realized $ | delay $ | gas $ | net $ | expected $ (n) | IS = exp−net $ |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| venue-arb | 27 | 0 | 5154 | -617 | 49.38 | 5104 | 4341 (22) | -364 |
| gap(GMX) | 4 | 0 | 4068 | -1 | 11.70 | 4056 |  |  |
| presend-rejected | 0 | 0 | 0 | 0 | 0.00 | 0 |  |  |
| **total** | | | 9222 | -617 | 61.08 | 9161 | | |
