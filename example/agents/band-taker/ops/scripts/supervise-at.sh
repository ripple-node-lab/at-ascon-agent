#!/usr/bin/env bash
# Keep run-at.sh alive: restart on exit, refetch manifest each round
# (operator coordinator restarts change contract addresses).
# Paths are deployment-specific (ops box convention: /home/ubuntu/.ascon; see ops/README.md).
ASCON_DIR=/home/ubuntu/.ascon
LOG="$ASCON_DIR/supervisor.log"
MANIFEST_URL=https://ascon-dash.nyx.foundation/runs/manifest.json
BACKOFF=15

echo "[$(date -Is)] supervisor start (pid $$)" >>"$LOG"

# executor-runner watchdog: restart on exit
(
  while true; do
    if ! pgrep -f "executor-runner.ts" >/dev/null; then
      echo "[$(date -Is)] executor-runner start" >>"$LOG"
      "$ASCON_DIR/run-executor.sh" >>"$LOG" 2>&1
    fi
    sleep "$BACKOFF"
  done
) &

# band-taker staleness watchdog (viem RPC read hangs): kill a bot whose
# decision log goes >120s quiet; this supervisor relaunches after BACKOFF.
if ! pgrep -f 'stale-watch-at\.sh' >/dev/null; then
  echo "[$(date -Is)] staleness watchdog start" >>"$LOG"
  setsid nohup "$ASCON_DIR/stale-watch-at.sh" </dev/null >>"$LOG" 2>&1 &
fi

while true; do
  if curl -fsS -m 15 -o "$ASCON_DIR/manifest.json.new" "$MANIFEST_URL" \
     && python3 -c "import json;json.load(open('$ASCON_DIR/manifest.json.new'))" 2>/dev/null; then
    mv "$ASCON_DIR/manifest.json.new" "$ASCON_DIR/manifest.json"
  else
    rm -f "$ASCON_DIR/manifest.json.new"
    echo "[$(date -Is)] manifest refetch failed; keeping previous" >>"$LOG"
  fi

  echo "[$(date -Is)] bot start" >>"$LOG"
  "$ASCON_DIR/run-at.sh" >>"$LOG" 2>&1
  rc=$?
  echo "[$(date -Is)] bot exited rc=$rc; restart in ${BACKOFF}s" >>"$LOG"
  sleep "$BACKOFF"
done
