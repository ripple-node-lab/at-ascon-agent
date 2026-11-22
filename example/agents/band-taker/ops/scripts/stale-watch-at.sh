#!/usr/bin/env bash
# band-taker staleness watchdog: viem RPC read failures can hang the decision
# loop for ~10min (observed repeatedly 2026-11-16). Judge staleness by the last
# DECISION line's "ts" — not the file mtime: the mempool thread keeps appending
# "kind":"mempool" events while decide() is hung, which masked stalls for
# ~400s extra per fire. If the last 200KB of at.jsonl holds no decision line
# at all, a bot older than 120s is by definition hung (it decides ~every 5s).
# supervise-at.sh's outer loop relaunches after BACKOFF. Grace: bots younger
# than 120s are left alone so a slow first observation read isn't a hang.
ASCON_DIR=/home/ubuntu/.ascon
LOG="$ASCON_DIR/supervisor.log"
AT_LOG="$ASCON_DIR/devnet-logs/agents/at.jsonl"
STALE_S=240

while true; do
  botpid=$(pgrep -f 'runtime/bot\.ts' | head -1)
  if [ -n "$botpid" ]; then
    start=$(stat -c %Y "/proc/$botpid" 2>/dev/null)
    now=$(date +%s)
    # Liveness = last "action" decision line OR our own send lifecycle event
    # ("event":"submit*"). Both prove the decide loop answered; a hung decide
    # emits neither. Incoming mempool stream events (other agents' txs) use
    # other event names and must NOT count.
    last_ts=$(tail -c 200000 "$AT_LOG" 2>/dev/null \
              | grep -E '"action"|"event":"submit' | tail -1 \
              | sed -E 's/.*"ts":"([^"]+)".*/\1/')
    ref=$(date -d "$last_ts" +%s 2>/dev/null || echo 0)
    # probe: log every check once staleness passes 60s so post-mortems can
    # tell "watchdog loop stalled" from "gate kept passing"
    if [ $((now - ref)) -gt 60 ]; then
      echo "[$(date -Is)] probe: stale=$((now-ref))s age=$((now-start))s ref_ts=$last_ts" >>"$LOG"
    fi
    if [ -n "$start" ] \
       && [ $((now - start)) -gt "$STALE_S" ] && [ $((now - ref)) -gt "$STALE_S" ]; then
      echo "[$(date -Is)] staleness watchdog: last decision $((now-ref))s ago; kill bot $botpid" >>"$LOG"
      kill "$botpid" 2>/dev/null
    fi
  fi
  sleep 15
done
