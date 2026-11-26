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
# five measured stages. The ~$23k stage-five position then collected
# estimated fees totaling ~$91.45 in its first ~29 minutes (mostly ~$5-11
# per collect), so this sixth stage doubles the explicit caps again. It also
# raises the per-mint balance fraction from 70% to 85%: removals return the
# old position before the next mint, so the previous 30% liquid reserve was
# larger than the operationally needed re-mint buffer and left capital idle.
# The liquid float intentionally stays at the stage-four level rather than
# scaling linearly with the cap. The tight LP_MAX_NOTIONAL_* caps remain the
# size control: lane-float-manager refills the liquid float after a mint, so
# without them each removal+re-mint would ratchet the position larger before
# the new economics are measured. A wide ±60-spacing range makes drift churn
# rare; LP_COLLECT_MIN_USD keeps collect sends from burning gas on dust.
# LP_REBALANCE_ON_START is a pass-through one-shot used only when resizing
# an existing position.
cd /home/ubuntu/repos/at-ascon-agent
# Single-lane mutex, same pattern as run-liq-watch.sh: a concurrent launcher
# loses the non-blocking flock instead of double-minting the same range.
exec flock -n /home/ubuntu/.ascon/executor-lp.lock env \
  AGENT_PRIVATE_KEY="${ASCON_LP_AGENT_PRIVATE_KEY:-$ASCON_AT_AGENT_PRIVATE_KEY}" \
  NONCE_DIR=/home/ubuntu/.ascon/state/nonce \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  LP_LANE_ENABLED="${LP_LANE_ENABLED:-0}" \
  LP_POLL_MS="${LP_POLL_MS:-1000}" \
  LP_BUDGET_BPS="${LP_BUDGET_BPS:-8500}" \
  LP_MAX_NOTIONAL_WETH=14.4 \
  LP_MAX_NOTIONAL_USDC=64000 \
  LP_HALF_WIDTH_SPACING=60 \
  LP_EDGE_BUFFER_SPACING=8 \
  LP_MAX_HOLD_BLOCKS=0 \
  LP_REBALANCE_ON_START="${LP_REBALANCE_ON_START:-0}" \
  LP_COLLECT_MIN_USD=5 \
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
