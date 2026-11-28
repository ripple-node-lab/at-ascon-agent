#!/usr/bin/env bash
export PATH="$PATH:$(echo /opt/hostedtoolcache/node/*/*/bin | tr ' ' ':')"
# Standalone executor-runner watchdog (the running supervise-at.sh predates its
# executor watchdog). Relaunches run-executor2.sh when the runner process dies.
# With LIQ_WATCH_OPS=1 it also relaunches run-liq-watch.sh (the Aave
# liquidation watcher; off by default so merging this file changes nothing on
# ops until the env is set — see ops/README.md "liquidation watcher"), and
# with TROVE_WATCH_OPS=1 run-trove-watch.sh (the Liquity trove liquidation
# watcher — same opt-in default). With EXEC_WBTC_OPS=1 it relaunches
# run-executor-wbtc.sh (the WBTC-scoped second executor-runner instance), and
# with SWEEP_EXEC_OPS=1 run-sweep-executor.sh (the WETH SweepExecutor lane),
# with SWEEP_WBTC_OPS=1 run-sweep-executor-wbtc.sh (the WBTC-scoped
# second sweep instance), and with EXEC_LST_OPS=1 run-executor-lst.sh
# (the LST-only third executor-runner instance) — all opt-in
# (ops/parallel-lanes.md). With EXEC_LP_OPS=1 it relaunches
# run-executor-lp.sh (the LP/maker lane; needs ASCON_LP_AGENT_PRIVATE_KEY and
# LP_LANE_ENABLED=1 to trade — same opt-in default), and with
# EXEC_MOMENTUM_OPS=1 run-executor-momentum.sh (the gap-following momentum
# lane; MOMENTUM_LANE_ENABLED=1 to trade — same opt-in default), and with
# EXEC_BETA_OPS=1 run-executor-beta.sh (the drift-gated beta sleeve — the
# same lane binary on a long anchor; BETA_LANE_ENABLED=1 to trade).
# Also rotates the ops logs before they can hit the runtime's 64 MiB cap
# (log_cap_reached: a capped decision log goes silent, the healthcheck reads
# the silence as a hang, and the stale-kill loops on a healthy bot — the cap
# lives in upstream runtime code we can't touch, so rotation must happen
# first).
# Paths are deployment-specific (ops box convention: /home/ubuntu/.ascon; see ops/README.md).
ASCON_DIR="${ASCON_DIR:-/home/ubuntu/.ascon}"
LOG="$ASCON_DIR/watchdog-executor.log"
LOG_ROTATE_MAX_MB="${LOG_ROTATE_MAX_MB:-50}"
LOG_ROTATE_KEEP="${LOG_ROTATE_KEEP:-3}"
# Non-numeric knob values must not silently disable rotation.
case "$LOG_ROTATE_MAX_MB" in ''|*[!0-9]*) LOG_ROTATE_MAX_MB=50 ;; esac
case "$LOG_ROTATE_KEEP" in ''|*[!0-9]*) LOG_ROTATE_KEEP=3 ;; esac
LOG_ROTATE_MAX_BYTES=$((LOG_ROTATE_MAX_MB * 1048576))

# rotate_if_big <file> <mv|truncate>: archive a file over LOG_ROTATE_MAX_MB as
# <file>.rot-<yyyymmdd-hhmm> (the production naming convention; a second
# rotation inside one minute gets a seconds stamp so it can't overwrite the
# earlier archive), then prune all but the newest LOG_ROTATE_KEEP .rot-*
# generations of that basename. The stamp sorts chronologically, so `sort -r`
# orders newest first.
rotate_if_big() {
  local f="$1" mode="$2" size stamp target old copied now pass
  [ -f "$f" ] || return 1
  size=$(stat -c %s "$f" 2>/dev/null || echo 0)
  [ "$size" -gt "$LOG_ROTATE_MAX_BYTES" ] || return 1
  stamp=$(date +%Y%m%d-%H%M)
  target="$f.rot-$stamp"
  [ -e "$target" ] && target="$f.rot-$(date +%Y%m%d-%H%M%S)"
  if [ "$mode" = mv ]; then
    mv "$f" "$target" || return 1
  else
    # copytruncate: the writer holds `>>` open for its whole lifetime, so an
    # mv would only rename the inode its fd still points at — the archive
    # would keep growing while the live path stayed absent. Copying aside and
    # truncating in place puts the next append at the new EOF instead.
    cp -p "$f" "$target" || return 1
    # Appends that race the copy would land in neither file: re-sync the tail
    # until the source stops growing (bounded passes) so truncation drops at
    # most the bytes still in flight in the final stat->truncate gap. `copied`
    # tracks the archive's own size — an append during tail's read lands in the
    # archive too, and crediting `now` would re-copy those bytes next pass.
    copied=$(stat -c %s "$target" 2>/dev/null || echo "$size")
    pass=0
    while [ "$pass" -lt 5 ]; do
      now=$(stat -c %s "$f" 2>/dev/null || echo 0)
      [ "$now" -le "$copied" ] && break
      tail -c "+$((copied + 1))" "$f" >>"$target" 2>/dev/null || break
      copied=$(stat -c %s "$target" 2>/dev/null || echo "$now")
      pass=$((pass + 1))
    done
    : > "$f"
  fi
  echo "[$(date -Is)] log-rotate: $f -> $target (${size} bytes)" >>"$LOG"
  for old in $(ls -1 "$f".rot-* 2>/dev/null | sort -r | tail -n "+$((LOG_ROTATE_KEEP + 1))"); do
    rm -f -- "$old"
    echo "[$(date -Is)] log-rotate: pruned $old" >>"$LOG"
  done
  return 0
}

# rotate_logs: bound every watched log under the 64 MiB cap so
# log_cap_reached can never fire. Two mechanics because the writers differ:
# the decision JSONLs are appended per write (Node fs.appendFile opens and
# closes each line), so `mv` retires the file and the next write recreates
# it; the runner .out and the supervisor/watchdog streams are held open for a
# writer's lifetime and get copy+truncate. After archiving an agents/*.jsonl
# the bot is restarted: its byte counter and capped latch are in-process
# state, so a fresh file alone would still reach the cap on the old count —
# the supervisor relaunches it in seconds, exactly like the manual fix.
rotate_logs() {
  local f bpid agents_rotated=0
  for f in "$ASCON_DIR"/devnet-logs/agents/*.jsonl \
           "$ASCON_DIR"/executor-runner.jsonl \
           "$ASCON_DIR"/executor-wbtc.jsonl \
           "$ASCON_DIR"/executor-flash.jsonl \
           "$ASCON_DIR"/executor-lst.jsonl \
           "$ASCON_DIR"/executor-lp.jsonl \
           "$ASCON_DIR"/executor-lp-convert.jsonl \
           "$ASCON_DIR"/executor-momentum.jsonl \
           "$ASCON_DIR"/executor-beta.jsonl \
           "$ASCON_DIR"/sweep-runner.jsonl \
           "$ASCON_DIR"/sweep-runner-wbtc.jsonl \
           "$ASCON_DIR"/liq-watch.jsonl \
           "$ASCON_DIR"/trove-watch.jsonl; do
    if rotate_if_big "$f" mv; then
      case "$f" in "$ASCON_DIR"/devnet-logs/agents/*) agents_rotated=1 ;; esac
    fi
  done
  for f in "$ASCON_DIR"/executor-runner.out \
           "$ASCON_DIR"/executor-wbtc.out \
           "$ASCON_DIR"/executor-flash.out \
           "$ASCON_DIR"/executor-lst.out \
           "$ASCON_DIR"/executor-lp.out \
           "$ASCON_DIR"/executor-lp-convert.out \
           "$ASCON_DIR"/executor-momentum.out \
           "$ASCON_DIR"/executor-beta.out \
           "$ASCON_DIR"/sweep-runner.out \
           "$ASCON_DIR"/sweep-runner-wbtc.out \
           "$ASCON_DIR"/liq-watch.out \
           "$ASCON_DIR"/trove-watch.out \
           "$ASCON_DIR"/supervisor.log \
           "$ASCON_DIR"/watchdog-executor.log; do
    rotate_if_big "$f" truncate
  done
  if [ "$agents_rotated" -eq 1 ]; then
    bpid=$(pgrep -f 'example/agents/(at-runtime|runtime)/bot\.ts' | head -1)
    if [ -n "$bpid" ]; then
      kill "$bpid" 2>/dev/null
      echo "[$(date -Is)] log-rotate: restarted bot (pid $bpid) to reseed the runtime's byte counter" >>"$LOG"
    fi
  fi
}

i=0
while true; do
  rotate_logs
  # Two executor-runner instances now share the process name (the WBTC lane
  # is the same executor-runner.ts scoped by ARB_BASES), so pgrep -f can't
  # tell them apart — a live WBTC instance would mask the multi-base lane's
  # death. Gate each lane on its launcher lock instead: run-executor2.sh
  # `exec flock -n`s executor-runner.lock, so the runner holds it for its
  # whole lifetime and a free probe means that lane died. The launcher's own
  # flock still blocks any duplicate spawn during the probe's brief acquire.
  if flock -n "$ASCON_DIR/executor-runner.lock" -c true; then
    echo "[$(date -Is)] executor-runner start" >>"$LOG"
    # Background launch — run-executor2.sh execs the runner in the foreground,
    # so a synchronous call here would block this loop (and the fuel guard
    # below) for the runner's whole lifetime.
    "$ASCON_DIR/run-executor2.sh" >>"$LOG" 2>&1 &
  fi
  # WBTC-scoped second executor-runner instance (opt-in): same lock-probe
  # gate — its lock file is executor-wbtc.lock, disjoint from the main lane's.
  if [ "${EXEC_WBTC_OPS:-0}" = "1" ] && flock -n "$ASCON_DIR/executor-wbtc.lock" -c true; then
    echo "[$(date -Is)] executor-wbtc start" >>"$LOG"
    "$ASCON_DIR/run-executor-wbtc.sh" >>"$LOG" 2>&1 &
  fi
  # LST-only third executor-runner instance (opt-in): same lock-probe gate —
  # its lock file is executor-lst.lock, disjoint from the other two lanes'.
  if [ "${EXEC_LST_OPS:-0}" = "1" ] && flock -n "$ASCON_DIR/executor-lst.lock" -c true; then
    echo "[$(date -Is)] executor-lst start" >>"$LOG"
    "$ASCON_DIR/run-executor-lst.sh" >>"$LOG" 2>&1 &
  fi
  # Flash-only fast band lane (opt-in): disjoint lock and log. It shares the
  # scored AT key/executor contracts but no inventory-bearing scan, so its
  # atomic sends are not delayed behind the main runner's full eval pipeline.
  if [ "${EXEC_FLASH_OPS:-0}" = "1" ] && flock -n "$ASCON_DIR/executor-flash.lock" -c true; then
    echo "[$(date -Is)] executor-flash start" >>"$LOG"
    "$ASCON_DIR/run-executor-flash.sh" >>"$LOG" 2>&1 &
  fi
  # SweepExecutor always-on lane (opt-in): own EOA/contract, its own lock.
  if [ "${SWEEP_EXEC_OPS:-0}" = "1" ] && flock -n "$ASCON_DIR/sweep-runner.lock" -c true; then
    echo "[$(date -Is)] sweep-runner start" >>"$LOG"
    "$ASCON_DIR/run-sweep-executor.sh" >>"$LOG" 2>&1 &
  fi
  # WBTC-scoped second sweep instance (opt-in): same lock-probe gate — its
  # lock file is sweep-runner-wbtc.lock, disjoint from the WETH sweep lane's.
  # Both sweep lanes run the same sweep-runner.ts, so flock (not pgrep) is
  # what tells them apart, exactly like the two executor-runner instances.
  if [ "${SWEEP_WBTC_OPS:-0}" = "1" ] && flock -n "$ASCON_DIR/sweep-runner-wbtc.lock" -c true; then
    echo "[$(date -Is)] sweep-runner-wbtc start" >>"$LOG"
    "$ASCON_DIR/run-sweep-executor-wbtc.sh" >>"$LOG" 2>&1 &
  fi
  # LP/maker lane (opt-in): run-executor-lp.sh execs under executor-lp.lock,
  # so a free lock means the lane died. Needs ASCON_LP_AGENT_PRIVATE_KEY and
  # LP_LANE_ENABLED=1 in the env to actually trade.
  if [ "${EXEC_LP_OPS:-0}" = "1" ] && flock -n "$ASCON_DIR/executor-lp.lock" -c true; then
    echo "[$(date -Is)] executor-lp start" >>"$LOG"
    "$ASCON_DIR/run-executor-lp.sh" >>"$LOG" 2>&1 &
  fi
  # LP inventory converter (opt-in): disjoint lock from the LP manager. It is
  # default-off inside the process; EXEC_LP_CONVERT_OPS=1 only keeps the
  # launcher alive after an operator deliberately enables conversion.
  if [ "${EXEC_LP_CONVERT_OPS:-0}" = "1" ] && flock -n "$ASCON_DIR/executor-lp-convert.lock" -c true; then
    echo "[$(date -Is)] executor-lp-convert start" >>"$LOG"
    "$ASCON_DIR/run-executor-lp-convert.sh" >>"$LOG" 2>&1 &
  fi
  # Gap-following momentum lane (opt-in): same relaunch gate as LP.
  # EXEC_MOMENTUM_OPS=1 opts ops in; MOMENTUM_LANE_ENABLED=0 is the
  # in-process kill switch.
  if [ "${EXEC_MOMENTUM_OPS:-0}" = "1" ] && flock -n "$ASCON_DIR/executor-momentum.lock" -c true; then
    echo "[$(date -Is)] executor-momentum start" >>"$LOG"
    "$ASCON_DIR/run-executor-momentum.sh" >>"$LOG" 2>&1 &
  fi
  # Drift-gated beta sleeve (opt-in): same relaunch gate as the momentum
  # lane, on its own lock file. EXEC_BETA_OPS=1 opts ops in;
  # BETA_LANE_ENABLED=0 is the in-process kill switch.
  if [ "${EXEC_BETA_OPS:-0}" = "1" ] && flock -n "$ASCON_DIR/executor-beta.lock" -c true; then
    echo "[$(date -Is)] executor-beta start" >>"$LOG"
    "$ASCON_DIR/run-executor-beta.sh" >>"$LOG" 2>&1 &
  fi
  # Liquidation watcher (opt-in): same relaunch gate as the runner. The
  # timestamp-derived nonces make this second signer on the shared EOA safe;
  # LIQ_WATCH_OPS=1 opts ops in, LIQ_WATCH_ENABLED=0 inside the process is the
  # in-process kill switch. flock in run-liq-watch.sh blocks duplicate
  # watchers the same way it blocks duplicate runners.
  if [ "${LIQ_WATCH_OPS:-0}" = "1" ] && ! pgrep -f "liquidation-watch.ts" >/dev/null; then
    echo "[$(date -Is)] liquidation-watch start" >>"$LOG"
    "$ASCON_DIR/run-liq-watch.sh" >>"$LOG" 2>&1 &
  fi
  # Trove watcher (opt-in): same relaunch gate as run-liq-watch.sh.
  if [ "${TROVE_WATCH_OPS:-0}" = "1" ] && ! pgrep -f "trove-watch.ts" >/dev/null; then
    echo "[$(date -Is)] trove-watch start" >>"$LOG"
    "$ASCON_DIR/run-trove-watch.sh" >>"$LOG" 2>&1 &
  fi
  # Fuel guard (~every 2 min): the runtime gasRefill loop needs gas to buy gas,
  # so once ETH falls under one tx it deadlocks. Backstop below 0.005 ETH —
  # runs the committed all-0-gwei recovery (WETH unwrap, then eUSD redeem,
  # then USDC/LST/WBTC -> WETH) from ops/refuel.ts. The runner's own
  # MIN_ETH_WEI floor (0.01 ETH) is the primary layer; this is the net under it.
  # Covers every lane EOA, not just AT: each entry is the env var holding the
  # lane's key, and the address is DERIVED from the key (viem) instead of
  # hardcoded so a rotated key can't leave the guard polling a stale address.
  # Pairs whose key env is unset are skipped — an unprovisioned lane simply
  # has no backstop to run. Used to poll only the AT EOA, which left the
  # WBTC/LST/SWEEP lanes with no net under their own fuel guards.
  i=$((i+1))
  if [ $((i % 8)) -eq 0 ]; then
    pairs=$(cd /home/ubuntu/repos/at-ascon-agent && \
      FUEL_EOA_KEYS="ASCON_AT_AGENT_PRIVATE_KEY,ASCON_LST_AGENT_PRIVATE_KEY,ASCON_SWEEP_AGENT_PRIVATE_KEY,ASCON_WBTC_AGENT_PRIVATE_KEY,ASCON_WBTC_SWEEP_AGENT_PRIVATE_KEY,ASCON_LP_AGENT_PRIVATE_KEY,ASCON_MOMENTUM_PRIVATE_KEY,ASCON_BETA_PRIVATE_KEY" \
      timeout 30 npx tsx -e '
        import { privateKeyToAddress } from "viem/accounts";
        for (const v of process.env.FUEL_EOA_KEYS.split(",")) {
          const k = process.env[v];
          if (!k) continue;
          try { console.log(v + " " + privateKeyToAddress(k)); } catch {}
        }' 2>/dev/null)
    while read -r keyvar addr; do
      [ -n "$keyvar" ] && [ -n "$addr" ] || continue
      bal=$(curl -s --max-time 8 "https://ascon-rpc.nyx.foundation/" -X POST \
        -H "Content-Type: application/json" \
        -H "X-ASCON-Key: ${ASCON_RPC_KEY:-}" \
        -H "CF-Access-Client-Id: ${ASCON_CF_ACCESS_CLIENT_ID:-}" \
        -H "CF-Access-Client-Secret: ${ASCON_CF_ACCESS_CLIENT_SECRET:-}" \
        -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getBalance\",\"params\":[\"$addr\",\"latest\"]}" \
        | python3 -c 'import sys,json;r=json.load(sys.stdin).get("result");print(int(r,16) if r else "")' 2>/dev/null)
      # empty bal = unreadable RPC (429/error body) — skip this EOA instead of
      # treating an unknown balance as zero and launching a false refuel.
      # AT gets a higher trigger: the bot pauses sends at MIN_ETH_WEI=0.01, so
      # refuel it as soon as it dips under ~0.011 (it holds enough USDC to
      # self-fund back to REFUEL_TARGET_WEI=0.02). Other lanes keep 0.005.
      thresh=5000000000000000
      [ "$keyvar" = "ASCON_AT_AGENT_PRIVATE_KEY" ] && thresh=11000000000000000
      if [ -n "$bal" ] && [ "$bal" -lt $thresh ]; then
        echo "[$(date -Is)] fuel-guard: ${keyvar} EOA $addr ETH low ($bal wei), running refuel" >>"$LOG"
        (cd /home/ubuntu/repos/at-ascon-agent && \
          ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"${ASCON_RPC_KEY}\"}" \
          AGENT_PRIVATE_KEY="${!keyvar}" \
          CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
          CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
          timeout 120 npx tsx example/agents/band-taker/ops/refuel.ts >>"$LOG" 2>&1)
      fi
    done <<<"$pairs"
  fi
  sleep 15
done
