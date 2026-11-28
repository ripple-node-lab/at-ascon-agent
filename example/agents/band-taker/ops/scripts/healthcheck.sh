#!/usr/bin/env bash
# One-shot liveness check + self-heal for the `at` devnet bot.
# Prints a single status line; exit 0 always (monitoring loop reads the line).
# Paths are deployment-specific (ops box convention: /home/ubuntu/.ascon; see ops/README.md).
ASCON_DIR=/home/ubuntu/.ascon
JLOG="$ASCON_DIR/devnet-logs/agents/at.jsonl"
action="alive"

BPID=$(pgrep -f 'example/agents/(at-runtime|runtime)/bot\.ts' | head -1)

# 1. bot alive but wrong env -> kill so supervisor relaunches with current run-at.sh
if [ -n "$BPID" ]; then
  if ! tr '\0' '\n' </proc/"$BPID"/environ 2>/dev/null | grep -q 'ERIS_AGENT_DIR=example/agents/band-taker' \
     || ! tr '\0' '\n' </proc/"$BPID"/environ 2>/dev/null | grep -q 'ERIS_AGENT_FROZEN=1'; then
    kill "$BPID" 2>/dev/null
    action="killed-bot-wrong-env"
  fi
fi

# 2. decision log stale (>120s without a new line) -> bot hung; kill to force restart
#    ...unless the log hit the 64 MiB cap (runtime/agentLog.ts writes
#    log_cap_reached then goes silent, even across restarts). A capped log is
#    stale forever while the bot is healthy -> rotate it and restart the bot so
#    a fresh process reseeds the byte accounting. Without this branch the
#    stale-kill would loop on a healthy bot every check.
if [ -f "$JLOG" ]; then
  last_ts=$(tail -1 "$JLOG" | python3 -c "import sys,json,datetime;
try: print(datetime.datetime.fromisoformat(json.loads(sys.stdin.read())['ts'].replace('Z','+00:00')).timestamp())
except Exception: print(0)")
  now_ts=$(date +%s)
  age=$(python3 -c "print($now_ts-$last_ts)")
  if python3 -c "import sys;sys.exit(0 if $age>120 else 1)"; then
    maxb="${ERIS_MAX_LOG_BYTES:-67108864}"
    size=$(stat -c %s "$JLOG" 2>/dev/null || echo 0)
    if [ "$size" -ge "$maxb" ]; then
      mv "$JLOG" "$JLOG.$(date +%s).bak"
      [ -n "$BPID" ] && kill "$BPID" 2>/dev/null
      action="rotated-capped-log"
    else
      [ -n "$BPID" ] && kill -9 "$BPID" 2>/dev/null
      action="killed-bot-stale-${age}s"
    fi
  fi
else
  action="no-decision-log"
fi

# 3. supervisor missing -> relaunch detached
if ! pgrep -f 'supervise-at\.sh' >/dev/null; then
  cd "$ASCON_DIR" && setsid nohup ./supervise-at.sh </dev/null >/dev/null 2>&1 &
  action="relaunched-supervisor"
fi

# status line: action | last decision round/reason | restart count today
restarts=$(grep -c 'bot exited' "$ASCON_DIR/supervisor.log" 2>/dev/null || echo 0)
last=$(tail -1 "$JLOG" 2>/dev/null | python3 -c "import sys,json;
try:
 d=json.loads(sys.stdin.read());print(d.get('round','?'),(d.get('action') or {}).get('reason') or (d.get('action') or {}).get('type') or d.get('event','?'),d.get('ts','?')[11:19])
except Exception: print('?')")
# eUSD buy-side discount watch: get_dy(USDC->eUSD, 1 USDC). Positive bps = eUSD below
# par; the redemption-arb edge opens around +110bps (56bps fee + exit + safety).
eusd=$(curl -s --max-time 8 "https://ascon-rpc.nyx.foundation/" \
  -H 'content-type: application/json' \
  -H "X-ASCON-Key: ${ASCON_RPC_KEY:-}" \
  -H "CF-Access-Client-Id: ${ASCON_CF_ACCESS_CLIENT_ID:-}" \
  -H "CF-Access-Client-Secret: ${ASCON_CF_ACCESS_CLIENT_SECRET:-}" \
  -d "$(python3 -c 'import json; d="0x5e0d443f"+format(1,"064x")+format(0,"064x")+format(1000000,"064x"); print(json.dumps({"jsonrpc":"2.0","id":1,"method":"eth_call","params":[{"to":"0x5FD31a558e0A3c51fE1F18F5F2045bcEFda04d25","data":d},"latest"]}))')" 2>/dev/null | python3 -c "import sys,json;
try:
 r=json.loads(sys.stdin.read())['result']; dy=int(r,16)
 buy_px=1e18/dy if dy>0 else 9e9
 print(f'{(1-buy_px)*1e4:+.0f}bps')
except Exception: print('?')")
trove=$(/home/ubuntu/.ascon/trove-check.sh 2>/dev/null || echo 'icr=?')
hf=$(/home/ubuntu/.ascon/hf-check.sh 2>/dev/null || echo 'hf=?')
echo "$action | last=$last | exits_total=$restarts | eusd=$eusd | $trove | $hf"
