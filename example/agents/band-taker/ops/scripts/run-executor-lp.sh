#!/bin/bash
export PATH="$PATH:$(echo /opt/hostedtoolcache/node/*/*/bin | tr ' ' ':')"
# Launch the LP/maker lane (lp-lane.ts) against the live devnet. Holds a
# mintLiquidity position in the WETH/USDC fee=3000 pool centered on the fair
# feed, collects fees, and re-mints when the pool tick drifts out of range —
# the maker-side complement to executor-runner's taker legs, earning on the
# venue's ~9k-swaps/window flow instead of only on spreads.
#
# Runs beside executor-runner as its own process. The lane sends its own
# gas-heavy multicalls, so a shared EOA nonce allocator can collide with
# executor-runner's sends — production should provision a DEDICATED key
# (ASCON_LP_AGENT_PRIVATE_KEY). The shared ASCON_AT_AGENT_PRIVATE_KEY is
# kept as a fallback so the lane still launches on devnet before the key
# is provisioned, but live runs should not rely on it. Logs to
# executor-lp.{jsonl,out}; the drawdown breaker ledger persists at
# executor-lp.jsonl.lp-state.json. Addresses and thresholds are
# deployment-specific (ops box convention: /home/ubuntu/.ascon; see
# ops/README.md). Secrets come from ASCON_* env vars only.
#
# LP_LANE_ENABLED defaults OFF inside the lane and is passed through here —
# flip to 1 deliberately on the ops box. Live measurement on the practice
# devnet (2026-11-24/25) kept the wide range in-range and scaled through
# five measured stages. The tenth-stage position then stayed in-range and
# rolling receipt-based measurement showed about $17.8k net versus HODL over
# 6.2 hours (about $18.1k collected fees minus gas and inventory drift). The
# eleventh stage then minted token252 and produced about +$720 net vs HODL in
# its first 13.6 minutes. The twelfth stage minted token253 and produced about
# +$1,464 net vs HODL in its first 19.7 minutes. Because the position is now
# over half of active pool liquidity, marginal fee capture is diminishing; the
# thirteenth stage minted token259 and produced about
# +$1,674 net vs HODL in its first 18.7 minutes. The fourteenth stage is
# another smaller measured 1.1x step because caps are now the binding control.
# The per-mint balance
# fraction is 100%: liquid lane balances
# score as zero while idle, and amountDesired is only a maximum, so the old
# 85% budget needlessly stranded scored capital outside the position. The
# tight LP_MAX_NOTIONAL_* caps remain the size control. The experimental ±10-spacing range is a probe from the measured
# ±15-spacing rollout; its narrower effective center buffer can increase
# drift churn while concentrating capital. The edge buffer is reduced in step so a max-shift mint cannot immediately retrigger while the pool is static. Restarting alone does not resize an existing
# position; use the documented one-shot LP_REBALANCE_ON_START=1 rollout. Uncollected LP fees already count in the scorer's position value, so
# standalone collects are only operational realization; keep the threshold high
# enough that collect sends do not amplify the shared RPC rate limit.
# LP_REBALANCE_ON_START is a pass-through one-shot used only when resizing
# an existing position.
cd /home/ubuntu/repos/at-ascon-agent
# Single-lane mutex, same pattern as run-liq-watch.sh: a concurrent launcher
# loses the non-blocking flock instead of double-minting the same range.
# Budget changes only affect new mints; roll them out with one measured
# LP_REBALANCE_ON_START=1 resize, then sweep the unscored residual back to AT.
exec flock -n /home/ubuntu/.ascon/executor-lp.lock env \
  AGENT_PRIVATE_KEY="${ASCON_LP_AGENT_PRIVATE_KEY:-$ASCON_AT_AGENT_PRIVATE_KEY}" \
  NONCE_DIR=/home/ubuntu/.ascon/state/nonce \
  RPC_URL="${RPC_URL:-http://127.0.0.1:8547}" \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  LP_LANE_ENABLED="${LP_LANE_ENABLED:-0}" \
  LP_POLL_MS="${LP_POLL_MS:-5000}" \
  LP_BUDGET_BPS="${LP_BUDGET_BPS:-10000}" \
  LP_MAX_NOTIONAL_WETH=261.36 \
  LP_MAX_NOTIONAL_USDC=1161600 \
  LP_HALF_WIDTH_SPACING=10 \
  LP_EDGE_BUFFER_SPACING=3 \
  LP_MAX_HOLD_BLOCKS=0 \
  LP_REBALANCE_ON_START="${LP_REBALANCE_ON_START:-0}" \
  LP_COLLECT_MIN_USD=1000 \
  LP_FEE_RECIPIENT="${LP_FEE_RECIPIENT:-${AT_AGENT_ADDRESS:-0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba}}" \
  LP_MOVE_TO_SCORED_OWNER="${LP_MOVE_TO_SCORED_OWNER:-1}" \
  LP_FULL_RANGE=0 \
  LP_FEED_STALE_SECS=900 \
  LP_MAX_DIV_BPS=500 \
  LP_HALT_USD=250 \
  LP_HALT_BLOCKS=150 \
  LP_RESUME_USD=0 \
  LP_FEE_CAP_WEI=500000000 \
  LP_PRIORITY_BID_WEI=500000000 \
  LP_LOG_PATH=/home/ubuntu/.ascon/executor-lp.jsonl \
  npx tsx example/agents/band-taker/lp-lane.ts >>/home/ubuntu/.ascon/executor-lp.out 2>&1
