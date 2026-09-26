---
name: testing-backtest
description: How to run a real backtest epoch of eris agents on this machine — deployer/vendor gotchas, --agent-sandbox process (no docker), --protocols/--blocks/--agents overrides, and where the evidence lands in runs/<id>/.
---

# Running a backtest for agent testing

`npm run backtest` spawns its own anvil on **:8547** loaded from `backtest/state/venues-state.json`
and replays one `(regime, seed)` scenario through the realtime coordinator. The deployer anvil on
:8545 is NOT needed at backtest time.

## Prerequisites (checked 2026-09-21; the blueprint's vendor step may be incomplete on a fresh box)

1. Deployer vendors are only partially provisioned on a clean clone:
   - `deployer/vendor/aave` needs `npm install` (else `npx hardhat` fetches hardhat 3.x → `HHE22`
     mid-deploy after balancer; watch `/tmp` log for "aave hardhat deploy failed").
   - `deployer/vendor/liquity-src` is missing entirely — replicate the liquity part of
     `deployer/scripts/setup-vendors.sh`: sparse-clone `liquity/dev` at SHA
     `3e64ee1b52c50d51587c64c1cf75e0ba82934979` (`packages/contracts`), sed LUSD→eUSD in
     `LUSDToken.sol`, write the solc-0.6.11 `foundry.toml`, `forge build`.
   - `deployer/vendor/gmx-src` has no node_modules and its `yarn install` is slow — **skip gmx**:
     deploy with `--only uniswap,balancer,aave,curve,lst,liquity` and drop `gmx` from the regime
     via `--protocols`. Only needed if the change under test touches GMX.
2. Then, from repo root:
   ```bash
   cd deployer && nohup npm run deploy -- --keep-fresh --only uniswap,balancer,aave,curve,lst,liquity &
   # wait for "anvil is still running" + deployments.json (~5-8 min; aave hardhat-deploy is heavy)
   npm run gen:local-constants   # regenerates sdk/src/constants.local.ts (gitignored fingerprint)
   npm run gen:state-dump        # writes backtest/state/{venues-state.json,manifest.json}
   ```

## Run

```bash
npm run backtest -- --regime cdp-incident --seed 101 \
  --agents config/rosters/<file>.yaml --agent-sandbox process \
  --blocks 150 --protocols uniswap,balancer,curve,aave,lst,liquity
```

### Testing from a `git worktree` checkout (verified 2026-09-26)

A worktree shares `.git` but NOT gitignored build artifacts — three failures on a bare worktree:

1. `spawn anvil ENOENT` — foundry is not on the exec shell's PATH (the blueprint exports it via
   `$ENVRC`, which exec shells don't source). Prefix every command with
   `export PATH="$HOME/.nvm/versions/node/v24.21.0/bin:$HOME/.foundry/bin:$PATH"`.
2. `forge artifact missing: out/...` — run `npm run build:contracts` in the worktree (forge is on
   PATH after step 1; ~1 min, lint warnings are normal).
3. `readStateManifest` fails (no `backtest/state/`) — the state dump is gitignored and lives only
   in the main checkout. Copy it instead of re-deploying:
   `mkdir -p backtest/state && cp <main>/backtest/state/{venues-state.json,manifest.json,deployments.extracted.json} backtest/state/`
   (skip the stale `.snapshot-*` files). `backtest.ts` then auto-regenerates `sdk/src/constants.local.ts`
   from the manifest's bundled deployments and verifies its fingerprint — no further setup needed.
   The `[backtest] note: ...generating commit differs...` warning is informational only.

- `--agent-sandbox process` runs agents as plain tsx child processes — **no `agent:build`/docker
  needed** for a code-smoke/backtest (regimes set `agentSandbox: docker`; override it). Docker is
  only required for the rules §2.3 CPU/mem caps.
- `--blocks N` scales stress windows proportionally (`windowFrac` is a fraction of run blocks), so
  a 150-block cdp-incident still fires crash+eusdDepeg+victim liquidations. ~2s/block + ~1 min
  setup/scoring.
- `--agents <roster>` always wins for backtest (unlike sim:realtime, where inline config agents
  win). `wallet: AUTO` derives keys from seed+id — no `.env` keys needed.
- Regime picks the opportunity surface: `cdp-incident` = liquity victim troves + crash + eUSD depeg
  (liquidateTroves + liquityRedeem paths); `lending-incident` = `stress.victimCount` Aave cohort →
  `ERIS_LIQUIDATION_VICTIMS` (liquidationModule path); `calm`/`crash`/`depeg` for plain arb.

## Evidence layout (`runs/<ISO-timestamp>/`)

- `agents/<id>.jsonl` — per-round ctx.log entries: `action` (incl. `maxPriorityFeePerGasWei`),
  `signals` (agent-side numbers like `liqTroveIcr`/`competitorMaxGwei`/`bidGwei`), `reason`;
  plus `kind:"mempool"` `submit_failed` lines — **these are pre-send simulation rejections**
  (viem estimate fails → tx never sent → zero gas, zero on-chain revert). Losing a same-block
  liquidation race shows up this way ("nothing to liquidate" / Aave "45"), not as a mined revert.
- `blocks.csv` — every *mined* tx: round, block, txIndex, hash, from, priorityFeeWei, status,
  ownerId, role, actionType, method, gasUsed. Fee-descending `txIndex` within a block is the
  auction-ordering proof.
- `events.jsonl` — coordinator events: `liquity_liquidation`, `liquity_redemption`,
  `stress_*`, `agents_ready`, `agent_sandbox`.
- `summary.json` — per-agent pnl/alphaUsdc, includedTxCount, revertCount, stderrTail.
- `competition.maxCompetitorPriorityFeeWei` is self-derived per agent from the latest block and
  counts ANY non-self tx — env oracle/admin txs pay ~6 gwei tips every block, so in practice the
  signal is ~6 gwei constantly, not "rival agents only". A `competitorMax=0` case almost never
  occurs in a live run; test it by importing `decide()` in a tsx probe with a crafted obs.

## Cleanup

The deployer anvil keeps running on :8545 after deploy (`nohup` it, `kill %` or
`pkill -f "anvil"` to stop). Backtest anvils on :8547 are torn down unless `--keep-anvil`.

## `run.seconds` gates the redemption module's tail (measurement trap)

`obs.blocksRemaining = min(blockBudget, floor((runSeconds - elapsed)/blockTimeSec))`. Once the
wall-clock budget expires, `blocksRemaining` pins at **0 for the rest of the run** and every
"don't open a loop you can't close" guard silently gates EVERY remaining block — deep discount
windows included. Signals still emit (e.g. `redDiscountBps`), so the run looks healthy while
the modules are dead.

**The gated surface is wider than redemption** (verified in `example/agents/ascon-arb/agent.ts`):
peg module (`< PEG_MIN_BLOCKS_LEFT`), AtomicRedeem deploy (`> 20` required), redemption buy
(`< RED_MIN_BLOCKS_LEFT`), **liquidation** (`< LIQ_MIN_BLOCKS_LEFT`, two sites), vuln scan
(`< 3`). Pinned at 0, only the single-block arb paths keep firing — alpha still accrues,
which is exactly what makes the failure quiet.

- Symptom verified 2026-09-22 (cdp-incident#1414 × 1440 blocks): 973.7bps live eUSD
  discount for 25+ consecutive blocks → **zero** eUSD actions. Per-gate instrumentation
  showed `red skip: blocksRemaining 0 < 5` on **193+ consecutive blocks** from ~round 280.
- **Any run whose wall time exceeds `run.seconds` has a gated tail.**
  Prior local redemption measurements are therefore a **lower bound**.

### Fixing it depends on the entrypoint — `backtest` does NOT read `config/local.yaml`

- `npm run sim:realtime` reads `config/local.yaml` → `run.seconds` there applies. Raise it
  >= `blocks * blockTimeSec`, or `seconds: 0` to disable (only when `--blocks` always passed).
- **`npm run backtest` merges only the regime YAML + CLI flags** into
  `backtest/state/.effective-<regime>-<seed>.yaml` — `config/local.yaml` is never read
  (verified in `core/src/cli/backtest.ts` and on a live run, 2026-09-23). Regimes ship
  `run.seconds: 1800`, so ANY backtest run longer than ~30 min wall has the same gated tail.
  Editing `config/local.yaml` does nothing here — **pass `--seconds 0`** (verified working:
  disables the wall-clock budget so `blocksRemaining` = block budget only), or `--seconds N`.
  Sanity-check `seconds: 0` in the generated `.effective-*.yaml` after launch.
- Production note: the guards are correct by design — measurement-config mismatch, not an
  agent bug. Confirm at the 9/23 disclosures what runSeconds the real harness uses per epoch.

## Very long runs (~25k+ blocks): anvil OOM + shell-reap hazards

Measured 2026-09-23 on a 45k-block vuln run:

- **anvil dies of in-memory state growth around ~25-26k blocks** (backtest's :8547 process
  disappears; the coordinator then hangs on a dead RPC). For >25k-block runs either accept the
  death point as the end of usable data, or split into segments
  (`run.segmentHours`-style resets / multiple runs).
- **Fix verified 2026-09-23: add 10GB swap to survive 45k blocks.** On a 7.8GB-RAM box
  `sudo fallocate -l 10G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile &&
  sudo swapon /swapfile` lets anvil grow past the ~24-26k OOM point — cdp-incident#1414
  completed all 45k blocks at peak RSS ~6.0GB + swap ~4.8GB. Applies live without restarting
  the run; add it at launch.
- Backgrounded runs die with their exec shell session — when the harness reaps the shell the
  whole process group goes (the run's VM itself stays up). Launch monitors/runs detached:
  `setsid nohup ... &`, never rely on the exec shell keeping them.
- Boxes may see a daily ~03:46 UTC kill/restart event — schedule run ends clear of it.
