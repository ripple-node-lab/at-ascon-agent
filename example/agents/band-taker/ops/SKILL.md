---
name: band-taker-ops
description: Operate the ASCON devnet band-taker stack — check the bot/executor are alive, restart them, refill agent gas, deploy ArbExecutor/AtomicRedeem contracts, and fork-verify code changes without risking the live agent.
---

# band-taker devnet ops

Full runbook: `ops/README.md` (same directory). This skill is the condensed
operating procedure.

## Preconditions

- Ops box layout: repo `/home/ubuntu/repos/at-ascon-agent` (branch `main`),
  scripts mirrored to `/home/ubuntu/.ascon`, logs under the same dir.
- Secrets are env-only: `ASCON_AT_AGENT_PRIVATE_KEY`, `ASCON_RPC_KEY`,
  `ASCON_CF_ACCESS_CLIENT_ID`, `ASCON_CF_ACCESS_CLIENT_SECRET`. The RPC
  requires all three auth headers — `ERIS_RPC_HEADERS='{"X-ASCON-Key":"…"}'`
  plus `CF-Access-Client-Id/Secret`. Never write them to files.
- Launch runner/scripts from the repo root (`node --import tsx <full path>`);
  `npx tsx` inside the agent dir fails `ERR_MODULE_NOT_FOUND`.

## Verify the stack is alive

```bash
~/.ascon/healthcheck.sh        # one line: alive|action | last=round/reason | exits_total | eusd=bps | icr=.. | hf=..
pgrep -fa 'executor-runner.ts' # executor process up (JSONL may still be stale — check tail)
tail -3 ~/.ascon/executor-runner.jsonl ~/.ascon/devnet-logs/agents/at.jsonl
```

`healthcheck.sh` self-heals (kills wrong-env/hung bot, relaunches a missing
supervisor). `hf-check.sh`, `trove-check.sh`, `rival-fee-check.sh` are
read-only monitors — run them ad hoc, they print one line each.

## Restart

```bash
pkill -f executor-runner.ts        # watchdog-executor.sh relaunches in <=15s
pkill -f 'runtime/bot.ts'          # supervise-at.sh relaunches in ~15s (refetches manifest)
```

If supervisor/watchdog themselves are dead, relaunch with
`setsid nohup ~/.ascon/<script>.sh &`.

## Refill agent gas (STF / gasRefill gotcha)

The bot's gas manager refills ETH automatically (unwrap WETH, else USDC→WETH
swap). **Gotcha:** the swap reverts forever if the EOA hasn't approved the uni
router — all normal trades go through ArbExecutor so the EOA itself never
approves anything. One-time fix + top-up in one script:

```bash
cd /home/ubuntu/repos/at-ascon-agent && \
AGENT_PRIVATE_KEY=$ASCON_AT_AGENT_PRIVATE_KEY \
CF_ACCESS_CLIENT_ID=$ASCON_CF_ACCESS_CLIENT_ID \
CF_ACCESS_CLIENT_SECRET=$ASCON_CF_ACCESS_CLIENT_SECRET \
ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
node --import tsx example/agents/band-taker/ops/topup-eth.ts   # approve(router,maxUint) → $160 USDC→WETH → unwrap all
```

Symptom: `submit_failed` / `gasRefillSwap` spam in the bot log + ETH
approaching 0.

**Starved EOA (ETH ~0 — every send fails `gas cost exceeds balance`):** run
`ops/refuel.ts` with the same env — all sends are 0-gwei (valid on the
baseFee=0 devnet), trying WETH unwrap → eUSD redeem → USDC/LST/WBTC→WETH in
order until ETH ≥ `REFUEL_TARGET_WEI` (0.02). The external watchdog already
fires this below each lane's trigger (0.011 ETH on the scored AT EOA —
above its `MIN_ETH_WEI` send floor so it can't deadlock inside the floor —
0.005 ETH on every other lane EOA), and the runner self-rescues below `MIN_ETH_WEI`
(0.01, emits `fuel-low`/`fuel-refuel`) — the manual path is for when both
are down.

## Deploy contracts (gas gotcha)

```bash
npm run build:contracts
node --import tsx example/agents/band-taker/executor-runner.ts --deploy          # → ARB_EXECUTOR_ADDRESS
node --import tsx example/agents/band-taker/executor-runner.ts --deploy-redeem   # → ATOMIC_REDEEM_ADDRESS
```

**Gotcha:** the devnet `estimateGas` under-reports deploys (~1.9x short —
AtomicRedeem est 593k, actual 1,123,469, reverted "gas required exceeds
allowance"). Both paths pass `DEPLOY_GAS_LIMIT` (deploy-gas.ts, 4M) explicitly;
never remove it. `ops/deploy-redeem.ts` is the standalone variant with
hardcoded segment args.

## Fork-verify a change

The shared agent key is **safe on an anvil fork** (no nonce race — the live
bot isn't there); NEVER send live txs from it in a session.

```bash
anvil --fork-url https://ascon-rpc.nyx.foundation/ \
  --fork-header "X-ASCON-Key: $ASCON_RPC_KEY" \
  --fork-header "CF-Access-Client-Id: $ASCON_CF_ACCESS_CLIENT_ID" \
  --fork-header "CF-Access-Client-Secret: $ASCON_CF_ACCESS_CLIENT_SECRET"
```

1. `anvil_impersonateAccount` + `anvil_setBalance` a token whale (holders via
   blockscout `/api/v2/tokens/<addr>/holders`; eUSD whale `0x3d05E397…`, LST
   whale `0xf59CD6bF…`, LST mintable via `vault.deposit`).
2. Dump into the pools to manufacture a discount.
3. Run the runner with `RPC_URL=http://127.0.0.1:8545`,
   `AGENT_PRIVATE_KEY=$ASCON_AT_AGENT_PRIVATE_KEY`, and
   `EDGE_FEED_STALE_SECS=300000` (fork feeds go stale — coordinator isn't
   writing them).
