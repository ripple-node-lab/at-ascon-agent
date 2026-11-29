#!/bin/bash
export PATH="$PATH:$(echo /opt/hostedtoolcache/node/*/*/bin | tr ' ' ':')"
# Launch the sweep-runner (contracts/SweepExecutor.sol lane, issue #94)
# against the live devnet: per-block multi-venue pair scan, sim-gated sends,
# in-contract minProfit assert with a successful-noop fallback so the lane can
# fire near every block without landing a revert. Runs as its own process on
# its own EOA + its own SweepExecutor instance — nonce and revert domains are
# disjoint from the ArbExecutor lanes (ops/parallel-lanes.md). Pinned to
# SWEEP_BASES=WETH — the WBTC base is swept by the sibling instance launched
# from run-sweep-executor-wbtc.sh, so the two bases evaluate and fire in
# parallel instead of sharing one sequential per-block scan.
#
# Logs to sweep-runner.{jsonl,out}. Addresses, paths, and thresholds are
# deployment-specific (ops box convention: /home/ubuntu/.ascon; see
# ops/README.md). Secrets come from ASCON_* env vars only — the sweep lane
# has its own key (ASCON_SWEEP_AGENT_PRIVATE_KEY) provisioned on the ops box.
cd /home/ubuntu/repos/at-ascon-agent
# Single-runner mutex, same pattern as run-executor2.sh: a concurrent launcher
# loses the non-blocking flock instead of spawning a duplicate sender racing
# the sweep EOA's nonces.
# SWEEP_PRIORITY_BID_WEI=0.3 gwei: observed devnet bids cluster at
# 0.1-0.27 gwei (economicGas orders blocks by maxFeePerGas and charges the
# whole bid). 0.3 wins same-block position vs the field for ~$0.3/tx at
# sweep gas sizes.
exec flock -n /home/ubuntu/.ascon/sweep-runner.lock env \
  AGENT_PRIVATE_KEY="$ASCON_SWEEP_AGENT_PRIVATE_KEY" \
  RPC_URL="${RPC_URL:-http://127.0.0.1:8547}" \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  SWEEP_EXECUTOR_ADDRESS="${SWEEP_EXECUTOR_ADDRESS:?deploy first: npx tsx example/agents/band-taker/sweep-runner.ts --deploy}" \
  SWEEP_BASES=WETH \
  SWEEP_MAX_USDC=3200 \
  SWEEP_MIN_NET_USD=5 \
  SWEEP_SEND_ON_POSITIVE_EST=1 \
  SWEEP_SLIPPAGE_BPS=300 \
  SWEEP_MAX_CANDIDATES=6 \
  SWEEP_FEE_CAP_WEI=500000000 \
  SWEEP_PRIORITY_BID_WEI=300000000 \
  SWEEP_APPROVAL_ROUNDS=10 \
  SWEEP_POLL_MS=150 \
  SWEEP_LOG_PATH=/home/ubuntu/.ascon/sweep-runner.jsonl \
  npx tsx example/agents/band-taker/sweep-runner.ts >>/home/ubuntu/.ascon/sweep-runner.out 2>&1
