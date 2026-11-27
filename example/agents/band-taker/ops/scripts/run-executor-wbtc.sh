#!/bin/bash
export PATH="$PATH:$(echo /opt/hostedtoolcache/node/*/*/bin | tr ' ' ':')"
# Launch a SECOND executor-runner scoped to WBTC only (issue #94 addendum —
# the parallel WBTC/USDC selective lane; ops/parallel-lanes.md).
#
# ARB_BASES=WBTC filters segment.markets before any lane reads it, so the pair
# scan, edge legs, sweep legs, sleeve guard and preflight all see only the
# WBTC venues/feed — no strategy code changes. The WETH-only legs (LST mint/
# arb/exit/carry, eUSD redeem + slow unwind) are Liquity/WETH plumbing with no
# WBTC equivalent and are switched off explicitly below rather than left to
# idle on the missing wethToken.
#
# Own EOA + own ArbExecutor instance + own inventory sleeve: WBTC dispatches
# never queue behind the multi-base instance's one-send-per-block slot, and
# EDGE_MAX_BASE_USD here caps WBTC exposure independently — a WBTC downtrend
# cannot starve the WETH sleeve and vice versa.
#
# Logs to executor-wbtc.{jsonl,out}. Addresses, paths, and thresholds are
# deployment-specific (ops box convention: /home/ubuntu/.ascon; see
# ops/README.md). Secrets come from ASCON_* env vars only — the WBTC lane has
# its own key (ASCON_WBTC_AGENT_PRIVATE_KEY) provisioned on the ops box.
cd /home/ubuntu/repos/at-ascon-agent
# Single-runner mutex on the WBTC lane only — independent of
# executor-runner.lock so the two instances coexist by design.
exec flock -n /home/ubuntu/.ascon/executor-wbtc.lock env \
  AGENT_PRIVATE_KEY="$ASCON_WBTC_AGENT_PRIVATE_KEY" \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  ARB_BASES=WBTC \
  ARB_EXECUTOR_ADDRESS="${WBTC_EXECUTOR_ADDRESS:?deploy a second ArbExecutor for the WBTC lane: npx tsx example/agents/band-taker/executor-runner.ts --deploy under the WBTC key}" \
  ARB_FLASH_BAND=1 \
  ARB_FLASH_EXECUTOR_ADDRESS="${WBTC_FLASH_EXECUTOR_ADDRESS:?deploy the WBTC lane ArbFlashExecutor under the WBTC key: npx tsx example/agents/band-taker/executor-runner.ts --deploy-flash}" \
  FLASH_BASES=WBTC \
  FLASH_BAND_MAX_USDC=50000 \
  FLASH_BAND_SIZES_USD=12000,24000 \
  FLASH_SLIPPAGE_BPS=10 \
  FLASH_BAND_FAIL_TRIP=10 \
  FLASH_PROFIT_SWEEP_TO="${AT_AGENT_ADDRESS:-0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba}" \
  BAND_MAX_USDC=3200 \
  BAND_MIN_PROFIT_USD=8 \
  EDGE_ENABLED=1 \
  BACKRUN_ENABLED=0 \
  EDGE_LEG_USDC=4000 \
  EDGE_MIN_ALPHA_USD=4 \
  EDGE_MAX_BASE_USD=24000 \
  EDGE_SPIKE_BPS=60 \
  EDGE_SPIKE_SIZES=6000,12000,24000 \
  EDGE_SPIKE_MAX_USDC=24000 \
  ARB_FEE_CAP_WEI=500000000 \
  EDGE_BUY_DRAWDOWN_BPS=150 \
  EDGE_BUY_RESUME_BPS=60 \
  EDGE_BUY_DRAWDOWN_SCALE=0 \
  EDGE_EXIT_GATE=1 \
  EDGE_EXIT_MIN_BPS=0 \
  EDGE_EXIT_FAIR_BPS=3000 \
  EDGE_DIV_HALT_USD=100 \
  EDGE_DIV_RESUME_USD=0 \
  EDGE_DIV_HALT_BLOCKS=150 \
  RECONCILE_ENABLED=1 \
  EDGE_DIV_STATE_PATH=/home/ubuntu/.ascon/executor-wbtc.edge-div.json \
  MIN_ETH_WEI=10000000000000000 \
  MIN_ETH_REFUEL=0 \
  REDEEM_ENABLED=0 \
  LST_ENABLED=0 \
  LST_ARB_ENABLED=0 \
  LST_EXIT_ENABLED=0 \
  LST_CARRY_ENABLED=0 \
  GMX_WATCH=0 \
  EUSD_SLOW_ENABLED=0 \
  SLEEVE_GUARD_ENABLED=1 \
  SLEEVE_GUARD_DRAWDOWN_BPS=400 \
  SLEEVE_GUARD_RESUME_BPS=150 \
  SWEEP_ENABLED=1 \
  SWEEP_MODE=auto \
  SWEEP_BASES=WBTC \
  SWEEP_SIZES_USD=80,200,400,800 \
  SWEEP_MAX_USD=800 \
  SWEEP_SCALE_SIZES_USD=1600,2400,2800,3200 \
  SWEEP_SCALE_ARM_BPS=20 \
  SWEEP_SCALE_MAX_USD=3200 \
  SWEEP_SCALE_MIN_EDGE_BPS=18 \
  SWEEP_SCALE_DRIFT_BPS_PER_KUSD=3 \
  SWEEP_SCALE_DRIFT_ADAPT=1 \
  ADAPT_SWEEP_CAP_LOW_USD=800 \
  SWEEP_FEE_BID_WEI=100000000 \
  ARB_POLL_MS=400 \
  ARB_LOG_PATH=/home/ubuntu/.ascon/executor-wbtc.jsonl \
  npx tsx example/agents/band-taker/executor-runner.ts >>/home/ubuntu/.ascon/executor-wbtc.out 2>&1
