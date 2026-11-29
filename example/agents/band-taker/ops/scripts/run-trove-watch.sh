#!/bin/bash
export PATH="$PATH:$(echo /opt/hostedtoolcache/node/*/*/bin | tr ' ' ':')"
# Launch the Liquity trove liquidation watcher against the live devnet.
# Monitors the TROVE_TARGETS borrowers' ICR — every block inside the
# TROVE_SLOW_ICR band (or on trove open/close / recovery mode), otherwise
# every TROVE_SLOW_EVERY blocks with only fetchPrice+ownerCount+TCR in between —
# and fires troveManager.liquidate the moment ICR < MCR (recovery mode: per-trove
# verdicts switch — under MCR all liquidatable, MCR..TCR only while SP offset
# capacity covers the debt). Payout is gas compensation (0.5% of the trove's
# collateral + 200 eUSD); no capital or allowances needed. Runs beside
# executor-runner.ts as a second process — the timestamp-derived account
# nonces make two signers on the shared EOA safe. Logs to
# trove-watch.{jsonl,out}. Addresses and thresholds are deployment-specific
# (ops box convention: /home/ubuntu/.ascon; see ops/README.md). Secrets come
# from ASCON_* env vars only.
cd /home/ubuntu/repos/at-ascon-agent
# Single-watcher mutex, same pattern as run-liq-watch.sh: a concurrent
# launcher loses the non-blocking flock instead of spawning a duplicate
# watcher firing liquidate twice on the same opportunity.
exec flock -n /home/ubuntu/.ascon/trove-watch.lock env \
  AGENT_PRIVATE_KEY="$ASCON_AT_AGENT_PRIVATE_KEY" \
  NONCE_DIR=/home/ubuntu/.ascon/state/nonce \
  RPC_URL="${RPC_URL:-http://127.0.0.1:8547}" \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  TROVE_WATCH_ENABLED="${TROVE_WATCH_ENABLED:-1}" \
  TROVE_TARGETS="${TROVE_TARGETS:-auto}" \
  TROVE_POLL_MS=500 \
  TROVE_MAX_TARGETS=50 \
  TROVE_MAX_LIQ=8 \
  TROVE_WARN_ICR=1.3 \
  TROVE_FEE_CAP_WEI=5000000000 \
  TROVE_PRIORITY_BID_WEI=5000000000 \
  TROVE_LOG_PATH=/home/ubuntu/.ascon/trove-watch.jsonl \
  npx tsx example/agents/band-taker/trove-watch.ts >>/home/ubuntu/.ascon/trove-watch.out 2>&1
