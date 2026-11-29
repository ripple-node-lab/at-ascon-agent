#!/bin/bash
export PATH="$PATH:$(echo /opt/hostedtoolcache/node/*/*/bin | tr ' ' ':')"
# Drift-gated beta sleeve: a second momentum-lane.ts instance with a long
# anchor (6h) and a wide trailing stop. Where the gap lane jumps on sudden
# dislocations, this sleeve answers the slow premium — it holds a WETH
# position while trailing drift is positive (the regime corki's static long
# monetizes) and unwinds back to USDC on a ~2% pullback, so it does not bag
# a base position through a down-drift. Sizing is NAV-capped: the dedicated
# EOA's wallet x MOMENTUM_BUDGET_BPS per entry, hard cap MOMENTUM_MAX_USDC.
#
# Dedicated EOA (ASCON_BETA_PRIVATE_KEY) for the same reason as the gap
# lane's: on the shared AT EOA the main bot's residual exits would sell the
# sleeve's open position underneath it. BETA_LANE_ENABLED defaults OFF via
# the same in-process kill switch.
cd /home/ubuntu/repos/at-ascon-agent
exec flock -n /home/ubuntu/.ascon/executor-beta.lock env \
  AGENT_PRIVATE_KEY="${ASCON_BETA_PRIVATE_KEY:-$ASCON_AT_AGENT_PRIVATE_KEY}" \
  NONCE_DIR=/home/ubuntu/.ascon/state/nonce \
  RPC_URL="${RPC_URL:-http://127.0.0.1:8547}" \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  MOMENTUM_LANE_ENABLED="${BETA_LANE_ENABLED:-0}" \
  MOMENTUM_BASES=WETH \
  MOMENTUM_POLL_MS=2000 \
  MOMENTUM_GAP_BPS=50 \
  MOMENTUM_ANCHOR_SECS=21600 \
  MOMENTUM_ANCHOR_MODE=start \
  MOMENTUM_APPROVE_USDC=2500000 \
  MOMENTUM_APPROVE_WETH=1000 \
  MOMENTUM_CONFIRM=4 \
  MOMENTUM_STOP_BPS=200 \
  MOMENTUM_HOLD_BLOCKS=0 \
  MOMENTUM_MAX_USDC=2000000 \
  MOMENTUM_BUDGET_BPS=8000 \
  MOMENTUM_SLIP_BPS=150 \
  MOMENTUM_HALT_USD=100000 \
  MOMENTUM_HALT_BLOCKS=600 \
  MOMENTUM_MIN_ETH_WEI=5000000000000000 \
  MOMENTUM_FEED_STALE_SECS=900 \
  MOMENTUM_LOG_PATH=/home/ubuntu/.ascon/executor-beta.jsonl \
  MOMENTUM_STATE_PATH=/home/ubuntu/.ascon/executor-beta.jsonl.state.json \
  npx tsx example/agents/band-taker/momentum-lane.ts >>/home/ubuntu/.ascon/executor-beta.out 2>&1
