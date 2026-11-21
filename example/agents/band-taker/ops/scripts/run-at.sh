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
# In-flight coordination knobs (defaults shown for ops tuning):
#   BAND_SELL_FILL_BPS=9300 — the sell leg claims <=93% of the ESTIMATED new-buy
#     output, leaving margin for the 75bps minOut slack plus quote drift so the
#     leg never reverts on a fill that came in light.
#   BAND_PENDING_BLOCKS=3 — in-window dedup window for a sent leg's reserved
#     outflows (inbound side; landing detection settles on balance movement
#     any round).
#   BAND_SETTLE_BLOCKS=15 — an unmoved pending send is judged a miss and its
#     reservation released only after this many blocks. Mempool latency can
#     exceed 3 blocks; releasing earlier let late-landing sends be
#     double-spent (the devnet insufficient-balance/STF revert bursts).
#   BAND_FAIL_TRIP=3 / BAND_FAIL_MUTE_BLOCKS=60 — sends that expire with no
#     movement on their spend token's balance count as misses; this many
#     consecutive misses mute the venue pair for this many blocks instead of
#     retrying into the same revert.
#
# Thin-band micro-arb tier (opt-in, OFF by default). The MICRO_ARB_* envs
# below forward ambient overrides: `MICRO_ARB_ENABLED=1 ./run-at.sh` (or edit
# the :-defaults) enables it. When no pair clears BAND_MIN_BPS the same
# fee/impact-inclusive quotes are re-scored against MICRO_ARB_MIN_BPS; a send
# must still beat gas cost x (1+MARGIN) plus the retained slice's mark loss,
# and is capped per 100-block window so dead markets don't bleed gas.
# MICRO_ARB_ADAPTIVE=1 scales that volume by observed quality: the cap steps
# up when margin-qualified sends are shed by the rate limit (hard ceiling
# ADAPT_MAX_PER_100BLK), decays back in dead windows, sizing goes
# profit-proportional (PROFIT_SIZE_MULT), and FAIL_TRIP consecutive misses
# mute the tier for MUTE_BLOCKS. Adaptive OFF keeps the fixed behavior.
exec env \
  ERIS_MANIFEST="$ASCON_DIR/manifest.json" \
  ERIS_CONFIG=config/practice.yaml \
  ERIS_AGENT_ID=at \
  ERIS_AGENT_DIR=example/agents/band-taker \
  PENDING_LEGS_PATH=/home/ubuntu/.ascon/state/pending-legs.json \
  BAND_MAX_USDC=3000 \
  BAND_MIN_BPS=100 \
  BAND_FEE_CAP_GWEI=0.5 \
  BAND_SELL_MIN_FAIR_BPS=100 \
  BAND_SELL_FILL_BPS=9300 \
  BAND_PENDING_BLOCKS=3 \
  BAND_SETTLE_BLOCKS="${BAND_SETTLE_BLOCKS:-15}" \
  BAND_FAIL_TRIP=3 \
  BAND_FAIL_MUTE_BLOCKS=60 \
  MICRO_ARB_ENABLED="${MICRO_ARB_ENABLED:-0}" \
  MICRO_ARB_MIN_BPS="${MICRO_ARB_MIN_BPS:-30}" \
  MICRO_ARB_SIZE_BPS="${MICRO_ARB_SIZE_BPS:-5000}" \
  MICRO_ARB_MAX_USDC="${MICRO_ARB_MAX_USDC:-500}" \
  MICRO_ARB_MARGIN_BPS="${MICRO_ARB_MARGIN_BPS:-2000}" \
  MICRO_ARB_MAX_PER_100BLK="${MICRO_ARB_MAX_PER_100BLK:-4}" \
  MICRO_ARB_ADAPTIVE="${MICRO_ARB_ADAPTIVE:-0}" \
  MICRO_ARB_ADAPT_MAX_PER_100BLK="${MICRO_ARB_ADAPT_MAX_PER_100BLK:-12}" \
  MICRO_ARB_ADAPT_STEP_SKIPS="${MICRO_ARB_ADAPT_STEP_SKIPS:-2}" \
  MICRO_ARB_ADAPT_DECAY_BLOCKS="${MICRO_ARB_ADAPT_DECAY_BLOCKS:-50}" \
  MICRO_ARB_ADAPT_DOWN_REJECTS="${MICRO_ARB_ADAPT_DOWN_REJECTS:-3}" \
  MICRO_ARB_PROFIT_SIZE_MULT="${MICRO_ARB_PROFIT_SIZE_MULT:-100}" \
  MICRO_ARB_SIZE_FLOOR_USDC="${MICRO_ARB_SIZE_FLOOR_USDC:-25}" \
  MICRO_ARB_FAIL_TRIP="${MICRO_ARB_FAIL_TRIP:-3}" \
  MICRO_ARB_MUTE_BLOCKS="${MICRO_ARB_MUTE_BLOCKS:-60}" \
  ATOMIC_BAND_ENABLED="${ATOMIC_BAND_ENABLED:-0}" \
  ATOMIC_EXECUTOR_ADDRESS="${ATOMIC_EXECUTOR_ADDRESS:-}" \
  ATOMIC_BAND_MIN_PROFIT_USDC="${ATOMIC_BAND_MIN_PROFIT_USDC:-0}" \
  ATOMIC_MIN_EST_USD="${ATOMIC_MIN_EST_USD:-50}" \
  ERIS_AGENT_PRIVATE_KEY="$ASCON_AT_AGENT_PRIVATE_KEY" \
  ERIS_RUN_DIR="$ASCON_DIR/devnet-logs" \
  ERIS_AGENT_FROZEN=1 \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  node --import tsx example/agents/runtime/bot.ts
