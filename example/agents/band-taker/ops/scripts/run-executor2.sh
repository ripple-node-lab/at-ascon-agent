#!/bin/bash
export PATH="$PATH:$(echo /opt/hostedtoolcache/node/*/*/bin | tr ' ' ':')"
# Launch the band-taker executor-runner against the live devnet with the full
# flag set: pair+edge legs, stable/LST legs, WETH sweep + scaled rungs, LST
# carry (GMX watch is off in production). WBTC sweeping stays in the dedicated
# WBTC runner so the two lanes do not race the same spread with independent
# EOAs. Logs to executor-runner.{jsonl,out}.
# Addresses, paths, and thresholds are deployment-specific (ops box
# convention: /home/ubuntu/.ascon; see ops/README.md). Secrets come from
# ASCON_* env vars only.
cd /home/ubuntu/repos/at-ascon-agent
# Single-runner mutex: only one launcher may hold this lock for the runner's
# lifetime. Both supervise-at.sh's inner watchdog and watchdog-executor.sh
# pgrep-gate their launches and can fire together — a second concurrent
# launcher loses the non-blocking flock and exits instead of spawning a
# duplicate executor racing the same account's nonces.
#
# Carry-entry leg (buys discounted shares into the exit lane; requires
# LST_EXIT_ENABLED=1 and a reachable queue/horizon). Opt-in knobs left at
# code defaults below: LST_CARRY_MAX_WETH=2, LST_CARRY_EXIT_GAS=500000,
# LST_CARRY_FEE_CAP_WEI=500000000.
#
# BAND_MAX_USDC must cover the largest scaled sweep rung: the block's
# tradeable cap is min(owner USDC, BAND_MAX_USDC) and that same bound
# filters both the base and the SWEEP_SCALE_* ladders — a cap below
# SWEEP_SCALE_MAX_USD silently disables every rung above it.
#
# Dynamic priority-fee mode (opt-in, default off = flat bid): each entry send
# bids baseFee + max(flat bid, expectedNetWei * ARB_FEE_PROFIT_SHARE / planGas),
# still capped at ARB_FEE_CAP_WEI. Rivals scale bids with expected profit;
# enable once the chain's maxPriorityFeeWei cap is lifted. Add to the env block:
#   ARB_DYNAMIC_FEE=1 \
#   ARB_FEE_PROFIT_SHARE=0.15 \
#
# NOTE: the MICRO_ARB_* thin-band micro-arb knobs live on the bot side
# (agent.ts decide(), run-at.sh) — they are NOT executor-runner envs and are
# deliberately absent here. run-at.sh forwards them via ${VAR:-default} —
# enable with MICRO_ARB_ENABLED=1 ./run-at.sh (env list in that file).
exec flock -n /home/ubuntu/.ascon/executor-runner.lock env \
  AGENT_PRIVATE_KEY="$ASCON_AT_AGENT_PRIVATE_KEY" \
  PENDING_LEGS_PATH=/home/ubuntu/.ascon/state/pending-legs.json \
  NONCE_DIR=/home/ubuntu/.ascon/state/nonce \
  ERIS_RPC_HEADERS="{\"X-ASCON-Key\":\"$ASCON_RPC_KEY\"}" \
  CF_ACCESS_CLIENT_ID="$ASCON_CF_ACCESS_CLIENT_ID" \
  CF_ACCESS_CLIENT_SECRET="$ASCON_CF_ACCESS_CLIENT_SECRET" \
  ARB_EXECUTOR_ADDRESS=0x95584cbe5c82a99a1e9108262735a707ff2c27c9 \
  ARB_FLASH_BAND=1 \
  ARB_FLASH_EXECUTOR_ADDRESS=0xcd2ed93d8e418377b2a5403d53037b4b926669c0 \
  FLASH_BASES=WETH \
  FLASH_BAND_MAX_USDC=50000 \
  FLASH_BAND_SIZES_USD=12000,24000 \
  FLASH_SLIPPAGE_BPS=10 \
  FLASH_BAND_FAIL_TRIP=10 \
  BAND_MAX_USDC=3200 \
  BAND_MIN_PROFIT_USD=8 \
  EDGE_ENABLED=1 \
  BACKRUN_ENABLED=0 \
  EDGE_LEG_USDC=4000 \
  EDGE_MIN_ALPHA_USD=4 \
  EDGE_MAX_BASE_USD=48000 \
  EDGE_SPIKE_BPS=60 \
  EDGE_SPIKE_SIZES=6000,16000,32000,48000 \
  EDGE_SPIKE_MAX_USDC=48000 \
  ARB_FEE_CAP_WEI=500000000 \
  EDGE_BUY_DRAWDOWN_BPS=150 \
  EDGE_BUY_RESUME_BPS=60 \
  EDGE_BUY_DRAWDOWN_SCALE=0 \
  EDGE_EXIT_GATE=1 \
  EDGE_EXIT_MIN_BPS=0 \
  EDGE_EXIT_FAIR_BPS=3000 \
  EDGE_DIV_HALT_USD=100 \
  EDGE_DIV_RESUME_USD=0 \
  EDGE_DIV_HALT_BLOCKS=150 \
  RECONCILE_ENABLED=1 \
  EDGE_DIV_STATE_PATH=/home/ubuntu/.ascon/executor-runner.edge-div.json \
  MIN_ETH_WEI=10000000000000000 \
  MIN_ETH_REFUEL=1 \
  MIN_ETH_REFUEL_TARGET_WEI=20000000000000000 \
  REDEEM_ENABLED=1 \
  LST_ENABLED=1 \
  LST_ARB_ENABLED=0 \
  LST_EXIT_ENABLED=1 \
  LST_CARRY_ENABLED=1 \
  LST_CARRY_MAX_SHARES_UNITS=2 \
  LST_CARRY_MIN_SPREAD_BPS=10 \
  LST_CARRY_MIN_NET_USD=1 \
  LST_CARRY_FEE_BID_WEI=100000000 \
  ATOMIC_REDEEM_ADDRESS=0xbc7dd22faffe2b185ae63244902640b36131c58c \
  GMX_WATCH=0 \
  EUSD_SLOW_ENABLED=1 \
  SLEEVE_GUARD_ENABLED=1 \
  SLEEVE_GUARD_DRAWDOWN_BPS=400 \
  SLEEVE_GUARD_RESUME_BPS=150 \
  SWEEP_ENABLED=1 \
  SWEEP_MODE=auto \
  SWEEP_BASES=WETH \
  SWEEP_SIZES_USD=200,400,800 \
  SWEEP_MAX_USD=800 \
  SWEEP_SCALE_SIZES_USD=1600,2400,2800,3200 \
  SWEEP_SCALE_ARM_BPS=20 \
  SWEEP_SCALE_MAX_USD=3200 \
  SWEEP_SCALE_MIN_EDGE_BPS=18 \
  SWEEP_SCALE_DRIFT_BPS_PER_KUSD=3 \
  SWEEP_SCALE_DRIFT_ADAPT=1 \
  ADAPT_ENABLED="${ADAPT_ENABLED:-1}" \
  ADAPT_WINDOW_BLOCKS="${ADAPT_WINDOW_BLOCKS:-3600}" \
  ADAPT_EDGE_LOSS_USD="${ADAPT_EDGE_LOSS_USD:-20}" \
  ADAPT_SKIPNET_GE2_COUNT="${ADAPT_SKIPNET_GE2_COUNT:-40}" \
  ADAPT_SKIPNET_GE3_COUNT="${ADAPT_SKIPNET_GE3_COUNT:-20}" \
  ADAPT_SWEEP_LOSS_USD="${ADAPT_SWEEP_LOSS_USD:-30}" \
  ADAPT_SWEEP_CAP_LOW_USD="${ADAPT_SWEEP_CAP_LOW_USD:-800}" \
  ADAPT_LANE_REVERT_BPS="${ADAPT_LANE_REVERT_BPS:-5000}" \
  ADAPT_LANE_MARGIN_BPS="${ADAPT_LANE_MARGIN_BPS:-15000}" \
  ADAPT_LANE_WINDOW_BLOCKS="${ADAPT_LANE_WINDOW_BLOCKS:-600}" \
  ADAPT_LANE_MIN_SAMPLES="${ADAPT_LANE_MIN_SAMPLES:-6}" \
  ADAPT_ALPHA_LOW_USD="${ADAPT_ALPHA_LOW_USD:-2}" \
  ADAPT_ALPHA_MID_USD="${ADAPT_ALPHA_MID_USD:-3}" \
  ADAPT_SKIPNET_GE2_USD="${ADAPT_SKIPNET_GE2_USD:-2}" \
  ADAPT_SKIPNET_GE3_USD="${ADAPT_SKIPNET_GE3_USD:-3}" \
  ADAPT_EDGE_MODEL_GAS="${ADAPT_EDGE_MODEL_GAS:-300000}" \
  SWEEP_FEE_BID_WEI=100000000 \
  ARB_POLL_MS=400 \
  ARB_LOG_PATH=/home/ubuntu/.ascon/executor-runner.jsonl \
  npx tsx example/agents/band-taker/executor-runner.ts >>/home/ubuntu/.ascon/executor-runner.out 2>&1
