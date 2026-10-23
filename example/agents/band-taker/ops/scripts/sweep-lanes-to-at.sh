#!/usr/bin/env bash
export PATH="$PATH:$(echo /opt/hostedtoolcache/node/*/*/bin | tr ' ' ':')"
# Sweep lane EOAs' excess USDC/WETH to the scored `at` wallet, keeping a small
# float per lane. Practice standings score ONLY the registered `at` address at
# each daily boundary (dayHours=24 anchored at the period start, currently
# 12:41 UTC) — lane EOA balances and contract-internal funds count as 0.
# Intended for cron: `15 6,12 * * * $ASCON_DIR/sweep-lanes-to-at.sh >> $ASCON_DIR/sweep-lanes.log 2>&1`
# Lane addresses are derived from the lane keys in .env (ASCON_*_AGENT_PRIVATE_KEY),
# so regenerated EOAs need no edits here.
set -uo pipefail
ASCON_DIR="${ASCON_DIR:-/home/ubuntu/.ascon}"
cd "$ASCON_DIR"
# Secrets may be injected via the environment instead of a file.
[ -f ./.env ] && { set -a; . ./.env; set +a; }

RPC="${ERIS_RPC_URL:-https://ascon-rpc.nyx.foundation/}"
# Token addresses are per-deployment; override via env after a redeploy.
USDC="${USDC_ADDRESS:-0x04370d7F67549867eB93427B453FF5F6ceb0A27A}"
WETH="${WETH_ADDRESS:-0x4806ddDB48da9285EED230C907075861a50A75f4}"
AT="${AT_AGENT_ADDRESS:-0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba}"
# Floats must cover each lane's trading principal (sweep lanes size up to
# ~3,200 USDC, the LST lane keeps >=0.1 WETH for its carry leg).
USDC_FLOAT="${USDC_FLOAT:-400000000}"         # keep 400 USDC per lane
WETH_FLOAT="${WETH_FLOAT:-100000000000000000}" # keep 0.1 WETH per lane

H1="X-ASCON-Key: $ASCON_RPC_KEY"
H2="CF-Access-Client-Id: $ASCON_CF_ACCESS_CLIENT_ID"
H3="CF-Access-Client-Secret: $ASCON_CF_ACCESS_CLIENT_SECRET"

bal() { cast call "$2" 'balanceOf(address)(uint256)' "$1" --rpc-url "$RPC" --rpc-headers "$H1" --rpc-headers "$H2" --rpc-headers "$H3" 2>/dev/null | awk '{print $1}'; }
xfer() { # token key amount name
  cast send "$1" 'transfer(address,uint256)' "$AT" "$3" --private-key "$2" \
    --rpc-url "$RPC" --rpc-headers "$H1" --rpc-headers "$H2" --rpc-headers "$H3" \
    --gas-limit 100000 --gas-price 0.1gwei --priority-gas-price 0.1gwei >/dev/null 2>&1 \
    && echo "$(date -u +%FT%TZ) swept $4 amount=$3" || echo "$(date -u +%FT%TZ) FAIL $4 amount=$3"
}

# bash arithmetic is int64: wei amounts past ~9.2e18 overflow, so compare in
# awk (float64 precision is exact below 2^53, far above any lane balance).
gt() { awk -v a="$1" -v b="$2" 'BEGIN{exit !(a>b)}'; }
sub() { awk -v a="$1" -v b="$2" 'BEGIN{printf "%.0f", a-b}'; }

for spec in "LST:${ASCON_LST_AGENT_PRIVATE_KEY:-}" "WBTC:${ASCON_WBTC_AGENT_PRIVATE_KEY:-}" "SWEEP:${ASCON_SWEEP_AGENT_PRIVATE_KEY:-}" "WBTC_SWEEP:${ASCON_WBTC_SWEEP_AGENT_PRIVATE_KEY:-}" "LP:${ASCON_LP_AGENT_PRIVATE_KEY:-}"; do
  name=${spec%%:*}; key=${spec#*:}
  [ -z "$key" ] && continue
  addr=$(cast wallet address --private-key "$key" 2>/dev/null) || { echo "$(date -u +%FT%TZ) FAIL $name key->addr"; continue; }
  u=$(bal "$addr" "$USDC"); u=${u:-0}
  gt "$u" "$USDC_FLOAT" && xfer "$USDC" "$key" "$(sub "$u" "$USDC_FLOAT")" "$name-USDC"
  w=$(bal "$addr" "$WETH"); w=${w:-0}
  gt "$w" "$WETH_FLOAT" && xfer "$WETH" "$key" "$(sub "$w" "$WETH_FLOAT")" "$name-WETH"
done
exit 0
