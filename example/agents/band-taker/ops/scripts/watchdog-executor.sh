#!/usr/bin/env bash
# Standalone executor-runner watchdog (the running supervise-at.sh predates its
# executor watchdog). Relaunches run-executor2.sh when the runner process dies.
# Paths are deployment-specific (ops box convention: /home/ubuntu/.ascon; see ops/README.md).
LOG=/home/ubuntu/.ascon/watchdog-executor.log
while true; do
  if ! pgrep -f "executor-runner.ts" >/dev/null; then
    echo "[$(date -Is)] executor-runner start" >>"$LOG"
    /home/ubuntu/.ascon/run-executor2.sh >>"$LOG" 2>&1
  fi
  sleep 15
done
