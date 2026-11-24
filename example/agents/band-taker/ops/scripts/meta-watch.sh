#!/usr/bin/env bash
# Meta-watchdog: VM-local polling that replaces the Devin keepalive automation.
# Every 60s: keep supervise-at.sh / watchdog-executor.sh / stale-watch-at.sh alive,
# verify bot env (ERIS_AGENT_DIR=band-taker, ERIS_AGENT_FROZEN=1), and kill the bot
# if decision logging has stalled (fallback layer under stale-watch-at.sh).
cd /home/ubuntu/.ascon || exit 1
LOG=/home/ubuntu/.ascon/meta-watch.log
AGENTS_LOG=/home/ubuntu/.ascon/devnet-logs/agents/at.jsonl

ts() { date -u +%FT%T+00:00; }

start_with_env() {
  local script=$1
  set -a; . ./.env; set +a
  setsid nohup "$script" </dev/null >/dev/null 2>&1 &
  echo "[$(ts)] meta-watch: relaunched $script" >> "$LOG"
}

while true; do
  pgrep -f 'supervise-at.sh' >/dev/null || start_with_env ./supervise-at.sh
  pgrep -f 'watchdog-executor.sh' >/dev/null || start_with_env ./watchdog-executor.sh
  pgrep -f 'stale-watch-at.sh' >/dev/null || start_with_env ./stale-watch-at.sh

  # Bot env check: kill a bot booted with wrong/missing ERIS vars so the
  # supervisor relaunches it with the current run-at.sh.
  botpid=$(pgrep -f 'runtime/bot\.ts' | head -n1)
  if [ -n "$botpid" ]; then
    envcount=$(tr '\0' '\n' <"/proc/$botpid/environ" 2>/dev/null \
      | grep -cE '^(ERIS_AGENT_DIR=example/agents/band-taker|ERIS_AGENT_FROZEN=1)$')
    if [ "${envcount:-0}" -lt 2 ]; then
      echo "[$(ts)] meta-watch: bot $botpid bad env (count=${envcount:-0}); kill" >> "$LOG"
      kill "$botpid" 2>/dev/null
    fi
  fi

  # Decision-staleness fallback: if last decision >480s and bot proc age >480s,
  # kill it (stale-watch already does this at 120s — this is the safety net).
  if [ -n "$botpid" ] && [ -f "$AGENTS_LOG" ]; then
    last_ts=$(tail -c 200000 "$AGENTS_LOG" 2>/dev/null \
      | grep -aE '"action"|"event":"submit' | tail -n1 \
      | sed -n 's/.*"ts":"\([^"]*\)".*/\1/p')
    last_epoch=$(date -ud "$last_ts" +%s 2>/dev/null || echo 0)
    now_epoch=$(date -u +%s)
    stale=$((now_epoch - last_epoch))
    start_epoch=$(stat -c %Y "/proc/$botpid" 2>/dev/null || echo "$now_epoch")
    age=$((now_epoch - start_epoch))
    if [ "$stale" -gt 480 ] && [ "$age" -gt 480 ]; then
      echo "[$(ts)] meta-watch: decisions stale ${stale}s, bot age ${age}s; kill $botpid" >> "$LOG"
      kill "$botpid" 2>/dev/null
    fi
  fi

  sleep 60
done
