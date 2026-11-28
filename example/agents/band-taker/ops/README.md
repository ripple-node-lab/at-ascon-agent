# band-taker ops — devnet runbook

Operational runbook for the `at` agent stack on the ASCON practice devnet.
Everything here is deployment-specific: the ops box keeps scripts and state
under `/home/ubuntu/.ascon`, the repo at `/home/ubuntu/repos/at-ascon-agent`
(branch `main`), and contract addresses rotate whenever the operator redeploys
a segment — after any rotation, re-read the live manifest and update the
hardcoded addresses in `run-executor2.sh`, `deploy-redeem.ts`, `topup-eth.ts`,
`refuel.ts`, and the monitor scripts.

## Layout on the ops box

| path | contents |
|---|---|
| `~/.ascon/` | copies of `ops/scripts/*.sh` (they use absolute paths — keep the mirrored copies in sync when these change) |
| `~/.ascon/manifest.json` | live run manifest; `supervise-at.sh` refetches it each restart round |
| `~/.ascon/devnet-logs/agents/at.jsonl` | bot decision log (what `healthcheck.sh` watches) |
| `~/.ascon/executor-runner.jsonl` / `.out` | runner decisions / stdout+stderr |
| `~/.ascon/executor-wbtc.jsonl` / `.out` | WBTC-scoped second executor-runner (only when EXEC_WBTC_OPS=1; ops/parallel-lanes.md) |
| `~/.ascon/executor-flash.jsonl` / `.out` | flash-only fast band lane (only when EXEC_FLASH_OPS=1) |
| `~/.ascon/sweep-runner.jsonl` / `.out` | SweepExecutor always-on lane, WETH base (only when SWEEP_EXEC_OPS=1; ops/parallel-lanes.md) |
| `~/.ascon/sweep-runner-wbtc.jsonl` / `.out` | SweepExecutor always-on lane, WBTC base (only when SWEEP_WBTC_OPS=1; ops/parallel-lanes.md) |
| `~/.ascon/liq-watch.jsonl` / `.out` | liquidation watcher HF log + fire events / stdout+stderr (only when LIQ_WATCH_OPS=1) |
| `~/.ascon/trove-watch.jsonl` / `.out` | trove watcher ICR log + fire events / stdout+stderr (only when TROVE_WATCH_OPS=1) |
| `~/.ascon/supervisor.log`, `watchdog-executor.log` | restart history |

**Secrets:** only `ASCON_*` env vars (`ASCON_AT_AGENT_PRIVATE_KEY`,
`ASCON_RPC_KEY`, `ASCON_CF_ACCESS_CLIENT_ID`,
`ASCON_CF_ACCESS_CLIENT_SECRET`) — injected into the session environment,
never written to files. The parallel lanes in ops/parallel-lanes.md run on
their own keys (`ASCON_SWEEP_AGENT_PRIVATE_KEY`,
`ASCON_WBTC_AGENT_PRIVATE_KEY`, `ASCON_WBTC_SWEEP_AGENT_PRIVATE_KEY`) — provisioned the same way, mapped into
`AGENT_PRIVATE_KEY` by their launchers. The RPC needs all three auth headers: `X-ASCON-Key`
(carried as `ERIS_RPC_HEADERS='{"X-ASCON-Key":"…"}'`) plus the two Cloudflare
Access headers. `curl` works; python `urllib` gets a 403 from the gateway.

## Architecture — the long-lived processes

1. **Competition bot** — `example/agents/runtime/bot.ts` driving
   `band-taker/agent.ts` (frozen strategy, `ERIS_AGENT_FROZEN=1`).
   `supervise-at.sh` wraps it: on every exit it refetches the manifest
   (operator restarts rotate contract addresses) and relaunches after a 15 s
   backoff. Newer supervisor copies also run an inner executor watchdog; the
   long-running supervisor on the box predates that block, which is why (2)
   exists standalone.
2. **Trade executor** — `executor-runner.ts`, a standalone block loop with its
   own wallet client (both fee fields signed at the 5 gwei devnet cap).
   `run-executor2.sh` holds the canonical env; `run-executor.sh` delegates to
   it so supervisor restarts pick up the current flags.
   `watchdog-executor.sh` relaunches it within 15 s of a death
   (launcher `flock` probe — the WBTC second instance shares the
   `executor-runner.ts` process name, so pgrep can't tell the lanes apart)
   **and hosts the fuel guard** (see
   Recovery): every 8th pass (~2 min) it polls the EOA's ETH and runs
   `ops/refuel.ts` below the lane's fuel trigger — 0.011 ETH for the
   `ASCON_AT_AGENT_PRIVATE_KEY` EOA (the runner's `MIN_ETH_WEI` send
   floor is 0.01, so AT gets refueled before it can deadlock inside the
   floor) and 0.005 ETH for every other lane EOA. The runner launch must stay a
   **background** call (`run-executor2.sh >>"$LOG" 2>&1 &`) — the script
   `exec`s the runner in the foreground, so a synchronous call blocks the
   watchdog loop (and the fuel guard) for the runner's whole lifetime.
   `run-executor2.sh` takes a non-blocking `flock` on
   `executor-runner.lock`, so even if the inner watchdog and the
   standalone watchdog fire together, only one runner exists — the losing
   launcher exits instead of racing the account's nonces.
   The watchdog also rotates the ops logs on every pass — see Log
   rotation below.
3. **Liquidation watcher (opt-in)** — `liquidation-watch.ts`, a second
   standalone block loop on the same shared EOA. It fires `liquidationCall`
   when any watched borrower's HF < 1.0 (100% close below 0.95; bonus: WETH
   5%, ERLST 7.5%). Sampling is adaptive: while every tracked HF is at/above
   `LIQ_SLOW_HF` (default 1.3) it only checks collateral prices each block
   (any downward tick triggers a full sample in the same block) plus a full
   `getUserAccountData` sweep every `LIQ_SLOW_EVERY` blocks (default 4) to
   bound borrow/interest-driven declines — so `liq-hf` lines arriving every
   ~4 blocks are expected, not missed reads. `run-liq-watch.sh` holds the canonical env and takes the
   `liq-watch.lock` flock; `watchdog-executor.sh` relaunches it under the
   same pgrep gate **only when `LIQ_WATCH_OPS=1`** (default off, so ops
   flips one env to enable). The watcher shares the at EOA with bot.ts and
   the other owned senders: every `run-*.sh` launcher on that key exports
   `NONCE_DIR=/home/ubuntu/.ascon/state/nonce`, which opts each process
   into the file-backed cross-process nonce allocator (nonce-alloc.ts) so
   two owned senders can never draw the same number. bot.ts itself cannot
   join the file (upstream runtime keeps its own counter) — a residual
   bot-vs-ours collision costs one failed send, then the allocator's
   pending reconciliation resyncs it. Process needs only `AGENT_PRIVATE_KEY` and
   the RPC headers; debt repayment comes from the EOA's USDC + existing
   Pool allowance (it tops up a bounded grant only if the allowance can't
   cover a fire).
4. **Trove liquidation watcher (opt-in)** — `trove-watch.ts`, a third
   standalone block loop on the same shared EOA. Every block it reads
   `getEntireDebtAndColl` for each target trove (targets = a tail-first
   `sortedTroves.getLast`/`getPrev` walk under `TROVE_TARGETS=auto`, so
   the cap covers the most at-risk troves; when the cap binds, a
   block-rotating owners-array sweep covers the rest over ceil(n/cap)
   blocks — or an explicit borrower
   list), computes each ICR
   as `coll*price/debt` against `priceFeed.fetchPrice`, and fires
   `troveManager.liquidate` (1 target) or `batchLiquidateTroves` (2+)
   when ICR < MCR. In recovery mode (TCR < CCR) the verdict switches:
   ICR ≤ MCR still fires; MCR < ICR < TCR fires only while the trove's
   debt fits the stability pool's `getMaxAmountToOffset` (capped offset —
   surplus goes to the collSurplusPool instead); above TCR is skipped,
   and the last remaining trove is protected. The liquidator's payout is
   gas compensation (coll/200 + 200 eUSD per trove) — **no capital or
   allowances needed**, unlike the Aave leg. `run-trove-watch.sh` holds
   the canonical env and takes the `trove-watch.lock` flock;
   `watchdog-executor.sh` relaunches it under the same pgrep gate **only
   when `TROVE_WATCH_OPS=1`** (default off).
5. **Sweep lane (opt-in)** — `sweep-runner.ts` driving
   `contracts/SweepExecutor.sol`: the always-on multi-venue arb tier (issue
   #94). Own EOA + own executor instance; `run-sweep-executor.sh` holds the
   canonical env + `sweep-runner.lock` flock; watchdog relaunches it under
   `SWEEP_EXEC_OPS=1`. Details + env table: ops/parallel-lanes.md.
6. **WBTC selective lane (opt-in)** — a second `executor-runner.ts` scoped
   to WBTC via `ARB_BASES=WBTC`, own EOA + own ArbExecutor + own
   `EDGE_MAX_BASE_USD` sleeve. `run-executor-wbtc.sh` holds the canonical
   env + `executor-wbtc.lock` flock; watchdog relaunches it under
   `EXEC_WBTC_OPS=1`. Details + the why-a-process rationale:
   ops/parallel-lanes.md.
8. **Flash-only fast band lane (opt-in)** — a third `executor-runner.ts`
   configuration covering WETH+WBTC with every inventory-bearing scan off.
   `BAND_MAX_USDC=1` prevents self-funded contenders, and `FLASH_FAST_PATH=1`
   skips those inert self-sized discovery waves so the process goes straight
   to requoting every static venue pair at flash size, while
   `ARB_EVAL_RPC_TIMEOUT_MS=2500` prevents one stalled read from consuming a
   whole multi-block evaluation. The measured ladder is
   2.4k/4.8k/12k/18k/21k/24k/30k/36k/42k USDC: the 2.4k and 4.8k rungs are
   small atomic probes aimed at thin persistent dislocations that non-atomic
   sweep clips otherwise chase with leg risk, while 12k and 18k rungs fill
   profitably in live fast-path validation, 21k is the intermediate rung,
   24k and 30k are measured deep depth, and 36k is a measured deep probe. The 42k
   rung is a bounded re-probe inside the existing 50k cap under the clean
   single-lane baseline; an earlier probe was rolled back after AbortError
   bursts, but that rollout also exposed orphaned duplicate flash runners as
   a confounding RPC-pressure source. It signs with the
   scored AT wallet and reuses the AT-owned `ArbFlashExecutor`; profits sweep
   directly to AT inside the atomic transaction. `run-executor-flash.sh`
   holds the canonical env + `executor-flash.lock` flock; watchdog relaunches
   it under `EXEC_FLASH_OPS=1`. The full WETH/WBTC inventory runners keep
   `ARB_FLASH_BAND=0` so they do not race this latency-sensitive lane.

7. **WBTC sweep lane (opt-in)** — a second `sweep-runner.ts` scoped to WBTC
   via `SWEEP_BASES=WBTC`, splitting the always-on sweep lane by base so WETH
   and WBTC windows fire in parallel (the WETH instance is pinned to
   `SWEEP_BASES=WETH`). Own EOA (`ASCON_WBTC_SWEEP_AGENT_PRIVATE_KEY`) + own
   SweepExecutor (`SWEEP_WBTC_EXECUTOR_ADDRESS`) +
   `sweep-runner-wbtc.lock` flock; watchdog relaunches it under
   `SWEEP_WBTC_OPS=1`. Details: ops/parallel-lanes.md.

## Launch order

```bash
# 0. one-time per deployment: contracts (see Deploy procedures) and env secrets
cp ops/scripts/*.sh ops/scripts/*.cjs ~/.ascon/    # mirror the launchers + the fetch-timeout preload
grep -q "^EXEC_FLASH_OPS=" ~/.ascon/.env || echo EXEC_FLASH_OPS=1 >> ~/.ascon/.env
                                                   # persist the opt-in for meta-watch restarts
LIQ_WATCH_OPS=1 TROVE_WATCH_OPS=1 EXEC_WBTC_OPS=1 EXEC_FLASH_OPS=1 SWEEP_EXEC_OPS=1 SWEEP_WBTC_OPS=1 \
  setsid nohup ~/.ascon/watchdog-executor.sh &
                                                   # executor watchdog → run-executor2.sh (+ opt-in lanes/watchers)
setsid nohup ~/.ascon/supervise-at.sh &            # bot supervisor → run-at.sh
~/.ascon/healthcheck.sh                            # verify: one status line
```

Launch from the repo root and keep the full script path — running
`npx tsx executor-runner.ts` from inside the agent dir dies with
`ERR_MODULE_NOT_FOUND` (use `node --import tsx …` for ad-hoc runs).

## Executor env reference (run-executor2.sh)

Secrets/client: `AGENT_PRIVATE_KEY` (required), `RPC_URL`,
`ERIS_RPC_HEADERS` (JSON, carries `X-ASCON-Key`),
`CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET`, `ARB_EXECUTOR_ADDRESS`,
`ARB_VENUES` (JSON segment override), `ARB_BASES` (comma-separated
whole-instance base scope — unset = all markets; `run-executor-wbtc.sh` sets
`WBTC`), `ARB_LOG_PATH`.

Values below are the runner's **code defaults** (what an unset env falls
back to). `run-executor2.sh` is the deployed override — notably
`BAND_MAX_USDC=3200` (covers the largest scaled sweep rung; see
ops/sweeper.md), `EDGE_LEG_USDC=4000`, `EDGE_MAX_BASE_USD=48000`,
`ARB_FEE_CAP_WEI=500000000` (0.5 gwei), `ARB_EVAL_RPC_TIMEOUT_MS=2500`
(the whole main/WBTC executor-runner eval client, including atomic/LST/eUSD reads;
the separate SweepExecutor lane is not covered), `ARB_POLL_MS=150`,
`SLEEVE_GUARD_DRAWDOWN_BPS=400` / `RESUME_BPS=150`, the scaled-sweep set
`SWEEP_SCALE_SIZES_USD=1600,2400,2800,3200` / `ARM_BPS=20` / `MAX_USD=3200` /
`SWEEP_SCALE_MIN_EDGE_BPS=18` / `DRIFT_BPS_PER_KUSD=3` / `DRIFT_ADAPT=1`,
`SWEEP_UNWIND_RETRY_BLOCKS=6`, `SWEEP_PERSIST_M=2` (K=2 hits must be consecutive),
flash-funded atomic bands disabled in the full inventory runners
(`ARB_FLASH_BAND=0`) and concentrated in the flash-only fast lane (below), the carry set
`LST_CARRY_MAX_SHARES_UNITS=2` / `MIN_SPREAD_BPS=10` / `MIN_NET_USD=1` /
`FEE_BID_WEI=100000000`, plus the enable flags
`REDEEM`/`LST`/`LST_EXIT`/`LST_CARRY`/`EUSD_SLOW`/`SLEEVE_GUARD_ENABLED`/`SWEEP_ENABLED=1`
(`GMX_WATCH=0` — the watch lane is off in production).

| knob | code default | meaning |
|---|---|---|
| `BAND_MAX_USDC` | 10000 | principal per round trip (capped by owner balance) |
| `BAND_MIN_PROFIT_USD` | 10 | net-of-gas profit floor for pair trades |
| `ARB_ETH_USD` | 3000 | whole-USD price used to cost gas against profit |
| `ARB_APPROVAL_ROUNDS` | 10 | bounded pull allowance = pull cap × this |
| `ARB_SLIPPAGE_BPS` | 300 | buy-leg `minOut` discount, bps |
| `ARB_FEE_CAP_WEI` | 5 gwei | devnet fee cap; both fee fields sign min(cap, base+bid) |
| `ARB_PRIORITY_BID_WEI` | 5 gwei | priority bid added to base fee |
| `ARB_POLL_MS` / `ARB_DEADLINE_SECS` | 500 / 60 | block poll / swap deadline |
| `ARB_EVAL_CONCURRENCY` | 6 | max in-flight RPC requests during the per-block eval waves — the gateway 429s bursts (~30+ simultaneous calls); raise/lower to trade speed vs `quote-error` skips |
| `EDGE_ENABLED` | 1 | single-leg fair-edge strategy (0 off) |
| `EDGE_LEG_USDC` | 2000 | leg size per venue quote |
| `EDGE_MIN_ALPHA_USD` | 4 | net-of-gas alpha floor (the adaptive policy's HIGH tier when `ADAPT_ENABLED=1`) |
| `ADAPT_ENABLED` | 1 | in-agent adaptive tuning (adaptive.ts): per-block retune of `EDGE_MIN_ALPHA_USD` (2/3/HIGH) and `SWEEP_SCALE_MAX_USD` (800 LOW / 3200 HIGH in the current ops launchers) from rolling skip-net + reconcile windows; `0` = static envs verbatim |
| `ADAPT_WINDOW_BLOCKS` | 3600 | rolling window for alpha/sweep decisions and skip-net counts |
| `ADAPT_EDGE_LOSS_USD` / `ADAPT_SWEEP_LOSS_USD` | 20 / 30 | realized-loss trips: edge loss > this pins alpha HIGH; sweep loss > this drops the scale cap to LOW |
| `ADAPT_ALPHA_{LOW,MID,HIGH}_USD` | 2 / 3 / `EDGE_MIN_ALPHA_USD` | alpha tiers: LOW if ≥`ADAPT_SKIPNET_GE2_COUNT` (40) skip-nets ≥$2, MID if ≥`ADAPT_SKIPNET_GE3_COUNT` (20) ≥$3, else HIGH |
| `ADAPT_SWEEP_CAP_{LOW,HIGH}_USD` | 800 / `SWEEP_SCALE_MAX_USD` | sweep scale ceiling tiers (HIGH defaults to the configured cap — adaptation only tightens) |
| `ADAPT_LANE_WINDOW_BLOCKS` / `ADAPT_LANE_MIN_SAMPLES` / `ADAPT_LANE_REVERT_BPS` / `ADAPT_LANE_MARGIN_BPS` | 600 / 6 / 5000 / 15000 | per-`kind:venue` revert monitor: a lane whose revert share exceeds the bps threshold over the window gets its min-alpha/min-net floor × margin/10000 |
| `ADAPT_EDGE_MODEL_GAS` | 300000 | modeled execute gas deducted from below-floor quotes' gross edge when they enter the skip-net counters (no estimate ran for them) |
| `EDGE_MAX_BASE_USD` | 15000 | base inventory cap at fair |
| `EDGE_FEED_STALE_SECS` | 30 | skip edge legs on stale/empty feeds (raise on forks) |
| `EDGE_FEEDS` | — | JSON override of feed addresses |
| `EDGE_SPIKE_BPS` | 60 | quote edge that arms the adaptive size ladder |
| `EDGE_SPIKE_SIZES` | 6000,9000,12000 | larger leg sizes probed on an armed quote (capped by max + balance) |
| `EDGE_SPIKE_MAX_USDC` | 12000 | hard cap on one edge leg |
| `EDGE_BUY_DRAWDOWN_BPS` | 150 | drawdown-regime gate on edge buys: while the shared fair window's peak drawdown ≥ this, buy legs are skipped/scaled (0 off). Sells/pairs untouched |
| `EDGE_BUY_RESUME_BPS` | 60 | buys stay suppressed until drawdown recovers below this (hysteresis; 0 = until fully healed, ≥trigger = plain threshold) |
| `EDGE_BUY_DRAWDOWN_SCALE` | 0 | bps of normal buy size kept while suppressed (0 = skip; applies to base leg and armed spike sizes) |
| `REDEEM_ENABLED` | 0 | eUSD flash-redemption leg |
| `ATOMIC_REDEEM_ADDRESS` | — | deployed AtomicRedeem (see `--deploy-redeem`) |
| `REDEEM_SIZES_USD` | 1000,3000,8000,20000 | flash ladder |
| `REDEEM_MAX_USDC` / `REDEEM_POOL_SHARE_BPS` / `EUSD_MAX_UNITS` | 20000 / 6000 / 20000 | size caps: principal, share of pool eUSD, eUSD per loop |
| `REDEEM_SLIPPAGE_BPS` / `REDEEM_MAX_ITER` / `REDEEM_PREMIUM_HEADROOM_BPS` | 50 / 30 / 2 | `min_dy` discount / trove-walk cap / owed-bound slack |
| `EUSD_SLOW_ENABLED` | 0 | non-atomic eUSD redemption leg (EOA buy → redeem → wrap → unwind — 4 sequential txs, plus per-phase approve txs when a grant lapses) |
| `EUSD_SLOW_SIZES_USD` / `EUSD_SLOW_MAX_USDC` | 500,1000,2000 / 3000 | buy ladder / cap on the EOA's own USDC per entry |
| `EUSD_SLOW_MIN_BPS` / `EUSD_SLOW_DEFER_BLOCKS` | 30 / 12 | pool-discount entry gate / blocks deferred after an atomic send |
| `EUSD_SLOW_FOLLOW_GAS` / `EUSD_SLOW_MAX_ATTEMPTS` | 0 (=measured sum) / 12 | entry-gate forecast for redeem+wrap+unwind / failures before a phase parks one defer window and retries |
| `EUSD_DEPEG_MIN_BPS` / `EUSD_DEPEG_K` / `EUSD_DEPEG_M` | 20 / 3 / 8 | persist detector (depeg-math.ts): a block counts as discounted above MIN_BPS; K hits inside the last M blocks arm the legs; M consecutive clean blocks disarm. K=1,M=1 = old single-block trigger |
| `EUSD_DEPEG_ATOMIC_DEEP_NET_USD` | 25 | unarmed atomic quotes still fire at net ≥ this (a revert only costs gas); 0 = unconditional atomic trigger, very high = armed-only. The slow leg is always armed-only |
| `LST_ENABLED` | 0 | LST below-vault-rate buy leg |
| `LST_MAX_UNITS` / `LST_HOLD_MAX_UNITS` | 2 / 10 | per-trade size / inventory pause |
| `LST_QUEUE_MAX_BLOCKS` | 288 | skip buys when the vault's queue estimate exceeds this |
| `LST_HORIZON_BLOCK` | 0 (off) | optional epoch-end horizon; stop buys once `block + queue wait` passes it — also overrides the manifest-derived horizon for the exit lane |
| `LST_EXIT_ENABLED` | 1 | held-LST lifecycle: pool sell at/above the fair floor, queued withdrawal timed to finalize inside the day boundary, claim on maturity — plus the held-share reconcile mark every block |
| `LST_EXIT_MAX_DISCOUNT_BPS` | 15 | pool-sell floor = `convertToAssets(shares)` x (1 - bps); a worse fill reverts |
| `LST_EXIT_MIN_NET_USD` / `LST_EXIT_SELL_SLIPPAGE_BPS` | 1 / 10 | net-over-floor gate for the sell / `min_dy` buffer |
| `LST_EXIT_MIN_UNITS` / `LST_EXIT_RETRY_BLOCKS` | 0.01 / 16 | dust floor on held shares / cooldown after a reverted send |
| `LST_QUEUE_MARGIN_BLOCKS` / `LST_QUEUE_LEAD_BLOCKS` | 48 / 64 | pad on the vault's own wait estimate before a queue send is trusted inside the horizon / how early before the latest safe block the window opens |
| `LST_EXIT_MANIFEST_PATH` | `$ERIS_MANIFEST` else `~/.ascon/manifest.json` | run manifest the day-boundary horizon is derived from (missing = queue path off, sell/claim still on) |
| `LST_CARRY_ENABLED` | 0 | carry-entry leg: buys LST shares priced under the vault rate (pool `exchange`, or vault `deposit` when its minted cost is cheaper) and hands them to the exit lane — enters only while `LST_EXIT_ENABLED=1` and the cap-size queue wait still fits the horizon |
| `LST_CARRY_MAX_SHARES_UNITS` / `LST_CARRY_MAX_WETH` | 2 / 2 | hold cap pausing entries while the owner carries this much / per-entry WETH input bound |
| `LST_CARRY_MIN_SPREAD_BPS` / `LST_CARRY_MIN_NET_USD` | 10 / 1 | net-of-gas spread the fill's vault-rate value must beat cost by / absolute net floor |
| `LST_CARRY_EXIT_GAS` | 500000 | modeled downstream gas the exit lane spends carrying the fill to par (queue send + amortized claim), priced at the runner's entry fee inside the net gate |
| `LST_CARRY_FEE_BID_WEI` / `LST_CARRY_FEE_CAP_WEI` | 0.1 / 0.5 gwei | leg's own fee bid (whole-bid chain — don't donate the spread) / ceiling clamped under `ARB_FEE_CAP_WEI` |
| `STABLE_MIN_NET_USD` | 5 | shared net-of-gas floor for both stable legs |
| `STABLE_CONFIG` | — | JSON override of the stable contract set |
| `GMX_WATCH` | 0 | read-only GMX capacity monitor (1 on) |
| `GMX_WATCH_MIN_FREE_USD` / `GMX_WATCH_DEVIATION_BPS` / `GMX_WATCH_FLOW_DROP_USD` | 50000 / 25 / 1000 | headroom / mark-deviation / flow-drop thresholds |
| `GMX_WATCH_ADDRS` / `GMX_WATCH_FLOW_ACCOUNT` | — | JSON contract-set override / tracked account |
| `MIN_ETH_WEI` | 0.01 ETH | fuel floor: below it pause discretionary sends (sleeve-guard unwind exempt) + emit `fuel-low`; `0` disables the guard entirely |
| `MIN_ETH_REFUEL` / `MIN_ETH_REFUEL_TARGET_WEI` | 1 / 0.02 ETH | in-runner 0-gwei WETH.withdraw up to the target while below the floor |
| `MIN_ETH_REFUEL_GAS` / `MIN_ETH_REFUEL_COOLDOWN_BLOCKS` | 45000 / 6 | refuel tx gas limit / min blocks between attempts |
| `MIN_ETH_LOG_BLOCKS` | 60 | `fuel-low` log throttle |
| `SLEEVE_GUARD_ENABLED` | 0 | trailing stop-loss on the base sleeve: confirmed fair downtrend → sells WETH/WBTC inventory to USDC in capped chunks via the unwind pool; never re-buys |
| `SLEEVE_GUARD_DRAWDOWN_BPS` / `SLEEVE_GUARD_RESUME_BPS` | 150 / 75 | trigger floor (fair this far under the lookback peak) / resume hysteresis — deployed at 400 / 150 |
| `SLEEVE_GUARD_MAX_UNWIND_USDC` | 4000 | per-block unwind cap, whole USDC |

Bot env (`run-at.sh`): `ERIS_MANIFEST`, `ERIS_CONFIG`, `ERIS_AGENT_ID`,
`ERIS_AGENT_DIR`, `ERIS_AGENT_PRIVATE_KEY`, `ERIS_RUN_DIR`,
`ERIS_AGENT_FROZEN`, `BAND_MAX_USDC`, `BAND_MIN_BPS`, `BAND_FEE_CAP_GWEI`
(0.5 — the bot's own fee cap, below the runner's `ARB_FEE_CAP_WEI`).

## Liquidation watcher env reference (run-liq-watch.sh)

`liquidation-watch.ts` reads `LIQ_*` envs (full list + defaults in the file
header). The knobs most likely to change between deployments:

| env | default | meaning |
|---|---|---|
| `LIQ_WATCH_ENABLED` | `1` | in-process kill switch; `0` exits immediately |
| `LIQ_WATCH_TARGETS` | known borrowers | JSON — `["0x…"]` or `[{user,label,debtAsset?,collaterals?}]` |
| `LIQ_POOL_ADDR` / `LIQ_POOL_DATA_PROVIDER` | current run's Pool / DataProvider | rotate per deployment |
| `LIQ_DEBT_ASSET` | sim USDC | debt reserve repaid by the call |
| `LIQ_COLLATERALS` | `[ERLST, WETH]` | ordered preference (highest bonus first) |
| `LIQ_MIN_COVER_USDC` | `100` | skip fires whose cover is dust |
| `LIQ_WARN_HF` | `1.1` | edge-triggered `liq-warn` below this |
| `LIQ_APPROVE_USDC` | `100000` | bounded Pool allowance grant when needed |
| `LIQ_FEE_CAP_WEI` / `LIQ_PRIORITY_BID_WEI` | 5 gwei / 5 gwei | aggressive bid — the race is first-come |
| `LIQ_GAS_LIMIT` | `0` | explicit limit; 0 = estimateGas ×1.3 (3M fallback if the estimate fails) |
| `LIQ_WATCH_PROBE` | `0` | `--once --dry-run` helper: simulate the fire path on the first target even while HF>1 (captures the `45` revert) |

Events in `liq-watch.jsonl`: `liq-hf` (HF of every target — every block
while any HF is inside `LIQ_SLOW_HF` or a collateral price dropped,
otherwise every `LIQ_SLOW_EVERY` blocks), `liq-slow`/`liq-fast`
(adaptive-sampling transitions), `liq-warn`, `liq-fire` → `liq-sent` →
`liq-landed` / `liq-reverted`, `liq-skip` (liquidatable but blocked),
`liq-approve`, `liq-est-fallback`, `liq-error`, `liq-fatal`.

## Trove watcher env reference (run-trove-watch.sh)

`trove-watch.ts` reads `TROVE_*` envs (full list + defaults in the file
header). The knobs most likely to change between deployments:

| env | default | meaning |
|---|---|---|
| `TROVE_WATCH_ENABLED` | `1` | in-process kill switch; `0` exits immediately |
| `TROVE_TARGETS` | `auto` | comma EOAs / JSON `["0x…"]`/`[{borrower|user,label}]`, or `auto` = tail-first `sortedTroves` walk + rotating owners sweep when capped |
| `TROVE_MGR` / `TROVE_FEED` / `TROVE_SP` / `TROVE_SORTED` | current run's troveManager / priceFeed / stabilityPool / sortedTroves | rotate per deployment |
| `TROVE_MAX_TARGETS` | `50` | cap on `auto` enumeration per block |
| `TROVE_MAX_LIQ` | `8` | max troves per `batchLiquidateTroves` fire |
| `TROVE_WARN_ICR` | `1.3` | edge-triggered `trove-warn` below this |
| `TROVE_SLOW_ICR` | `0` (= `TROVE_WARN_ICR`) | while every cached ICR recomputed at the current price is ≥ this band, per-trove reads are thinned — per-block cost drops to `fetchPrice` + `getTroveOwnersCount` + `getTCR`; any cached ICR inside the band, an owner-count change, or recovery mode restores the full pass same block |
| `TROVE_SLOW_EVERY` | `4` | heartbeat (blocks) between thinned full samples; `1` = per-block sampling as before |
| `TROVE_FEE_CAP_WEI` / `TROVE_PRIORITY_BID_WEI` | 5 gwei / 5 gwei | aggressive bid — the race is first-come |
| `TROVE_GAS_LIMIT` | `0` | explicit limit; 0 = estimateGas ×1.3 (3M + 1M/extra-trove fallback) |
| `TROVE_WATCH_PROBE` | `0` | `--once --dry-run` helper: simulate `liquidate` on the first target even while healthy (captures the `TroveManager: nothing to liquidate` revert) |

Events in `trove-watch.jsonl`: `trove-icr` (ICR of every target — every
block inside the warn band / on trove open-close / in recovery mode,
otherwise every `TROVE_SLOW_EVERY` blocks), `trove-slow`/`trove-fast`
(adaptive-sampling transitions), `trove-mode` (normal↔recovery
transitions), `trove-warn`, `trove-fire` → `trove-sent` → `trove-landed`
/ `trove-reverted`, `trove-sim-ok` / `trove-sim-revert` (dry-run),
`trove-skip`, `trove-est-fallback`, `trove-error`, `trove-fatal`,
`trove-no-targets`.

## Monitoring

- `healthcheck.sh` — one status line; self-heals (kills a bot running stale
  env or hung >120 s on its decision log, relaunches a missing supervisor).
  `at.jsonl` is capped at 64 MiB (`ERIS_MAX_LOG_BYTES`; the runtime appender
  goes silent past it — a capped log is permanently stale while the bot is
  healthy), so when the file is at the cap the check rotates it to
  `.bak.<ts>` and restarts the bot instead of kill-looping. Also prints the
  eUSD buy-side discount bps, `trove-check.sh`, `hf-check.sh`.
- `hf-check.sh` — Aave `getUserAccountData` across participant EOAs; flags
  `LIQ-NEAR` below HF 1.3. A partial batch prints the worst *known* HF
  with an `err=N/M` annotation (failed calls excluded — a readable
  `LIQ-NEAR` must not hide behind `hf=?`); `hf=?` only when nothing
  readable remains — it can't certify the worst HF. Retries up to 5 times
  with `sleep attempt*5` backoff (~50 s coverage) when the batch comes
  back `hf=?` — the ops gateway 429s bursts, so a one-shot read blinks
  out during rate-limit storms.
- `trove-check.sh` — genesis-trove ICR / trove count / stability-pool ETH.
- `rival-fee-check.sh [n]` — rival priority-fee bids p50/p90/max over the last
  n blocks vs ours (bids above the 5 gwei cap are operator/flow, excluded).

- Runner JSONL events: `edge-*`, `pair-*`, `stable-quote|skip|sent|landed`
  (the slow leg reuses these with `leg: "eusd-redeem-slow"` plus a `phase:`
  field: buy / redeem / wrap / unwind), `gmx-watch`, `loop-error`,
  `fuel-low`, `fuel-refuel` (phases: sent / landed / reverted / send-fail /
  read-fail / no-source / dry-run). Bot restarts:
  `grep 'bot exited' supervisor.log`.

## Log rotation (watchdog-executor.sh)

Every loop pass the watchdog archives any watched log over
`LOG_ROTATE_MAX_MB` (default **50 MB**) as `<file>.rot-<yyyymmdd-hhmm>`
(a second rotation inside one minute falls back to a seconds stamp so it
can't overwrite the earlier archive) and prunes all but the newest
`LOG_ROTATE_KEEP` (default **3**) generations of that basename. Two
mechanics because the writers differ:

- `~/.ascon/devnet-logs/agents/*.jsonl` and `~/.ascon/executor-runner.jsonl`
  are appended per write (`fs.appendFile` opens/closes each line), so a
  plain `mv` retires the file and the next write recreates it — at most a
  line or two rides the mv race, no restart needed for the file itself.
- `~/.ascon/executor-runner.out`, `~/.ascon/supervisor.log` and
  `~/.ascon/watchdog-executor.log` are held open by a `>>` redirection for
  the writer's whole lifetime — an `mv` only renames the inode their fd
  still points at, so the archive would keep growing. These are copied
  aside and **truncated in place** instead, putting the writer's next
  append at the new EOF (the classic copytruncate recipe). Appends that
  race the copy are caught by a tail re-sync before truncation, so at
  most the bytes still in flight in the final pass are dropped — same
  order as the mv race.

After archiving an `agents/*.jsonl` the watchdog also **restarts the bot**
(`kill` the `runtime/bot.ts` pid; the supervisor relaunches it in
seconds). The runtime appender counts bytes and latches `capped` in
process memory, so a fresh file under a live bot would still emit
`log_cap_reached` on the old count — the restart reseeds the counter
from the small file, which is what actually keeps the cap unreachable.
This is the same rotate-then-restart the manual 2026-10-04 fix did and
`healthcheck.sh`'s cap path already performs.

The threshold must stay **below the runtime's 64 MiB log cap**
(`ERIS_MAX_LOG_BYTES`): at the cap the agent appender emits one
`log_cap_reached` line and goes permanently silent in-process. A silent
decision log is then >120 s stale to `healthcheck.sh`, which kills the
bot as hung — and if the file is still at the cap every restart re-caps
immediately, turning into a kill loop on a healthy bot (seen live
2026-10-04: `at.jsonl` capped, rc=137 kill loop until manual rotation).
The cap lives in upstream runtime code, so prevention belongs here:
rotate first and the cap can never fire.

## Recovery

**Gas refill mechanics.** `runtime/send.ts` keeps ~24 txs of ETH headroom
(≈0.0036 ETH at the fee cap): it first unwraps WETH→ETH (`gasRefillUnwrap`),
and if WETH is empty it swaps USDC→WETH on uniswap (`gasRefillSwap`), which the
next cycle unwraps.

**Starvation defense chain (three layers).** The upstream refill loop signs a
nonzero tip, so below ~1 tx of ETH it deadlocks — buying gas needs gas.
1. The fuel guard inside `watchdog-executor.sh` fires below the lane's
   trigger — 0.011 ETH on the scored AT EOA, 0.005 ETH on the other
   lane EOAs (every ~2 min it polls `eth_getBalance` on each lane EOA) and runs
   `ops/refuel.ts`: a committed, all-0-gwei recovery that tries WETH
   unwrap, then eUSD redeem, then USDC/LST/WBTC → WETH swaps in order
   until ETH ≥ `REFUEL_TARGET_WEI` (default 0.02 ETH). It replaces the
   box-local `refuel.mts`; the committed copy is the durable one.
2. The runner's own floor (`MIN_ETH_WEI`, default 0.01 ETH): below it the
   eval loop emits `fuel-low` (throttled by `MIN_ETH_LOG_BLOCKS`), skips the
   discretionary sends (five scans, plan sends, slow phases, approve-topup)
   and the startup funding approves, and — with `MIN_ETH_REFUEL=1` (default)
   — sends its own 0-gwei WETH.withdraw up to `MIN_ETH_REFUEL_TARGET_WEI`
   (0.02 ETH) at most once per `MIN_ETH_REFUEL_COOLDOWN_BLOCKS` (6). The
   sleeve-guard unwind is EXEMPT from the pause so protection outlasts the
   tank. Both layers unwrap idempotently; a nonce race between them is lost
   harmlessly (0-fee revert) and retried on the cooldown.
3. Manual top-up below stays as before (`topup-eth.ts`).

`MIN_ETH_WEI=0` disables the in-runner guard entirely (byte-identical eval).

**STF / allowance gotcha (fixed once, recurs per EOA).** The `gasRefillSwap`
path was reverting forever (`submit_failed` spam, ETH drifting to zero)
because the EOA itself had **zero USDC allowance to the uni router** — every
agent trade goes through ArbExecutor, which holds its own pull approvals, so
the EOA never approves anything. The one-time fix is `USDC.approve(router,
maxUint256)`; `topup-eth.ts` does approve → $160 USDC→WETH swap → unwrap-all
in one shot:

```bash
AGENT_PRIVATE_KEY=… CF_ACCESS_CLIENT_ID=… CF_ACCESS_CLIENT_SECRET=… \
  ERIS_RPC_HEADERS='{"X-ASCON-Key":"…"}' \
  node --import tsx example/agents/band-taker/ops/topup-eth.ts
```

**Deploy-gas gotcha.** The devnet RPC's estimateGas under-reports deploy txs
— AtomicRedeem estimated 593,389, actually consumed 1,123,469, reverted.
`--deploy` / `--deploy-redeem` and `deploy-redeem.ts` all pass the shared
`DEPLOY_GAS_LIMIT` (`deploy-gas.ts`, 4M; devnet block limit is 320M).

**Hung executor.** `pkill -f executor-runner.ts`; the watchdog relaunches it
in ≤15 s. Old runner processes can stay alive-but-silent — check the JSONL
tail, not just `pgrep`.

## New-chain checklist (production epoch / segment rotation)

When the lanes move to a chain that is NOT the current devnet deployment:

1. **Pin the contract envs from the run's manifest** — every run-*.sh
   default points at the old deployment. `gen-lane-env.sh` reads the
   manifest and prints the overrides:

   ```bash
   eval "$(ops/scripts/gen-lane-env.sh /path/to/manifest.json)"  # or >> .env
   ```

   Emits `export`-ed, single-quote-escaped lines for `LIQ_POOL_ADDR`,
   `LIQ_POOL_DATA_PROVIDER`, `LIQ_ORACLE_ADDR`, `LIQ_DEBT_ASSET`,
   `LIQ_COLLATERALS`, `TROVE_MGR`, `TROVE_FEED`, `TROVE_SP`,
   `TROVE_SORTED`, `RPC_URL` — `eval` puts them in child envs and a
   tampered manifest value cannot execute. Sections absent from the
   manifest warn on stderr and emit nothing — never hand-fill those.
   **Executor addresses are NOT in the manifest** (they are our own
   deploys, not the operator's): `ARB_EXECUTOR_ADDRESS`,
   `SWEEP_EXECUTOR_ADDRESS`, `ATOMIC_REDEEM_ADDRESS` come from the Deploy
   procedures below / prior deploy outputs — deploy or carry them over
   separately.

2. **Verify the fee model before trusting the bid math** — the lanes'
   flat priority bids assume the whole-bid rule (blocks sort by
   maxFeePerGas and charge it in full). On a market-clearing chain the
   same bids overpay. `fee-model-check.sh` samples recent explorer txs:

   ```bash
   ASCON_EXPLORER_URL=https://<new-explorer> \
     ops/scripts/fee-model-check.sh      # fee-model=whole-bid|clearing|mixed
   ```

   `ASCON_EXPLORER_URL` defaults to the devnet explorer — point it at the
   new chain's explorer or the check silently grades the wrong chain.
   `whole-bid` → keep flat bids (`*_PRIORITY_BID_WEI`); a `strong=` count
   of 0 means the sample carried only ambiguous txs (everyone bidding
   tip==maxFee can look whole-bid on a clearing chain too — resample
   later). `clearing`/`mixed` → retune before launching.

3. **Confirm the RPC/auth envs** — `RPC_URL` (or the manifest's
   `chain.rpcUrl`), `ASCON_RPC_KEY`, `ASCON_CF_ACCESS_CLIENT_*` must
   resolve to the new chain before the watchdog is enabled.

4. **Launch `lane-float-manager.sh`** (issues #139/#140) — on a scored
   run, only the registered `at` wallet is funded and only its balance
   (+ venue-attributed value) counts at the final boundary. The float
   manager handles both ends of that: while the period is live it tops
   each lane EOA up to its float from `at` (`USDC_FLOAT`/`WETH_FLOAT`
   defaults, `FLOAT_{USDC,WETH}_<LANE>` per-lane overrides,
   `LANE_MIN_ETH_WEI` gas floor); once `PERIOD_END_BLOCK` — emitted by
   `gen-lane-env.sh` from the manifest — is within
   `FORWARD_BEFORE_END_BLOCKS` (default 24), it sweeps every lane's
   tokens (`sweep-lanes-to-at.sh` at float 0) and ETH back to `at` and
   exits. Watchdog-relaunch safe: the next period's launch redistributes.
   `LANE_FLOAT_ONCE=1` runs a single pass (cron mode). Leaving
   `PERIOD_END_BLOCK` unset runs top-ups only — the devnet mode.

## Deploy procedures

```bash
npm run build:contracts                       # produce out/*.json artifacts
# ArbExecutor → prints ARB_EXECUTOR_ADDRESS
node --import tsx example/agents/band-taker/executor-runner.ts --deploy
# AtomicRedeem (wired to the segment's curveTwocrypto WETH venue)
#   → prints ATOMIC_REDEEM_ADDRESS; needs a curveTwocrypto venue in the segment
node --import tsx example/agents/band-taker/executor-runner.ts --deploy-redeem
```

`ops/deploy-redeem.ts` is the standalone variant (hardcoded segment args —
this is what deployed the live `0x6331…83d66`); keep its args in sync with
`DEFAULT_STABLE` / the manifest.

## Update flow: PR → merge → pull → restart

1. Merge the PR into `main` on GitHub.
2. `cd ~/repos/at-ascon-agent && git pull`.
3. If the PR touched an executable ops script under
   `example/agents/band-taker/ops/scripts/`, copy that script into the matching
   `~/.ascon/` live copy first. Watchdog relaunches the copies, not the repo
   files, so a repo-only pull leaves launcher/env changes inactive.
4. `pkill -f executor-runner.ts; pkill -f 'runtime/bot.ts'` — watchdog and
   supervisor relaunch both on the new code (supervisor also refetches the
   manifest).
5. `healthcheck.sh` + `tail ~/.ascon/executor-runner.jsonl` to confirm. When the
   flash lane or its launcher changed, also confirm `~/.ascon/executor-flash.jsonl`
   and `~/.ascon/executor-flash.out`; the dedicated lane does not write to the
   normal runner log.

## Fork-verify a change (zero risk to live)

Never send txs on the live devnet from the shared agent key — it nonce-races
the running bot. Verify on a local anvil fork instead, where the key is safe:

```bash
anvil --fork-url https://ascon-rpc.nyx.foundation/ \
  --fork-header "X-ASCON-Key: $ASCON_RPC_KEY" \
  --fork-header "CF-Access-Client-Id: $ASCON_CF_ACCESS_CLIENT_ID" \
  --fork-header "CF-Access-Client-Secret: $ASCON_CF_ACCESS_CLIENT_SECRET"
```

Then impersonate a token whale (`anvil_impersonateAccount` +
`anvil_setBalance`; holders via blockscout `/api/v2/tokens/<addr>/holders`)
and dump into the pools to manufacture a discount, then run the runner
against `RPC_URL=http://127.0.0.1:8545` with
`AGENT_PRIVATE_KEY=$ASCON_AT_AGENT_PRIVATE_KEY` and
`EDGE_FEED_STALE_SECS=300000` (fork feeds go stale — the coordinator isn't
writing them). eUSD whale `0x3d05E397…`, LST whale `0xf59CD6bF…`; LST is
mintable via `vault.deposit(wethWei, receiver)`.

## Testing the ops scripts

`example/agents/band-taker/ops-scripts.test.ts` sandboxes every script
(deployment paths rewritten to a temp dir; `curl`/`npx`/`pgrep`/`sleep`/
`env`/`node` stubbed on `PATH`; `flock` is real — the runner-lane gate is a
launcher-lock probe now that two instances share the process name) and
asserts the hf-check retry, the watchdog relaunch gates + background
launch + fuel guard, and the launcher env lists. Like the other `band-taker/*.test.ts` suites it is
not in `npm test` (which globs `test/*.test.ts`); run it directly:

```bash
node --import tsx --test example/agents/band-taker/ops-scripts.test.ts
```

## Atomic band harvest (ATOMIC_BAND_*, default OFF)

`decide()` can emit the band/micro round trip as ONE `ArbExecutor.execute`
rawTx instead of the two-action bundle: pull USDC -> buy -> sell -> assert
USDC delta >= `minProfit` -> sweep everything home. A leg that would fail
reverts the whole tx atomically and costs only gas — the ~31/day
leg0-landed-leg1-reverted strands go away. Keep it OFF until the executor
is deployed and approved; unset or invalid config falls back to the bundle
byte-for-byte.

Setup on the ops box (once per `at` EOA — the executor's `owner` is the
deployer, so it MUST be created by the at key, not the runner's):

```bash
cd ~/repos/at-ascon-agent && npm run build:contracts   # out/ArbExecutor.json
source ~/.ascon/env.sh                                  # ASCON_* secrets + rpc
# 1. deploy — prints the address; the deployer becomes owner
BYTECODE=$(jq -r .bytecode.object out/ArbExecutor.json)
ATOMIC_EXECUTOR=$(cast create --private-key "$ASCON_AT_AGENT_PRIVATE_KEY" \
  --rpc-url "$RPC_URL" --json "$BYTECODE" | jq -r .contractAddress)
# 2. USDC pull grant — approve maxUint256. The contract sweeps every fill
#    home so it never accumulates, and lane-float-manager's exec-allowance
#    guard re-approves maxUint256 whenever the grant drops below
#    EXEC_ALLOW_FLOOR (chain resets have wiped a bounded grant before).
cast send "$USDC" "approve(address,uint256)" "$ATOMIC_EXECUTOR" \
  115792089237316195423570985008687907853269984665640564039457584007913129639935 \
  --private-key "$ASCON_AT_AGENT_PRIVATE_KEY" --rpc-url "$RPC_URL"
# 3. pin the lane in /home/ubuntu/.ascon/run-at.sh (it forwards these)
export ATOMIC_BAND_ENABLED=1
export ATOMIC_EXECUTOR_ADDRESS="$ATOMIC_EXECUTOR"
# The float-manager runs under the watchdog's env, not run-at.sh — also put
# ATOMIC_EXECUTOR_ADDRESS in ~/.ascon/.env or its exec-allowance guard
# stays off.
export ATOMIC_BAND_MIN_PROFIT_USDC=0   # optional extra floor on the assert
export ATOMIC_SELL_MINOUT_BPS=700      # swap minOut = 93% of est proceeds (assert is the real bound)
# ATOMIC_DEADLINE_S is left unset: the default (14d) must exceed the
# devnet chain-clock skew (~11d ahead of wall time) — a nominal-seconds
# value reverts every swap as 'Transaction too old'.
```

`$USDC` / `$RPC_URL` per ops/scripts or `segment-env.md`; venues come from
`ARB_VENUES` / `DEFAULT_SEGMENT` exactly like the runner — after a segment
rotation set `ARB_VENUES` in run-at.sh to the current map or the atomic
emit silently falls back to the bundle for missing bases/venues. Watch for
`rawTx` actions and per-pair miss streaks in the agent log the first
blocks after enabling — a miss means the assert did its job (gas only);
a streak still mutes the pair under the usual FAIL_TRIP policy.

Scope notes: the atomic emit only takes round trips that sell what the
executor itself buys — a decide that must also unload EOA residual
(over-cap excess or a stopped sleeve's unwind) keeps the bundle path,
since the pull carries USDC only. The sell leg unloads the buy's
guaranteed output (`buyMinOut`); its swap-side minOut is deliberately
loose — `ATOMIC_SELL_MINOUT_BPS` (default 700 = 93% floor) under the
estimated proceeds — because the execute() `pull + floor` assert is the
economic bound and a tight swap bound just converts fillable quotes into
reverts under the devnet's 3-10 block inclusion latency. `ATOMIC_DEADLINE_S`
(default 1_209_600 ≈ 14d) is sized for the devnet chain-clock skew, not
inclusion latency — the chain timestamp runs ~11 days ahead of wall time,
so a seconds-scale deadline is already expired when the tx lands. The
deadline only bounds pending lifetime; the execute() minProfit assert is
the economic guard. `ATOMIC_SETTLE_ROUNDS` (default 150 ≈ 5min) caps how
long a pending send holds its USDC reservation — deliberately decoupled
from the days-long on-chain deadline.
Consequence: `BAND_KEEP_BPS` sleeve inventory does not accumulate while
this lane is on — only the buy's over-fill residue sweeps home as base.
Landing detection is balance-based, so USDC moves by the shared EOA's
other process can blur landed-vs-missed judgment; the ledger resolves
ambiguity toward holding the reservation (gas-safe), not releasing it.
The margin floor prices gas at `ATOMIC_GAS_EST` (default 450000 — pull +
2 approve+swap + sweep is heavier than the bundle's 250k); measure the
real consumption on the first live epoch and adjust the env if needed.
