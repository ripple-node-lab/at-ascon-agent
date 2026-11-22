#!/bin/bash
export PATH="$PATH:$(echo /opt/hostedtoolcache/node/*/*/bin | tr ' ' ':')"
# Launch the gap-following momentum lane (momentum-lane.ts) against the live
# devnet. Under the revised §3.2 dynamics gaps never revert, so after a gap
# of >= MOMENTUM_GAP_BPS vs the lookback anchor the lane buys a bounded base
# position and rides it behind a trailing stop — capturing the directional
# premium corki's static WBTC long showed (their 11/01 +$13M), while staying
# MTM-bounded via MOMENTUM_MAX_USDC / BUDGET_BPS caps and a loss breaker.
#
# Sends from the shared AT EOA through the same sharedNonceAllocator as
# executor-runner, so no dedicated key is needed. MOMENTUM_LANE_ENABLED
# defaults OFF inside the lane — flip to 1 deliberately on the ops box.
cd /home/ubuntu/repos/at-ascon-agent
exec flock -n /home/ubuntu/.ascon/executor-momentum.lock env \
  AGENT_PRIVATE_KEY="$ASCON_AT_AGENT_PRIVATE_KEY" \
  NONCE_DIR=/home/ubuntu/.ascon/state/nonce \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  MOMENTUM_LANE_ENABLED="${MOMENTUM_LANE_ENABLED:-0}" \
  MOMENTUM_BASES="${MOMENTUM_BASES:-WETH,WBTC}" \
  MOMENTUM_POLL_MS=2000 \
  MOMENTUM_GAP_BPS=150 \
  MOMENTUM_ANCHOR_SECS=300 \
  MOMENTUM_CONFIRM=4 \
  MOMENTUM_STOP_BPS=75 \
  MOMENTUM_HOLD_BLOCKS=0 \
  MOMENTUM_MAX_USDC=5000 \
  MOMENTUM_BUDGET_BPS=1500 \
  MOMENTUM_SLIP_BPS=150 \
  MOMENTUM_HALT_USD=250 \
  MOMENTUM_HALT_BLOCKS=600 \
  MOMENTUM_MIN_ETH_WEI=5000000000000000 \
  MOMENTUM_FEED_STALE_SECS=900 \
  MOMENTUM_LOG_PATH=/home/ubuntu/.ascon/executor-momentum.jsonl \
  MOMENTUM_STATE_PATH=/home/ubuntu/.ascon/executor-momentum.jsonl.state.json \
  npx tsx example/agents/band-taker/momentum-lane.ts >>/home/ubuntu/.ascon/executor-momentum.out 2>&1
