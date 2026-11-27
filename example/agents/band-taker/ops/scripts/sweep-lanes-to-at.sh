#!/usr/bin/env bash
export PATH="$PATH:$(echo /opt/hostedtoolcache/node/*/*/bin | tr ' ' ':')"
# Sweep lane EOAs' excess USDC/WETH to the scored `at` wallet, keeping a small
# float per lane. Practice standings score ONLY the registered `at` address at
# each daily boundary (dayHours=24 anchored at the period start, currently
# 12:41 UTC) — lane EOA balances and contract-internal funds count as 0.
# Intended for cron: `15 6,12 * * * $ASCON_DIR/sweep-lanes-to-at.sh >> $ASCON_DIR/sweep-lanes.log 2>&1`
# Lane addresses are derived from the lane keys in .env (ASCON_*_AGENT_PRIVATE_KEY),
# so regenerated EOAs need no edits here.
#
# SWEEP_EXTRA_TOKENS="WBTC:0xAddr LST:0xAddr ..." sweeps each listed token in
# FULL (float 0) — lanes holding non-USDC/WETH assets (WBTC lane, LST carry)
# would otherwise leave them out of the scored wallet. gen-lane-env.sh emits
# this list from the manifest. Exits nonzero when any transfer failed so the
# caller (lane-float-manager) can retry instead of reporting a clean forward.
set -uo pipefail
ASCON_DIR="${ASCON_DIR:-/home/ubuntu/.ascon}"
cd "$ASCON_DIR"
# Secrets may be injected via the environment instead of a file.
[ -f ./.env ] && { set -a; . ./.env; set +a; }

RPC="${ERIS_RPC_URL:-${RPC_URL:-https://ascon-rpc.nyx.foundation/}}"
# Token addresses are per-deployment; override via env after a redeploy.
USDC="${USDC_ADDRESS:-0x04370d7F67549867eB93427B453FF5F6ceb0A27A}"
WETH="${WETH_ADDRESS:-0x4806ddDB48da9285EED230C907075861a50A75f4}"
AT="${AT_AGENT_ADDRESS:-0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba}"
# Floats must cover each lane's trading principal (sweep lanes size up to
# ~2,800 USDC, the LST lane keeps >=0.1 WETH for its carry leg). LP keeps
# only the same dust float by default because larger idle lane balances are
# unscored; deliberate resize top-ups must match lane-float-manager.sh.
USDC_FLOAT_WAS_SET=${USDC_FLOAT+x}
WETH_FLOAT_WAS_SET=${WETH_FLOAT+x}
USDC_FLOAT="${USDC_FLOAT:-400000000}"         # keep 400 USDC per lane
WETH_FLOAT="${WETH_FLOAT:-100000000000000000}" # keep 0.1 WETH per lane
# Liquid LP balances are not scored capital: practice scoring values the
# registered AT wallet plus venue-attributed positions, not idle lane EOAs.
# The maker lane now mints 100% of available legs, and growth top-ups are
# deliberately sent only around a measured resize. Keep only the generic
# operational dust float here; per-lane FLOAT_USDC_LP / FLOAT_WETH_LP still
# override these for a deliberate temporary top-up.
LP_USDC_FLOAT_DEFAULT=400000000          # 400 USDC operational dust float
LP_WETH_FLOAT_DEFAULT=100000000000000000 # 0.1 WETH operational dust float
WBTC_USDC_FLOAT_DEFAULT=4000000000        # 4,000 USDC scaled-sweep principal
# Match lane-float-manager: an explicit common float means all lanes; the
# LP-specific default applies only when neither it nor FLOAT_*_LP was set.
LP_USDC_BASE=$LP_USDC_FLOAT_DEFAULT
LP_WETH_BASE=$LP_WETH_FLOAT_DEFAULT
WBTC_USDC_BASE=$WBTC_USDC_FLOAT_DEFAULT
[ -n "$USDC_FLOAT_WAS_SET" ] && { LP_USDC_BASE=$USDC_FLOAT; WBTC_USDC_BASE=$USDC_FLOAT; }
[ -n "$WETH_FLOAT_WAS_SET" ] && LP_WETH_BASE=$WETH_FLOAT

H1="X-ASCON-Key: $ASCON_RPC_KEY"
H2="CF-Access-Client-Id: $ASCON_CF_ACCESS_CLIENT_ID"
H3="CF-Access-Client-Secret: $ASCON_CF_ACCESS_CLIENT_SECRET"

bal() { cast call "$2" 'balanceOf(address)(uint256)' "$1" --rpc-url "$RPC" --rpc-headers "$H1" --rpc-headers "$H2" --rpc-headers "$H3" 2>/dev/null | awk '{print $1}'; }

# Same nonce-alloc routing as lane-float-manager.sh (issue #141): these
# epoch-end sweeps send on lane EOAs that executor lanes also send on, and
# the at-bound amounts are scored — a "nonce too low" failure here is a
# scoring miss, not just a retry. No cast retry after a helper failure: an
# ambiguous response may have been accepted, and the caller already retries.
# Export so the helper's sharedNonceAllocator() sees it.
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

xfer() { # token key amount name
  # alloc-exit=2 marks a possibly-accepted send so the log can tell it from
  # a clean rejection (1) — a resend of either risks a duplicate sweep.
  if can_alloc; then
    if alloc_send "$2" --token "$1" --to "$AT" --amount "$3"; then
      echo "$(date -u +%FT%TZ) swept $4 amount=$3"
    else
      rc=$?
      echo "$(date -u +%FT%TZ) FAIL $4 amount=$3 alloc-exit=$rc"
      return 1
    fi
  elif cast send "$1" 'transfer(address,uint256)' "$AT" "$3" --private-key "$2" \
    --rpc-url "$RPC" --rpc-headers "$H1" --rpc-headers "$H2" --rpc-headers "$H3" \
    --gas-limit 100000 --gas-price 0.1gwei --priority-gas-price 0.1gwei >/dev/null 2>&1; then
    echo "$(date -u +%FT%TZ) swept $4 amount=$3"
  else
    echo "$(date -u +%FT%TZ) FAIL $4 amount=$3"; return 1
  fi
}

# bash arithmetic is int64 and awk arithmetic is float64 — both corrupt
# wei-scale integers (the stage-four LP float is already ~1e18). Compare
# equal-length decimal strings lexicographically and subtract digit-wise so
# every uint256-sized balance remains exact without another runtime.
gt() { awk -v a="$1" -v b="$2" 'function n(x){sub(/^0+/,"",x);return x==""?"0":x} BEGIN{a=n(a);b=n(b);if(length(a)!=length(b))exit !(length(a)>length(b));exit !("x" a > "x" b)}'; }
sub() { awk -v a="$1" -v b="$2" 'function n(x){sub(/^0+/,"",x);return x==""?"0":x} BEGIN{a=n(a);b=n(b);i=length(a);j=length(b);borrow=0;out="";while(i>0||j>0){da=i>0?substr(a,i,1)+0:0;db=j>0?substr(b,j,1)+0:0;d=da-db-borrow;if(d<0){d+=10;borrow=1}else borrow=0;out=d out;i--;j--};sub(/^0+/,"",out);print out==""?"0":out}'; }

# Period-end full drain (lane-float-manager forward() exports both floats = 0)
# overrides the MOMENTUM protections below: principal and open positions all
# return to the scored AT wallet.
DRAIN_ALL=${SWEEP_DRAIN_ALL:-0}
[ "$USDC_FLOAT" = "0" ] && [ "$WETH_FLOAT" = "0" ] && DRAIN_ALL=1

FAILS=0
for spec in "LST:${ASCON_LST_AGENT_PRIVATE_KEY:-}" "WBTC:${ASCON_WBTC_AGENT_PRIVATE_KEY:-}" "SWEEP:${ASCON_SWEEP_AGENT_PRIVATE_KEY:-}" "WBTC_SWEEP:${ASCON_WBTC_SWEEP_AGENT_PRIVATE_KEY:-}" "LP:${ASCON_LP_AGENT_PRIVATE_KEY:-}" "MOMENTUM:${ASCON_MOMENTUM_PRIVATE_KEY:-}" "BETA:${ASCON_BETA_PRIVATE_KEY:-}"; do
  name=${spec%%:*}; key=${spec#*:}
  [ -z "$key" ] && continue
  addr=$(cast wallet address --private-key "$key" 2>/dev/null) || { echo "$(date -u +%FT%TZ) FAIL $name key->addr"; FAILS=$((FAILS+1)); continue; }
  u=$(bal "$addr" "$USDC"); u=${u:-0}
  ufloat=$USDC_FLOAT
  # BETA's USDC is its trading principal — keep the deployed float,
  # not the generic 400-USDC lane float, or budget-bps sizing collapses to
  # dust clips. BETA is capped near 50k because live entries shrink to at
  # most about 40k by the pool-impact gate. MOMENTUM defaults to no
  # retained float: five measured closes net -$60.02 and the 2026-11-25
  # trailing stop lost $1,678.96, so idle principal returns to AT unless
  # ops deliberately re-arms the lane.
  case $name in
    MOMENTUM) [ "$DRAIN_ALL" = 0 ] && ufloat=${MOMENTUM_SWEEP_USDC_FLOAT:-0} ;;
    BETA)     [ "$DRAIN_ALL" = 0 ] && ufloat=${BETA_SWEEP_USDC_FLOAT:-50000000000} ;;
    LP)       [ "$DRAIN_ALL" = 0 ] && ufloat=${FLOAT_USDC_LP:-$LP_USDC_BASE} ;;
    WBTC)     [ "$DRAIN_ALL" = 0 ] && ufloat=${FLOAT_USDC_WBTC:-$WBTC_USDC_BASE} ;;
  esac
  [ "$DRAIN_ALL" = 1 ] && ufloat=0
  gt "$u" "$ufloat" && { xfer "$USDC" "$key" "$(sub "$u" "$ufloat")" "$name-USDC" || FAILS=$((FAILS+1)); }
  # MOMENTUM/BETA's WETH/WBTC IS its open position — sweep only its USDC
  # profit, never the base token or extras (except on the period-end drain).
  if { [ "$name" != MOMENTUM ] && [ "$name" != BETA ]; } || [ "$DRAIN_ALL" = 1 ]; then
    w=$(bal "$addr" "$WETH"); w=${w:-0}
    wfloat=$WETH_FLOAT
    [ "$name" = LP ] && [ "$DRAIN_ALL" = 0 ] && wfloat=${FLOAT_WETH_LP:-$LP_WETH_BASE}
    [ "$DRAIN_ALL" = 1 ] && wfloat=0
    gt "$w" "$wfloat" && { xfer "$WETH" "$key" "$(sub "$w" "$wfloat")" "$name-WETH" || FAILS=$((FAILS+1)); }
    for spec2 in ${SWEEP_EXTRA_TOKENS:-}; do
      tname=${spec2%%:*}; taddr=${spec2#*:}
      [ -z "$taddr" ] && continue
      x=$(bal "$addr" "$taddr"); x=${x:-0}
      gt "$x" "0" && { xfer "$taddr" "$key" "$x" "$name-$tname" || FAILS=$((FAILS+1)); }
    done
  fi
done
exit $FAILS
