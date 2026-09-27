# Edge facts

## Lending (`sdk/src/protocols/lending.ts`)
- `ORACLE_PRICE_SCALE = 10^36`; observation cap is 32 markets; market scan cap is 512 IDs (`lending.ts:58`, `65`, `75`).
- `lltv` is WAD-scaled and must be `< 1e18`; zero-address IRM means no interest (`lending.ts:427-437`).
- Actions: `createLendingMarket`, `lendingSupply`, `lendingWithdraw`, `lendingSupplyCollateral`, `lendingWithdrawCollateral`, `lendingBorrow`, `lendingRepay`, `lendingLiquidate` (`lending.ts:398-406`).
- Markets are scanned newest-first; reads stop at 512; non-empty markets are prioritized; observations stop at 32 (`lending.ts:470-536`).
- `LendingObservation` fields: `singleton`; `markets[]`; `dropped` (`types.ts:869-876`).
- Each `markets[]` item: `marketId`, `loanToken`, `collateralToken`, `oracle`, optional `oracleOwner`, `irm`, `lltv`, `liquidationIncentiveFactor`, `price`, `supplyAssets`, `borrowAssets`, `collateral`, `healthy`, `totalSupplyAssets`, `totalBorrowAssets` (`types.ts:844-867`).
- Liquidation repayment estimate: `repayEstimate = seized * price * WAD / (ORACLE_PRICE_SCALE * liquidationIncentiveFactor)` (`lending.ts:881-900`).
- Liquidation approval is padded by 10% plus one unit (`lending.ts:895-900`).
- Borrower mark is collateral value minus debt, floored at zero; supplier mark uses a backed fraction (`lending.ts:949-967`, `1078-1129`).
- Unknown/unpriced loan or collateral legs are reported as unpriced; known legs contribute to `valueUsdc` and `liquidatableValueUsdc` (`lending.ts:1076-1148`).
- Agent-created lending actions can be bundled with seeding, exits, or other compatible actions (`lending.ts:1236-1245`).

## LST (`sdk/src/protocols/lst.ts`)
- Scales: `WAD=1e18`, `RAY=1e27`, seconds/year `31,536,000`; probe is `0.1 LST`; default slippage is 50 bps (`lst.ts:43-50`).
- Yield per block (bps): `(ratePerBlockRay / 1e27) * 10,000` (`lst.ts:90-94`).
- APY (bps): `(ratePerBlockRay / 1e27) * (31,536,000 / simulatedSecondsPerBlock) * 10,000` (`lst.ts:96-103`).
- Target reward rate: `round(apyBps)*round(secondsPerBlock)*1e27/(10,000*31,536,000)` (`lst.ts:106-118`).
- Discount (bps): `(redemptionRateWeth - marketPriceWeth) / redemptionRateWeth * 10,000`; zero if redemption rate is non-positive (`lst.ts:121-129`).
- Actions: `lstDeposit`, `lstSwap`, `lstRequestWithdraw`, `lstClaimWithdraw` (`lst.ts:354-429`).
- Swap minimum output: `quotedOutput * (10,000 - slippageBps) / 10,000`; slippage is constrained to 0–1000 bps and defaults to 50 (`lst.ts:299-306`, `350-352`, `372-396`).
- State fields: redemption rate/raw rate, executable sell/buy prices, geometric-mid price, discount, quote flag, APY, per-block yield, withdrawal delay, queue length, reward reserve, pooled WETH, share supply, pool reserves, queue throughput, queue drain block (`lst.ts:56-84`, `174-252`).
- `LstObservation` fields: `redemptionRateWeth`, `marketPriceWeth`, optional `marketSellPriceWeth`, optional `marketBuyPriceWeth`, `discountBps`, `marketQuoted`, `apyBps`, `yieldPerBlockBps`, `withdrawalDelayBlocks`, `estimatedQueueDelayBlocks`, `queueDelayPerWethBlocks`, `queueThroughputWeiPerBlock`, `queueLength`, `rewardReserveWei`, `lstBalanceWei`, `lstRedemptionValueWethWei`, `instantExitWethWei`, `pendingWithdrawals`, `pendingWithdrawalWethWei`, `claimableWithdrawalWethWei`, optional `poolReserves`, optional `aaveCollateral` (`types.ts:605-661`).
- Pending withdrawal fields: request ID, WETH assets, claimable block, current claimability (`lst.ts:420-427`; `types.ts:589-596`).
- Sell quote uses 0.1 LST; buy quote uses resulting WETH; both sides yield geometric mean when available (`lst.ts:209-223`).
- Quote refusal sets `marketQuoted=false`; it is not a zero price (`lst.ts:146-150`, `225-241`).
- Queue delay equals withdrawal delay at zero throughput; otherwise it uses `estimateDelayBlocks(requestedAssets)` (`lst.ts:429-451`).
- Realizable value chooses queue redemption or instant exit, includes claimable/reachable queue assets, and uses the queue only when `blockNumber + queueDelayBlocks <= horizonBlock` (`lst.ts:753-765`).
- Historical value includes all face/par assets; unreachable queued assets are excluded from `liquidatableValueUsdc` and reported as unrealizable (`lst.ts:766-790`).

## GMX (`sdk/src/protocols/gmx.ts`)
- Actions: `gmxIncrease`, `gmxDecrease`; supported collateral is WETH or USDC (`gmx.ts:8-44`).
- `sizeDeltaUsd` must be positive; no adapter size cap is configured (`gmx.ts:47-65`).
- WETH collateral must cover collateral plus the `0.03 ETH` execution fee; `EXECUTION_FEE=30,000,000,000,000,000 wei` (`gmx.ts:63-80`).
- GMX token price precision: `usd * 10^(30-tokenDecimals)` (`gmx.ts:103-107`).
- Long PnL: `(markPrice-entryPrice)*sizeTokens`; short PnL is sign-inverted (`gmx.ts:734-745`).
- Entry price: `sizeUsd / sizeTokens / 1e30`; position value is collateral value plus PnL (`gmx.ts:739-764`).
- Funding reads include long/short OI, saved funding factor/sec, and funding-increase factor/sec; funding and positions are read at the same block (`gmx.ts:170-307`, `1088-1105`).
- Observation fields: `marketPriceUsd`, optional `position`, optional `longOiUsd`, `shortOiUsd`, `fundingPerHourBps`, `fundingOwedUsd`, optional `markets` map (`types.ts:549-577`).
- Position fields: `isLong`, `sizeUsd`, `sizeInTokens`, `collateral`, `collateralAmount`, `entryPriceUsd`, `pnlUsd`, optional `fundingOwedUsd` (`types.ts:534-547`).
- Source comment reports approximately 0.14 bps funding over 360 blocks when fully one-sided and 0.02 bps at realistic skew; spot leg is approximately 30 bps (`gmx.ts:176-188`, `798-807`).
- GMX actions are not bundleable because keeper execution is required (`gmx.ts:1080-1082`).
- Keeper scans `OrderCreated` logs and executes each order (`gmx.ts:1165-1195`).
- Realtime keeper submits without mining for the next block; gas is 15,000,000; `maxFeePerGas=baseFee+priorityFee`; `maxPriorityFeePerGas=priorityFee` (`gmx.ts:1194-1214`).
- Non-realtime keeper advances time by 2 seconds, uses 1 gwei priority fee and 15,000,000 gas, mines local keeper block, and waits for receipt (`gmx.ts:1254-1273`).
- Failed fills are skipped; GMX auto-cancels/refunds failed orders (`gmx.ts:1274-1275`).
- Historical positions use fair base prices; positions with unavailable market/fair price are unpriced (`gmx.ts:1011-1042`).

## Aave (`sdk/src/protocols/aave.ts`)
- Actions: `aaveSupply`, `aaveWithdraw`, `aaveBorrow`, `aaveRepay` (`aave.ts:134-172`).
- USD base scale is `1e8`; supply/borrow amounts cannot exceed wallet balances; withdraw/repay accept `"max"` (`aave.ts:38-43`, `136-172`, `205-223`).
- No adapter supply/borrow cap is configured; reserve rules, health factor, and liquidation constrain borrowing (`aave.ts:213-217`).
- Reserve ABI fields read include liquidity index, variable-borrow index, current rates, and `lastUpdateTimestamp` (`aave.ts:73-79`).
- On local chains, if `block.timestamp <= reserve.lastUpdateTimestamp`, EVM time advances by a one-hour buffer so `dt>0`; external chains skip this (`aave.ts:285-326`).
- Local flashloan setup targets 2,000,000 USDC base units and enables flashloaning through the pool configurator for enabled reserves (`aave.ts:327-377`).
- Flashloan availability is underlying reserve balance held by the reserve aToken, not Pool balance (`aave.ts:378-430`).
- `AaveObservation` fields: `healthFactor`, `totalCollateralBase`, `totalDebtBase`, `availableBorrowsBase`, per-symbol `supplied`, per-symbol `borrowed`, optional per-symbol `poolLiquidity` (`types.ts:579-587`).
- Account mark: `(totalCollateralBase-totalDebtBase)/1e8` (`aave.ts:473-534`).
- LST collateral realizable mark uses secondary-market `get_dy`, vault `convertToAssets`, and queue `estimateDelayBlocks`; queue shortfall is deducted when redemption misses the valuation horizon (`aave.ts:537-647`).
- Aave borrower value is not floored at zero; negative underwater values remain (`aave.ts:648-666`).
- No liquidation-bonus or close-factor constant is directly exposed by this adapter’s targeted reads (`aave.ts:1-666`).

## Liquity (`sdk/src/protocols/liquity.ts`)
- Actions: `liquityOpenTrove`, `liquityAdjustTrove`, `liquityCloseTrove`, `liquityRedeem`, `liquityProvideToSP`, `liquityWithdrawFromSP`, `liquityLiquidate`, `liquitySwapEusd` (`liquity.ts:159-406`).
- Defaults: maximum fee 500 bps; slippage 50 bps; suggested gas reserve `WAD/20 = 0.05 ETH`; trove scan cap 64 (`liquity.ts:92-105`).
- Rates convert from 1e18 scale to bps; `0.005e18=50 bps` (`liquity.ts:177-180`).
- ICR is collateral value/debt; liquidation price is the collateral price where ICR reaches MCR (`liquity.ts:182-205`).
- Recovery threshold is 150% TCR/CCR; in Recovery Mode liquidation uses current TCR, requires Stability Pool absorption of whole debt, and seizure is capped at 110% of debt with surplus claimable (`liquity.ts:5-15`, `types.ts:698-712`).
- Troves are ordered ascending ICR; scan is capped at 64; `troveOrderKnown=false` when more exist (`liquity.ts:345-359`).
- Net debt is `max(totalDebt-gasCompensation,0)` (`liquity.ts:967-975`).
- Nominal ICR: `(collateralWei*1e20)/debtWei` (`liquity.ts:1011-1022`).
- Borrowing fee is added to debt; ordering uses requested debt plus borrowing fee and gas compensation (`liquity.ts:1042-1067`).
- Redemption exposes `maxIterations`; max-fee bounds convert bps to 1e18-scaled bounds (`liquity.ts:994-997`, `1145-1161`).
- Stability Pool withdrawal accepts zero to claim ETH gain and accepts `"max"`; `"max"` is contract-clamped to compounded deposit (`liquity.ts:514-532`, `1166-1192`).
- `LiquityObservation` fields: price, TCR, recovery mode, MCR, CCR, trove count, total collateral, total debt, borrowing rate, redemption rate, base rate, minimum net debt, gas compensation, eUSD balance, market prices/quote/discount, redemption edge, pool reserves, trove, riskiest trove, SP deposit/ETH/LQTY gains/total deposits/share, ETH balance, suggested gas reserve (`types.ts:698-760`).
- Redemption edge: `discountBps-redemptionRateBps` when quoted; otherwise zero (`liquity.ts:921-925`).
- Trove mark: `max(0, collateralUSD-netDebtEusd*eUSDPrice)`; SP eUSD and ETH gains are added (`liquity.ts:1272-1305`).
- Liquidatable mark uses own-size debt buyback and SP exit quotes where available; Trove contribution is floored at zero (`liquity.ts:1297-1305`).
- Adapter exposes borrowing/redemption/base-rate fields and fee bounds; no separate decay computation is applied in the adapter (`liquity.ts:880-930`).

## Oracles (`sdk/src/protocols/oracles.ts`)
- Aave LST price: `fairPrice * stEthPerToken / 1e18`, then converted to Aave’s 8-decimal scale (`oracles.ts:15-47`).
- Market-priced stable collateral uses shared stable-pool probes, not forced `$1` (`oracles.ts:69-99`).
- At each round start, GMX and Aave mock prices track `fairPrice`; privileged updates are separated from competition block (`oracles.ts:102-107`).
- WETH Aave aggregator receives `toAavePrice(fairPrice)`; USDC receives `toAavePrice(1)` (`oracles.ts:110-145`).
- Extra base aggregators and listed market-priced stable aggregators update from fair or pool-derived values (`oracles.ts:148-169`).
- Mempool oracle updates are submitted without mining; priority fee is intended above agent cap so updates are near transaction index zero (`oracles.ts:203-205`).
- Direct Aave storage writes finalize prices at block boundaries without fee ordering (`oracles.ts:313-335`).
- LST oracle has a one-block lag between vault slash and oracle update (`oracles.ts:15-22`).
- Consumers: PriceFeed serves Liquity/lending and extra base assets; Aave oracle serves WETH, USDC, LST, and listed reserves; GMX mock provider serves GMX market tokens; stable aggregators serve market-priced stable collateral (`oracles.ts:102-169`).

## Stables (`sdk/src/stables.ts`)
- Stable metadata includes symbol, token, decimals, issuing venue, Curve pool, stable/quote indices, and per-side probes (`stables.ts:395-410`).
- Default stable probe notional is `$1,000`, converted to token decimal units (`stables.ts:442-448`).
- USDC is numeraire at `$1`; legs naming USDC are ignored; only enabled owning venues are included (`stables.ts:450-512`).
- Curve probes run stable→USDC and USDC→stable directions (`stables.ts:539-557`).
- Sell price is USDC received per fixed stable input; buy price is USDC paid per fixed stable output (`stables.ts:573-590`).
- Two-sided price is geometric mean when both directions quote; otherwise available side is used (`stables.ts:591-604`).
- Unquoted markets fall back to price `1` with `quoted=false` and are listed unquoted (`stables.ts:600-629`).
- Historical prices can be read at a specified block (`stables.ts:632-660`).
- At epoch boundaries, consecutive samples collapse by median; unquoted samples are excluded; all-unquoted samples return par fallback with `quoted=false` (`stables.ts:662-714`).
- Stable prices are USDC per token unit (`stables.ts:717-730`).

## Uniswap (`sdk/src/protocols/uniswap.ts`)
- Enabled fee tiers are 100, 500, 3000, and 10000 pips (`uniswap.ts:552-565`).
- Price conversion: `ratio=sqrtPriceX96/2^96`; `rawToken1PerToken0=ratio^2`; decimal scaling produces quote/base (`uniswap.ts:108-120`).
- Pool state reads `slot0`, `tickSpacing`, and in-range liquidity; unreadable liquidity is omitted, not zero (`uniswap.ts:147-175`).
- Swap quotes use `quoteExactInputSingle`; execution uses `exactInputSingle` with configured fee (`uniswap.ts:428-455`, `217-265`).
- LP mint calls `mint`; removal calls `decreaseLiquidity`; fee collection calls `collect` (`uniswap.ts:279-356`).
- LP observation fields: token ID, tick bounds, liquidity, tokens owed, uncollected fees, underlying amounts, value, optional market (`types.ts:460-477`).
- `UniswapObservation` fields: pool pair, fee, price, tick, tick spacing, optional liquidity; optional additional market map; positions list (`types.ts:483-503`).
- Uncollected fees remain valued: fee growth delta × liquidity / `2^128`; unknown boundary reads suppress only fee term, not principal (`uniswap.ts:651-760`, `1000-1054`).
- Mint validates aligned ticks, positive desired amounts, and lower tick below upper tick; removal is bounded by owned liquidity (`uniswap.ts:1269-1307`).
- LP value is underlying plus accrued fees; adapter-side burn has no additional cost (`uniswap.ts:1616-1628`).
- No explicit Uniswap flashloan/flash-swap entry point or TWAP/oracle observation was identified in this adapter (`uniswap.ts:1-1634`).

## Balancer (`sdk/src/protocols/balancer.ts`)
- Quote probes use Vault `querySwap`, `KIND_GIVEN_IN=0`; base probe fraction is 0.1 token units (`balancer.ts:52-55`, `100-171`).
- Two-sided quote uses sell output and reverse buy quote; geometric executable mid is used when both succeed (`balancer.ts:135-171`).
- Swap uses Vault `swap`, `GIVEN_IN`, `deadline()`, and slippage-adjusted minimum output; default slippage is 50 bps, range 0–1000 (`balancer.ts:276-285`, `312-353`).
- Swap input cap is wallet balance; no per-order size cap (`balancer.ts:290-309`).
- Weighted-pool join uses `EXACT_TOKENS_IN_FOR_BPT_OUT=1`; setup encodes minimum BPT as zero (`balancer.ts:356-360`, `691-705`).
- Seed amounts: total USD = anchor value / anchor weight; each token amount = weight share / token price (`balancer.ts:449-490`).
- BPT value uses reserves × agent BPT / total supply; proportional exit is fee-free and fully realizable (`balancer.ts:541-681`).
- `AmmObservation` fields: executable sell/buy prices, effective half-spread, price, optional reserves, optional market map (`types.ts:512-532`).
- Observation uses live `querySwap` prices and falls back to fair prices only when state is unavailable (`balancer.ts:503-527`).
- Routed action: `balancerSwap` (`balancer.ts:257-287`).
- No Balancer flashloan-specific or TWAP/oracle-specific adapter entry point was identified (`balancer.ts:1-681`).

## Curve (`sdk/src/protocols/curve.ts`)
- Pool shape resolution is capped at four coins (`MAX_CURVE_COINS=4`) (`curve.ts:76-118`).
- Quotes use `get_dy`; executable prices include pool fee and price impact; default probe is 0.1 base token unit (`curve.ts:137-194`).
- Swap minimum output: `minDy=quoted*(10,000-slippageBps)/10,000`; default slippage 50 bps; range 0–1000 (`curve.ts:278-287`, `344-346`, `383-405`).
- `curveSwap` calls `exchange(i,j,amountIn,minDy)`; `stableSwap` uses the same quote and slippage rule (`curve.ts:383-435`).
- LP resolution supports separate LP tokens and pools that are themselves ERC-20 tokens (`curve.ts:109-118`).
- LP value uses pool balances × agent LP / total supply; proportional removal is fee-free and fully realizable (`curve.ts:562-568`, `613-690`).
- `AmmObservation` fields: executable sell/buy prices, effective half-spread, price, optional reserves, optional market map (`types.ts:512-532`; `curve.ts:438-470`).
- Routed actions: `curveSwap`, `stableSwap` (`curve.ts:248-328`).
- No explicit Curve flashloan/flash-swap or TWAP/oracle adapter entry point was identified (`curve.ts:1-690`).

## Stress victims (`core/src/stressVictims.ts`, `core/src/liquityVictims.ts`)
- Aave victim IDs derive from `eris-stress-victim:${seed}:${i}` (`stressVictims.ts:35-51`).
- Each Aave victim receives 1 ETH gas, configured WETH supply plus 1 ETH buffer, and 1 USDC dust (`stressVictims.ts:54-80`).
- Borrow headroom is 97%: `VICTIM_LTV_HEADROOM_BPS=9,700` (`stressVictims.ts:82-87`).
- Aave target debt: `D*=C*LT/HF0`; after crash `HF=HF0*(1-m)`; liquidation when `m>(HF0-1)/HF0` (`stressVictims.ts:124-130`).
- Target debt converts USD8 to USDC6 by division by 100; borrow uses variable rate mode 2 (`stressVictims.ts:159-181`).
- Liquity victim IDs derive from `eris-liquity-victim:${seed}:${i}` (`liquityVictims.ts:32-50`).
- Debt for target ICR: `debt=((collateralValue/ICR0)-gasCompensation)/(1+borrowingRate)` (`liquityVictims.ts:52-69`).
- Recovery cohort collateral: `c=(target*systemDebt-price*(1-crash)*systemCollateral)/(N*price*((1-crash)-target/ICR0))` (`liquityVictims.ts:70-104`).
- Initial ICR0 breaches MCR when `m > 1-MCR/ICR0` (`liquityVictims.ts:120-124`).
- Liquity victims receive gas ETH, collateral plus 0.1 WETH buffer, and 1 USDC dust (`liquityVictims.ts:126-144`).
- Troves use the agent `liquityOpenTrove` builder; measured ICR must match target within default 100 bps (`liquityVictims.ts:203-289`).
- Setup rejects cohorts with system TCR below CCR at epoch start (`liquityVictims.ts:292-305`).
- Recovery Mode setup can seed Stability Pool; comments require the pool to absorb whole debt (`liquityVictims.ts:329-346`).

## Flow (`core/src/flow/logic.ts`, `core/src/flow/market-maker.ts`)
- Flow slippage is 100 bps; default uninformed count is one order/block/venue; default persistence is one block; default trend correlation is independent (`logic.ts:18-34`).
- GMX and Aave activity probability defaults to 0.5/block; GMX default burst is one order (`logic.ts:46-56`).
- Poisson arrivals use `Poisson(lambda)`; zero arrival rate preserves fixed-count behavior; Poisson sizes are lognormal (`logic.ts:59-70`, `382-406`).
- AMM trends persist by `floor(round/persistBlocks)`; correlated venues follow a market-wide direction with probability `trendCorrelation` (`logic.ts:350-380`).
- AMM uninformed size is uniform `[max/20,max]` in legacy mode; Poisson mode is `max * clamp(lognormal(0.5,sigma), 0.02, uninformedSizeClampMult)`; default clamp multiplier is 3 (`logic.ts:330-406`).
- AMM uninformed priority fee is default plus random 1–50 gwei; informed fee is default plus random 50–100 gwei (`logic.ts:422-435`, `473-485`).
- Informed flow emits no order inside the fee band; otherwise gap is `min(1, effectiveDeviation*20)` and size is max × `floor(gap*100)/100` (`logic.ts:439-456`).
- GMX legacy size is uniform `[max/100,max/25]`; Poisson size is `max*clamp(lognormal(0.025,sigma),0.005,0.1)` (`logic.ts:520-529`).
- GMX randomly chooses long/short; collateral approximation is size/2 at assumed $2,100 ETH; priority fee is default plus 1–60 gwei (`logic.ts:520-535`).
- Aave simple flow acts with probability 0.5/block; supply is `[max/4,3max/4]`; borrow is `[configured/10,3configured/10]`; repay/withdraw use `max` in the state machine (`logic.ts:592-651`).
- Aave multi-actor flow has persistent independent actors; each acts at most once/block; debt persists across blocks (`logic.ts:663-667`, `690-692`).
- Multi-actor target LTV is 30/100; supply is capped at 70% of wallet WETH; collateral is established at 80% of target (`logic.ts:678-727`).
- Actor borrow is uniform `[borrowConfig/20,borrowConfig/10]`; repay is `[debt/4,debt/2]`, capped by wallet USDC (`logic.ts:735-763`).
- Default protocol order is Uniswap, Balancer, Curve, GMX, Aave (`logic.ts:819-930`).
- `market-maker.ts` reads JSON `FlowContext` per line, seeds `Rng` from `ERIS_FLOW_SEED` (default 1), and returns deterministic `buildFlowOrders` output; it does not access RPC (`market-maker.ts:1-37`).

## Coordinator (`core/src/realtime/coordinator.ts`)
- Local setup enables automine, then disables it before competition; interval mining and configured block gas limit govern competition blocks (`coordinator.ts:631-636`, `2063-2068`, `2140-2151`).
- In-block ordering uses Anvil `--order fees` in descending fee order; arrival order is not authoritative (`coordinator.ts:423-429`).
- Flow orders enter the mempool through flow wallets with explicit priority fees; post-run attribution uses on-chain priority fee (`coordinator.ts:1911-2011`).
- Non-economic-gas oracle fee is `maxPriorityFeeWei+1 gwei`; keeper fee is `maxPriorityFeeWei+0.5 gwei`, placing oracle first and keeper after it (`coordinator.ts:2040-2053`).
- Economic-gas mode uses default priority fee for both; price finalization is direct storage write and fee ordering is not required (`coordinator.ts:2043-2058`).
- Epoch clock waits for launched agents before first competition block and waits at first boundary/stress window (`coordinator.ts:2070-2105`).
- Oracle, keeper, state/flow tasks run in parallel with separate wallets; GMX oracle update and LST accrual remain sequential on shared admin key (`coordinator.ts:2739-2777`, `2813-2853`).
- Economic-gas writes PriceFeed, Aave, and extra-base storage at block boundary; GMX oracle and LST accrual are sequential admin transactions (`coordinator.ts:2766-2777`, `2813-2853`).
- Realtime oracle/PriceFeed transactions use no-mine submission and are included by the next interval-mined block (`coordinator.ts:2854-2897`).
- Live scoring runs after the block’s own tasks and after the block is mined; registration polling runs after boundary read, every 30 blocks (`coordinator.ts:3293-3302`, `418-422`).
- End-of-run marking uses historical block reads and boundary-specific marks; PnL uses each boundary’s marks (`coordinator.ts:2380-2438`, `scoring/epochPnl.ts:1-41`).
- History sweep limit is 1,000 blocks (`coordinator.ts:434-438`).

## Scoring (`core/src/scoring/*.ts` and adapter marks)
- Epoch PnL is `P(a,s)=V_K-V_0`; both endpoint values use marks from their own epoch boundary (`core/src/scoring/epochPnl.ts:1-41`).
- Per-epoch population mean and population standard deviation exclude benchmark agents (`deviationScore.ts:1-16`, `127-157`).
- Standardized score is `50+10*(P-mu)/sigma` (`deviationScore.ts:150-157`).
- Epoch weight is `w_s=1+0.5*(s-1)/(k-1)`; first epoch is 1, last is 1.5; `k=1` gives weight 1 (`deviationScore.ts:3-7`).
- Invalid facilities, empty populations, and zero standard-deviation epochs are excluded; bankrupt agents remain with negative values and no floor (`deviationScore.ts:9-13`, `42-56`, `127-157`).
- Values round to two decimals; third decimal rounds half away from zero (`deviationScore.ts:95-105`).
- Adapter valuation output is `{valueUsdc, liquidatableValueUsdc, unpriced[]}`; failed/unpriced reads are reported rather than silently zeroed (`sdk/src/protocols/types.ts:130-144`).
- Aave value uses `getUserAccountData` base values and 1e8 scaling; LST queue shortfalls reduce only realizable value (`aave.ts:524-670`).
- GMX perps use fair base marks; missing market/fair prices are unpriced (`gmx.ts:1011-1042`, `1304-1430`).
- Liquity Trove value is floored at zero; SP deposits and ETH gains are added; liquidatable value uses own-size exit quotes (`liquity.ts:1272-1305`).
- Balancer BPT and Curve LP use reserve/share value and equal realizable value on proportional exit (`balancer.ts:541-681`; `curve.ts:562-568`).
- Uniswap LP value includes underlying, tokens owed, and accrued uncollected fees; unknown fee-growth boundaries suppress the fee term but retain principal (`uniswap.ts:651-760`, `1616-1628`).
- LST face value includes queued assets; realizable value excludes queued assets whose claim block exceeds the valuation horizon (`lst.ts:753-790`).
- Lending borrower value floors at zero; unknown token prices become unpriced rather than zero (`lending.ts:1076-1148`).
