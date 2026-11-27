#!/usr/bin/env bash
export PATH="$PATH:$(echo /opt/hostedtoolcache/node/*/*/bin | tr ' ' ':')"
# lane-float-manager.sh — keep lane EOAs at their trading float from the
# scored `at` wallet while the period is live, then forward everything back
# once the period's end block is near (issues #139 / #140).
#
# On a production epoch the organizers fund ONLY the registered `at`
# address, and the scorer reads ONLY that wallet (+ venue-attributed value)
# at the final boundary — lane-held balances count as 0. So:
#   early blocks : top each lane up to its float      (#139)
#   bn >= END-M  : sweep tokens + ETH back to `at`    (#140)
#
# Runs as a watchdog lane (one instance, exits 0 after forwarding so the
# next period's launch redistributes), or once via LANE_FLOAT_ONCE=1.
#
# Env knobs:
#   PERIOD_END_BLOCK           manifest period end — gen-lane-env.sh emits it;
#                              0/unset = never forward (devnet-style top-up only)
#   PERIOD_END_TS              wall-clock end (unix) for time-bounded periods —
#                              a period can end on its clock before END_BLOCK
#   FORWARD_BEFORE_END_BLOCKS  start forwarding this many blocks early (def 24)
#   PERIOD_BLOCK_SEC           seconds per block for the time-margin calc (def 2)
#   LANE_FLOAT_POLL_SEC        loop period far from the end (def 120)
#   LANE_FLOAT_END_POLL_SEC    loop period inside/near the forwarding window (def 30)
#   USDC_FLOAT / WETH_FLOAT    default floats; FLOAT_USDC_<LANE> overrides per lane
#                              (LP has wider defaults below — its float is the
#                              maker lane's trading principal, not just clip inventory)
#   LANE_MIN_ETH_WEI           gas floor each lane is topped to (def 0.02 ETH —
#                              lanes halt sends below their own 0.01 ETH floor,
#                              so a smaller top-up leaves a lane unable to act)
#   FORWARD_KEEP_ETH_WEI       ETH left on a lane after forwarding (def 0.0002)
#   SWEEP_SCRIPT               token sweep step (def sibling sweep-lanes-to-at.sh;
#                              SWEEP_EXTRA_TOKENS in the env sweeps every listed
#                              token, not just USDC/WETH)
#   ATOMIC_EXECUTOR_ADDRESS    when set, each poll re-approves maxUint256 of the
#                              EXEC_GUARD_TOKENS (def USDC+WETH) from `at` to this
#                              executor if allowance drops below EXEC_ALLOW_FLOOR
#                              (def 1e30) — the ArbExecutor pulls via transferFrom,
#                              so a chain reset/redeploy that drops the standing
#                              approve turns every atomic send into an
#                              estimateGas "transferFrom" revert (seen 2026-11-03)
set -uo pipefail
ASCON_DIR="${ASCON_DIR:-/home/ubuntu/.ascon}"
cd "$ASCON_DIR"
[ -f ./.env ] && { set -a; . ./.env; set +a; }

RPC="${ERIS_RPC_URL:-${RPC_URL:-https://ascon-rpc.nyx.foundation/}}"
USDC="${USDC_ADDRESS:-0x04370d7F67549867eB93427B453FF5F6ceb0A27A}"
WETH="${WETH_ADDRESS:-0x4806ddDB48da9285EED230C907075861a50A75f4}"
AT="${AT_AGENT_ADDRESS:-0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba}"
AT_KEY="${ASCON_AT_AGENT_PRIVATE_KEY:-}"
SWEEP="${SWEEP_SCRIPT:-$(cd "$(dirname "$0")" && pwd)/sweep-lanes-to-at.sh}"

END_BLOCK="${PERIOD_END_BLOCK:-0}"
END_TS="${PERIOD_END_TS:-0}"
MARGIN="${FORWARD_BEFORE_END_BLOCKS:-24}"
BLOCK_SEC="${PERIOD_BLOCK_SEC:-2}"
POLL="${LANE_FLOAT_POLL_SEC:-120}"
END_POLL="${LANE_FLOAT_END_POLL_SEC:-30}"
# Keep decimal poll periods valid for `sleep` while using integer shell
# arithmetic below. Bash arithmetic rejects "7.5" even though sleep accepts it.
POLL_BLOCK_CEIL=$(awk -v p="$POLL" -v b="$BLOCK_SEC" 'BEGIN{x=(b>0?p/b:0); print x<=0?0:(x==int(x)?int(x):int(x)+1)}')
POLL_SEC_CEIL=$(awk -v p="$POLL" 'BEGIN{x=p+0; print x<=0?0:(x==int(x)?int(x):int(x)+1)}')
USDC_FLOAT_WAS_SET=${USDC_FLOAT+x}
WETH_FLOAT_WAS_SET=${WETH_FLOAT+x}
USDC_FLOAT="${USDC_FLOAT:-400000000}"
WETH_FLOAT="${WETH_FLOAT:-100000000000000000}"
# Liquid LP balances are not scored capital: practice scoring values the
# registered AT wallet plus venue-attributed positions, not idle lane EOAs.
# The maker lane now mints 100% of available legs, and growth top-ups are
# deliberately sent only around a measured resize. Keep only the generic
# operational dust float here; per-lane FLOAT_USDC_LP / FLOAT_WETH_LP still
# override these for a deliberate temporary top-up.
LP_USDC_FLOAT_DEFAULT=400000000          # 400 USDC operational dust float
LP_WETH_FLOAT_DEFAULT=100000000000000000 # 0.1 WETH operational dust float
# The WBTC executor lane needs more than the generic 400-USDC dust float
# when the 2,800-USDC scaled sweep rung is armed: below 2,800 that rung is
# never quoted at all, however strong the spread. 4,000 leaves a small
# residual/profit buffer without committing a full extra rung.
WBTC_USDC_FLOAT_DEFAULT=4000000000        # 4,000 USDC
# An explicit common USDC_FLOAT/WETH_FLOAT still means "all lanes"; the
# LP-specific default only fills the gap when neither the common knob nor
# FLOAT_*_LP was set.
LP_USDC_BASE=$LP_USDC_FLOAT_DEFAULT
LP_WETH_BASE=$LP_WETH_FLOAT_DEFAULT
WBTC_USDC_BASE=$WBTC_USDC_FLOAT_DEFAULT
[ -n "$USDC_FLOAT_WAS_SET" ] && { LP_USDC_BASE=$USDC_FLOAT; WBTC_USDC_BASE=$USDC_FLOAT; }
[ -n "$WETH_FLOAT_WAS_SET" ] && LP_WETH_BASE=$WETH_FLOAT
MIN_ETH="${LANE_MIN_ETH_WEI:-20000000000000000}"
# Top up to a larger hysteresis target once the trigger is hit. Topping back
# to exactly MIN_ETH made routine lane gas use another AT-key send every few
# minutes, and those external sends race the bot's in-process nonce cache.
TARGET_ETH="${LANE_TARGET_ETH_WEI:-40000000000000000}"
ETH_HYSTERESIS="${LANE_ETH_HYSTERESIS_WEI:-20000000000000000}"
KEEP_ETH="${FORWARD_KEEP_ETH_WEI:-200000000000000}"

H1="X-ASCON-Key: $ASCON_RPC_KEY"
H2="CF-Access-Client-Id: $ASCON_CF_ACCESS_CLIENT_ID"
H3="CF-Access-Client-Secret: $ASCON_CF_ACCESS_CLIENT_SECRET"
RPCX=(--rpc-url "$RPC" --rpc-headers "$H1" --rpc-headers "$H2" --rpc-headers "$H3")

ts() { date -u +%FT%TZ; }
bal() { cast call "$2" 'balanceOf(address)(uint256)' "$1" "${RPCX[@]}" 2>/dev/null | awk '{print $1}'; }
eth_bal() { cast balance "$1" "${RPCX[@]}" 2>/dev/null | awk '{print $1}'; }
gt() { awk -v a="$1" -v b="$2" 'function n(x){sub(/^0+/,"",x);return x==""?"0":x} BEGIN{a=n(a);b=n(b);if(length(a)!=length(b))exit !(length(a)>length(b));exit !("x" a > "x" b)}'; }
lt() { awk -v a="$1" -v b="$2" 'function n(x){sub(/^0+/,"",x);return x==""?"0":x} BEGIN{a=n(a);b=n(b);if(length(a)!=length(b))exit !(length(a)<length(b));exit !("x" a < "x" b)}'; }
sub() { awk -v a="$1" -v b="$2" 'function n(x){sub(/^0+/,"",x);return x==""?"0":x} BEGIN{a=n(a);b=n(b);i=length(a);j=length(b);borrow=0;out="";while(i>0||j>0){da=i>0?substr(a,i,1)+0:0;db=j>0?substr(b,j,1)+0:0;d=da-db-borrow;if(d<0){d+=10;borrow=1}else borrow=0;out=d out;i--;j--};sub(/^0+/,"",out);print out==""?"0":out}'; }
add() { awk -v a="$1" -v b="$2" 'function n(x){sub(/^0+/,"",x);return x==""?"0":x} BEGIN{a=n(a);b=n(b);i=length(a);j=length(b);carry=0;out="";while(i>0||j>0){da=i>0?substr(a,i,1)+0:0;db=j>0?substr(b,j,1)+0:0;d=da+db+carry;carry=int(d/10);out=(d%10) out;i--;j--};if(carry)out=carry out;sub(/^0+/,"",out);print out==""?"0":out}'; }
# The refill target must stay above the trigger by the hysteresis width.
# Clamping only to MIN_ETH would both underflow TARGET-MIN and defeat the
# hysteresis when LANE_MIN_ETH_WEI is raised above the default target.
MIN_TARGET_ETH=$(add "$MIN_ETH" "$ETH_HYSTERESIS")
lt "$TARGET_ETH" "$MIN_TARGET_ETH" && TARGET_ETH=$MIN_TARGET_ETH
fvar() { eval "echo \${FLOAT_$1_$2:-$3}"; }

FWD_FAILS=0
# Sends go through send-alloc.ts (the cross-process nonce allocator,
# issue #141) when it is available: cast send seeds from
# eth_getTransactionCount(pending), which races the bot's in-process
# reservations on the shared at EOA and lands "nonce too low" failures on
# whichever side submits second. NONCE_DIR defaults to the shared state
# dir so a standalone launch joins the same counter file; set FLOAT_REPO
# when the script lives outside the repo checkout.
# Export so the helper's sharedNonceAllocator() sees it — an unexported
# assignment never reaches the child's env.
export NONCE_DIR="${NONCE_DIR:-$ASCON_DIR/state/nonce}"
# Normalize to absolute: the send helper cd's into FLOAT_REPO, so a relative
# NONCE_DIR/FLOAT_REPO would resolve differently inside it (splitting the
# shared counter across lanes / breaking the helper path).
mkdir -p "$NONCE_DIR" 2>/dev/null && NONCE_DIR=$(cd "$NONCE_DIR" && pwd)
export NONCE_DIR
FLOAT_REPO=${FLOAT_REPO:-/home/ubuntu/repos/at-ascon-agent}
FLOAT_REPO=$(cd "$FLOAT_REPO" 2>/dev/null && pwd || echo "$FLOAT_REPO")
SEND_ALLOC=$FLOAT_REPO/example/agents/band-taker/ops/scripts/send-alloc.ts
alloc_send() { # key args... — returns 0 when the tx was accepted
  # tsx resolves from node_modules relative to cwd — run inside FLOAT_REPO
  # (launching from ~/.ascon makes `node --import tsx` fail → silent cast fallback)
  AT_SEND_KEY=$1 ERIS_RPC_URL=$RPC \
    ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
    CF_ACCESS_CLIENT_ID=$ASCON_CF_ACCESS_CLIENT_ID \
    CF_ACCESS_CLIENT_SECRET=$ASCON_CF_ACCESS_CLIENT_SECRET \
    bash -c 'cd "$1" && shift && exec node --import tsx "$@"' _ "$FLOAT_REPO" "$SEND_ALLOC" "${@:2}" >/dev/null 2>&1
}
can_alloc() { [ -f "$SEND_ALLOC" ]; }

send_tok() { # token key to amount label
  if can_alloc; then
    # No cast retry here: a helper failure may have been accepted anyway
    # (lost response) — resending the same amount would risk a duplicate
    # top-up, and the next poll retries naturally. alloc-exit=2 marks a
    # possibly-accepted send so the log can tell it from a rejection (1).
    if alloc_send "$2" --token "$1" --to "$3" --amount "$4"; then
      echo "$(ts) send $5 amount=$4"
    else
      rc=$?
      echo "$(ts) FAIL $5 amount=$4 alloc-exit=$rc"
      FWD_FAILS=$((FWD_FAILS+1))
    fi
  elif cast send "$1" 'transfer(address,uint256)' "$3" "$4" --private-key "$2" \
    "${RPCX[@]}" --gas-limit 100000 --gas-price 0.1gwei --priority-gas-price 0.1gwei >/dev/null 2>&1; then
    echo "$(ts) send $5 amount=$4"
  else
    echo "$(ts) FAIL $5 amount=$4"; FWD_FAILS=$((FWD_FAILS+1))
  fi
}
send_eth() { # key to amount label
  if can_alloc; then
    if alloc_send "$1" --to "$2" --value "$3"; then
      echo "$(ts) send $4 wei=$3"
    else
      rc=$?
      echo "$(ts) FAIL $4 wei=$3 alloc-exit=$rc"
      FWD_FAILS=$((FWD_FAILS+1))
    fi
  elif cast send "$2" --value "$3" --private-key "$1" \
    "${RPCX[@]}" --gas-limit 21000 --gas-price 0.1gwei --priority-gas-price 0.1gwei >/dev/null 2>&1; then
    echo "$(ts) send $4 wei=$3"
  else
    echo "$(ts) FAIL $4 wei=$3"; FWD_FAILS=$((FWD_FAILS+1))
  fi
}

MAX_UINT=115792089237316195423570985008687907853269984665640564039457584007913129639935
EXEC_GUARD="${ATOMIC_EXECUTOR_ADDRESS:-}"
EXEC_ALLOW_FLOOR="${EXEC_ALLOW_FLOOR:-1000000000000000000000000000000}" # 1e30

send_call() { # key to data label
  if can_alloc; then
    if alloc_send "$1" --to "$2" --data "$3"; then
      echo "$(ts) send $4"
    else
      rc=$?
      echo "$(ts) FAIL $4 alloc-exit=$rc"
      FWD_FAILS=$((FWD_FAILS+1))
    fi
  else
    echo "$(ts) FAIL $4 no-alloc"
    FWD_FAILS=$((FWD_FAILS+1))
  fi
}

guard_exec_allowance() { # re-approve `at` -> executor when the standing approve is gone
  [ -z "$EXEC_GUARD" ] && return
  [ -z "$AT_KEY" ] && return
  for tok in ${EXEC_GUARD_TOKENS:-"$USDC $WETH"}; do
    a=$(cast call "$tok" 'allowance(address,address)(uint256)' "$AT" "$EXEC_GUARD" "${RPCX[@]}" 2>/dev/null | awk '{print $1}')
    # An empty result means the read failed, not a zero allowance — re-approving
    # on a query error would spam approve txs during RPC hiccups.
    [ -z "$a" ] && continue
    if lt "$a" "$EXEC_ALLOW_FLOOR"; then
      data=$(cast calldata 'approve(address,uint256)' "$EXEC_GUARD" "$MAX_UINT" 2>/dev/null)
      [ -n "$data" ] && send_call "$AT_KEY" "$tok" "$data" "exec-approve tok=$tok"
    fi
  done
}

LANES="LST:${ASCON_LST_AGENT_PRIVATE_KEY:-} WBTC:${ASCON_WBTC_AGENT_PRIVATE_KEY:-} SWEEP:${ASCON_SWEEP_AGENT_PRIVATE_KEY:-} WBTC_SWEEP:${ASCON_WBTC_SWEEP_AGENT_PRIVATE_KEY:-} LP:${ASCON_LP_AGENT_PRIVATE_KEY:-}"

distribute() {
  [ -z "$AT_KEY" ] && { echo "$(ts) no ASCON_AT_AGENT_PRIVATE_KEY — cannot top up floats"; return; }
  for spec in $LANES; do
    name=${spec%%:*}; key=${spec#*:}
    [ -z "$key" ] && continue
    addr=$(cast wallet address --private-key "$key" 2>/dev/null) || continue
    udefault=$USDC_FLOAT
    [ "$name" = LP ] && udefault=$LP_USDC_BASE
    [ "$name" = WBTC ] && udefault=$WBTC_USDC_BASE
    uf=$(fvar USDC "$name" "$udefault")
    u=$(bal "$addr" "$USDC")
    # Empty means the read failed (commonly a gateway rate limit), not a zero
    # balance: treating it as zero duplicates principal top-ups and adds the
    # external AT sends this manager is meant to minimize.
    if [ -z "$u" ]; then
      echo "$(ts) SKIP $name-USDC-float balance-read-failed"
    else
      lt "$u" "$uf" && send_tok "$USDC" "$AT_KEY" "$addr" "$(sub "$uf" "$u")" "$name-USDC-float"
    fi
    wdefault=$WETH_FLOAT
    [ "$name" = LP ] && wdefault=$LP_WETH_BASE
    wf=$(fvar WETH "$name" "$wdefault")
    w=$(bal "$addr" "$WETH")
    if [ -z "$w" ]; then
      echo "$(ts) SKIP $name-WETH-float balance-read-failed"
    else
      lt "$w" "$wf" && send_tok "$WETH" "$AT_KEY" "$addr" "$(sub "$wf" "$w")" "$name-WETH-float"
    fi
    e=$(eth_bal "$addr")
    if [ -z "$e" ]; then
      echo "$(ts) SKIP $name-ETH-float balance-read-failed"
    else
      lt "$e" "$MIN_ETH" && send_eth "$AT_KEY" "$addr" "$(sub "$TARGET_ETH" "$e")" "$name-ETH-float"
    fi
  done
}

forward() {
  # Tokens first (they need gas to send), ETH last with a gas floor.
  SWEEP_DRAIN_ALL=1 USDC_FLOAT=0 WETH_FLOAT=0 bash "$SWEEP" || FWD_FAILS=$((FWD_FAILS+1))
  for spec in $LANES; do
    name=${spec%%:*}; key=${spec#*:}
    [ -z "$key" ] && continue
    addr=$(cast wallet address --private-key "$key" 2>/dev/null) || continue
    e=$(eth_bal "$addr"); e=${e:-0}
    gt "$e" "$KEEP_ETH" && send_eth "$key" "$AT" "$(sub "$e" "$KEEP_ETH")" "$name-ETH-forward"
  done
  echo "$(ts) forwarded: block $bn inside margin of period end (block $END_BLOCK ts $END_TS, fails $FWD_FAILS)"
}

sleep_next_poll() {
  # The long default is only safe while the next poll cannot jump across the
  # forwarding window. Re-enter the old 30s cadence with one long-poll margin
  # to spare, so epoch-end forwarding keeps its original reaction time.
  local secs=$POLL
  if [ "$END_BLOCK" -gt 0 ]; then
    local blocks_left=$((END_BLOCK - bn))
    [ "$blocks_left" -le $((MARGIN + POLL_BLOCK_CEIL + 10)) ] && secs=$END_POLL
  fi
  if [ "$END_TS" -gt 0 ]; then
    local secs_left=$((END_TS - now))
    [ "$secs_left" -le $((MARGIN * BLOCK_SEC + POLL_SEC_CEIL + 20)) ] && secs=$END_POLL
  fi
  sleep "$secs"
}

FWD_FAILS=0
while :; do
  bn=$(cast block-number "${RPCX[@]}" 2>/dev/null) || { echo "$(ts) block-number failed"; sleep "$END_POLL"; continue; }
  now=$(date +%s)
  in_window=0
  [ "$END_BLOCK" -gt 0 ] && [ "$bn" -ge $((END_BLOCK - MARGIN)) ] && in_window=1
  [ "$END_TS" -gt 0 ] && [ "$now" -ge $((END_TS - MARGIN * BLOCK_SEC)) ] && in_window=1
  if [ "$in_window" = 1 ]; then
    # Keep forwarding every poll until the period actually ends: the lanes
    # keep trading inside the margin, so a single pass strands the profits
    # made in the last blocks, and a failed send needs the retry anyway.
    # The atomic lane keeps trading inside the margin, so the allowance
    # guard stays armed until the period actually ends.
    FWD_FAILS=0; guard_exec_allowance; forward
    if { [ "$END_BLOCK" -gt 0 ] && [ "$bn" -ge "$END_BLOCK" ]; } || \
       { [ "$END_TS" -gt 0 ] && [ "$now" -ge "$END_TS" ]; }; then
      echo "$(ts) period end reached, forward done (fails $FWD_FAILS)"
      exit $((FWD_FAILS > 0))
    fi
    # A one-shot invocation still means one pass — looping until the end
    # would hang a cron-launched run and overlap the next invocation's sends
    # on the same lane nonces.
    [ "${LANE_FLOAT_ONCE:-0}" = 1 ] && exit $((FWD_FAILS > 0))
    sleep_next_poll; continue
  fi
  guard_exec_allowance
  distribute
  [ "${LANE_FLOAT_ONCE:-0}" = 1 ] && exit $((FWD_FAILS > 0))
  sleep_next_poll
done
