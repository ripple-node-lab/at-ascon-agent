#!/bin/bash
export PATH="$PATH:$(echo /opt/hostedtoolcache/node/*/*/bin | tr ' ' ':')"
# Launch the LP inventory converter (lp-inventory-convert.ts). The LP mint
# needs both USDC and WETH, while lane-float-manager refills USDC from AT;
# this optional lane converts the excess value imbalance in either direction in
# small clips, and only when the best live venue quote is within
# LP_CONVERT_MAX_SLIPPAGE_BPS of the oracle fair. It is default-off: enable
# deliberately after sizing the LP float. LP_CONVERT_EXECUTOR_ADDRESS must
# be a lane-owned ArbExecutor so the EOA surface stays approve+own-contract.
#
# Uses the dedicated LP key and the shared nonce allocator so it can run
# beside lp-lane.ts. Secrets come from ASCON_* env vars only.
cd /home/ubuntu/repos/at-ascon-agent
exec flock -n /home/ubuntu/.ascon/executor-lp-convert.lock env \
  AGENT_PRIVATE_KEY="${ASCON_LP_AGENT_PRIVATE_KEY:?set the dedicated LP lane key; never fall back to AT}" \
  NONCE_DIR=/home/ubuntu/.ascon/state/nonce \
  RPC_URL="${RPC_URL:-http://127.0.0.1:8547}" \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  LP_INVENTORY_CONVERT_ENABLED="${LP_INVENTORY_CONVERT_ENABLED:-0}" \
  LP_CONVERT_EXECUTOR_ADDRESS="${LP_CONVERT_EXECUTOR_ADDRESS:-}" \
  LP_CONVERT_CLIP_USDC="${LP_CONVERT_CLIP_USDC:-25000}" \
  LP_CONVERT_MIN_CLIP_USDC="${LP_CONVERT_MIN_CLIP_USDC:-2500}" \
  LP_CONVERT_RPC_TIMEOUT_MS="${LP_CONVERT_RPC_TIMEOUT_MS:-10000}" \
  LP_CONVERT_MIN_USD="${LP_CONVERT_MIN_USD:-500}" \
  LP_CONVERT_MAX_SLIPPAGE_BPS="${LP_CONVERT_MAX_SLIPPAGE_BPS:-125}" \
  LP_CONVERT_COOLDOWN_BLOCKS="${LP_CONVERT_COOLDOWN_BLOCKS:-30}" \
  LP_CONVERT_POLL_MS="${LP_CONVERT_POLL_MS:-10000}" \
  LP_CONVERT_IDLE_POLL_MS="${LP_CONVERT_IDLE_POLL_MS:-30000}" \
  LP_CONVERT_PAUSE_FILE="${LP_CONVERT_PAUSE_FILE:-/home/ubuntu/.ascon/lp-convert.pause}" \
  LP_FEED_STALE_SECS=900 \
  LP_CONVERT_LOG_PATH=/home/ubuntu/.ascon/executor-lp-convert.jsonl \
  LP_CONVERT_STATE_PATH=/home/ubuntu/.ascon/executor-lp-convert.jsonl.state.json \
  npx tsx example/agents/band-taker/lp-inventory-convert.ts >>/home/ubuntu/.ascon/executor-lp-convert.out 2>&1
