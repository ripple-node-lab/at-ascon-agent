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
set -a; . ./.env; set +a

RPC="${ERIS_RPC_URL:-https://ascon-rpc.nyx.foundation/}"
USDC=0x04370d7F67549867eB93427B453FF5F6ceb0A27A
WETH=0x4806ddDB48da9285EED230C907075861a50A75f4
AT="${AT_AGENT_ADDRESS:-0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba}"
USDC_FLOAT="${USDC_FLOAT:-100000000}"         # keep 100 USDC per lane
WETH_FLOAT="${WETH_FLOAT:-33000000000000000}" # keep 0.033 WETH per lane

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

for spec in "LST:$ASCON_LST_AGENT_PRIVATE_KEY" "WBTC:$ASCON_WBTC_AGENT_PRIVATE_KEY" "SWEEP:$ASCON_SWEEP_AGENT_PRIVATE_KEY" "WBTC_SWEEP:$ASCON_WBTC_SWEEP_AGENT_PRIVATE_KEY"; do
  name=${spec%%:*}; key=${spec#*:}
  [ -z "$key" ] && continue
  addr=$(cast wallet address --private-key "$key" 2>/dev/null) || { echo "$(date -u +%FT%TZ) FAIL $name key->addr"; continue; }
  u=$(bal "$addr" "$USDC"); u=${u:-0}
  (( u > USDC_FLOAT )) && xfer "$USDC" "$key" $((u - USDC_FLOAT)) "$name-USDC"
  w=$(bal "$addr" "$WETH"); w=${w:-0}
  (( w > WETH_FLOAT )) && xfer "$WETH" "$key" $((w - WETH_FLOAT)) "$name-WETH"
done
exit 0
