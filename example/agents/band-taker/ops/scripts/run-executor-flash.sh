#!/bin/bash
export PATH="$PATH:$(echo /opt/hostedtoolcache/node/*/*/bin | tr ' ' ':')"
# Launch the flash-only fast band lane against the live devnet.
#
# The normal executor runner deliberately serializes one send per evaluated
# block after all strategy scans finish. That protects inventory lanes, but it
# makes borrowed-principal atomic bands stale: the flash quote can be several
# blocks old before the send is even broadcast. This lane keeps the same pair
# discovery and ArbFlashExecutor execution, disables every inventory-bearing
# scan, and uses BAND_MAX_USDC=1 so no self-funded contender can form. The
# smaller eval pipeline exists only to requote live venue bands at flash size
# and fire them while they are still fresh.
#
# The lane signs with the scored AT wallet and reuses the AT-owned executor
# contracts. ArbFlashExecutor is asset-agnostic, so one contract covers both
# WETH and WBTC; profits sweep directly to AT inside the atomic transaction.
# NONCE_DIR is shared with the other AT-signed lanes.
#
# Logs to executor-flash.{jsonl,out}. Addresses, paths, and thresholds are
# deployment-specific (ops box convention: /home/ubuntu/.ascon; see
# ops/README.md). Secrets come from ASCON_* env vars only.
#
# The flash sell-input buffer is a measured execution parameter, not just a
# quote display. At 10bps it leaves about $12 of base residual on a $12k trip;
# 5bps still cushions quote drift while converting half that residual into the
# USDC profit the executor can assert on-chain. Live skips also show positive
# gross candidates between $5-$8, while revert cost is sub-dollar, so the
# profit floor is staged down to $5.
cd /home/ubuntu/repos/at-ascon-agent
exec flock -n /home/ubuntu/.ascon/executor-flash.lock env \
  AGENT_PRIVATE_KEY="$ASCON_AT_AGENT_PRIVATE_KEY" \
  PENDING_LEGS_PATH=/home/ubuntu/.ascon/state/pending-legs-flash.json \
  NONCE_DIR=/home/ubuntu/.ascon/state/nonce \
  RPC_URL="${RPC_URL:-http://127.0.0.1:8547}" \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  ARB_BASES=WETH,WBTC \
  ARB_EXECUTOR_ADDRESS=0x95584cbe5c82a99a1e9108262735a707ff2c27c9 \
  ARB_FLASH_BAND=1 \
  FLASH_FAST_PATH=1 \
  ARB_SKIP_OWNER_USDC_READ=1 \
  ARB_FLASH_EXECUTOR_ADDRESS=0xcd2ed93d8e418377b2a5403d53037b4b926669c0 \
  FLASH_BAND_MAX_USDC=50000 \
  FLASH_BAND_SIZES_USD=12000,18000,21000,24000,30000,36000,42000 \
  FLASH_SLIPPAGE_BPS=5 \
  FLASH_BAND_FAIL_TRIP=10 \
  ARB_FEE_CAP_WEI=1000000000 \
  BAND_MAX_USDC=1 \
  BAND_MIN_PROFIT_USD=5 \
  EDGE_ENABLED=0 \
  BACKRUN_ENABLED=0 \
  RECONCILE_ENABLED=1 \
  EDGE_DIV_STATE_PATH=/home/ubuntu/.ascon/executor-flash.edge-div.json \
  MIN_ETH_WEI=0 \
  MIN_ETH_REFUEL=0 \
  REDEEM_ENABLED=0 \
  LST_ENABLED=0 \
  LST_ARB_ENABLED=0 \
  LST_EXIT_ENABLED=0 \
  LST_CARRY_ENABLED=0 \
  GMX_WATCH=0 \
  EUSD_SLOW_ENABLED=0 \
  EUSD_MINT_ENABLED=0 \
  SLEEVE_GUARD_ENABLED=0 \
  SWEEP_ENABLED=0 \
  ARB_EVAL_RPC_TIMEOUT_MS=2500 \
  ARB_POLL_MS=250 \
  ARB_LOG_PATH=/home/ubuntu/.ascon/executor-flash.jsonl \
  npx tsx example/agents/band-taker/executor-runner.ts >>/home/ubuntu/.ascon/executor-flash.out 2>&1
