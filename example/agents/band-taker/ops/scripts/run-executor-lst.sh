#!/bin/bash
export PATH="$PATH:$(echo /opt/hostedtoolcache/node/*/*/bin | tr ' ' ':')"
# Launch a THIRD executor-runner scoped to the LST legs only
# (ops/parallel-lanes.md) — a dedicated Liquity/LST selective lane so the
# mint->sell instant-arb leg (LST_ARB_ENABLED) can run without touching the
# main instance's risk profile (that lane deliberately runs LST_ARB_ENABLED=0:
# rare but very large arb windows, max ~19,000 bps edge observed).
#
# The pair scan has no dedicated off knob: BAND_MAX_USDC=0 zeroes the block's
# tradeable principal (usdcIn = min(owner USDC, BAND_MAX_USDC)), so no pair
# plan can ever clear BAND_MIN_PROFIT_USD. Edge, 2-tx sweep, thin/flash band,
# eUSD redeem + slow legs are switched off explicitly. What remains live is
# exactly the LST set: the pool-discount leg (LST_ENABLED), the mint->sell
# instant arb (LST_ARB_ENABLED), the carry entry (LST_CARRY_ENABLED) and the
# held-shares lifecycle (LST_EXIT_ENABLED). ARB_BASES=WETH keeps the WETH
# market those legs key on while filtering WBTC out of every downstream lane.
#
# Own EOA + own ArbExecutor instance: LST sends never queue behind the
# multi-base or WBTC lanes' one-send-per-block slot, and LST inventory sits
# in its own wallet. Caps are intentionally small — LST mint burns real WETH
# principal, so the lane starts conservative until depth is measured on the
# live segment (LST_ARB_SIZES_WETH/LST_ARB_MAX_WETH=1, LST_CARRY_MAX_WETH=0.5).
# SLEEVE_GUARD stays off: this EOA's WETH is mint capital, not inventory to
# unwind on drawdown.
#
# Logs to executor-lst.{jsonl,out}. Addresses, paths, and thresholds are
# deployment-specific (ops box convention: /home/ubuntu/.ascon; see
# ops/README.md). Secrets come from ASCON_* env vars only — the LST lane has
# its own key (ASCON_LST_AGENT_PRIVATE_KEY) provisioned on the ops box.
cd /home/ubuntu/repos/at-ascon-agent
# Single-runner mutex on the LST lane only — independent of
# executor-runner.lock and executor-wbtc.lock so the instances coexist.
# Horizon: LST_HORIZON_BLOCK is intentionally unset — the buy gate and the
# exit lane both derive the day boundary from ~/.ascon/manifest.json
# (lstExitHorizon), so late-day buys that cannot drain stop on their own.
exec flock -n /home/ubuntu/.ascon/executor-lst.lock env \
  AGENT_PRIVATE_KEY="$ASCON_LST_AGENT_PRIVATE_KEY" \
  RPC_URL="${RPC_URL:-http://127.0.0.1:8547}" \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  ARB_BASES=WETH \
  ARB_EXECUTOR_ADDRESS="${LST_EXECUTOR_ADDRESS:?deploy a third ArbExecutor for the LST lane: npx tsx example/agents/band-taker/executor-runner.ts --deploy under the LST key}" \
  BAND_MAX_USDC=0 \
  EDGE_ENABLED=0 \
  SWEEP_ENABLED=0 \
  ARB_THIN_BAND=0 \
  ARB_FLASH_BAND=0 \
  REDEEM_ENABLED=0 \
  EUSD_SLOW_ENABLED=0 \
  GMX_WATCH=0 \
  SLEEVE_GUARD_ENABLED=0 \
  ADAPT_ENABLED=0 \
  LST_ENABLED=1 \
  LST_MAX_UNITS=1 \
  LST_ARB_ENABLED=1 \
  LST_ARB_SIZES_WETH=0.1,0.25,0.5,1 \
  LST_ARB_MAX_WETH=1 \
  LST_ARB_MIN_EDGE_BPS=200 \
  LST_ARB_MIN_NET_USD=1 \
  LST_ARB_MINT_DRIFT_PPM=10 \
  LST_CARRY_ENABLED=1 \
  LST_CARRY_MAX_SHARES_UNITS=1 \
  LST_CARRY_MAX_WETH=0.5 \
  LST_CARRY_MIN_SPREAD_BPS=10 \
  LST_CARRY_MIN_NET_USD=1 \
  LST_CARRY_FEE_BID_WEI=100000000 \
  LST_EXIT_ENABLED=1 \
  RECONCILE_ENABLED=1 \
  ARB_FEE_CAP_WEI=500000000 \
  MIN_ETH_WEI=10000000000000000 \
  MIN_ETH_REFUEL=1 \
  MIN_ETH_REFUEL_TARGET_WEI=20000000000000000 \
  ARB_POLL_MS=400 \
  ARB_LOG_PATH=/home/ubuntu/.ascon/executor-lst.jsonl \
  npx tsx example/agents/band-taker/executor-runner.ts >>/home/ubuntu/.ascon/executor-lst.out 2>&1
