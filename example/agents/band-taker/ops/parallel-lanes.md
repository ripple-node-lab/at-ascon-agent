# Parallel lanes — sweep executor + per-scope executor instances

Issue #94: competitor analysis showed the top runner (`tomato-arb`) fields a
*dedicated* executor contract called nearly every block from a separate EOA —
5,380 sends, 0 reverts, ~479k gas median. This document covers the extra
processes that give `at` the same topology, and why they are processes rather
than more work inside one loop.

Current topology — **five gated lanes**:

| lane | launcher | base scope | watchdog gate | lock |
|---|---|---|---|---|
| selective executor (WETH) | `run-executor2.sh` | multi-base | always on | `executor-runner.lock` |
| selective executor (WBTC) | `run-executor-wbtc.sh` | `ARB_BASES=WBTC` | `EXEC_WBTC_OPS=1` | `executor-wbtc.lock` |
| selective executor (LST) | `run-executor-lst.sh` | `ARB_BASES=WETH`, LST legs only | `EXEC_LST_OPS=1` | `executor-lst.lock` |
| always-on sweep (WETH) | `run-sweep-executor.sh` | `SWEEP_BASES=WETH` | `SWEEP_EXEC_OPS=1` | `sweep-runner.lock` |
| always-on sweep (WBTC) | `run-sweep-executor-wbtc.sh` | `SWEEP_BASES=WBTC` | `SWEEP_WBTC_OPS=1` | `sweep-runner-wbtc.lock` |

All lanes follow the same isolation rule as the existing opt-in watchers:
**separate EOA + separate executor contract instance + separate lock + separate
log pair**. Nonce domains and revert domains stay disjoint — a burst of noop
sends in one lane can never queue behind, or get mute-braked alongside,
another lane's trades.

## 1. Sweep lane — `sweep-runner.ts` + `contracts/SweepExecutor.sol`

Always-on multi-venue atomic arb. Per block it runs the same pair scan as
executor-runner (buy quote wave → sell quote wave → net-of-gas ranking →
estimate → simulate), but drives `SweepExecutor.execute`, which runs the route
inside an external self-call + try/catch:

- **Profitable window** → atomic swap lands, `Executed(profitToken, profit)`
  emitted, principal + profit + intermediates swept home.
- **Window closed since the sim** → the attempt rolls back (pull included) and
  the tx still lands as `status=success` — a cheap `Noop`, never a revert.
  That is what lets the lane fire near every block at a thin floor
  (`SWEEP_MIN_NET_USD`, default 5 USDC) without accumulating reverts.

Dispatch is sim-gated by default: the runner only sends when
`simulateContract(execute)` returns `ok=true` **and** the candidate nets ≥
`SWEEP_MIN_NET_USD` after gas (the in-contract `minProfit` is set to
`minNet + gasUsdc`, so a landed execution is net-positive after paying gas).
With `SWEEP_SEND_ON_POSITIVE_EST=1` (enabled in both sweep launchers), a
candidate whose estimate clears the net floor but simulates as a noop is
admitted as a fallback plan — it sends only when no clean sim exists that
block, and the miss cost stays a ~75k-gas noop. Sent txs carry
`noopOverride: true` in the `sent`/`dry-run` log; per-candidate admissions
log `sim-noop-override`.

### Deploy + run

```bash
npm run build:contracts
# deploy under the SWEEP key — the executor's owner is fixed at deploy time
AGENT_PRIVATE_KEY="$ASCON_SWEEP_AGENT_PRIVATE_KEY" \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  node --import tsx example/agents/band-taker/sweep-runner.ts --deploy
#   → prints SWEEP_EXECUTOR_ADDRESS=0x… (put it in run-sweep-executor.sh)
SWEEP_EXECUTOR_ADDRESS=0x… ./ops/scripts/run-sweep-executor.sh
```

### WBTC sweep instance — `run-sweep-executor-wbtc.sh`

The sweep lane is split **by base**: the original instance is pinned to
`SWEEP_BASES=WETH` and a second, independent sweep-runner is dedicated to
WBTC, so WETH and WBTC windows are evaluated and fired in parallel. Before
the split, one runner scanned both bases sequentially inside the ~2 s block
budget — every WBTC send queued behind the WETH evaluation wave.

Same isolation rule, one level down: **own EOA** (`ASCON_WBTC_SWEEP_AGENT_PRIVATE_KEY`
— a third sweeper key, disjoint from both `ASCON_SWEEP_AGENT_PRIVATE_KEY` and
`ASCON_WBTC_AGENT_PRIVATE_KEY`), **own SweepExecutor** (`SWEEP_WBTC_EXECUTOR_ADDRESS`),
own lock (`sweep-runner-wbtc.lock`), own logs (`sweep-runner-wbtc.{jsonl,out}`
— in the watchdog rotation lists). Every other `SWEEP_*` knob mirrors the WETH
launcher.

```bash
# deploy a SECOND SweepExecutor under the WBTC sweep key
AGENT_PRIVATE_KEY="$ASCON_WBTC_SWEEP_AGENT_PRIVATE_KEY" \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  node --import tsx example/agents/band-taker/sweep-runner.ts --deploy
#   → prints the contract address (set it as SWEEP_WBTC_EXECUTOR_ADDRESS)
SWEEP_WBTC_EXECUTOR_ADDRESS=0x… ./ops/scripts/run-sweep-executor-wbtc.sh
```

Watchdog: `SWEEP_WBTC_OPS=1` relaunches it on the `sweep-runner-wbtc.lock`
flock probe — the same lock-based gate as the other lanes (both sweep
instances are the same `sweep-runner.ts` process name, so pgrep cannot tell
them apart).

Sizing caution mirrors the selective WBTC lane: WBTC venue depth is thin —
keep `SWEEP_MAX_USDC` conservative until measured on the live segment.

Env (all `SWEEP_*`, full list + defaults in the file header):

| env | default | meaning |
|---|---|---|
| `AGENT_PRIVATE_KEY` | — | **sweep EOA key** — provision `ASCON_SWEEP_AGENT_PRIVATE_KEY` on the ops box; never the shared `ASCON_AT_AGENT_PRIVATE_KEY` |
| `SWEEP_EXECUTOR_ADDRESS` | — | sweep-lane SweepExecutor (own instance; `--deploy` prints it) |
| `SWEEP_VENUES` | falls back to `ARB_VENUES` | JSON segment override — share the rotation plumbing or pin separately |
| `SWEEP_BASES` | all segment markets | comma-separated base scope — pinned per instance: `WETH` in `run-sweep-executor.sh`, `WBTC` in `run-sweep-executor-wbtc.sh` |
| `SWEEP_MAX_USDC` | 10000 | principal per round trip (min'd with the fresh per-block owner balance) |
| `SWEEP_MIN_NET_USD` | 5 | net-of-gas floor — thinner than `BAND_MIN_PROFIT_USD` by design |
| `SWEEP_MAX_CANDIDATES` | 6 | per-block estimate/simulate wave size |
| `SWEEP_FEE_CAP_WEI` / `SWEEP_PRIORITY_BID_WEI` | 0.5 / 0.3 gwei | sweep-leg fee convention (the chain charges the whole maxFeePerGas). 0.3 gwei beats the observed devnet bid cluster (0.1-0.27 gwei) under economicGas ordering; go no higher — on a near-every-block lane a big bid just donates margin |
| `SWEEP_APPROVAL_ROUNDS` | 10 | bounded USDC pull grant = cap × rounds; auto-renewed on idle blocks |
| `SWEEP_POLL_MS` / `SWEEP_EVAL_*` / `SWEEP_DEADLINE_SECS` / `SWEEP_LOG_PATH` | 150 ops / same as ARB_* | cadence, RPC shaping, deadline, log path |

Events in `sweep-runner.jsonl`: `quote` / `quote-error` / `skip` / `skip-net` /
`sim-noop` (candidate simulated as a noop — not sent) / `sent` /
`landed-executed` / `landed-noop` / `reverted` (**should never fire — it is the
headline metric**) / `approve` / `approve-reverted` (grant send landed
reverted — local allowance stays 0, top-up retries after ~16 blocks) / `stats` (sends, execs, noops, reverts,
gas p50/p95/p99/max of the last ~512 sends — the per-lane gas stats for the
PR report).

Watchdog: `SWEEP_EXEC_OPS=1` relaunches the WETH lane (lock:
`sweep-runner.lock`, logs: `sweep-runner.{jsonl,out}`) and `SWEEP_WBTC_OPS=1`
the WBTC lane (lock: `sweep-runner-wbtc.lock`, logs:
`sweep-runner-wbtc.{jsonl,out}`) — all in the rotation lists.

## 2. WBTC selective lane — a second `executor-runner` scoped by `ARB_BASES`

Observed WBTC micro-bands (41–96 bps in our own logs) sit inside the selective
tier's band, but a single runner's one-send-per-block slot means a WETH plan
always outranks a thin WBTC plan. The fix is a **second executor-runner
instance filtered to WBTC** — not a second copy of the strategy.

`ARB_BASES=WBTC` filters `segment.markets` right after the segment config
parses, so every downstream lane sees only the WBTC market at once: pair-scan
triples, edge legs (the WBTC fair feed already exists in `DEFAULT_FEEDS`),
sweep legs, the sleeve guard, preflight probes. No strategy code — the base
abstraction in `segment-config.ts` already carries WBTC's three venues
(`uniswap-wbtc` fee 3000, `curve-wbtc`, `balancer-wbtc`).

(`SWEEP_BASES` is the *narrower* pre-existing knob — it only filters the
executor-runner's 2-tx sweep leg. `ARB_BASES` subsumes it for this purpose;
the WBTC launcher still sets `SWEEP_BASES=WBTC` for clarity.)

### Why a process, not `SWEEP_BASES=WBTC` on the main instance

- Per-block eval is RPC-latency bound: buy wave + sell wave + per-contender
  estimate/simulate must land inside the ~2 s block budget. Doubling bases in
  one loop slows *every* lane's send decision — two processes each stay well
  inside the budget.
- `SWEEP_BASES=WBTC` on the main instance would only restrict the sweep leg —
  pair sends and edge legs would still trade WETH, and the WBTC plans would
  still lose the shared send slot to WETH plans.
- A separate EOA keeps the local nonce counter exact (the PR #88 pattern
  assumes sole-sender-per-key) and puts WBTC inventory in its own wallet.

### Deploy + run

```bash
# deploy a SECOND ArbExecutor under the WBTC key (owner = WBTC EOA)
AGENT_PRIVATE_KEY="$ASCON_WBTC_AGENT_PRIVATE_KEY" \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  node --import tsx example/agents/band-taker/executor-runner.ts --deploy
#   → prints ARB_EXECUTOR_ADDRESS=0x… (put it in run-executor-wbtc.sh)
WBTC_EXECUTOR_ADDRESS=0x… ./ops/scripts/run-executor-wbtc.sh
```

The launcher sets `ARB_BASES=WBTC`, a **separate `EDGE_MAX_BASE_USD`** (the
independent inventory sleeve — a WBTC downtrend cannot starve the WETH sleeve
and vice versa), and disables the WETH/Liquity legs outright
(`LST_*=0, REDEEM_ENABLED=0, EUSD_SLOW_ENABLED=0` — they are WETH-denominated
and have no WBTC counterpart; `MIN_ETH_REFUEL=0` since the unwrap path keys on
`wethToken`, which is absent under the filter — the watchdog fuel guard still
covers the EOA).

Sizing caution: WBTC venue depth is thin — `flatten-wbtc.ts` already chunks
>0.15 WBTC sells; keep `BAND_MAX_USDC`/`EDGE_LEG_USDC` conservative until the
depth is measured on the live segment.

Watchdog: `EXEC_WBTC_OPS=1` relaunches it (lock: `executor-wbtc.lock`, logs:
`executor-wbtc.{jsonl,out}` — in rotation). The watchdog gates each
executor-runner lane on its **launcher flock**, not `pgrep -f`: both
instances are literally `executor-runner.ts`, so a process-name gate cannot
tell one lane's death from the other's life.

## 3. LST selective lane — a third `executor-runner` firing only LST legs

The LST/WETH stableswap pool shows rare but very large arb windows (max
~19,000 bps edge observed; ~14k quotes, p95 edge -4 bps). The main lane runs
`LST_ARB_ENABLED=0` on purpose — arming the mint->sell instant-arb leg there
would change its risk profile. A third executor-runner instance carries that
leg instead, on its own EOA + ArbExecutor, so the WETH/WBTC lanes are
untouched.

`run-executor-lst.sh` isolates the instance to the LST legs with env only —
no code changes:

- `ARB_BASES=WETH` keeps the WETH market every LST leg keys on (`wethToken`,
  the LST pool/vault plumbing) while filtering WBTC out of every downstream
  lane — same whole-instance scoping as the WBTC lane, one level up.
- `BAND_MAX_USDC=0` disables the pair scan: the block's tradeable principal
  is `min(owner USDC, BAND_MAX_USDC)`, so no pair plan can ever clear
  `BAND_MIN_PROFIT_USD`. (There is no dedicated pair-scan off knob; zeroing
  the cap is the env-only equivalent. The scan still evaluates quotes, which
  also feeds `stable-config` logging — only sends are impossible.)
- `EDGE_ENABLED=0`, `SWEEP_ENABLED=0` (the runner's internal 2-tx sweep leg —
  unrelated to the standalone `sweep-runner` lanes), `ARB_THIN_BAND=0`,
  `ARB_FLASH_BAND=0`, `REDEEM_ENABLED=0`, `EUSD_SLOW_ENABLED=0`,
  `GMX_WATCH=0`, `ADAPT_ENABLED=0` (the adaptive policy only tunes edge/sweep
  lanes, both off).
- `SLEEVE_GUARD_ENABLED=0`: on this EOA WETH is mint capital for the LST
  legs, not base inventory to unwind on drawdown.
- LST legs on: `LST_ENABLED=1` (pool-discount buy into the redemption
  queue), `LST_ARB_ENABLED=1` (mint->sell instant arb — the point of the
  lane), `LST_CARRY_ENABLED=1` (carry entries feeding the exit lane),
  `LST_EXIT_ENABLED=1` (held-shares lifecycle — required for the discount
  and carry legs' exits).
- Conservative caps: `LST_ARB_SIZES_WETH=0.1,0.25,0.5,1`,
  `LST_ARB_MAX_WETH=1`, `LST_MAX_UNITS=1`, `LST_CARRY_MAX_WETH=0.5`,
  `LST_CARRY_MAX_SHARES_UNITS=1` — minting burns real WETH principal, so the
  lane starts small until live depth is measured.

Same isolation rule: **own EOA** (`ASCON_LST_AGENT_PRIVATE_KEY`), **own
ArbExecutor** (`LST_EXECUTOR_ADDRESS`), own lock (`executor-lst.lock`), own
logs (`executor-lst.{jsonl,out}` — in the watchdog rotation lists).

```bash
# deploy a THIRD ArbExecutor under the LST key (owner = LST EOA)
AGENT_PRIVATE_KEY="$ASCON_LST_AGENT_PRIVATE_KEY" \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  node --import tsx example/agents/band-taker/executor-runner.ts --deploy
#   → prints ARB_EXECUTOR_ADDRESS=0x… (set it as LST_EXECUTOR_ADDRESS)
LST_EXECUTOR_ADDRESS=0x… ./ops/scripts/run-executor-lst.sh
```

Watchdog: `EXEC_LST_OPS=1` relaunches it on the `executor-lst.lock` flock
probe — the same lock-based gate as the other executor-runner lanes (all
three share the `executor-runner.ts` process name).

Fund the LST EOA with WETH (mint principal) + ETH (gas) rather than USDC —
the live legs pull WETH; USDC only backs the small `lstLegUsdc` pull bound
used for gas costing on some LST plan paths.

Stealth: nothing to configure — `STEALTH_DIRECT_SWAPS` is a bot-side
(`agent.ts`) knob, and every LST send already goes through
`ArbExecutor.execute` (the exit lane's `queue`/`claim` are vault calls, not
venue swaps), so the lane is contract-internal by construction.

## Ops checklist per new lane

1. Provision the lane's `ASCON_*_AGENT_PRIVATE_KEY` (separate EOA, funded
   appropriately — USDC + ETH for arb lanes, WETH + ETH for the LST lane) —
   e.g. `ASCON_LST_AGENT_PRIVATE_KEY`.
2. `--deploy` the executor under that key (owner = deployer), record the
   address into the launcher script's env (`SWEEP_WBTC_EXECUTOR_ADDRESS` for
   the WBTC sweep lane, `LST_EXECUTOR_ADDRESS` for the LST lane).
3. Mirror the launcher into `~/.ascon/` and enable its watchdog gate
   (`SWEEP_EXEC_OPS=1` / `EXEC_WBTC_OPS=1` / `SWEEP_WBTC_OPS=1` /
   `EXEC_LST_OPS=1`).
4. Confirm in the JSONL: `approve` landed, per-block `quote`/`skip` events,
   `stats.reverts` stays 0.
