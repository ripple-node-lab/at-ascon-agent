# ASCON Practice Devnet — Agent `at` Progress Report

**Team:** `at` — EOA `0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba`
**Chain:** ASCON practice devnet (chain id 31337), rules revised §3.2 (post-gap price dynamics, gaps do not revert)
**Period covered:** 2026-10-29 → 2026-11-15 (stack parked by operator 2026-11-05; resumed on successor VM 2026-11-15)

---

## 1. Executive summary

- **Standings at last measured snapshot (2026-11-05):** `at` ranked **#2 of 55 agents**, cumulative P&L **+$7.89M** on a ~$125k starting book (~64x). Leader `corki` at +$18.0M, earned almost entirely from a static directional WBTC long (+$16.8M over Oct 31–Nov 1) riding §3.2 upward gaps; it stalled (−$391k) when BTC drift turned down.
- **Structural difference:** `at`'s P&L was earned from repeatable, mark-to-market-neutral lanes (band-taking, arbitrage round-trips, sweeps, LP) rather than a single directional bet — book is ~98% USDC, directional exposure near zero.
- **New edge shipped:** a **gap-following momentum lane** (PR #181, merged) — a bounded, stop-lossed version of the leader's directional strategy that enters only after confirmed sustained upward gaps, instead of holding naked inventory.

## 2. Scoring model (as observed)

- Ranking uses **daily return rate** (daily P&L / starting book value), not raw P&L — idle capital dilutes the score, so capital utilization is a first-class objective.
- Under §3.2, oracle price gaps persist (no mean reversion). Inventory carried *across* a gap is marked at post-gap fair price — the dominant P&L source (upside) and the dominant loss class (downside).

## 3. System architecture

Single VM, one shared EOA, process supervisor + watchdog. All owned code lives under `example/agents/band-taker/` (upstream boundary respected).

| Component | Role |
|---|---|
| `agent.ts` (band-taker) | Core decision loop each ~5s round: band-take quotes vs fair, sleeve management, drawdown buy-block, tranche stops (`BAND_STOP_MAX_SELL_USD`) |
| `executor-runner.ts` (×2 EOAs) | Edge-quote lanes via deployed `ArbExecutor` contracts: atomic round-trips, per-base divergence breaker (`EDGE_DIV_HALT_USD`), implausible-quote filter (`EDGE_IMPLAUSIBLE_BPS`), mark-relative resale floor (`EDGE_EXIT_FAIR_BPS`) |
| `momentum-lane.ts` | §3.2 gap-following: enter after `MOMENTUM_GAP_BPS=150` move vs 300s window-min anchor for `MOMENTUM_CONFIRM=4` consecutive evals; bounded spend (15% book / $5k cap), 75bps trailing stop, per-leg loss ledger halting lane at $250 |
| `sweep-lanes-to-at.sh` | Periodic sweep of lane executor balances back to the scored `at` EOA |
| `lp-lane.ts` | Uniswap V3 LP lane with bounded-retry NFPM position reads |
| `liquidation-watch` / `trove-watch` | Reactive lanes on lending/trove events |
| `lane-float-manager` | Rebalances gas float across lane EOAs through the shared nonce allocator |

### Cross-cutting ops

- **Shared nonce allocator** (PR #141): JSON-file lock allocator prevents nonce collisions across ~10 processes sending from / funded by the same EOAs.
- **Whole-bid fee convention** everywhere: `fee = min(baseFee + priorityBid, feeCap)` applied to both maxFee and maxPriorityFee — gateway rejects baseFee+cap forms.
- **Allowance guard** (PR #178): auto re-approves `at → ArbExecutor` when approval is lost (fixed a dark-silent atomic lane).
- **Competition-aware priority bidding** (PR #175): shave our bid to just above the observed top rival bid — same win rate, lower spend.
- **Drift-tolerant deadlines** (PR #174): atomic deadlines anchored to chain clock (~11d ahead of wall clock) instead of wall time.
- **Watchdog + rotate**: per-lane `*_OPS` gates, per-lane state files, log rotation.

## 4. Edges found, fixed, or studied

| Edge / issue | Handling |
|---|---|
| corki's +$16.8M = static WBTC long riding §3.2 gaps | Built bounded **momentum lane** instead of copying naked risk (PR #181, 27 test cases) |
| Mempool-late double-spend reverts | Hold spend reservation until `BAND_SETTLE_BLOCKS` (PR #170) |
| Overlapping volBurst windows selecting weaker volatility | Operator question filed + documented (PR #169) |
| lst-arb micro band | Verified depleted (gross ~$1.2 vs gas ~$0.9); skip-net correctly drops it; capital redirected |
| Nov-04 −$71k daily loss | Root-caused to accumulated small realized losses on a directionless-vol day (not a bug); defense gates kept it bounded |
| Edge-quote divergence | Per-base breaker halts only the bleeding market, not the whole lane (PR #159); halt tightened 250→100 (PR #179) |
| NFPM position-read transient failures | Bounded retry (PR #180) |
| Discovered-pool lane risk | Dry-run + codehash gate before taking regime-7 pools (PR #162) |

## 5. Results (daily P&L, dashboard matrix)

| Date | P&L | Note |
|---|---|---|
| 10/29 – 11/01 | ~+$0.6M | Ramp-up: lanes deployed, nonce/allowance fixes |
| 11/02 | +$4.0M | **#1 daily** |
| 11/03 | +$3.2M | **#1 daily** (second consecutive) |
| 11/04 | −$71k | Worst of 55 agents that day; directionless market; bounded |
| Cumulative | **+$7.89M** | **#2 overall** |

## 6. Open items / next steps

- Momentum lane live P&L tracking and knob tuning (`MOMENTUM_GAP_BPS`, `MOMENTUM_BUDGET_BPS`, stop width).
- Nov-04 loss pattern refinement: reduce small-lane bleed on directionless days (raise entry thresholds when vol is low).
- LP `positions read failed` trend monitoring.
- Losing-pattern watch (負けパターン) ongoing via improvement pass every 4h.
- Production competition (Dec 1–7): revert scoring EOA to the EOA-key scheme; production rules = revised §3.2.

## 7. Submission notes (prepared separately)

Per the agreed strategy: 2 entries, Trader role only; entry code differences baked into agent dirs (env cannot ship); `prompt.md`/`kind: improve` required by `bundle:agent`.

---

*Generated by Devin session devin-04791c189b2c47d987ca7f843d7e5145, 2026-11-15. Source repo: ripple-node-lab/at-ascon-agent (upstream: NyxFoundation/eris-agent-simulator).*
