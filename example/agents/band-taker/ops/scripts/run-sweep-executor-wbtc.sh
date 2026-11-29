#!/bin/bash
export PATH="$PATH:$(echo /opt/hostedtoolcache/node/*/*/bin | tr ' ' ':')"
# Launch a SECOND sweep-runner scoped to WBTC only (ops/parallel-lanes.md) —
# the WBTC counterpart of run-sweep-executor.sh, which is pinned to
# SWEEP_BASES=WETH. Splitting the always-on sweep lane by base lets the WETH
# and WBTC windows be evaluated and fired in parallel: a single runner scans
# both bases sequentially inside the ~2 s block budget, so the second base's
# sends always queue behind the first's.
#
# Same isolation rule as the other lanes: own EOA (its own nonce domain), own
# SweepExecutor instance (its own revert domain), own lock, own log pair.
#
# Logs to sweep-runner-wbtc.{jsonl,out}. Addresses, paths, and thresholds are
# deployment-specific (ops box convention: /home/ubuntu/.ascon; see
# ops/README.md). Secrets come from ASCON_* env vars only — the WBTC sweep
# lane has its own key (ASCON_WBTC_SWEEP_AGENT_PRIVATE_KEY) provisioned on
# the ops box, disjoint from both ASCON_SWEEP_AGENT_PRIVATE_KEY (WETH sweep)
# and ASCON_WBTC_AGENT_PRIVATE_KEY (selective WBTC executor-runner).
cd /home/ubuntu/repos/at-ascon-agent
# Single-runner mutex on the WBTC sweep lane only — independent of
# sweep-runner.lock so the two sweep instances coexist by design.
# SWEEP_PRIORITY_BID_WEI=0.3 gwei: same recalibration as
# run-sweep-executor.sh — beats the observed 0.1-0.27 gwei field under
# economicGas ordering.
exec flock -n /home/ubuntu/.ascon/sweep-runner-wbtc.lock env \
  AGENT_PRIVATE_KEY="$ASCON_WBTC_SWEEP_AGENT_PRIVATE_KEY" \
  RPC_URL="${RPC_URL:-http://127.0.0.1:8547}" \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  SWEEP_EXECUTOR_ADDRESS="${SWEEP_WBTC_EXECUTOR_ADDRESS:?deploy first under the WBTC sweep key: npx tsx example/agents/band-taker/sweep-runner.ts --deploy}" \
  SWEEP_BASES=WBTC \
  SWEEP_MAX_USDC=3200 \
  SWEEP_MIN_NET_USD=5 \
  SWEEP_SEND_ON_POSITIVE_EST=1 \
  SWEEP_SLIPPAGE_BPS=300 \
  SWEEP_MAX_CANDIDATES=6 \
  SWEEP_FEE_CAP_WEI=500000000 \
  SWEEP_PRIORITY_BID_WEI=300000000 \
  SWEEP_APPROVAL_ROUNDS=10 \
  SWEEP_POLL_MS=150 \
  SWEEP_LOG_PATH=/home/ubuntu/.ascon/sweep-runner-wbtc.jsonl \
  npx tsx example/agents/band-taker/sweep-runner.ts >>/home/ubuntu/.ascon/sweep-runner-wbtc.out 2>&1
