#!/bin/bash
export PATH="$PATH:$(echo /opt/hostedtoolcache/node/*/*/bin | tr ' ' ':')"
# Launch the Aave liquidation watcher against the live devnet. Monitors the
# LIQ_WATCH_TARGETS borrowers' healthFactor and fires liquidationCall the
# moment HF < 1.0 (100% close below 0.95), paying the target's USDC debt
# from the shared EOA and seizing collateral + bonus. Sampling is adaptive
# (LIQ_SLOW_*): collateral prices are checked every block and any drop
# triggers the full HF sweep immediately; while all targets are calm the
# sweep itself only runs every LIQ_SLOW_EVERY blocks.
# Runs beside executor-runner.ts as a second process — the timestamp-derived
# account nonces make two signers on the shared EOA safe. Logs to
# liq-watch.{jsonl,out}. Addresses and thresholds are deployment-specific
# (ops box convention: /home/ubuntu/.ascon; see ops/README.md). Secrets come
# from ASCON_* env vars only.
cd /home/ubuntu/repos/at-ascon-agent
# Single-watcher mutex, same pattern as run-executor2.sh: a concurrent
# launcher loses the non-blocking flock instead of spawning a duplicate
# watcher firing liquidationCall twice on the same opportunity.
exec flock -n /home/ubuntu/.ascon/liq-watch.lock env \
  AGENT_PRIVATE_KEY="$ASCON_AT_AGENT_PRIVATE_KEY" \
  NONCE_DIR=/home/ubuntu/.ascon/state/nonce \
  RPC_URL="${RPC_URL:-http://127.0.0.1:8547}" \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  LIQ_WATCH_ENABLED="${LIQ_WATCH_ENABLED:-1}" \
  LIQ_POLL_MS=500 \
  LIQ_MIN_COVER_USDC=100 \
  LIQ_WARN_HF=1.1 \
  LIQ_FEE_CAP_WEI=5000000000 \
  LIQ_PRIORITY_BID_WEI=5000000000 \
  LIQ_APPROVE_USDC=100000 \
  LIQ_LOG_PATH=/home/ubuntu/.ascon/liq-watch.jsonl \
  npx tsx example/agents/band-taker/liquidation-watch.ts >>/home/ubuntu/.ascon/liq-watch.out 2>&1
