#!/usr/bin/env bash
# Standalone executor-runner watchdog (the running supervise-at.sh predates its
# executor watchdog). Relaunches run-executor2.sh when the runner process dies.
# Paths are deployment-specific (ops box convention: /home/ubuntu/.ascon; see ops/README.md).
LOG=/home/ubuntu/.ascon/watchdog-executor.log
i=0
while true; do
  if ! pgrep -f "executor-runner.ts" >/dev/null; then
    echo "[$(date -Is)] executor-runner start" >>"$LOG"
    # Background launch — run-executor2.sh execs the runner in the foreground,
    # so a synchronous call here would block this loop (and the fuel guard
    # below) for the runner's whole lifetime.
    /home/ubuntu/.ascon/run-executor2.sh >>"$LOG" 2>&1 &
  fi
  # Fuel guard (~every 2 min): the runtime gasRefill loop needs gas to buy gas,
  # so once ETH falls under one tx it deadlocks. Backstop below 0.005 ETH —
  # runs the committed all-0-gwei recovery (WETH unwrap, then eUSD redeem,
  # then USDC/LST/WBTC -> WETH) from ops/refuel.ts. The runner's own
  # MIN_ETH_WEI floor (0.01 ETH) is the primary layer; this is the net under it.
  i=$((i+1))
  if [ $((i % 8)) -eq 0 ]; then
    bal=$(curl -s --max-time 8 "https://ascon-rpc.nyx.foundation/" -X POST \
      -H "Content-Type: application/json" \
      -H "X-ASCON-Key: ${ASCON_RPC_KEY:-}" \
      -H "CF-Access-Client-Id: ${ASCON_CF_ACCESS_CLIENT_ID:-}" \
      -H "CF-Access-Client-Secret: ${ASCON_CF_ACCESS_CLIENT_SECRET:-}" \
      -d '{"jsonrpc":"2.0","id":1,"method":"eth_getBalance","params":["0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba","latest"]}' \
      | python3 -c 'import sys,json;r=json.load(sys.stdin).get("result");print(int(r,16) if r else "")' 2>/dev/null)
    # empty bal = unreadable RPC (429/error body) — skip this round instead of
    # treating an unknown balance as zero and launching a false refuel
    if [ -n "$bal" ] && [ "$bal" -lt 5000000000000000 ]; then
      echo "[$(date -Is)] fuel-guard: ETH low ($bal wei), running refuel" >>"$LOG"
      (cd /home/ubuntu/repos/at-ascon-agent && \
        ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"${ASCON_RPC_KEY}\"}" \
        AGENT_PRIVATE_KEY="$ASCON_AT_AGENT_PRIVATE_KEY" \
        CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
        CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
        timeout 120 npx tsx example/agents/band-taker/ops/refuel.ts >>"$LOG" 2>&1)
    fi
  fi
  sleep 15
done
