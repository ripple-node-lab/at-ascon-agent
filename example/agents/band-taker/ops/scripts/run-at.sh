#!/usr/bin/env bash
# Run agent `at` (band-taker, FROZEN) against the ASCON practice devnet.
# Secrets arrive as ASCON_* env vars injected by the Devin session.
# Paths are deployment-specific (ops box convention: /home/ubuntu/.ascon; see ops/README.md).
set -euo pipefail

REPO=/home/ubuntu/repos/at-ascon-agent
ASCON_DIR=/home/ubuntu/.ascon
cd "$REPO"

: "${ASCON_AT_AGENT_PRIVATE_KEY:?missing}" "${ASCON_RPC_KEY:?missing}" \
  "${ASCON_CF_ACCESS_CLIENT_ID:?missing}" "${ASCON_CF_ACCESS_CLIENT_SECRET:?missing}"

# BAND_SELL_MIN_FAIR_BPS=100: the sell probe (0.1 base) must clear fair+1% —
# absorbs the 75bps slippage window plus probe-vs-size impact so larger fills
# cannot land under fair (Devin Review mitigation, PR #57).
exec env \
  ERIS_MANIFEST="$ASCON_DIR/manifest.json" \
  ERIS_CONFIG=config/practice.yaml \
  ERIS_AGENT_ID=at \
  ERIS_AGENT_DIR=example/agents/band-taker \
  BAND_MAX_USDC=3000 \
  BAND_MIN_BPS=100 \
  BAND_FEE_CAP_GWEI=0.5 \
  BAND_SELL_MIN_FAIR_BPS=100 \
  ERIS_AGENT_PRIVATE_KEY="$ASCON_AT_AGENT_PRIVATE_KEY" \
  ERIS_RUN_DIR="$ASCON_DIR/devnet-logs" \
  ERIS_AGENT_FROZEN=1 \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  node --import tsx example/agents/runtime/bot.ts
