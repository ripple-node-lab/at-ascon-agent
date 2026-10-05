# Pre-maintenance preservation report — `at` band-taker (2026-10-05)

Written ahead of the operator's announced rebuild (10/5 22:00–翌01:00 JST):
registration carries over and equal funding is re-issued, but **balances and
positions are wiped, practice standings restart from zero, and every venue
address rotates** (RPC URL and chain ID stay). This report freezes what the
`at` stack is, what protections it runs with, how it is operated, and what
must be re-derived before restarting against the rebuilt devnet. It also
audits band-taker code against the announced breaking changes.

Freeze point for everything below: **interval 333 / block 301,101** (final
observed interval), repo at `main` after PR #58 (2218b77).

---

## 1. State snapshot

### Final standing (interval 333, block 301,101, fair ≈ $2,965/WETH)

| rank | agent | value (USDC) |
|---|---|---|
| 1 | **at** | **3,215,557.66** |
| 2 | curiosity_bot | 762,404.01 |
| 3 | teemo | 111,278 |
| 4 | clean-arb | 102,917 |

Trajectory over this run's recorded window (46 intervals, 288–333):
92k (i288) → dip 22.9k (i294) → **peak 809k** (i300) → **collapse ~52.3k**
(i321 — the phantom-edge bleed: two-layer mark-vs-realizable failure, root-
caused from the on-chain ledger and fixed by #57) → **3.215M** recovery on
realized USDC profit after redeploying with exit-gate + reconcile + breaker.

### EOA composition

One EOA — `0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba` — is shared by **two
cooperating layers**:

1. **Competition bot** — `example/agents/runtime/bot.ts` (upstream runtime)
   driving `example/agents/band-taker/agent.ts`'s `decide()` once per fresh
   block observation, `ERIS_AGENT_FROZEN=1` (no LLM revisions). Emits swap
   **bundles** through the runtime send path.
2. **Trade executor** — `example/agents/band-taker/executor-runner.ts`, a
   standalone block loop with its own wallet client and a strict one-tx-per-
   block slot. Sends raw `eth_sendTransaction`s into two owner-gated
   contracts the EOA deployed: `ArbExecutor` (`0xb6dc…39f2`) and
   `AtomicRedeem` (`0x6331…83d66`) — **both live on the outgoing chain and
   must be redeployed after the rebuild**.

Ledger state at freeze: `executor-runner.edge-div.json` shows
`haltedUntil=301,663` with `shortfallUsd8=0` (a settled ledger — the edge
class is muted until that block; file is stamped `savedAtBlock=301,513`).

### Protections in force at freeze

Fee/cost: affordability clamp on every bid (#51), global 0.5 gwei fee cap on
the bot and runner (#53, runner `ARB_FEE_CAP_WEI`), thin-regime bid ceiling
(#39). Fuel: in-runner `MIN_ETH_WEI` pause + 0-gwei self-refuel, watchdog
fuel guard → `ops/refuel.ts` fallback chain, upstream `gasRefill` +
one-time EOA→router approve (#50, #44, #54). Risk: sleeve-guard trailing
stop on the base sleeve (#46), sleeve stop inside `decide()` (#39), edge-buy
drawdown throttle (#52), executable-exit gate (#57), sell fair floor
`BAND_SELL_MIN_FAIR_BPS=+100` (#57), inventory cap `EDGE_MAX_BASE_USD`
(#40), LST queue-wait guard (#42). Truth-keeping: reconcile ledger and
divergence breaker (#57), in-flight reservations + failure mute + sell-fill
haircut (#58). Ops: bounded pull allowances + idle-block top-up (#38, #41),
single-runner flock, watchdog log rotation below the 64 MiB cap (#56),
healthcheck self-heal.

---

## 2. Architecture

### Layer 1 — band bot (`agent.ts`, driven by `bot.ts`)

One decision per fresh block observation (no `intervalMs`; the same-obs dedupe
guard is a leftover of the timer era). Per block it:

1. Judges every in-flight send's reservation and settles it by balance
   movement (details under Protections).
2. Runs the **sleeve risk pass**: per base, a trailing stop on fair price
   exits held residual inventory at the best sell venue; re-entry waits for a
   trough bounce or timeout.
3. Scans **band round trips**: cross-venue buy/sell quote pairs per base
   (uni mid±fee; balancer/curve two-sided probes), picks the spread above
   `BAND_MIN_BPS`, sizes inside probe fraction × balance share ×
   `BAND_MAX_USDC`, and emits a 2-leg **bundle** at a profit-share bid.
4. Sleeve accounting keeps `BAND_KEEP_BPS` of each buy in base up to the
   portfolio cap; the sell leg sweeps `SELL_FILL_BPS` of the *estimated*
   buy fill plus excess residual.

### Layer 2 — executor runner (`executor-runner.ts`)

Standalone block loop (own `getBlockNumber` poll, raw viem sends, one tx per
block slot — slow-leg phases and guard sends take precedence, then the best
ranked plan). Legs, all optional behind env flags:

| leg | what it does | added |
|---|---|---|
| pair | cross-venue USDC→base→USDC round trip inside `ArbExecutor.execute` — atomic, `minProfit` floor asserted on-chain | #38 |
| edge | single-leg fair-vs-venue spreads vs AggregatorV3 feeds (buy below fair / sell above), floor asserted by `ArbExecutor`; adaptive spike sizing adds larger candidates on armed quotes | #40, #49 |
| eusd-redeem | Aave flash loan → buy discounted eUSD → Liquity redeem → twocrypto unwind inside `AtomicRedeem.run` — atomic, `owed+gas+minNet` unwind bound | #42 |
| eusd-redeem-slow | same loop as sequential EOA txs for shallow discounts whose gross can't cover the atomic path's ~2× gas | #45 |
| lst | buy LST below the vault's `convertToAssets` rate and hold (queue-congestion + optional horizon guards) | #42 |
| sleeve-guard | trailing fair-drawdown unwinds of the base sleeve to USDC in capped chunks — protective, never re-buys | #46 |
| gmx-watch | read-only GMX capacity/mark monitor (eth_call only) | #43 |
| approve-topup | idle-block bounded allowance renewal so legs never stall on pull grants | #41 |

Eval pipeline: per-block reads parallelized inside ordered log lanes (#47),
collapsed into single `eth_call`s via a state-override aggregate reader with
429 pacing/retry (#48).

### Protection mechanisms (one line each)

- **ArbExecutor / AtomicRedeem contracts** — atomic round trips with on-chain
  profit floors; the contract sweeps everything to owner so it holds zero
  funds between txs (scorer values EOA balances only) (#38, #42).
- **Bounded pull allowances** (`BAND/EDGE cap × ARB_APPROVAL_ROUNDS`, never
  `maxUint`) — a leaked key can only pull the trading budget (#38; runtime
  renewal on idle blocks #41).
- **Bid = share of expected profit, capped** — thin-regime detector caps bids
  at ~3 gwei since rivals bid ~0.1–0.17 gwei there; avoids overpaying on thin
  bands (#39).
- **Sell-leg fill haircut** — sell claims ≤`BAND_SELL_FILL_BPS` (93%) of the
  *estimated* new-buy output so a light fill can't revert the leg; replaced
  the 98% haircut that drifted into reverts (#39 haircut, #58 knob).
- **`bandFeeWei` affordability clamp** — devnet `eth_estimateGas` caps
  simulation at `balance/maxFeePerGas`; bids clamp to `ethWei/GAS_RESERVE`
  and unfundable emits noop instead of storming `submit_failed` (#51).
- **Runner `send-skip` upfront gate** — per-tx `ethWei ≥ gas × maxFee`
  check; underfunded sends log `send-skip` instead of aborting the loop
  (#51).
- **`BAND_FEE_CAP_GWEI` global fee ceiling** (live 0.5 gwei) — the chain
  orders by `maxFeePerGas` but *charges the whole bid*; the knob lowers cap
  and floor so funded-at-knob bids aren't gas-gated (#53).
- **Runner `ARB_FEE_CAP_WEI`** (live 0.5 gwei) — both fee fields sign
  `min(cap, baseFee+bid)` (#38 convention, deployed at 0.5).
- **Fuel guard chain** — upstream `gasRefill` (unwrap WETH → USDC→WETH swap,
  needs the one-time EOA→router approve from `topup-eth.ts`, #44); in-runner
  `MIN_ETH_WEI` floor pauses discretionary sends + 0-gwei `MIN_ETH_REFUEL`
  unwrap (#50); watchdog fuel guard runs `ops/refuel.ts`'s all-0-gwei
  fallback chain WETH→eUSD→USDC/LST/WBTC→WETH below ~0.005 ETH (#50, #54).
  Sleeve-guard unwind is exempt from the pause — protection outlives the tank.
- **Sleeve guard** — confirmed fair downtrend (drawdown ≥ trigger with no
  rebound) unwinds the sleeve in capped chunks through the market's
  twocrypto pool under venue-discount + `min_dy` + gas bounds; per-market
  cooldown ends on rebound/timeout and suppresses new buys into that sleeve
  (#46).
- **In-`decide()` sleeve stop** — trailing stop on fair price per base
  (peak −`BAND_STOP_BPS`), re-entry on trough bounce or timeout; sized from
  pending-adjusted residual (#39, pending-adjust in #58).
- **Edge-buy drawdown throttle** — Schmitt trigger on the shared fair-drawdown
  signal suppresses edge *buys* (scale or skip) while drawdown ≥ trigger,
  resume under hysteresis; sells/pairs untouched (#52).
- **Executable-exit gate (Phase D)** — an edge buy must prove best-venue
  resale of *exactly the bought amount* covers `notional + gas + α`; kills
  the "marked at fair, unexitable at pool" phantom at send time (#57).
- **Reconcile ledger (`reconcileSend`)** — after every send, decode the
  receipt's own Transfer/WETH9 deltas (immune to the bot's concurrent
  traffic), mark at fair *and* at the block's best realizable exit, net gas,
  emit a `reconcile` row next to `expectedUsd` (#57).
- **Divergence breaker (`EDGE_DIV_*`)** — cumulative expected−realized
  shortfall at exit-mark halts the edge class for a bounded window, then
  settles so acknowledged loss can't re-trip; persisted atomically with a
  `savedAtBlock` staleness guard against foreign-chain state (#57).
- **`BAND_SELL_MIN_FAIR_BPS` sell floor** (live +100) — band sells must clear
  fair+1%; selling fair-marked inventory below fair is what converted mark
  fiction into the ~$750k bleed (#57).
- **In-flight reservations (`pendingSends`)** — every emitted action reserves
  its outflows for `BAND_PENDING_BLOCKS` blocks; next decisions size off
  *pending-adjusted* inventory so unconfirmed spends can't be double-spent
  (#58).
- **Failure mute (`missStreak`/`muteUntil`)** — an expired send with no
  balance movement is a miss; `BAND_FAIL_TRIP` consecutive misses mute the
  venue pair for `BAND_FAIL_MUTE_BLOCKS` blocks and the strategy demotes to
  the next-best pair — self-clearing (#58).
- **LST queue-wait guard** — buys skip when `estimateDelayBlocks` exceeds
  `LST_QUEUE_MAX_BLOCKS` (scorer marks congested LST at pool exit, not vault
  rate); optional `LST_HORIZON_BLOCK` run-end bound (#42).
- **Deploy gas limit (`DEPLOY_GAS_LIMIT` 4M)** — devnet `estimateGas`
  under-reports deploys ~1.9×; explicit limit on both deploy paths (#44).
- **Single-runner flock** — `run-executor2.sh` holds a non-blocking
  `executor-runner.lock`, so duplicate watchdog launches exit instead of
  racing the EOA's nonces (#44, synced #54).
- **Watchdog log rotation** — rotate ops logs over `LOG_ROTATE_MAX_MB`
  (50 MB, below the runtime's 64 MiB appender cap) with `mv` for JSONLs and
  copytruncate for held-fd streams; rotate-then-restart the bot to reseed
  the capped latch (#56).
- **Healthcheck self-heal** — kills bots on stale/wrong env, rotates a
  capped decision log before killing, relaunches a missing supervisor (#44).
- **Fuel/feed staleness guards** — edge legs skip stale/absent fair feeds
  (`EDGE_FEED_STALE_SECS`, #40); 429-shaped eval retries inside the rate
  limiter (#48); `hf-check.sh` retries + partial-batch annotations (#54).

Deferred/known-residual (do not rediscover):
- Cross-process coordination runner↔bot pending file — deferred per #58's
  Risk section (in-process reservations cover the dominant path; the file
  channel remains available if a future census shows collisions dominating).
- No executable `minOut` on swap actions — probe-vs-fill gaps can't fully
  close inside the runtime vocabulary (needs_human on #57).
- Upstream `gasRefill*` signs a nonzero tip — deadlocks below ~1 tx of ETH;
  our 0-gwei paths bypass it (documented #50).
- `gmx-watch-math` key duplication vs sdk `gmxKeys` is deliberate (band-taker
  stays @eris/sdk-free); Devin Review re-flags it each commit — needs_human,
  don't "fix" (#43).

---

## 3. Ops runbook

### Box layout

- Repo `/home/ubuntu/repos/at-ascon-agent` @ `main`; live script copies under
  `/home/ubuntu/.ascon/` (absolute paths — keep mirrored copies in sync;
  they can diverge, diff before syncing).
- State: `~/.ascon/manifest.json` (refetched per supervisor round),
  `devnet-logs/agents/at.jsonl` (bot decisions), `executor-runner.{jsonl,out}`,
  `executor-runner.lock`, `executor-runner.edge-div.json`,
  `supervisor.log`, `watchdog-executor.log`.
- Secrets: `ASCON_*` env vars only — never on disk. RPC needs all three auth
  headers (`X-ASCON-Key` via `ERIS_RPC_HEADERS` JSON + the two Cloudflare
  Access headers). `curl` works; python `urllib` gets gateway 403s.

### Processes

1. `supervise-at.sh` — refetches the manifest each round (operator restarts
   rotate addresses) then runs `run-at.sh` → `runtime/bot.ts` on `agent.ts`;
   15 s restart backoff; hosts an inner executor watchdog.
2. `watchdog-executor.sh` — every 15 s: rotate logs, relaunch the runner via
   `run-executor2.sh` (flock, background launch), and every ~2 min run the
   fuel guard (EOA ETH < 0.005 → `ops/refuel.ts`).
3. `run-executor.sh` delegates to `run-executor2.sh` (the canonical env).

### Deploy / update flow

```bash
cd ~/repos/at-ascon-agent && git pull                 # 1. pull merged main
cp example/agents/band-taker/ops/scripts/*.sh ~/.ascon/  # 2. sync ops scripts (diff first)
pkill -f executor-runner.ts; pkill -f 'runtime/bot.ts'   # 3. watchdog+supervisor relaunch new code
~/.ascon/healthcheck.sh                                # 4. one status line + JSONL tails
```

TS-only changes need **no contract redeploy** (addresses live in
`run-executor2.sh` env / code defaults). Contract deploys (post-rebuild):
`npm run build:contracts` → `executor-runner.ts --deploy` (ArbExecutor) /
`--deploy-redeem` (AtomicRedeem — needs a curveTwocrypto WETH venue in the
new segment); both take `DEPLOY_GAS_LIMIT=4M` because node estimateGas
under-reports deploys ~1.9×.

### Keepalive rules

- Never send txs on the live chain from the shared `at` key in a session —
  it nonce-races the running bot. Fork-verify instead (anvil `--fork-url`
  + `--fork-header`×3, `EDGE_FEED_STALE_SECS=300000`).
- `executor-runner.ts` DRY_RUN is a **CLI arg** (`--dry-run`), never an env
  var — `DRY_RUN=1` as env prefix runs LIVE. `ops/*.ts` do read `DRY_RUN` env.
- Long-running devnet sessions are kept alive by an external keepalive
  automation pinging the ops session — check live automations before
  creating another.
- Launch long-lived processes with `setsid nohup … &` (or tmux), never
  foreground under an exec shell.

### Fuel floor

- Upstream `gasRefill` keeps ~24 tx of headroom (`GAS_REFILL_TX_HEADROOM`,
  `send.ts`) but deadlocks below ~1 tx of ETH because its tip is nonzero —
  our 0-gwei paths bypass it. Layers: in-runner `MIN_ETH_WEI` 0.01 ETH pause
  + self-refuel
  to 0.02; watchdog refuel below 0.005; manual `topup-eth.ts` for the
  EOA→router approve + USDC→WETH swap.

### Log rotation

- `LOG_ROTATE_MAX_MB`=50 / `LOG_ROTATE_KEEP`=3, `*.rot-<yyyymmdd-hhmm>`
  archives. `agents/*.jsonl` + `executor-runner.jsonl` → `mv` (append-per-
  write recreates); `.out`/supervisor/watchdog streams → copytruncate.
  After an `agents/*.jsonl` rotation the watchdog kills the bot pid so the
  runtime's in-process byte counter reseeds (supervisor relaunches).

### Endpoints

- RPC: `https://ascon-rpc.nyx.foundation/` (chainId 31337, unchanged by the
  rebuild; CF-Access headers + `X-ASCON-Key`).
- Dashboard: `https://ascon-dash.nyx.foundation/` — API
  `/runs/index.json` → `/runs/<id>/intervals.jsonl` + `manifest.json`
  (`supervise-at.sh` pulls `…/runs/manifest.json` each restart).
- Revert census without explorer: `/runs/<runId>/<seg>/blocks.csv` carries
  per-tx `status` + `ownerId` (explorer tx API is ~500 req/day quota).

---

## 4. Post-rebuild checklist (ordered)

1. **Wait for the all-clear**, then probe the rebuilt RPC:
   `eth_chainId` → 31337, `eth_blockNumber` → new tip; confirm CF/X-ASCON
   headers still authenticate (a 403 here is an ops problem, not code).
2. **Fetch the new manifest** (`…/runs/manifest.json`, or `/runs/index.json`
   → `manifest.json`); archive `manifest-s06.json` — addresses are history.
   `supervise-at.sh` refetches the manifest on every restart, but that only
   refreshes `chain.chainId`/`localDeploy` (see next step) — the venue
   address table is separate.
3. **Regenerate the sdk's bundled address table.** `applyManifestEnv` reads
   only `chain.*` from the manifest — the contract addresses `bot.ts` and
   preflight resolve come from `sdk/src/constants.local.ts` (**tracked**,
   generated). After rotation it still holds the OLD deployment, and
   `preflightChain` rejects (`N of M contracts hold no code`). Regenerate
   from the `deployments.json` the operator publishes with the new manifest
   (its `contracts` section is what the table must match):
   `DEPLOYMENTS_JSON=<new deployments.json> npm run gen:local-constants`.
   Sanity: `DEPLOYMENTS_FINGERPRINT` changes. Regeneration intentionally
   dirties the working tree — the fork's convention after an operator
   redeploy is to commit the practice table in its own small PR (e.g.
   c6128b8, 46bfa01 on main); keep it out of unrelated branches and
   stash+pop around rebases.
4. **Diff manifests** and collect every rotated address the stack hardcodes:
   tokens (WETH/WBTC/USDC/EUSD/DAI); uni router/quoterV2; balancer
   vault/queries/pool/poolId; curve pools + indices; gmx dataStore/reader/
   market/mockOracle; aave Pool/provider; lst vault/pool + feed; liquity
   troveManager/redemptionHelper/priceFeed/eusdUsdcPool; fair feeds.
5. **Patch the hardcoded surfaces** (env JSON overrides where available,
   code defaults otherwise):
   - runner: `ARB_VENUES` segment JSON (or code `DEFAULT_SEGMENT`),
     `STABLE_CONFIG`, `EDGE_FEEDS`, `GMX_WATCH_ADDRS` incl. `flowAccount`.
   - ops scripts: `ops/refuel.ts`, `ops/topup-eth.ts`, `ops/deploy-redeem.ts`
     (token/venue/helper constants), `healthcheck.sh` (eUSD pool),
     `hf-check.sh` (Aave Pool + participant EOA list — include new
     registrants), `trove-check.sh`.
6. **Redeploy our contracts**: `npm run build:contracts` → `--deploy` →
   `ARB_EXECUTOR_ADDRESS`; `--deploy-redeem` → `ATOMIC_REDEEM_ADDRESS`
   (wired to the *new* curveTwocrypto WETH venue).
7. **Point the runner at them**: set `ARB_EXECUTOR_ADDRESS` /
   `ATOMIC_REDEEM_ADDRESS` in `ops/scripts/run-executor2.sh` (repo copy)
   **and** `~/.ascon/run-executor2.sh` (the live copy the watchdog actually
   launches — a repo-only edit leaves the runner sending to the dead
   chain's contracts).
8. **Sync ops scripts repo→box** (`cp example/agents/band-taker/ops/scripts/*.sh
   ~/.ascon/` after diffing live copies — run from the repo root, the path
   is relative to it).
9. **Verify funding**: the operator re-issues equal endowment — check EOA
   balances (`eth_call balanceOf` per token) before starting sends.
10. **One-time EOA fixups**: `ops/topup-eth.ts` (EOA→router approve so
    upstream `gasRefillSwap` can't STF-loop); runner startup re-grants the
    bounded pull allowances automatically.
11. **Drop stale per-chain state**: `executor-runner.edge-div.json` — the
    `savedAtBlock` staleness guard auto-drops a foreign-chain file, but
    delete it anyway so a new halt starts clean.
12. **Restart the stack**: `pkill -f executor-runner.ts; pkill -f
    'runtime/bot.ts'` — supervisor refetches the manifest and relaunches;
    watchdog relaunches the runner. `healthcheck.sh` + JSONL tails.
13. **First-hour reconcile watch**: tail `executor-runner.jsonl` for
    `reconcile` rows (expectedUsd vs `measuredExitUsd`/`realizedNetUsd` —
    the rows that caught the phantom), `edge-halt`, `send-skip`, `fuel-low`,
    `loop-error`, `gmx-watch-error`; tail `at.jsonl` for resumed decisions.
    Also confirm no `submit_failed` storm — under the new `pending`-tag 403
    any leak would show up here first.
14. **Verify the announced behavior changes** (see §5): one `eth_call` and
    one send to confirm estimate/simulate/land paths under the new tag
    rules; GMX is still monitor-only; env vars the processes need still
    resolve (the SECRET-suffix reads flagged in §5.3 are all outside
    `decide()`, but the announcement's `など` leaves the list open — check
    the runner starts with headers attached).

---

## 5. Breaking-change audit

Scope: `agent.ts`, `executor-runner.ts`, `ops/` under
`example/agents/band-taker/`. Report only — no fixes applied.

### 5.1 `pending` block tag beyond `eth_getTransactionCount`

**Findings: none.** Grep for `blockTag`/`"pending"`/`getTransactionCount`
across the tree:

- `agent.ts` — never touches RPC (pure `decide()`).
- `executor-runner.ts` — every read is `pc.readContract`/`pc.call`/
  `pc.estimateGas`/`pc.simulateContract`/`pc.getBalance`/`pc.getBlock`/
  `pc.getBlockNumber`; none passes a block tag. gmx-watch pins reads to an
  explicit mined `blockNumber`. viem 2.56.3 sends `blockTag:"latest"` by
  default on `eth_call`/`eth_estimateGas` → wire-level `latest`, allowed.
- `ops/*.sh` — every JSON-RPC body tags `"latest"` explicitly
  (`healthcheck.sh:67`, `hf-check.sh:36`, `trove-check.sh:17`,
  `watchdog-executor.sh:118` `eth_getBalance`).
- `ops/*.ts`, `flatten-wbtc.ts` — `pc.*` calls, no block params.
- **Implicit `pending` usage that remains:** viem's nonce derivation inside
  `wc.sendTransaction`/`writeContract`/`deployContract` calls
  `eth_getTransactionCount` with `blockTag:"pending"` — the **explicitly
  allowed exception**. (Upstream `runtime/send.ts:117` does the same.)
- **Verify post-rebuild (not a code fix):** confirm the gateway's 403 is on
  the explicit tag only — i.e., that `eth_call`/`eth_estimateGas` still
  serve `latest` and omitted-block requests. One probe call answers it.

### 5.2 GMX order types / callbackContract / leverage >20×

**Findings: none — no GMX order surface exists in band-taker.**

- `gmx-watch.ts` is read-only by design: `eth_call`s to `DataStore.getUint/
  getInt`, mock `prices()`, `latestAnswer`, `Reader.getAccountPositions`,
  all pinned to the sampled block. Nothing is signed.
- Grep for `createOrder`/`gmxIncrease`/`gmxDecrease`/`callbackContract`/
  `orderType`/`leverage` across the tree: only matches inside
  `reports/2026-10-03-gmx-venue-probe.md` (the probe that *motivated*
  watch-only: the venue was capacity-locked, ~$90 flat exec fee, zero
  executions in 24k blocks — full perp taker was never built).
- Post-rebuild note (policy, not code): the announced fee/liquidation/
  scoring changes don't alter read-only monitoring, but `GMX_WATCH_*`
  thresholds and the "venue is un-tradable" conclusion should be re-probed
  under the new economics before considering any order path (market orders
  only, ≤20× leverage, no callbackContract).

### 5.3 `process.env` reads ending in TOKEN / AUTH / SECRET / API_KEY / PASSWORD / MNEMONIC

The announcement strips such vars from `decide()`'s environment. Inventory:

| location | read | suffix hit? | inside `decide()`? |
|---|---|---|---|
| `agent.ts` `intEnv`/`numEnv`/`signedIntEnv` (module load, the strategy worker env) | `BAND_*` knobs only (24 names) | **none** | yes — **safe** |
| `executor-runner.ts` env block / `envStr` | `RPC_URL`, `BAND_*`, `ARB_*`, `EDGE_*`, `REDEEM_*`, `EUSD_*`, `LST_*`, `STABLE_*`, `GMX_WATCH_*`, `SLEEVE_GUARD_*`, `MIN_ETH_*`, `ATOMIC_REDEEM_ADDRESS`, `ARB_EXECUTOR_ADDRESS`, `*_CONFIG`, `*_ADDRS`, `*_STATE_PATH`, `AGENT_PRIVATE_KEY` | **none** of the listed suffixes (`PRIVATE_KEY` is not in the list) | no — standalone process |
| `executor-runner.ts:1567` | `CF_ACCESS_CLIENT_SECRET` | **SECRET** | no — runner's own env via `run-executor2.sh` |
| `ops/refuel.ts:43` | `CF_ACCESS_CLIENT_SECRET` | **SECRET** | no — manual/watchdog-launched script |
| `ops/topup-eth.ts:21` | `CF_ACCESS_CLIENT_SECRET` | **SECRET** | no — manual script |
| `ops/deploy-redeem.ts:14` | `CF_ACCESS_CLIENT_SECRET` | **SECRET** | no — manual script |
| `flatten-wbtc.ts:13–14` | `ASCON_CF_ACCESS_CLIENT_SECRET` / `CF_ACCESS_CLIENT_SECRET` | **SECRET** | no — manual script |
| `ops/*.sh` | `${ASCON_CF_ACCESS_CLIENT_SECRET}`, `${ASCON_AT_AGENT_PRIVATE_KEY}` mappings into child env | n/a (shell side) | no |
| `run-at.sh` bot env | `CF_ACCESS_CLIENT_SECRET`, `ERIS_AGENT_PRIVATE_KEY`, `ERIS_RPC_HEADERS` | SECRET (runtime's own env — upstream concern, not strategy env) | no |

**Assessment:**

- **`decide()` is clean:** `agent.ts` reads only `BAND_*` knobs at module
  load; none matches the listed suffixes. The strategy loses nothing.
- **No code changes required** if the filter scope is what the announcement
  says — env reaching `decide()`. The runner and ops scripts read their own
  process env launched by shell wrappers; they never pass through `decide()`.
- **Verify post-rebuild (the only true unknown):** the announcement's `など`
  ("etc.") leaves the suffix list open. If `PRIVATE_KEY`, `RPC_KEY`, or a
  generic `KEY` is in scope, `ERIS_AGENT_PRIVATE_KEY` / `AGENT_PRIVATE_KEY`
  would break the entire send path — check first that bot + runner launch
  with keys intact. If `*_SECRET` is stripped from the *process* env (not
  just the decide() env), the `CF_ACCESS_CLIENT_SECRET` reads above go
  `undefined` → RPC header missing → every call 403s; symptom is immediate
  and total, not silent.
- Related upstream-only note: `ERIS_INFERENCE_TOKEN` ends in `TOKEN` and is
  filtered under the rule, but `at` runs `ERIS_AGENT_FROZEN=1` — the LLM
  path is unused, no impact.
- **Recommended (report only):** no band-taker change now; post-rebuild
  smoke-test = one `curl` with the three headers + runner `--once --dry-run`
  (headers attach ⇒ env reads survived) + bot first-block decision logged.
  If the scope turns out wider, rename the ops-side secret reads to
  non-suffixed aliases in the launch wrappers (`run-executor2.sh`,
  `watchdog-executor.sh`, `run-at.sh`) — a 3-line change per script, applied
  only if needed.

### 5.4 Other announced changes worth noting (no audit action)

- **GMX fees/liquidation/scoring recount**: pending update notes; affects
  strategy economics review only — nothing in code keys on today's numbers.
- **Standings reset**: `intervals-s06.jsonl` (46 intervals) and
  `manifest-s06.json` are archived for the record; `at`'s #1 finish stands
  for the preserved record.

---

## Appendix — archived artifacts

Freeze data is committed alongside this report under
`reports/2026-10-05-freeze/` so the snapshot survives independently of any
session attachment store:

- `2026-10-05-freeze/manifest-s06.json` — outgoing run manifest (all
  addresses now historical; input to the diff in checklist step 4).
- `2026-10-05-freeze/intervals-s06.jsonl` — 46 intervals (288–333) of score
  history. Also re-fetchable from the dashboard API
  (`/runs/<runId>/intervals.jsonl`) while the pre-maintenance records are
  retained.
- `2026-10-05-freeze/executor-runner.edge-div.json` — divergence-breaker
  ledger at freeze (`haltedUntil=301663`, `savedAtBlock=301513`).
- `at-ascon-agent.md` — accumulated ops knowledge notes; a living document,
  kept as a Devin session attachment rather than committed (not a freeze
  artifact — it keeps evolving between runs).
- Earlier reports in this directory: `2026-10-01-session.md` (first bleed
  RCA), `2026-10-01-tokui-mechanism.md`, `2026-10-03-gmx-venue-probe.md`,
  `edge-probe-report.md`, `tokui-analysis.md`.
