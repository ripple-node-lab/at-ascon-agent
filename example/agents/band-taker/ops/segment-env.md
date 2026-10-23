# Segment env spec — run 2026-10-08T14-25-08-522Z (chainId 31337)

Paste-ready env JSON for `~/.ascon/run-executor2.sh` (the `env` continuation
block). Every value was verified read-only on-chain at block ~28.4k
(`eth_getCode` + `coins()` / `getPoolTokens()` / `latestAnswer()` /
`fetchPrice()` / `convertToAssets()` calls — see "Verification" below).
The same values now ship as the code defaults in `executor-runner.ts`
(`DEFAULT_SEGMENT` / `DEFAULT_FEEDS` / `DEFAULT_STABLE`), so these env lines
are belt-and-suspenders pinning, not a requirement — drop them on the next
segment rotation and re-derive from the new manifest.

```bash
ARB_VENUES='{"usdc":"0x04370d7F67549867eB93427B453FF5F6ceb0A27A","markets":[{"base":"WETH","baseToken":"0x4806ddDB48da9285EED230C907075861a50A75f4","venues":[{"id":"uniswap-weth","kind":"uniswapV3","router":"0x0f958dC97eabC0774006E45781dCbCEaCBCBdF2f","quoter":"0x9B7e0263A354329AA97eAc09A6843EC3191d93E8","fee":3000},{"id":"curve-weth","kind":"curveTwocrypto","pool":"0x276BB5F80718eE31A29e75c7247ff455e719565A","usdcIndex":0,"baseIndex":1},{"id":"balancer-weth","kind":"balancerV2","vault":"0x648Bff5787113E9930b9d033A65F0522b52486Bd","queries":"0x16fBf19Bb2429D2D93CB22646A7401E0D67b15eE","poolId":"0x238a6a17807cfd8a5ccb231e43f8cc446ecb679d000200000000000000000000"}]},{"base":"WBTC","baseToken":"0x1645E05b9061D79D47f208D1f3A6E8DA20800e07","venues":[{"id":"uniswap-wbtc","kind":"uniswapV3","router":"0x0f958dC97eabC0774006E45781dCbCEaCBCBdF2f","quoter":"0x9B7e0263A354329AA97eAc09A6843EC3191d93E8","fee":3000},{"id":"curve-wbtc","kind":"curveTwocrypto","pool":"0x9515781BA89F19875BC514838684ff48A0d8C872","usdcIndex":0,"baseIndex":1},{"id":"balancer-wbtc","kind":"balancerV2","vault":"0x648Bff5787113E9930b9d033A65F0522b52486Bd","queries":"0x16fBf19Bb2429D2D93CB22646A7401E0D67b15eE","poolId":"0xba3a907b7b11b7758c70f742ef3a175afe69bcda000200000000000000000001"}]}]}'
EDGE_FEEDS='{"WETH":"0xac9839ca382fda9a7d0aa84f1a97e98345def33c","WBTC":"0x4abd96f80ebba1d633b91ad8f679f715439ca7e2"}'
STABLE_CONFIG='{"eusdPool":"0x7c4a04d249D48f09861C18c491F83E7f40553De9","eusdIndex":0,"usdcIndex":1,"eusd":"0x1473b34f6feDBe32818Af2b61736F4dc347465e5","troveManager":"0x580a815b04ebfb9CC2d5840046d0b31f3BEc469d","priceFeed":"0x1ea9Fa5faf998C144d86bd1436E433E5ebe3c348","redemptionHelper":"0xd34B0AaE77a55F6F58AD76292Ff7B1Dd0C0226C8","aavePool":"0x2978556fFBF5946f3A6e08174FCB29939206157F","lstVault":"0x1917f4727A7Cc440B0AB2ac55A87c0Bd4A0C265c","lstPool":"0x31125021cdB3978C3d60e546Ad4C36c7BCDDA3E3","lstPoolWethIndex":0,"lstPoolLstIndex":1,"borrowerOperations":"0xA2a8d1cFf69ea6279199C678C1977d8c5F882650","sortedTroves":"0x2026283B8acB4419e325e639841B23c0dBb7153E"}'
GMX_WATCH_ADDRS='{"dataStore":"0xF51a10A191Ba0b1857478F905be65A9d2DD12696","reader":"0x4116C64494b4C359Ee3209f6C8ACde257432f9B6","market":"0x20B275813A9048bE8B29A8dC73FCD9EdC7b2A10F","indexToken":"0x4806ddDB48da9285EED230C907075861a50A75f4","indexDecimals":18,"longToken":"0x4806ddDB48da9285EED230C907075861a50A75f4","longDecimals":18,"shortToken":"0x04370d7F67549867eB93427B453FF5F6ceb0A27A","shortDecimals":6,"mockOracle":"0x3b8dC14c68cD8670DE5E4fa7Ae604701CAC5495c","feed":"0xac9839ca382fda9a7d0aa84f1a97e98345def33c","flowAccount":"0x6fc62823e083c3bc9b92e6e7ff10d824945c6a52"}'
```

## Dynamic priority fee (opt-in)

Competitor analysis on this chain shows the top agent scales its priority bid
with expected profit (~0.5-5 gwei) instead of a flat bid. The runner supports
the same shape behind two env knobs — both unset = today's flat-bid behavior:

```bash
ARB_DYNAMIC_FEE=1            # off by default; 1 enables profit-scaled bidding
ARB_FEE_PROFIT_SHARE=0.15    # fraction of expected net bid as priority fee
```

Per entry send: `tip = max(flat bid, expectedNetWei * share / planGas)` —
the share is a whole-trade fee budget spread per gas (same idiom as the
bot's `BAND_BID_SHARE`), clamped under `ARB_FEE_CAP_WEI` (and under each
leg's own cap — sweeps `SWEEP_FEE_CAP_WEI`, carry `LST_CARRY_FEE_CAP_WEI`).
Because the budget is a share of NET, a raised bid can never spend more
than `share x net`, so it cannot turn the plan loss-making. The estimate is
the plan's own net (`best.net`, already gas-adjusted, converted USDC -> wei
at `ARB_ETH_USD`). Approves, unwinds, exits, rescues and other sends with
no profit estimate keep the flat bid in every mode, and the upfront-cost
gate prices each plan at its actual (possibly raised) fee. The
decide()-side bot already bids a profit share (`BAND_BID_SHARE`, see
agent.ts) — these knobs cover the executor-runner only.

## Deployed contracts (deployment outputs, not segment constants)

The env JSON above does not cover our own deployments — they rotate
whenever they are redeployed, and this segment already has a set (both
verified live on-chain):

```bash
ARB_EXECUTOR_ADDRESS=0x95584cbe5c82a99a1e9108262735a707ff2c27c9
ATOMIC_REDEEM_ADDRESS=0xbc7dd22faffe2b185ae63244902640b36131c58c
# GENERIC_EXECUTOR_ADDRESS=<filled at deploy time> — env-gated; unset =
# feature unused, zero effect on the ARB/REDEEM lanes. Source:
# ops/contracts/GenericExecutor.sol (+ contracts/GenericExecutor.sol);
# runner wiring is a later, separately env-gated step.
```

**AtomicRedeem is segment-wired:** `--deploy-redeem` bakes the stable map
(`aavePool`, `eusdPool` + its index order, the unwind twocrypto pool +
indices, `redemptionHelper`, `eusd`, `usdc`, WETH) into the contract's
constructor args, and nothing at startup re-checks that wiring against the
configured `STABLE_CONFIG` (only `FLASHLOAN_PREMIUM_TOTAL` is read). After
any stable-map rotation the deployed AtomicRedeem must be redeployed —
`REDEEM_ENABLED=1` against a stale deployment quotes fine but the tx's
venues/helpers are the dead chain's.

The repo `ops/scripts/run-executor2.sh` carries the same two addresses (AtomicRedeem is onlyOwner-gated — owner() = the at EOA).

## Thin-band micro-arb knobs (bot side, `run-at.sh` / agent.ts — not executor envs)

Opt-in tier that keeps trading below `BAND_MIN_BPS` (100 on this deployment)
instead of noop-ing through thin-band stretches. All defaults off; unset =
identical behavior.

| env | default | meaning |
|---|---|---|
| `MICRO_ARB_ENABLED` | `0` | `"1"` enables the micro tier |
| `MICRO_ARB_MIN_BPS` | `30` | executable round-trip threshold for the micro tier (fee-inclusive quotes, same pair evaluation as the band tier) |
| `MICRO_ARB_SIZE_BPS` | `5000` | micro buy size as a fraction of the band-tier size (50%) |
| `MICRO_ARB_MAX_USDC` | `500` | hard USDC notional cap per micro round trip |
| `MICRO_ARB_MARGIN_BPS` | `2000` | expected profit must exceed gas cost of the emitted bid × (1 + margin) + the retained slice's mark-vs-fair loss — spreads that only cover the tx fee never fire |
| `MICRO_ARB_MAX_PER_100BLK` | `4` | max micro sends per rolling 100-block window (gas-bleed cap in dead markets) |
| `MICRO_ARB_ADAPTIVE` | `0` | `"1"` scales micro volume by observed opportunity quality (adaptive cap + proportional size + revert brake); unset = fixed cap/flat sizing byte-for-byte |
| `MICRO_ARB_ADAPT_MAX_PER_100BLK` | `12` | hard ceiling for the adaptive rate cap — the effective cap can never exceed it; a value below `MICRO_ARB_MAX_PER_100BLK` is inert (adaptive never tightens below the configured base) |
| `MICRO_ARB_ADAPT_STEP_SKIPS` | `2` | margin-qualified sends shed by the rate cap, per +1 cap step |
| `MICRO_ARB_ADAPT_DECAY_BLOCKS` | `50` | blocks without a qualified skip before the cap steps down one notch toward the base |
| `MICRO_ARB_ADAPT_DOWN_REJECTS` | `3` | margin-gate rejections in the window that also force a cap step down (margins compressing → give back the raise) |
| `MICRO_ARB_PROFIT_SIZE_MULT` | `100` | adaptive-only: `usdcIn = clamp(flat-size expected profit × MULT, SIZE_FLOOR_USDC, MAX_USDC)`, still inside probe/balance bounds; `0` keeps flat `SIZE_BPS` sizing |
| `MICRO_ARB_SIZE_FLOOR_USDC` | `25` | notional floor for profit-proportional sizing |
| `MICRO_ARB_FAIL_TRIP` | `3` | consecutive micro send misses (expired reservations with no balance movement) that trip the tier-wide revert brake |
| `MICRO_ARB_MUTE_BLOCKS` | `60` | blocks the revert brake mutes ALL micro sends — distinct from the per-pair `BAND_FAIL_MUTE_BLOCKS` mute |

**EDGE_FEEDS are FairFeedAdapter deployments, not coordinator contracts.**
After the 2026-10-08 full-chain resets (two; latest generatedAt 14:25 UTC) the unified `PriceFeed` (manifest
`contracts.priceFeed`, currently `0x08a1ed96…`) rotated while every
protocol/venue/token address stayed put — and the coordinator's own per-base
AggregatorV3 fair feeds were not redeployed. `ops/contracts/FairFeedAdapter.sol`
bridges the gap: it proxies `latestAnswer()` (token=0 → upstream `latestAnswer`,
WETH) or `answerOf(token)` (WBTC `0x1645E05b…`) and re-exposes the
`latestRoundData` shape the runner's `feedAbi` requires. `latestRoundData`
reports the write's age in seconds (upstream's `updatedAtBlock()` /
`answerUpdatedAtBlockOf(token)` block lag × the devnet's fixed 2s cadence),
so a dead feed trips `feedIsStale` instead of staying fresh forever. Deploy
one adapter per base with the new upstream feed after any reset; the
protocol addresses never need changing.

## What changed vs the previous segment

- **WBTC market is now 3 venues** (`uniswap-wbtc` + `curve-wbtc` +
  `balancer-wbtc`). `curve-wbtc` `0x9515781B…` is a manifest-unlisted but
  on-chain-reachable twocrypto pool (curve factory `pool_list(1)`); the old
  `0x4C82Ef33…` code default had bytecode 0. With only uni live, the
  `EDGE_EXIT_GATE` resale check could never clear for WBTC buys — the gate
  demands a resale quote across the market's venues and a single thin pool
  was both the entry and the only exit.
- `curve-weth` `0x276BB5F8…` (was `0x6339E9Ce…`, dead) — coins(0)=USDC,
  coins(1)=WETH, same as before.
- `EDGE_FEEDS`: the previous run's per-base feeds are gone entirely —
  the new run ships a single unified `PriceFeed` (`0x08a1ed96…`,
  `latestAnswer()` = WETH, `answerOf(token)` = extras) with no
  `latestRoundData`. `ops/contracts/FairFeedAdapter.sol` deployments
  (WETH `0xac9839ca…`, WBTC `0x4abd96f8…`) bridge it to the runner's
  feedAbi; see the deployed-contracts note above.
- `STABLE_CONFIG`: **every rotated address was dead or role-replaced** —
  old `eusd` `0xdF2Fa95A` now has code but is the Liquity *defaultPool*
  (ERC20 calls revert), old `priceFeed` `0x0Ef27DF1` is now
  *collSurplusPool* (no `fetchPrice()`), old eusdPool/lstPool/lstVault/
  troveManager/redemptionHelper have no code. If the live env lacks a
  `STABLE_CONFIG` override, the REDEEM / EUSD_SLOW / LST legs are all dead
  on this chain until this JSON (or the new code defaults) lands.
- `GMX_WATCH_ADDRS`: `gmx-watch.ts` defaults are all old-chain; the code
  file was left untouched here (outside this change's scope) — the env
  override above carries the new segment's set. `mockOracle` =
  `0x3b8dC14c…`, resolved via DataStore `getAddress(ORACLE_PROVIDER_FOR_TOKEN
  ∘ Oracle ∘ WETH)` and confirmed answering `prices()` for WETH/WBTC/USDC.
  `flowAccount` = `0x6fc62823…` (observed flow account; holds the ETH_USD
  saturated hedge).

## Verification (block ~28.4k, read-only eth_call/eth_getCode)

| item | call | result |
|---|---|---|
| curve-wbtc coins | `coins(0)`/`coins(1)` on `0x9515781B…` | USDC `0x04370d7F`, WBTC `0x1645E05b` → usdcIndex 0, baseIndex 1 |
| curve-weth coins | `coins(0)`/`coins(1)` on `0x276BB5F8…` | USDC, WETH `0x4806ddDB` → usdcIndex 0, baseIndex 1 |
| balancer-wbtc | `vault.getPool(poolId)` | `0xBA3a907b…`, specialization 2 (Weighted) |
| balancer-wbtc tokens | `vault.getPoolTokens(poolId)` | [USDC, WBTC], ~3.07M USDC / ~50.4 WBTC |
| WBTC adapter | `latestRoundData` on `0x4abd96f8…` | 6052590637811 ($60,525.91), updatedAt age 0s |
| WETH adapter | `latestRoundData` on `0xac9839ca…` | 301311659919 ($3,013.12), updatedAt age 0s |
| adapter staleness | `updatedAtBlock()`/`answerUpdatedAtBlockOf` proxy | write-age seconds, not block.timestamp — `feedIsStale` trips on a dead feed |
| prior-run feeds | `eth_getCode` on `0xa401092a…`/`0x5ecb616c…` | `0x` (wiped by reset) |
| old curve pools | `eth_getCode` on `0x4C82Ef33…`/`0x6339E9Ce…` | `0x` (dead) |
| eusdPool | `coins`/`get_dy(int128)` on `0x7c4a04d2…` | [eUSD `0x1473b34f`, USDC]; 1 eUSD → 1.024 USDC |
| lstPool | `coins`/`get_dy(int128)` on `0x31125021…` | [WETH, LST `0x1917f4727`]; 0.1 WETH → 0.0994 LST |
| lstVault | `convertToAssets`/`withdrawalDelayBlocks` | 1.0042 WETH/share, 24 blocks |
| priceFeed | `fetchPrice` on `0x1ea9Fa5f…` | ~$2,999.5/ETH |
| redemptionHelper | `hintHelpers` on `0xd34B0AaE…` | `0xeb33828d…` (manifest match) |
| troveManager | `getRedemptionRateWithDecay` on `0x580a815b…` | ~6.3% |
| gmx mockOracle | `prices()` on `0x3b8dC14c…` | WETH/WBTC/USDC all answer |

Not swept here (still old-chain in the repo — patch on next ops pass):
`flatten-wbtc.ts` (CURVE), `ops/refuel.ts` (feeds, CURVE_WBTC_POOL,
TROVE_MANAGER, PRICE_FEED, REDEMPTION_HELPER, LST_*), `ops/deploy-redeem.ts`
(eusdPool, unwind pool), `ops/scripts/healthcheck.sh` (eUSD pool read),
`gmx-watch.ts` defaults (covered by `GMX_WATCH_ADDRS` above).

## Flash-funded band lane + stealth posture (opt-in, default off)

Two related switches for the atomic lanes. Both default OFF/unchanged —
with neither set the runner and the bot are byte-identical to before.

```bash
ARB_FLASH_BAND=1                  # flash-funded pair lane (executor-runner)
ARB_FLASH_EXECUTOR_ADDRESS=0x…    # deploy via --deploy-flash (see below)
FLASH_BAND_MAX_USDC=50000         # sizing cap; size = min(Aave USDC liquidity, cap)
STEALTH_DIRECT_SWAPS=0            # bot-side env: suppress visible venue swaps
```

- `ArbFlashExecutor` (contracts/ArbFlashExecutor.sol) is a NEW contract —
  the deployed `ArbExecutor` is untouched. Deploy once per segment:

  ```bash
  node --import tsx executor-runner.ts --deploy-flash
  # prints ARB_FLASH_EXECUTOR_ADDRESS=0x…
  ```

  Constructor args come from the live env (stableCfg.aavePool, segment.usdc)
  — no extra env needed at deploy time beyond the usual RPC/key set.
  Preflight (ARB_PREFLIGHT_CHECK=1) pins bytecode + `owner() == wallet`.
- The lane sizes at `min(usdc.balanceOf(reserve aToken), FLASH_BAND_MAX_USDC)`
  — supplied USDC sits on the aToken, resolved once per run via
  `getReserveData`. It re-quotes every main-tier contender at that size;
  when no contender exists (thin wallet or a band only profitable at
  borrowed size) it re-quotes the whole candidate list instead, and the
  net floor (`minProfit` + gas + premium) keeps the result honest. Both
  plans compete on net-of-gas in the same ranked slot — flash wins exactly
  when sizing beyond BAND_MAX_USDC earns more than the Aave premium +
  extra gas. Events: `flash-config`,
  `flash-skip`, `flash-simulate-fail`, `flash-sent` (landed/reverted rows
  carry `flash: true`); `skip-net` rows carry `flash` + `premiumUnits`.
- Aave flash-loaning must be ON for the USDC reserve (same caveat as the
  AtomicRedeem leg — see the environment notes: a fresh dump ships with
  flashLoaning OFF and needs the one-time `setReserveFlashLoaning` call).
- `STEALTH_DIRECT_SWAPS=0` is a bot (agent.ts) env, not a runner env: it
  suppresses the decide-side direct-swap bundles for the tiers the runner
  covers atomically (band tier >BAND_MIN_BPS and the micro tier). The
  executor lanes are already contract-internal — venue calls happen inside
  `execute`/`executeOperation`, so nothing on the EOA reveals the venue
  list. With the switch off the only remaining visible venue calls (the
  bot's own uniswap/balancer/curve swaps) stop firing; protective exits
  (sleeve stop) still send. Suppressed candidates log a `stealth:` noop
  reason so the suppressed demand is still measurable.
