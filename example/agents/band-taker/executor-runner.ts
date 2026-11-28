// executor-runner.ts — atomic cross-venue arbitrage runner for contracts/ArbExecutor.sol.
//
// Model (mirrors the tokui-arb mechanism): per block, quote USDC -> base on venue A and
// base -> USDC on venue B at real size for every ordered venue pair; if the best pair
// nets >= BAND_MIN_PROFIT_USD, build [approve, swap, approve, swap] calls and submit ONE
// ArbExecutor.execute tx. The executor pulls principal from the owner EOA, runs the calls,
// asserts after - before >= minProfit, and sweeps every touched token back to the EOA —
// a losing fill reverts atomically and costs only gas.
//
// A second strategy runs alongside the pair scan (EDGE_ENABLED != 0): the operator's
// AggregatorV3 fair feeds report the exact price the scorer marks each base at, so buying
// base below fair (or selling held base back at above fair) books instant mark-to-fair
// alpha with no exit leg — the alpha cross-venue pairs cannot see, since every venue can
// sit below fair at once. Per market per block it quotes one EDGE_LEG_USDC leg in both
// directions on every venue, floors the fill at principal+floor valued at fair (the
// contract's own minProfit assert makes a worse fill revert), and competes with the pair
// plans on net-of-gas — at most one tx per block.
//
// Pull allowances are bounded (pull cap * ARB_APPROVAL_ROUNDS) and spent per trade, so
// they eventually run out. When a block has no executable trade but a leg was blocked
// purely by allowance, the runner spends that block's single tx on a same-sized approve
// ("top-up") instead — the bounded grant is renewed and trades resume next block, rather
// than idling until a restart re-approves. A landed trade always wins the slot over a
// top-up.
//
//   npx tsx example/agents/band-taker/executor-runner.ts [--deploy] [--deploy-redeem] [--dry-run] [--once]
//
// Env:
//   AGENT_PRIVATE_KEY      required. EOA that owns the executor and supplies USDC.
//   RPC_URL                default https://ascon-rpc.nyx.foundation/
//   ERIS_RPC_HEADERS       JSON object merged into RPC headers (same as sdk/src/chain.ts;
//                          carries e.g. {"X-ASCON-Key": "..."} for the gateway).
//   CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET — Cloudflare Access service token,
//                          same convention as sdk/src/chain.ts.
//   ARB_EXECUTOR_ADDRESS   deployed ArbExecutor (not needed with --deploy, which prints it).
//   ARB_VENUES             JSON override of the whole segment config below (venues rotate
//                          between segments — the operator redeploys contracts).
//   ARB_BASES              comma-separated bases that scope the WHOLE instance,
//                          unset = every segment market (default unchanged).
//                          Filtering segment.markets here restricts every
//                          downstream lane at once — pair scan, edge legs,
//                          sweep legs, sleeve guard, LST/WETH unwind paths —
//                          so a second runner can run e.g. ARB_BASES=WBTC on
//                          its own EOA + executor as a dedicated per-base
//                          lane (ops/parallel-lanes.md). SWEEP_BASES below is
//                          narrower: it only filters the 2-tx sweep leg.
//   BAND_MAX_USDC          principal per round trip, default 30000. The effective
//                          principal is min(this, the owner's USDC balance) per block.
//   BAND_MIN_PROFIT_USD    net-of-gas profit floor in USDC, default 10.
//   ARB_ETH_USD            integer USD price used to cost gas against profit, default 3000.
//   ARB_APPROVAL_ROUNDS    pull allowance granted to the executor = pull cap times
//                          this, default 10 — bounded instead of maxUint256 so a leaked
//                          owner key can only pull the trading budget, not the wallet.
//                          Topped up at runtime when an allowance-blocked block would
//                          otherwise send nothing.
//   ARB_SLIPPAGE_BPS       discount applied to the buy leg's minOut, default 300.
//   ARB_FEE_CAP_WEI        participant fee cap, default 5000000000 (5 gwei).
//   ARB_PRIORITY_BID_WEI   priority bid, default 5000000000 (the cap — land first).
//   ARB_DYNAMIC_FEE        profit-scaled priority bidding, default 0 (off —
//                          every send signs the flat ARB_PRIORITY_BID_WEI
//                          exactly as before). When 1, each entry send bids
//                          baseFee + max(flat bid, expectedNetWei *
//                          ARB_FEE_PROFIT_SHARE / planGas): a bounded
//                          fraction of the plan's estimated net spread per
//                          gas, never above ARB_FEE_CAP_WEI and never below
//                          the flat bid. Because the budget is a share of
//                          NET (not gross), the signed fee stays under
//                          share x net — a raised bid cannot turn the plan
//                          loss-making. Protective sends (approves,
//                          unwinds, exits — no profit estimate) keep the
//                          flat bid in every mode.
//   ARB_FEE_PROFIT_SHARE   fraction of expected net bid as priority fee,
//                          default 0.15 (decimal, resolved to 1e-6).
//   ARB_POLL_MS            block poll interval, default 500.
//   ARB_EVAL_CONCURRENCY   in-flight RPC bound for eval read waves, default 6.
//   ARB_EVAL_BATCH         collapse each eval read wave into one eth_call via a
//                          state-override aggregate reader, default 1. "0"
//                          restores per-call reads (one request per call).
//   ARB_EVAL_MIN_RPC_GAP_MS  min ms between RPC dispatches, default 30
//                          ("0" disables burst pacing).
//   ARB_EVAL_RPC_RETRIES   bounded retries on 429/rate-limit errors for
//                          idempotent reads, default 3 ("0" disables).
//   ARB_DEADLINE_SECS      swap deadline offset, default 60.
//   ARB_LOG_PATH           JSONL decision log, default executor-runner.jsonl.
//   EDGE_ENABLED           single-leg fair-edge strategy on, default 1 (0 disables).
//   EDGE_SELL_ENABLED      sell-direction edge legs, default 0. Sell quotes still
//                          feed best-exit marks; they are just not traded. Live
//                          devnet fills showed these legs are adverse-selected
//                          under post-gap dynamics: venue-above-fair usually
//                          means informed flow is leading the oracle upward,
//                          so the sale lands before the fair/venue move.
//                          Unlike buy legs, sells cannot be protected by the
//                          executable-exit gate because their output is already
//                          the exit token.
//   EDGE_LEG_USDC          leg size in USDC, default 4000 — capped by the owner's USDC
//                          balance for buys and by its base balance (sized at fair) for
//                          sells.
//   EDGE_MIN_ALPHA_USD     net-of-gas alpha floor in USDC, default 4. With
//                          ADAPT_ENABLED on (default) this is the adaptive
//                          policy's HIGH tier — see the ADAPT_* block below.
//   EDGE_MAX_BASE_USD      skip buys while the owner's base holding valued at fair
//                          exceeds this, default 40000 — bounds base accumulation in a
//                          persistent one-direction regime.
//   EDGE_FEEDS             JSON override of the fair feed map, e.g.
//                          {"WETH":"0x..","WBTC":"0x.."} (venues rotate between
//                          segments — so can feeds).
//   EDGE_FEED_STALE_SECS   skip a market's edge legs when its feed answer is <= 0 or
//                          its updatedAt lags the block timestamp by more than this,
//                          default 30 (the operator could freeze a feed).
//   EDGE_FEED_DEGRADED_SECS degraded band upper bound, default 0 (off). A feed
//                          answer stale vs STALE but within this bound keeps
//                          lanes quoting; the block's send then needs net >=
//                          BAND_MIN_PROFIT_USD * the multiplier below, and the
//                          LST exit's floor widens the same way. Past this
//                          bound (or a nonpositive answer) the feed is dead —
//                          same skip as before.
//   EDGE_DEGRADED_PROFIT_MULT_BPS
//                          minProfit multiplier under a degraded feed,
//                          bps (default 15000 = 1.5x). The margin, never the
//                          tx shape, carries the staleness risk.
//   EDGE_SPIKE_BPS         quote edge (bps of notional) that arms the adaptive
//                          sizing ladder, default 60. Quotes at or below it
//                          leave the whole eval path byte-for-byte untouched.
//   EDGE_SPIKE_SIZES       comma-separated larger leg sizes in USDC probed when
//                          a quote is armed, default "12000,20000,30000". Each
//                          entry is capped at EDGE_SPIKE_MAX_USDC and at the
//                          pullable balance; buys are additionally capped at
//                          the EDGE_MAX_BASE_USD inventory headroom. Sizes that
//                          end up at or below the base leg are not re-quoted.
//                          "0" disables.
//   EDGE_SPIKE_MAX_USDC    hard cap on one edge leg, default 30000. The bounded
//                          pull grants (USDC and per-market base) are sized to
//                          cover the largest configured leg, so an armed leg's
//                          pull never outruns its allowance.
//   EDGE_BUY_DRAWDOWN_BPS  regime floor on the rolling window's peak drawdown
//                          that suppresses buy-direction edge legs, default
//                          150. In a fast selloff the venue quotes a buy chases
//                          are stale/cascading, so "edge" buys just accumulate
//                          base inventory that keeps marking down — the quote
//                          spread is real but the notional keeps falling. Sell
//                          legs and pair legs are untouched (sells de-risk the
//                          same inventory, pairs are atomic round-trips): this
//                          is a regime gate on the SAME signal the sleeve guard
//                          already watches (shared rolling fair window sized by
//                          SLEEVE_GUARD_LOOKBACK_BLOCKS, not a second
//                          tracker), not a strategy change. "0" disables the
//                          gate.
//   EDGE_BUY_RESUME_BPS    buys stay suppressed until the drawdown recovers
//                          below this, default 60 — hysteresis so a
//                          dip -> dead-cat bounce -> dip stair cannot flap the
//                          gate off at each local top. "0" holds until the
//                          drawdown fully heals (a new window high), never a
//                          permanent latch; a value at/above
//                          EDGE_BUY_DRAWDOWN_BPS clamps down to it (plain
//                          threshold, no hysteresis).
//   EDGE_BUY_DRAWDOWN_SCALE
//                          fraction of the normal buy size kept while
//                          suppressed, in bps, default 0 = skip buy legs
//                          outright. 1-10000 shrinks the base EDGE_LEG_USDC
//                          leg and every armed spike size to scale/10_000 of
//                          normal (clamped at 10000; a spike-sized buy is
//                          still a buy).
//   EDGE_EXIT_GATE         executable-exit gate on buy-direction edge legs,
//                          default 1 (on). A buy is dropped unless the best
//                          sell-quote resale of exactly the bought amount —
//                          across every venue on that market — covers
//                          notional + gas + alpha by EDGE_EXIT_MIN_BPS. The
//                          floor asserts cost+alpha AT THE ORACLE FAIR, which
//                          on this devnet is a mark nobody pays: venues can
//                          sit 10-45% under fair for hours, so a floor-true
//                          fill still books inventory whose realizable exit
//                          is already underwater (the phantom-edge regime).
//                          The gate makes the mark prove a venue price before
//                          the leg can fire.
//   EDGE_EXIT_MIN_BPS      resale margin required over cost+gas+alpha, in bps
//                          of that total, default 0 (a resale that merely
//                          covers costs passes — the gate bounds loss, it is
//                          not a second profit threshold).
//   EDGE_EXIT_FAIR_BPS     additional mark-relative floor, in bps of the
//                          expected fill's oracle-fair value the best resale
//                          must reach, default 0 (off). When on, the gate
//                          fires a second quote wave at the expected fill
//                          size (amountOut) and requires that resale to
//                          recover (10000-bps)/10000 of its fair value — a
//                          per-unit resale-px bound. Cost-relative cover
//                          still passes in a phantom-edge regime — the broken
//                          venue resells its own fill — so buys pile up base
//                          that only looks profitable at a mark nobody pays.
//                          Setting e.g. 3000 requires the resale to reach
//                          70% of fair at fill size: real arbs pass,
//                          broken-pool buys die.
//   EDGE_SHRINK_RETRY      on an exit-uncovered skip, re-quote the buy and the
//                          resale wave once at half the notional, default 1.
//                          Halving cuts the required cover while the resale
//                          px per unit improves on impact — a leg the gate
//                          drops full-size can clear it shrunk, and real
//                          quotes decide. "0" disables.
//   EDGE_SHRINK_MIN_USD    smallest notional the shrink retry quotes, default
//                          2000 (a leg below this is not worth a wave).
//   BACKRUN_ENABLED        informed-flow backrun lane, default 0 and currently
//                          hard-disabled in code (the env cannot re-enable it).
//                          When a venue's quoted px moves BACKRUN_TRIGGER_BPS
//                          block-over-block while the fair feed moved under
//                          half that, the lane would quote ONE rebalancing leg
//                          on that venue toward fair. That mean-reversion
//                          assumption is toxic under the post-2026-10 gap
//                          dynamics: informed venue moves often lead the fair
//                          feed instead of reverting, so the lane sells into
//                          upward-informed flow (or buys downward flow) and
//                          the fill lands after the move. Devnet measurement
//                          2026-11-24/25 initially attributed a 43-send,
//                          -$2,103.89 realized cohort to this lane by block
//                          proximity; the direct `backrun` marker later showed
//                          most of those were ordinary sell-edge fills in the
//                          same informed-flow regime (tagged backrun sends were
//                          2, realized -$0.39). The small tagged sample is not
//                          proof of profitability, and the trigger remains the
//                          same adverse-selection signal, so keep the machinery
//                          for a redesign but do not let ops config fire it.
//   BACKRUN_TRIGGER_BPS    block-over-block venue-px dislocation that arms a
//                          band, default 40. The fair feed must have moved
//                          less than half the venue's move over the same
//                          blocks — oracle drift moves both together and
//                          never arms the lane.
//   BACKRUN_COOLDOWN_BLOCKS per-band (market+venue) pause once an armed leg
//                          quotes, default 5 — one rebalancing attempt per
//                          landing, not a re-fire every block while the
//                          dislocation settles. A trigger whose leg a gate
//                          blocks (inventory, sleeve guard, drawdown, empty
//                          balance) does NOT consume the cooldown — it can
//                          retry the moment the gate clears.
//   BACKRUN_MAX_USDC       rebalancing leg size cap in USDC, default the
//                          largest configured edge leg (the EDGE_SPIKE_SIZES
//                          cap or EDGE_LEG_USDC). Buys stay inside
//                          EDGE_MAX_BASE_USD headroom and the owner's USDC
//                          balance; sells inside the held base.
//   ADAPT_ENABLED          in-agent adaptive tuning (adaptive.ts), default 1.
//                          Ports the retired edge-tuner.sh policy into the
//                          runner: once per block, rolling-window stats
//                          retune EDGE_MIN_ALPHA_USD between
//                          ADAPT_ALPHA_{LOW,MID,HIGH}_USD (2/3/this env's
//                          value) and the sweep scale ceiling between
//                          ADAPT_SWEEP_CAP_{LOW,HIGH}_USD (3200/configured
//                          SWEEP_SCALE_MAX_USD). Inputs: every `skip-net`
//                          row's quoted net, edge/sweep `reconcile` realized
//                          nets, and per-`kind:venue` send/revert counts.
//                          A lane whose revert share tops
//                          ADAPT_LANE_REVERT_BPS over
//                          ADAPT_LANE_WINDOW_BLOCKS gets its min-alpha/
//                          min-net floor multiplied by
//                          ADAPT_LANE_MARGIN_BPS/10000. Loss rules need the
//                          reconcile ledger (RECONCILE_ENABLED=1); ADAPT_* envs
//                          override every threshold without code changes.
//                          Below-floor quotes enter the skip-net counters at
//                          gross minus a modeled execute gas —
//                          ADAPT_EDGE_MODEL_GAS, default 300000.
//   EDGE_DIV_HALT_USD      cumulative realized-vs-expected shortfall that
//                          halts an edge base's legs, default 100 — the
//                          breaker is per base token so a phantom-edge
//                          regime on one market freezes only that base.
//                          After
//                          every landed edge send the runner measures the
//                          EOA's token deltas from the receipt's Transfer
//                          logs, marks them at the block's best exit price,
//                          nets gas, and accumulates expectedNet - realizedNet
//                          as `divUsd`. When the shortfall reaches this bound
//                          the edge class stops sending for
//                          EDGE_DIV_HALT_BLOCKS and an `edge-halt` event is
//                          logged; the ledger then settles expectedUsd8 to
//                          realizedUsd8 + EDGE_DIV_RESUME_USD so a fresh
//                          resume-level of under-delivery re-arms it. <= 0
//                          disables the breaker (reconcile logging still
//                          runs).
//   EDGE_DIV_RESUME_USD    post-halt shortfall baseline re-arm level, default
//                          0 — after a halt the ledger acknowledges the loss
//                          once; further bleeding of the same size must
//                          accumulate a full halt bound again.
//   EDGE_DIV_HALT_BLOCKS   halt horizon in blocks, default 150 (~5min at 2s
//                          blocks).
//   EDGE_DIV_STATE_PATH    breaker persistence file, default
//                          <ARB_LOG_PATH>.edge-div.json. The ledger is written
//                          after every reconciled edge send and re-read at
//                          launch, so a crash + watchdog relaunch inside the
//                          halt horizon cannot silently reopen the edge
//                          class. "" disables persistence (a restart then
//                          resets the ledger — a deliberate manual clear).
//   RECONCILE_ENABLED      realized-vs-quoted ledger, default 1 (on). After
//                          every stable/slow/edge/pair send the runner decodes
//                          the receipt's Transfer logs for EOA-touching token
//                          deltas, marks them at fair AND at the block's best
//                          exit price, subtracts the gas cost, and emits a
//                          `reconcile` record next to the expected netUsd —
//                          the missing ledger that let the phantom-edge bleed
//                          run 8.5h unnoticed. Reverted sends have empty logs
//                          and score as -gas only. "0" disables.
//   GMX_WATCH              read-only GMX ETH_USD perp capacity monitor, default 0
//                          (off). When 1, each block reads the market's reserve
//                          headroom per side, the flow account's position sizes,
//                          and the mock oracle's deviation from the fair feed;
//                          emits an edge-triggered `gmx-watch` JSONL record when a
//                          trigger fires. eth_call only — never signs a tx.
//   GMX_WATCH_ADDRS        JSON override of the contract set (deployments rotate);
//                          defaults to the current segment's addresses.
//   GMX_WATCH_MIN_FREE_USD headroom alert threshold per side, default 50000.
//   GMX_WATCH_DEVIATION_BPS mark-vs-fair alert threshold in bps, default 25.
//   GMX_WATCH_FLOW_ACCOUNT account whose positions are tracked, default the
//                          observed flow account 0xc2F93dd0…DADcD.
//   GMX_WATCH_FLOW_DROP_USD flow-position drop epsilon in USD, default 1000.
//   GMX_LANE_OBSERVE       observe-mode GMX perp lane, default 0 (off). When 1,
//                          each block reads the venue (gmx-lane.ts readGmxVenue),
//                          runs the basis-capture gate (planGmxOrder), and logs
//                          `gmx-plan` when an order would fire or `gmx-skip` on
//                          gate-reason transitions. READ-ONLY — never signs.
//   GMX_LANE               live mode, default 0 (off). When 1, plans become real
//                          orders: a create is sent through ExchangeRouter
//                          multicall (`gmx-sent`), positions are tracked via
//                          Reader.getPosition (`gmx-opened`), and each open side
//                          is closed (`gmx-close-sent`) when the basis is
//                          realized, the deviation flips, or max hold expires.
//                          One create is in flight at a time (gmx-create-stale
//                          re-gates after GMX_LANE_CREATE_STALE_BLOCKS, first
//                          sending cancelOrder(key) — `gmx-cancel-sent` — so a
//                          keeper-skipped order's collateral + exec fee is
//                          released instead of locking permanently).
//                          Startup approves USDC to the Router, bounded to
//                          maxPosition/maxLeverage, topped up when a planned
//                          order's collateral exceeds the remaining grant.
//                          --dry-run suppresses live sends entirely and falls
//                          back to the observe plan-preview path.
//   GMX_LANE_ADDRS         JSON override of the lane's contract/token set
//                          (deployments rotate; same convention as GMX_WATCH_ADDRS).
//   GMX_LANE_OBSERVE_USDC  synthetic owner-USDC balance the gate sees in
//                          observe mode, default 1000000 — the lane has no
//                          position tracking there, so sizing is judged against
//                          this standing balance instead of the wallet's.
//   GMX_LANE_EDGE_BPS / GMX_LANE_HEADROOM_BPS / GMX_LANE_DELAY_BPS /
//   GMX_LANE_MAX_ORDER_USD / GMX_LANE_MIN_ORDER_USD / GMX_LANE_MAX_LEVERAGE /
//   GMX_LANE_MAX_POSITION_USD / GMX_LANE_EXEC_FEE_USD
//                          gate-knob overrides (defaults in gmx-lane.ts).
//   GMX_LANE_CLOSE_BPS     live close trigger on |mark-fair|, default 5 — and
//                          the flip threshold for the adverse-deviation exit.
//   GMX_LANE_CLOSE_SLIP_BPS acceptable-price slack on the close, default 100.
//   GMX_LANE_MAX_HOLD_BLOCKS cap on a position's age, default 600.
//   GMX_LANE_CREATE_STALE_BLOCKS before an unexecuted create/decrease is
//                          assumed cancelled and re-gated, default 30.
//   GMX_LANE_GAS_LIMIT     gas limit on create/decrease sends, default 3000000.
//
// Two more strategies scan alongside (both OFF by default — enable at deploy time):
//
//   eUSD redemption loop (REDEEM_ENABLED): during eusdDepeg episodes eUSD trades
//   below $1 on its stableswap pool. A single tx through contracts/AtomicRedeem.sol
//   flash-borrows USDC, buys eUSD on the pool, redeems it at par via the Liquity
//   redemptionHelper (which computes trove hints in-tx — the oracle moves every
//   block so off-chain hints are stale by construction), unwinds the ETH back to
//   USDC on the twocrypto pool, and repays the loan. The unwind leg's minOut is set
//   to amount+premium+floor, so a window that closed since quoting reverts
//   atomically. Size is capped by Aave liquidity, the pool's eUSD balance and
//   REDEEM_MAX_USDC, never by the owner's balance.
//
//   LST discount leg (LST_ENABLED): the LST/WETH stableswap pool can price LST
//   below the vault's convertToAssets rate, while the scorer credits held LST at
//   the rate the withdrawal queue can pay (sdk/src/protocols/lst.ts). The leg buys
//   LST on the pool through ArbExecutor and sweeps it to the owner to hold —
//   profitToken is LST itself, with minProfit floored at (notional + floor) worth
//   of LST at the vault rate. Two pull paths are scanned each block: WETH -> LST
//   when the owner holds WETH (single hop, no venue fee on entry), and
//   USDC -> WETH -> LST through each WETH venue otherwise. Exiting LST via the
//   vault's request+claim queue is left as a follow-up; holding accrues the
//   vault's target APY meanwhile.
//
//   LST mint->sell arb leg (LST_ARB_ENABLED): the same venue pair run
//   backwards. When the pool pays MORE WETH per LST than the vault's
//   convertToAssets mint rate, the leg deposits WETH into the vault (instant
//   ERC4626 mint, no fee) and sells the minted shares into the pool inside one
//   ArbExecutor.execute — profitToken is WETH and minProfit is floored at the
//   pull's cost basis + gas + LST_ARB_MIN_NET_USD, so a window that closes
//   between quote and send reverts to gas cost only. The premium is
//   flow-driven (~10bps, self-annihilating under the leg's own sells), so the
//   leg probes a size ladder each block rather than one target: WETH -> mint
//   -> sell when the owner holds WETH, and USDC -> WETH -> mint -> sell
//   through each WETH venue otherwise. Measured on the devnet (blocks
//   ~36950-37160): +9.9-11.4bps gross over 0.5-3 WETH, peak $ edge at ~5 WETH,
//   gas ~342k — profitable at the deployed 0.5 gwei fee cap, marginal at the
//   5 gwei default cap.
//
//   REDEEM_ENABLED        eUSD redemption loop on, default 0.
//   ATOMIC_REDEEM_ADDRESS deployed AtomicRedeem (see --deploy-redeem).
//   REDEEM_SIZES_USD      comma-separated flash loan sizes probed per block,
//                         default "1000,3000,8000,20000".
//   REDEEM_MAX_USDC       cap on the flash principal, default 20000.
//   REDEEM_POOL_SHARE_BPS cap on the share of the pool's eUSD balance one loop may
//                         take, default 6000.
//   EUSD_MAX_UNITS        cap on eUSD bought per loop, default 20000.
//   REDEEM_SLIPPAGE_BPS   min_dy discount on the pool buy leg, default 50.
//   REDEEM_MAX_ITER       maxIterations passed to the redemption helper, default 30.
//   REDEEM_PREMIUM_HEADROOM_BPS — extra bps over the quoted flash premium inside
//                         the owed bound, default 2.
//
//   eUSD slow redemption leg (EUSD_SLOW_ENABLED): the same pool->redeem->unwind
//   loop as the atomic path but run by the EOA over 2-3 sequential txs — buy
//   eUSD on the pool with the owner's own USDC (no flash loan), redeem the held
//   balance via the redemptionHelper next block, wrap the ETH payout, and
//   unwind WETH -> USDC on the twocrypto pool. Without the flash premium and
//   the single-tx estimate margin its all-in gas is roughly half the atomic
//   path's, so it clears on the shallow discounts (~100-200bps) whose gross
//   cannot cover the atomic leg's ~$18. The trade-off is non-atomicity: the
//   redemption/unwind quotes can drift between blocks (bounded by the observed
//   operator buyback tail and by every send's live estimate*1.3 gas limit).
//   One in-memory position at a time (idle -> bought -> redeemed); on restart
//   a non-zero eUSD balance resumes at the redeem step when the modeled unwind
//   still clears gas + floor, and entries defer EUSD_SLOW_DEFER_BLOCKS after
//   an atomic fire so the two legs never chase the same dislocation.
//
//   EUSD_SLOW_ENABLED     slow leg on, default 0.
//   EUSD_SLOW_SIZES_USD   comma-separated USDC buy sizes probed per block,
//                         default "500,1000,2000" — smaller than REDEEM_SIZES_USD
//                         because the alpha peaks where the atomic gas can't be
//                         covered.
//   EUSD_SLOW_MAX_USDC    cap on the owner's USDC the leg may spend per entry,
//                         default 3000 (principal is a real balance, not a loan).
//   EUSD_SLOW_MIN_BPS     minimum pool-implied eUSD discount to price a size,
//                         default 30.
//   EUSD_SLOW_DEFER_BLOCKS pause entries after an atomic send, default 12.
//   EUSD_SLOW_FOLLOW_GAS  override for the redeem+wrap+unwind gas forecast in
//                         the entry net-gate, default 0 = SLOW_FOLLOW_GAS
//                         (measured on the anvil fork).
//   EUSD_SLOW_MAX_ATTEMPTS park a failing phase for EUSD_SLOW_DEFER_BLOCKS
//                         after this many failed sends/estimates, default 12 —
//                         the position retries once per window and a restart
//                         also re-enters it via the resume check.
//
//   eUSD mint->sell arb leg (EUSD_MINT_ENABLED): the redemption loop run
//   backwards. When the eUSD/USDC pool pays over $1 per eUSD net of its swap
//   fee, the leg draws eUSD at par through BorrowerOperations.openTrove —
//   WETH collateral, unwrapped into the call's msg.value — and sells the draw
//   into the pool. The bundle is three sequential EOA txs (WETH.withdraw,
//   openTrove, pool.exchange) inside one send slot; ArbExecutor cannot carry
//   msg.value into openTrove, so the leg is EOA-direct like the slow
//   redeemer. The draw is capped by EUSD_MINT_MAX_USD and by the owner's WETH
//   at MCR x EUSD_MINT_TARGET_ICR_BPS; the booked debt must still clear
//   Liquity's MIN_NET_DEBT. The trove stays open afterwards (tracked via
//   getEntireDebtAndColl — an open trove blocks re-entry at
//   EUSD_MINT_MAX_TROVES) unless EUSD_MINT_CLOSE_TROVE=1 and held eUSD covers
//   the net debt.
//
//   EUSD_MINT_ENABLED     mint->sell leg on, default 0. Needs STABLE_CONFIG
//                         borrowerOperations + sortedTroves.
//   EUSD_MINT_MIN_BPS    minimum over-par premium after the pool's swap fee,
//                         default 50.
//   EUSD_MINT_MAX_USD    cap on the eUSD draw per bundle, default 5000.
//   EUSD_MINT_COOLDOWN_BLOCKS pause after a sent bundle, default 5.
//   EUSD_MINT_MAX_TROVES max simultaneous open troves before re-entry is
//                         gated, default 1 (Liquity allows one per address).
//   EUSD_MINT_SLIPPAGE_BPS min_dy discount on the pool sell, default 50.
//   EUSD_MINT_TARGET_ICR_BPS collateral posted at MCR x this ratio,
//                         default 15000 (~165% ICR at MCR 110%).
//   EUSD_MINT_MAX_FEE_BPS _maxFeePercentage bound on the borrowing fee,
//                         default 500.
//   EUSD_MINT_CLOSE_TROVE close a held trove once the owner's eUSD covers
//                         its net debt, default 0 (keep the position).
//   EUSD_MINT_OPEN_GAS / EUSD_MINT_SELL_GAS
//                         fixed gas bounds for the openTrove / exchange steps
//                         (defaults 800000 / 350000) — they can't be
//                         estimated pre-bundle since they depend on earlier
//                         steps having landed.
//   Persist-type depeg detection (depeg-math.ts): a rolling K-of-M window over
//   the pool-implied eUSD discount shared by both redemption legs. It keeps
//   the legs off single-block flicker and rides through the fade — armed
//   persists until M consecutive blocks show no discount, so shallow-
//   but-persistent depegs keep being evaluated while the fee still decays.
//   A blocked window emits depeg-watch with the decay ETA to its break-even
//   fee (the "wait N blocks" decision, answered as first crossing, never).
//   EUSD_DEPEG_MIN_BPS   a block counts as "discount present" above this
//                        pool-implied discount, default 20.
//   EUSD_DEPEG_K         hits inside the window needed to arm, default 3.
//   EUSD_DEPEG_M         window length in blocks, default 8. K=1,M=1
//                        degenerates to the old single-block trigger.
//   EUSD_DEPEG_ATOMIC_DEEP_NET_USD
//                        an unarmed atomic quote still fires at net >= this —
//                        the atomic leg's flicker cost is a reverted tx's gas,
//                        so deep sudden dislocations stay fair game, default
//                        25. Set 0 to restore the unconditional atomic
//                        trigger; very high makes the atomic leg armed-only.
//                        The slow leg has no override (real principal over
//                        2-3 txs): armed always. Once armed its per-size
//                        discount gate relaxes to min(EUSD_SLOW_MIN_BPS,
//                        EUSD_DEPEG_MIN_BPS).
//   SLEEVE_GUARD_ENABLED  sleeve-guard overlay on, default 0. A trailing
//                         stop-loss on the base sleeve: while a fair downtrend
//                         is confirmed it sells the held WETH/WBTC inventory to
//                         USDC via the segment's curve-twocrypto unwind pool in
//                         capped chunks, and it never re-buys — re-sleeving is
//                         left to normal edge flow once fair recovers.
//   SLEEVE_GUARD_DRAWDOWN_BPS
//                         trigger floor: fair this many bps under the rolling
//                         lookback peak, default 150.
//   SLEEVE_GUARD_LOOKBACK_BLOCKS
//                         rolling fair window the peak/low/trend come from,
//                         default 30.
//   SLEEVE_GUARD_RESUME_BPS
//                         fair must recover this many bps off the episode low
//                         before sleeve accumulation resumes (also the V-shape
//                         skip: an already-completed rebound never triggers),
//                         default 75.
//   SLEEVE_GUARD_IDLE_BLOCKS
//                         end the cooldown after this many blocks without a
//                         fresh trigger, default = LOOKBACK_BLOCKS.
//   SLEEVE_GUARD_MAX_UNWIND_USDC
//                         per-block unwind cap in whole USDC, default 4000.
//                         Each chunk is fee-checked against the in-USDC it
//                         would return, like the edge/slow legs.
//   SLEEVE_GUARD_SLIPPAGE_BPS
//                         minDy tolerance on the unwind swap, default 100.
//   SLEEVE_GUARD_MAX_DISCOUNT_BPS
//                         skip a chunk whose unwind quote sits this far under
//                         the fair notional — a stop-loss caps the bleed, it
//                         does not dump into a dislocated pool, default 150.
//   SLEEVE_GUARD_MAX_GAS_BPS
//                         skip a chunk whose gas estimate exceeds this share
//                         of the unwind notional, default 100 (1%).
//   LST_ENABLED           LST discount leg on, default 0.
//   LST_MAX_UNITS         whole LST targeted per trade, default 2.
//   LST_HOLD_MAX_UNITS    pause buys while the owner holds this much LST,
//                         default 10 (bounded inventory; the scorer marks it at
//                         the vault rate while the queue is reachable).
//   LST_QUEUE_MAX_BLOCKS  pause buys while the vault's estimateDelayBlocks wait
//                         exceeds this, default 288 (the scorer marks held LST
//                         at the pool's exit quote, not par, under congestion).
//   LST_HORIZON_BLOCK     optional epoch-end block; when set, buys also stop
//                         once block + estimated queue wait would pass it.
//                         Unset, the gate falls back to the manifest-derived
//                         day boundary (the same horizon the exit lane uses).
//   LST_CARRY_ENABLED     LST carry-entry leg on, default 0. Enters discounted
//                         shares ONLY while the exit lane is enabled and the
//                         withdrawal queue can still finalize inside the
//                         horizon — the bought shares are handed to that lane
//                         (queue/claim/pool-exit); the entry itself never
//                         sells. Each block it picks the cheaper of the two
//                         entry routes per pull: the LST pool's exchange
//                         (share-out beats the vault rate) or the vault's
//                         deposit (minted shares beat it).
//   LST_CARRY_MAX_SHARES_UNITS  hold cap in whole LST, default 2 — entries
//                         stop while the owner carries this much; the queue's
//                         1-asset-per-block throughput is the pace anyway.
//   LST_CARRY_MAX_WETH    per-entry WETH input cap, default 2.
//   LST_CARRY_MIN_SPREAD_BPS  net-of-gas spread the fill's vault-rate value
//                         must beat its cost basis by, default 10.
//   LST_CARRY_MIN_NET_USD net-of-gas floor for this leg, default 1 — also the
//                         on-chain minProfit floor's profit component.
//   LST_CARRY_FEE_BID_WEI this leg's fee bid, default 100000000 (0.1 gwei) —
//                         the chain charges the whole bid, so the runner's
//                         0.5-gwei entry bid would donate margin on a leg
//                         whose gross is a few dollars per block.
//   LST_CARRY_FEE_CAP_WEI fee ceiling for this leg, default 500000000
//                         (0.5 gwei), always clamped under ARB_FEE_CAP_WEI.
//   LST_ARB_ENABLED       LST mint->pool-sell arb leg on, default 1;
//                         set 0 to disable.
//   LST_ARB_SIZES_WETH    comma-separated WETH mint sizes probed per block,
//                         default "0.5,1,2,5".
//   LST_ARB_MAX_WETH      cap on WETH deposited per fire, default 5.
//   LST_ARB_MIN_EDGE_BPS  minimum gross edge (pool sell px over vault rate)
//                         before a size is priced out, default 200 — devnet fills
//                         still faded/reverted around 75-167bps, so the lane only
//                         prices genuinely large dislocations.
//   LST_ARB_MIN_NET_USD   net-of-gas floor for this leg, default 1 — separate
//                         from STABLE_MIN_NET_USD because the micro-arb's
//                         gross is ~$10 at cap.
//   LST_ARB_MINT_DRIFT_PPM  mint buffer against a vault-rate accrual landing
//                         between quote and send, default 10 (ppm of the mint
//                         = ~0.1bps; unsold dust sweeps to the owner).
//   LST_EXIT_ENABLED      held-LST lifecycle on, default 1: shares swept to the
//                         owner get a managed exit — pool sell at/above a fair
//                         floor, a queued vault withdrawal timed to finalize
//                         inside the day boundary, and claims whenever a
//                         request matures. The reconcile mark for held shares
//                         follows the scorer's own rule (vault rate while a
//                         same-size queue still fits inside the horizon, else
//                         the full-size pool exit quote), so the ledger stops
//                         pricing a held pile at a stale or absent mark.
//   LST_EXIT_MAX_DISCOUNT_BPS  pool-sell floor = convertToAssets(shares) x
//                         (1 - this), default 15 — a worse fill reverts rather
//                         than exits below the discount cap.
//   LST_EXIT_MIN_NET_USD  net-of-gas floor (over the floor) for a sell to
//                         fire, default 1.
//   LST_EXIT_SELL_SLIPPAGE_BPS  min_dy buffer under the sell quote, default 10.
//   LST_EXIT_MIN_UNITS    dust floor on held shares, default 0.01.
//   LST_QUEUE_MARGIN_BLOCKS  safety pad on the vault's estimateDelayBlocks
//                         wait before a queue is sent (the wait must fit this
//                         deep inside the horizon), default 48.
//   LST_QUEUE_LEAD_BLOCKS how early before the latest safe block the queue
//                         send opens — spacing the drift in the queue's own
//                         drain estimate (a dust request bumps queueDrainBlock),
//                         default 64.
//   LST_EXIT_RETRY_BLOCKS cooldown after a reverted lifecycle send,
//                         default 16.
//   LST_EXIT_EAGER_SELL   sell ahead of the queue window when the pool
//                         clears floor + margin, default 0 — held capital
//                         rotates back to WETH now instead of waiting for
//                         the due window; queue-due still wins.
//   LST_EXIT_EAGER_GAS    modeled gas for the eager-sell margin,
//                         default 500000.
//   LST_EXIT_TRANCHE_UNITS  max shares one exit send covers, default the
//                         LST_CARRY_MAX_SHARES_UNITS cap — an over-cap
//                         holding unwinds a tranche a block, each send
//                         pricing its own depth instead of a full-size
//                         quote the pool/queue can never clear. "0"
//                         disables tranching (whole position per send).
//   LST_EXIT_MANIFEST_PATH  run manifest for the day-boundary horizon,
//                         default ERIS_MANIFEST then ~/.ascon/manifest.json;
//                         missing/unreadable -> horizon 0 (queue never
//                         auto-fires; sell and claim still work).
//                         LST_HORIZON_BLOCK > 0 overrides the derivation.
//   STABLE_MIN_NET_USD    shared net-of-gas floor for both legs, default 5.
//   STABLE_CONFIG         JSON override of the stable-leg contract map below —
//                         venues rotate between segments.
//   MIN_ETH_WEI           low-fuel floor in wei, default 0.01e18 (0.01 ETH).
//                         While the owner EOA's ETH is below it the runner
//                         pauses every discretionary send — the five scans,
//                         plan sends, slow phases and approve-topup — and
//                         emits a throttled `fuel-low` event. The
//                         sleeve-guard's unwind is exempt: a protective send
//                         must outlast the tank, and once the account truly
//                         cannot pay its sends are rejected pre-flight anyway
//                         (zero marginal burn). The startup funding approves
//                         skip too, so a starved restart cannot crash-loop.
//                         "0" disables the guard — the eval path is then
//                         byte-identical to before (no extra RPC read, no
//                         new events). While the balance sits at/above the
//                         floor the only added cost is one eth_getBalance per
//                         block; no events are emitted.
//   MIN_ETH_REFUEL        in-runner self-rescue, default 1: below the floor,
//                         the runner sends a 0-gwei WETH.withdraw for
//                         min(weth, target - balance) — free on a baseFee=0
//                         chain, and idempotent against the external
//                         watchdog's own 0-gwei unwrap (a duplicate unwrap
//                         loses the nonce race or reverts at zero cost; the
//                         watchdog's ~2min poll remains the backstop when
//                         WETH is empty). "0" = event-only; recovery is left
//                         to the watchdog entirely.
//   MIN_ETH_REFUEL_TARGET_WEI
//                         unwrap enough WETH to reach this balance, default
//                         0.02e18 (never below MIN_ETH_WEI).
//   MIN_ETH_REFUEL_GAS    explicit gas limit on the withdraw, default 45000
//                         (the ops refuel script's proven value).
//   MIN_ETH_REFUEL_COOLDOWN_BLOCKS
//                         minimum blocks between refuel attempts, default 6 —
//                         one send per window so a dust-WETH account cannot
//                         spam the mempool every block.
//   MIN_ETH_LOG_BLOCKS    `fuel-low` throttle, default 60.
//   ARB_PREFLIGHT_CHECK   startup contract-identity verification, default 1.
//                         Once, before the first send, every configured
//                         address is probed — only the ones the enabled legs
//                         consume: bytecode present, ArbExecutor's owner() ==
//                         this wallet AND a no-op execute() completing (an
//                         owner-returning impostor still fails the call),
//                         curve/stable pools' coins() matching the configured
//                         pair, balancer poolIds containing both tokens,
//                         feeds answering positive, AtomicRedeem's full
//                         constructor map (usdc/eusd/aavePool/eusdPool/helper/
//                         weth + both coin-index sets + wethPool resolving
//                         WETH/USDC). A mismatch throws with the failing
//                         probe named — the run dies before the funding
//                         approve instead of approving or trading into a
//                         mistyped or stale venue map (venues rotate between
//                         segments; a stale map is a deceptive-pool
//                         equivalent we would have built ourselves).
//                         "0" restores the old behavior (bad addresses only
//                         fail inside a revert at send time).
//   ARB_REVERT_TRIP       revert-storm breaker, default 0 = off. After this
//                         many consecutive landed-but-reverted ENTRY sends
//                         (receipts counted in reconcileSend; slow exits are
//                         streak-neutral — they keep firing during a mute),
//                         new ranked entries are suppressed for
//                         ARB_REVERT_MUTE_BLOCKS blocks — a persistently
//                         out-raced or broken-window regime otherwise pays
//                         ~0.3M gas per send every block forever.
//                         Slow-position exits, sleeve-guard unwinds, approve
//                         top-ups and refuels are exempt: they finish/protect
//                         state, not open risk.
//   ARB_REVERT_MUTE_BLOCKS
//                         mute length after a trip, default 60.
//   ARB_BAND_REVERT_COOLDOWN_BLOCKS
//                         same-band revert brake, default 30. After a band
//                         send (pair — including thin/flash/multi variants —
//                         edge leg, or sweep entry) lands reverted, that
//                         exact market x venue x direction band is
//                         suppressed for this many blocks instead of
//                         re-sending into the same contest. The brake is
//                         keyed per band, so other bands and lanes keep
//                         trading while one contest sits out. Each revert
//                         also ratchets the band's margin floor to the
//                         reverted send's simulated net: the band is only
//                         re-quoted when the new quote beats a margin that
//                         already reverted. A landed send re-opens the band
//                         and resets its floor. 0 disables the cooldown
//                         (the observed-margin floor still applies).
//   SEND_MIN_NET_USD    static net-of-gas floor for band sends, default 1
//                         — a pair/edge/sweep plan whose simulated net is
//                         below this is skipped rather than sent into a
//                         likely revert. Composes with each lane's own
//                         floor (the effective bar is the max) and with the
//                         per-band observed floor above; non-band legs keep
//                         their own gates. 0 disables the static floor.
//
//   Sweep leg (SWEEP_ENABLED): direct-EOA 2-tx venue-spread arbitrage — the
//   same market x buyVenue x sellVenue round trip the pair scan quotes, taken
//   as two sequential EOA swaps (router/pool/vault directly, not through
//   ArbExecutor) for the thin spreads whose gross cannot cover the atomic
//   route's execute+assert+sweep gas. The trade-off vs atomic is leg risk:
//   once leg-1 lands, the bought base is the EOA's own inventory until leg-2
//   sells it, so the leg caps sizes small, floors leg-2's minOut at
//   principal+gas+net (the same provable-profit bar the atomic assert
//   enforces), re-quotes a rescue venue inside the block when leg-2 reverts,
//   and bounds whatever is left as a fair-floored residual for the next
//   block's unwind. It shares the runner's single-sender slot (one ranked
//   send per block), the approve-topup pipeline (its own per-venue spender
//   grants), EvalLanes and reconcileSend — the only footprint on the other
//   legs is one extra read lane they never wait on. Design + ops notes live
//   in ops/sweeper.md.
//   SWEEP_ENABLED         sweep leg on, default 1; "0" = no reads, no events.
//   SWEEP_MODE            auto (default) | atomic-only | sweep-only | off —
//                         who may act on the block's spread. auto hands it to
//                         sweep-mode.ts's pure signal decision; the pins only
//                         override the regime read, every risk gate still
//                         applies. The mode event (sweep-mode) logs the
//                         signals and reasons per market.
//   SWEEP_MODE_MAX_SPREAD_BPS
//                         maximum sub-atomic spread auto mode may leg into,
//                         default 40 — wider devnet spreads were informed-flow
//                         volatility rather than capturable thin spread.
//   SWEEP_BASES           comma-separated bases to sweep, default "WETH,WBTC"
//                         — filtered to segment markets that also have a fair
//                         feed (divergence/residual floors need the oracle).
//   SWEEP_SIZES_USD       comma-separated USDC ladder probed per block,
//                         default "200,400,800" — small on purpose: venue
//                         quotes carry impact, so each candidate is quoted at
//                         the exact size it would trade.
//   SWEEP_MAX_USD         cap on USDC in per round trip, default 800 — also
//                         the max residual bound (entries pause while one is
//                         open, so total sweep inventory risk <= this at fair).
//   SWEEP_SCALE_SIZES_USD comma-separated extra ladder rungs probed ONLY when
//                         the base ladder's measured spread-at-size arms them,
//                         default "" (off). Opt-in size extension: with the
//                         gate unconfigured the lane is byte-identical — same
//                         quote waves, same candidates, same sends.
//   SWEEP_SCALE_ARM_BPS   base-ladder winning spread at/above which the extra
//                         rungs get quoted, default 0 (off) — thin blocks
//                         never pay the extra quote wave.
//   SWEEP_SCALE_MAX_USD   hard ceiling for the extra rungs, default =
//                         SWEEP_MAX_USD. When the ladder is armed (SIZES +
//                         ARM set) it also widens the approve-grant envelope
//                         and the effective residual bound — sweep inventory
//                         risk per round trip <= this at fair. A scaled rung
//                         only earns a preferred attempt ahead of the base
//                         winner when it clears the min-edge floor AND beats
//                         it on gross — and under auto mode only inside this
//                         lane's band (below the atomic route's breakeven at
//                         its size). The base winner stays queued behind it
//                         as the fallback attempt.
//   SWEEP_SCALE_MIN_EDGE_BPS
//                         absolute spread floor for scaled rungs, default 0
//                         (off — the base floor plus any drift term). Use this
//                         for the measured entry band: exact-size quotes
//                         already include the rung's own impact, while the
//                         adaptive drift term can still tighten above this
//                         floor after fills are measured.
//   SWEEP_SCALE_DRIFT_BPS_PER_KUSD
//                         size-proportional addition to the scaled rung's
//                         min-edge floor, default 0 (off — the flat floor).
//                         Fill drift scales with size: a 3,200-USD round
//                         trip pays ~10bps+ of quote-vs-fill slippage that
//                         a flat min-edge sized for $800 does not cover.
//                         E.g. 5 -> a 3,200 rung needs spread >= min-edge
//                         + 16bps to qualify; the base attempt is
//                         unaffected and still runs as fallback.
//   SWEEP_SCALE_DRIFT_ADAPT
//                         1 lets the drift coefficient adapt from measured
//                         fills instead of staying static, default 0 (off).
//                         Each COMPLETED scaled round trip contributes one
//                         per-$1,000 drift sample (expected-vs-realized net
//                         from the reconcile ledger — no extra RPC); the
//                         effective coefficient is the trailing-window p75
//                         clamped to [SWEEP_SCALE_DRIFT_BPS_PER_KUSD,
//                         SWEEP_SCALE_DRIFT_ADAPT_MAX] — it can only tighten
//                         the scaled rung's floor, never relax it. A dropped
//                         scaled rung still falls back to the base attempt.
//                         Memory-only: a restarted process runs the static
//                         floor until MIN_SAMPLES new trips land.
//   SWEEP_SCALE_DRIFT_ADAPT_MAX
//                         cap on the adapted coefficient (bps per $1,000),
//                         default 50.
//   SWEEP_SCALE_DRIFT_ADAPT_WINDOW
//                         trailing count of completed scaled round trips the
//                         quantile reads, default 24. 0 = no memory —
//                         samples drop on arrival and the static floor
//                         applies; positive values below MIN_SAMPLES clamp
//                         up to MIN_SAMPLES.
//   SWEEP_SCALE_DRIFT_ADAPT_MIN_SAMPLES
//                         samples required before the adapted coefficient
//                         engages, default 6 — below it the static knob
//                         applies verbatim.
//   SWEEP_MIN_EDGE_BPS    round-trip spread floor before a candidate is even
//                         priced, default 10 — below it the cheap path's own
//                         gas+leg-risk is not worth it either.
//   SWEEP_BASE_MIN_EDGE_BPS unscaled-ladder spread floor, default
//                         SWEEP_MIN_EDGE_BPS. Scaled rungs keep their own
//                         measured floor so tightening base entries does not
//                         silently close the size ladder.
//   SWEEP_MIN_NET_USD     net-of-gas floor for the round trip, default 0.25.
//   SWEEP_FEE_BID_WEI     the bid component of the direct sends' fee fields,
//                         default 100000000 (0.1 gwei) — the chain charges the
//                         whole bid and rivals land these legs at 0.1 gwei, so
//                         bidding the runner's cap just donates margin.
//   SWEEP_FEE_CAP_WEI     fee cap for the sweep sends, clamped under
//                         ARB_FEE_CAP_WEI, default 1000000000 (1 gwei).
//   SWEEP_ATOMIC_GAS      modeled all-in gas of the atomic route for the mode
//                         decision's breakeven, default 400000 (198-392k
//                         measured on this segment).
//   SWEEP_LEG2_GAS        modeled gas of leg-2's direct swap for the eval net
//                         gate, default 200000 (~113k/leg measured on the
//                         clean-arb rival; leg-1 gets a live estimate).
//   SWEEP_LEG_FAIL_TRIP   consecutive degraded round trips before the market
//                         mutes, default 3 (agent.ts missStreak pattern).
//   SWEEP_LEG_MUTE_BLOCKS mute length once tripped, default 60.
//   SWEEP_PERSIST_MIN_BPS a block counts as "thin spread present" above this,
//                         default 10 — the K-of-M persist detector the auto
//                         mode requires before sweeping (depeg-math.ts shape).
//   SWEEP_PERSIST_K       hits inside the window needed to arm, default 3.
//   SWEEP_PERSIST_M       window length in blocks, default 8.
//   SWEEP_MODE_MAX_DIV_BPS venue-vs-fair divergence at/above which auto mode
//                         treats the market as stressed and pauses, default
//                         150. Only the pair's single most-dislocated venue is
//                         exempt — a lone off-fair pool IS the spread the
//                         round trip captures, while two dislocated leg venues
//                         still trip the gate.
//   SWEEP_MODE_MAX_DD_BPS shared rolling drawdown at/above which auto pauses,
//                         default 150 — aligned with EDGE_BUY_DRAWDOWN_BPS.
//   SWEEP_MODE_MAX_FAILURES leg failures inside SWEEP_MODE_FAIL_WINDOW
//                         at/above which auto pauses the leg itself, default
//                         2 — an elevated revert rate means the trusted
//                         quotes are going stale between quote and land.
//   SWEEP_MODE_FAIL_WINDOW trailing window for the revert-rate signal,
//                         default 30 blocks.
//   SWEEP_UNWIND_MIN_FAIR_BPS signed floor for the residual unwind, default
//                         -50 (up to 0.5% under fair): the residual exits
//                         only when a venue quote covers fair*(1+bps) — a
//                         stop-loss bounds the bleed, it never dumps.
//   SWEEP_UNWIND_RETRY_BLOCKS park the residual this many blocks after a
//                         failed unwind send/estimate, default 12 — floor
//                         skips still re-evaluate every block (reads only).
//   SWEEP_RESIDUAL_PATH   residual journal file, default
//                         <ARB_LOG_PATH>.sweep-residual.json — the open
//                         residual survives restarts (a crash + watchdog
//                         relaunch resumes the unwind instead of forgetting
//                         the bought base). "" disables.
//
//   Plain-swap fallback (EDGE_PLAIN_FALLBACK): after every ranked sweep
//   attempt died at a gate (mode veto, allowance, estimate, net floor), one
//   last plain two-swap round trip on a PERSISTENT positive spread the
//   executor path will not take — the same two direct EOA sends, sized by
//   clean-arb's linear rule (2.5%–25% of the USDC balance scaled by the
//   measured edge), still under the divergence/drawdown/failure gates and
//   the leg-2 profit floor. Off by default; the live operator flips it on.
//   EDGE_PLAIN_FALLBACK fallback on/off, default 0 ("1" enables).
//   PLAIN_FALLBACK_MAX_USD hard cap on USDC in per fallback round trip,
//                         default 250 — deliberately smaller than
//                         SWEEP_MAX_USD since this lane bypasses the mode
//                         veto that produces most zero-tx blocks.
//   PLAIN_FALLBACK_SAFETY_BPS margin subtracted from the measured spread
//                         before sizing (clean-arb's SAFETY_MARGIN_BPS),
//                         default 60.
//
//   Thin-band atomic lane (ARB_THIN_BAND): the pair scan's own candidates,
//   re-scored per block against a thin-spread window when the main tier has
//   no contender. The bot.ts micro-arb tier chases 30-100bps bands with
//   direct swaps and loses them to the operator's GMX keeper, which executes
//   at top-of-block and moves the price before a slow second leg lands. This
//   lane takes the same round trip through the SAME ArbExecutor.execute
//   atomic path (approve+swap+approve+swap, minProfit assert, sweep home),
//   so the fill lands in the block the band exists or reverts whole and
//   costs only gas. Gate math: thin-band-math.ts.
//   ARB_THIN_BAND         thin lane on, default 0 (off) — with it unset the
//                         runner is byte-identical: no extra gate, no extra
//                         events.
//   THIN_BAND_MIN_BPS     round-trip spread floor, default 30 — the bot's
//                         MICRO_ARB_MIN_BPS.
//   THIN_BAND_MAX_BPS     exclusive top of the window, default 100 — spreads
//                         at/above it belong to the main pair tier; the thin
//                         lane also yields the whole block whenever the main
//                         tier has an executable plan.
//   THIN_BAND_MIN_NET_USD net-of-gas floor for the thin round trip, default
//                         1 — the executor floor is principal + gas + this,
//                         so a window that closes before inclusion reverts
//                         instead of booking a loss.
//
//   Flash-funded band lane (ARB_FLASH_BAND): the SAME main-tier pair
//   candidates, re-quoted at a flash-funded size and rebuilt as an
//   ArbFlashExecutor.run() — the self-funded route's principal is the
//   smaller of the owner balance and BAND_MAX_USDC, so a deep band is
//   capped by the wallet, not by the market. The flash variant borrows
//   principal from Aave (flashLoanSimple), runs the verbatim call list
//   inside executeOperation, repays principal+premium, and sweeps the
//   surplus home — land-or-revert like every other atomic leg. Sources
//   are the main-tier contenders, or the whole candidate list when no
//   contender exists — a band only profitable at borrowed size is the
//   gap this lane covers, and borrowed principal needs no owner balance
//   (the usdcIn < minPrincipal early return is bypassed while armed).
//   The thin lane is untouched: its margins are thinner than the
//   premium. A flash variant is only built when the flash size beats
//   the self-funded usdcIn: at or below it the trade is the same round
//   trip plus the premium, so the self-funded plan always wins on net.
//   The two plans then compete in the block's net ranking, which is the
//   faithful form of "size beyond the BAND_MAX_USDC cap": the flash
//   plan wins exactly when extra size earns more than premium + the
//   bigger gas bill.
//   ARB_FLASH_BAND        flash lane on, default 0 (off) — unset keeps the
//                         runner byte-identical: no extra reads, quotes or
//                         events.
//   ARB_FLASH_EXECUTOR_ADDRESS  deployed ArbFlashExecutor (constructor:
//                         aavePool, usdc). Required when the lane is on —
//                         a missing address fails fast at startup, not
//                         mid-run.
//   FLASH_BAND_MAX_USDC   sizing cap on the flash principal, default
//                         50000 — the actual size is min(available Aave
//                         USDC liquidity, this cap), read per block as
//                         usdc.balanceOf(the reserve's aToken): supplied
//                         USDC sits on the aToken, not the Pool.
//   FLASH_BASES            optional comma-separated flash-only base scope.
//                         Unlike ARB_BASES it does not disable self-funded
//                         pair, edge or sleeve-guard coverage of other bases.
//   FLASH_BAND_SIZES_USD optional comma-separated flash ladder, each clamped
//                         at FLASH_BAND_MAX_USDC. Empty = legacy single probe
//                         at the cap. Ops ladders catch smaller deep bands
//                         whose impact makes the maximum size unprofitable.
//   FLASH_SLIPPAGE_BPS   flash-only quote buffer, default ARB_SLIPPAGE_BPS.
//                         The legacy 300bps buffer would haircut the flash
//                         sell leg enough to hide thin 20-40bps bands; ops
//                         uses a tighter measured buffer while self-funded
//                         lanes keep their existing revert tradeoff.
//   FLASH_FAST_PATH      flash-only discovery mode, default 0. Set 1 only
//                         in a lane whose self-funded band and thin lane are
//                         inert: it skips the tiny self-sized discovery quote
//                         waves and seeds the flash requote directly from the
//                         static venue-pair list.
//   FLASH_BAND_FAIL_TRIP consecutive-revert mute, default 3 (0 disables
//                         the breaker entirely) — a failed
//                         flashLoanSimple burns a send's gas with no arb;
//                         a paused or flash-disabled reserve reverts every
//                         try (frozen still flashes in V3 — only supply /
//                         borrow are gated there). After this many
//                         landed-reverted flash sends the lane sits out
//                         FLASH_BAND_MUTE_BLOCKS.
//   FLASH_BAND_MUTE_BLOCKS  mute window, default 60 (0 = no mute — the
//                         streak trips and resets each time, but nothing
//                         sits out).
//   FLASH_PROFIT_SWEEP_TO optional nonzero scored-wallet recipient. After a
//                         successful flash send, the runner decodes direct
//                         executor-to-owner token transfers in that receipt and
//                         forwards those exact amounts only — never the lane's
//                         pre-existing inventory. Unset keeps profits on the
//                         flash executor owner.
//   FLASH_PROFIT_SKIM_GAS conservative gas reserve charged in flash candidate
//                         net when profit skimming is active, default 130000
//                         (USDC plus one base transfer).
//   The reserve's own flags are checked per eval from getReserveData's
//   configuration field (active/frozen/paused/flashLoanEnabled) — a flag
//   that would revert at send time skips the quote wave instead.
//   The repay premium comes from the pool's own FLASHLOAN_PREMIUM_TOTAL
//   (the same read the eusd-redeem leg already performs — read once,
//   retried per block until it lands) and is charged into the net gate:
//   net = usdcBack - amount - premium - gasUsdc >= BAND_MIN_PROFIT_USD,
//   and the on-chain assert floors the trip at amount+premium+minProfit.
//
// Sign convention (sdk/src/feeRule.ts): maxFeePerGas = maxPriorityFeePerGas =
// min(cap, baseFee + bid). On this devnet baseFee = 0, so both fields = 5 gwei.
//
// Known caveat: if this runner shares the key with the live band-taker bot, the two
// senders race on the nonce (see runtime/send.ts). Run on a separate funded key or
// while the other bot is stopped.
//
// Verified on the live devnet (read-only eth_call, block 139551):
//   uniswap = real v3 swapRouter/quoterV2 (exactInputSingle, quoteExactInputSingle)
//   curve   = twocrypto-ng pools, exchange/get_dy take uint256 indices, coins=[USDC,base]
//   balancer= real v2 Vault.swap + Queries.querySwap, GIVEN_IN
//   feeds   = AggregatorV3-compatible fair feeds deployed block 175210, written every
//             block by the coordinator; latestAnswer == the manifest priceFeed fair
//             exactly (0.00bps on 35 samples, probe report blocks 176805-177145).

import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  decodeFunctionResult,
  encodeFunctionData,
  http,
  isAddress,
  parseAbi,
  parseUnits,
  zeroAddress,
} from "viem";
import type { Address, Hex, PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  EvalLanes,
  isAbortLikeError,
  isIdempotentRpcMethod,
  markAbortLikeError,
  makeRpcLimiter,
  parseEvalConcurrency,
  runWithRateLimitRetry,
  type ReadOutcome,
} from "./eval-lanes.js";
import { sharedNonceAllocator } from "./nonce-alloc.js";
import {
  brokenSpec,
  readSpec,
  runSpecs,
  type EvalCallSpec,
} from "./eval-batch.js";
import {
  runFlashQuoteBatch,
  type FlashQuoteResult,
} from "./flash-quote-batch.js";
import { pendingLegsWriter } from "./pending-legs.js";
import {
  appendFileSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import {
  atomicPinPlan,
  flashReserveOk,
  isExitSend,
  muteActive,
  revertStreakStep,
  stableProbeGroups,
} from "./defense-math.js";
import {
  bandCooled,
  bandFloorUsd8,
  bandGateInit,
  bandGateRecord,
  bandKeyOf,
  bandKeysOf,
  bandNeutralSend,
  gateBandPlans,
} from "./band-gate-math.js";
import {
  approveTargetBase,
  buyAllowedAtFair,
  buyEdgeUsd8,
  buyFloorBase,
  chooseTopupNeed,
  edgeBpsOf,
  edgeQuotePlausible,
  feedIsStale,
  feedTier,
  degradedMarginOk,
  mergeApproveNeed,
  pullWouldFail,
  buyHeadroomUsdc,
  edgeBuyThrottleNext,
  parseUsdcLadder,
  sellEdgeUsd8,
  sellFloorUsdc,
  sellLegSize,
  spikeAmountIns,
  EDGE_IMPLAUSIBLE_DEFAULT_BPS,
  throttledBuySizeUsdc,
  exitCovered,
  exitRequirementUsd8,
  exitFairFloorUsd8,
  USD8_PER_USDC,
  type ApproveNeed,
} from "./edge-math.js";
import {
  backrunArmed,
  backrunCompare,
  backrunDirection,
  backrunEstEdgeBps,
  backrunNext,
  type BandRecord,
} from "./backrun-math.js";
import {
  divHalted,
  divLedgersInit,
  divLedgersGet,
  divLedgersHalted,
  divLedgersParse,
  divLedgersRecord,
  divLedgersSerialize,
  divLedgersStale,
  DIV_SHARED_BASE,
  exitPxPerUnit,
  lstShareExitPx,
  NATIVE_TOKEN,
  receiptDeltas,
  redeemSpentPx,
  transferDeltasFrom,
  resalePx,
  valueDeltaUsd8,
  type DivLedgers,
  type ReceiptLogLike,
  type TokenPx,
} from "./reconcile-math.js";
import {
  ADAPT_BPS,
  AdaptiveTuner,
  DEFAULT_ADAPTIVE_CONFIG,
} from "./adaptive.js";
import {
  eusdDiscountBps,
  eusdMinDy,
  gasWeiToUsdc6,
  lstEdgeUsd8,
  lstFloorUnits,
  lstQueueOk,
  lstUsd8PerLst,
  lstWethForUnits,
  redeemEthWei,
  redeemFeeWad,
  redeemMaxFeeWad,
  redeemOwedUsdc,
  SLOW_FOLLOW_GAS,
  slowDefersToAtomic,
  usdc6ToWethWei,
  WAD,
} from "./stable-math.js";
import {
  lstArbEdgeUsd8,
  lstArbSellDx,
  lstArbWethFloor,
} from "./lst-arb-math.js";
import {
  EUSD_PER_USDC,
  maxDebtForCollWei,
  mintGateVerdict,
  mintPremiumBps,
  nicrWei,
} from "./eusd-mint-math.js";
import {
  lstDayEndBlock,
  lstPeriodEndBlock,
  lstExitAction,
  lstExitEagerFloorWei,
  lstExitFloorWei,
  lstExitMinDyWei,
  lstExitNetUsd8,
  lstExitSellFloorWei,
  lstQueueDue,
  lstQueueFits,
  lstReceivableUnwind,
  lstShareExitPxWad,
  lstShareMarkWad,
  lstExitTrancheUnits,
} from "./lst-exit-math.js";
import {
  lstCarryEntryOk,
  lstCarryHeadroom,
  lstCarryNetSpreadBps,
  lstCarryWethBound,
} from "./lst-carry-math.js";
import {
  depegArmed,
  depegNew,
  depegObserve,
  feeSlackWad,
  minutesToFeeWad,
  REDEMPTION_FEE_FLOOR_WAD,
  type DepegState,
} from "./depeg-math.js";
import {
  decideSweepMode,
  parseSweepModeEnv,
  type SweepSignals,
} from "./sweep-mode.js";
import {
  atomicBreakevenBps,
  buyPxUsd8,
  clearsFairFloor,
  divergenceBps,
  discountedUsdc,
  fairFloorUsdc,
  fairValueUsd8,
  leg2FloorUsdc,
  pairStressAtSize,
  rankSweepAttempts,
  sellPxUsd8,
  spreadBps,
  sweepBuyFloorBase,
  sweepFailNew,
  sweepFailRecord,
  sweepMuted,
  sweepRecentFailures,
  type SweepFailState,
} from "./sweep-math.js";
import {
  fallbackGate,
  pickFallbackCandidates,
} from "./edge-fallback-math.js";
import {
  adaptiveDriftBpsPerKusd,
  armedSweepSizes,
  driftToBpsPerKusd,
  pushDriftSample,
  scaledRungQualifies,
  sweepAttemptMinEdgeBps,
  sweepEntryCapUsdc,
  sweepScaleConfigured,
} from "./sweep-size-math.js";
import {
  discountBps,
  drawdownBps,
  GUARD_BPS,
  GUARD_IDLE,
  guardCooldownNext,
  guardTriggered,
  type GuardCooldown,
  observeFair,
  unwindChunkBase,
  unwindMinDy,
} from "./sleeve-guard.js";
import {
  deficitToTargetWei,
  findMarket,
  fuelOkAt,
  intervalDue,
  refuelAmountWei,
} from "./fuel-math.js";
import {
  parseThinBandEnv,
  selectThinCandidates,
} from "./thin-band-math.js";
import {
  parseMultiPairEnv,
  selectBundle,
} from "./multi-pair-math.js";
import {
  createGmxWatcher,
  DEFAULT_GMX_WATCH_ADDRS,
  type GmxWatchAddrs,
  type GmxWatcher,
  type GmxWatchEvent,
} from "./gmx-watch.js";
import {
  buildCancelTx,
  buildDecreaseTx,
  buildIncreaseTx,
  decreaseAcceptablePrice,
  DEFAULT_GMX_LANE_ADDRS,
  gmxCancelDecision,
  planGmxOrder,
  readGmxOurPositions,
  readGmxVenue,
  type GmxLaneAddrs,
  type GmxLaneKnobs,
} from "./gmx-lane.js";
import { DEPLOY_GAS_LIMIT } from "./deploy-gas.js";
import {
  DEFAULT_FEEDS,
  DEFAULT_SEGMENT,
  DEFAULT_STABLE,
  parseFeedsConfig,
  parseSegmentConfig,
  parseStableConfig,
  type ArbMarket,
  type SegmentConfig,
  type StableConfig,
  type Venue,
} from "./segment-config.js";
import {
  applySlippage,
  approveCall,
  balancerVaultAbi,
  curveTwocryptoAbi,
  erc20Abi,
  executorAbi,
  legCalls,
  swapRouterAbi,
  type Call,
} from "./atomic-calls.js";

// contracts/ArbFlashExecutor.sol — the same call list on flash-borrowed
// principal: run() opens flashLoanSimple; the call list executes inside
// executeOperation and the profit assert sits on top of amount+premium.
const flashExecutorAbi = parseAbi([
  "function run((address target, bytes data)[] calls, uint256 amount, address profitToken, uint256 minProfit, address[] sweepTokens)",
]);
const quoterV2Abi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);
const balancerQueriesAbi = parseAbi([
  "function querySwap((bytes32 poolId, uint8 kind, address assetIn, address assetOut, uint256 amount, bytes userData) singleSwap, (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds) returns (uint256)",
]);
// AggregatorV3-compatible fair feeds (decimals 8, USD per whole base token).
const feedAbi = parseAbi([
  "function latestAnswer() view returns (int256)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);
// stableswap-ng (eUSD/USDC, LST/WETH): coin indices are int128, unlike twocrypto-ng's
// uint256 — the uint256 get_dy selector reverts on these pools (verified on-chain).
const curveStableAbi = parseAbi([
  "function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)",
  "function exchange(int128 i, int128 j, uint256 dx, uint256 min_dy)",
]);
// contracts/AtomicRedeem.sol — the eUSD loop in one flash-borrowed transaction.
const atomicRedeemAbi = parseAbi([
  "function run(uint256 usdcAmount, (uint256 eusdMinDy, uint256 maxIterations, uint256 usdcMinOut, address profitTo) params)",
]);
// deployer LiquityRedemptionHelper — called directly by the slow leg: pulls
// eUSD from the caller, redeems at in-tx hints, pays native ETH back. The
// Redeemed event carries the exact payout for the wrap step.
const redemptionHelperAbi = parseAbi([
  "function redeem(uint256 amount, uint256 maxFeePercentage, uint256 maxIterations) returns (uint256 redeemed, uint256 ethOut)",
  "event Redeemed(address indexed redeemer, uint256 eusdIn, uint256 eusdRedeemed, uint256 ethOut)",
]);
// WETH wrap for the redemption's ETH payout before the twocrypto unwind.
const wethWrapAbi = parseAbi(["function deposit() payable"]);
// WETH unwrap for the 0-gwei fuel self-rescue (MIN_ETH_REFUEL): withdraw burns
// the EOA's WETH back into native ETH — the one conversion that needs no
// liquidity, no allowance and no counterparty.
const wethWithdrawAbi = parseAbi(["function withdraw(uint256 amount)"]);
const troveManagerViewAbi = parseAbi([
  "function getRedemptionRateWithDecay() view returns (uint256)",
  // The EUSD_MINT lane's reads: collateral ratio floor, the flat gas
  // compensation inside every booked debt, the owner's open Trove, and the
  // decayed borrowing fee a draw would pay.
  "function MCR() view returns (uint256)",
  "function LUSD_GAS_COMPENSATION() view returns (uint256)",
  "function getEntireDebtAndColl(address borrower) view returns (uint256 debt, uint256 coll, uint256 pendingLUSDDebtReward, uint256 pendingETHReward)",
  "function getBorrowingFeeWithDecay(uint256 debt) view returns (uint256)",
]);
// BorrowerOperations — the EUSD_MINT leg's openTrove call (msg.value is the
// collateral; _maxFeePercentage bounds the decayed borrowing fee) and the
// optional closeTrove exit. closeTrove repays the caller's net debt by
// burning their eUSD — no allowance needed.
const borrowerOperationsAbi = parseAbi([
  "function openTrove(uint256 maxFeePercentage, uint256 eusdAmount, address upperHint, address lowerHint) payable",
  "function closeTrove()",
]);
// sortedTroves.findInsertPosition — same (0,0)-hint lookup the sdk adapter
// uses; a wrong hint only costs the contract extra list-walk gas.
const sortedTrovesViewAbi = parseAbi([
  "function findInsertPosition(uint256 nicr, address prevId, address nextId) view returns (address, address)",
]);
// Liquity's own oracle (USD per ETH, 18dp). fetchPrice is nonpayable — it writes
// lastGoodPrice — but read-only via eth_call it returns the current price.
const liquityPriceFeedAbi = parseAbi([
  "function fetchPrice() returns (uint256)",
]);
const aavePoolViewAbi = parseAbi([
  "function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)",
  // Aave V3 ReserveData: (configuration, liquidityIndex,
  // currentLiquidityRate, variableBorrowRate, variableBorrowIndex,
  // currentStableBorrowRate, lastUpdateTimestamp, id, aTokenAddress,
  // stableDebtTokenAddress, variableDebtTokenAddress,
  // interestRateStrategyAddress, accruedToTreasury, unbacked,
  // isolationModeTotalDebt) — aTokenAddress is index 8.
  "function getReserveData(address asset) view returns ((uint256, uint128, uint128, uint128, uint128, uint128, uint40, uint16, address, address, address, address, uint128, uint128, uint128))",
]);
// The flash executor's wiring getters — preflight compares them to the live
// contract map so a post-rotation executor can't pass the owner check while
// still pointing at a retired pool/USDC.
const flashExecutorViewAbi = parseAbi([
  "function aavePool() view returns (address)",
  "function usdc() view returns (address)",
]);
const lstVaultViewAbi = parseAbi([
  "function convertToAssets(uint256 shares) view returns (uint256)",
  "function convertToShares(uint256 assets) view returns (uint256)",
  "function estimateDelayBlocks(uint256 assets) view returns (uint256)",
  "function withdrawalDelayBlocks() view returns (uint256)",
  "function openRequestsOf(address owner) view returns (uint256[] ids, uint256[] assets, uint256[] claimableAt)",
]);
// Queued-exit writes the lifecycle drives — the EOA calls the vault directly:
// the swept shares sit on the EOA, not the executor.
const lstVaultExitAbi = parseAbi([
  "function requestWithdraw(uint256 shares) returns (uint256)",
  "function claimAllWithdrawals() returns (uint256)",
]);
// deployer MockLSTVault — instant ERC4626-style mint used by the lst-arb leg
// (assets in, shares to receiver). The withdraw path is queued and untouched.
const lstVaultMintAbi = parseAbi([
  "function deposit(uint256 assets, address receiver) returns (uint256)",
]);
// Preflight identity probes (ARB_PREFLIGHT_CHECK). coins(uint256) shares one
// selector on stableswap-ng and twocrypto-ng; getPoolTokens is Balancer V2's
// membership read; owner() pins ArbExecutor to this wallet.
const coinsViewAbi = parseAbi(["function coins(uint256) view returns (address)"]);
const balancerPoolTokensAbi = parseAbi([
  "function getPoolTokens(bytes32 poolId) view returns (address[] tokens, uint256[] balances, uint256 lastChangeBlock)",
]);
const ownerViewAbi = parseAbi(["function owner() view returns (address)"]);
// Every public immutable on AtomicRedeem — pinning all of them is a complete
// constructor-map check, not just usdc/aavePool (a redeploy that matches those
// two but drifted on the unwind pool or helper would otherwise pass).
const atomicRedeemViewAbi = parseAbi([
  "function usdc() view returns (address)",
  "function aavePool() view returns (address)",
  "function eusd() view returns (address)",
  "function eusdPool() view returns (address)",
  "function usdcIndex() view returns (int128)",
  "function eusdIndex() view returns (int128)",
  "function wethPool() view returns (address)",
  "function wethIndex() view returns (uint256)",
  "function wethUsdcIndex() view returns (uint256)",
  "function helper() view returns (address)",
  "function weth() view returns (address)",
]);

const BPS = 10_000n;

function envStr(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== "") return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`missing env ${name}`);
}

function usd6Str(units: bigint): string {
  return (Number(units) / 1e6).toFixed(2);
}

function usd8Str(units: bigint): string {
  return (Number(units) / 1e8).toFixed(2);
}

// ---- venue adapters -------------------------------------------------------

// One venue quote as a batchable spec — the same calldata the individual
// pc.call below sends, so a quote wave can collapse into one eth_call (see
// eval-batch.ts). decode mirrors each adapter's own readContract/call decode.
function quoteSpec(
  venue: Venue,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): EvalCallSpec<bigint> {
  const label =
    venue.kind === "uniswapV3"
      ? "quoteExactInputSingle"
      : venue.kind === "curveTwocrypto"
        ? "get_dy"
        : "querySwap";
  // A spec that fails to build (e.g. an out-of-range venue fee) must only
  // fail its own quote — the per-call loop caught the same throw per call.
  try {
    return quoteSpecInner(venue, tokenIn, tokenOut, amountIn, label);
  } catch (err) {
    return brokenSpec(label, err);
  }
}

function quoteSpecInner(
  venue: Venue,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  label: string,
): EvalCallSpec<bigint> {
  if (venue.kind === "uniswapV3") {
    const data = encodeFunctionData({
      abi: quoterV2Abi,
      functionName: "quoteExactInputSingle",
      args: [
        {
          tokenIn,
          tokenOut,
          amountIn,
          fee: venue.fee,
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
    return {
      to: venue.quoter,
      data,
      label,
      decode: (ret) => {
        const [amountOut] = decodeFunctionResult({
          abi: quoterV2Abi,
          functionName: "quoteExactInputSingle",
          data: ret,
        });
        return amountOut;
      },
    };
  }
  if (venue.kind === "curveTwocrypto") {
    const buying = tokenIn === segment.usdc;
    return {
      to: venue.pool,
      data: encodeFunctionData({
        abi: curveTwocryptoAbi,
        functionName: "get_dy",
        args: [
          BigInt(buying ? venue.usdcIndex : venue.baseIndex),
          BigInt(buying ? venue.baseIndex : venue.usdcIndex),
          amountIn,
        ],
      }),
      label,
      decode: (ret) =>
        decodeFunctionResult({
          abi: curveTwocryptoAbi,
          functionName: "get_dy",
          data: ret,
        }),
    };
  }
  const data = encodeFunctionData({
    abi: balancerQueriesAbi,
    functionName: "querySwap",
    args: [
      {
        poolId: venue.poolId,
        kind: 0, // GIVEN_IN
        assetIn: tokenIn,
        assetOut: tokenOut,
        amount: amountIn,
        userData: "0x",
      },
      {
        sender: zeroAddress,
        fromInternalBalance: false,
        recipient: zeroAddress,
        toInternalBalance: false,
      },
    ],
  });
  return {
    to: venue.queries,
    data,
    label,
    decode: (ret) =>
      decodeFunctionResult({
        abi: balancerQueriesAbi,
        functionName: "querySwap",
        data: ret,
      }),
  };
}

// One venue-quote wave in a single eth_call (fallback: the same calls
// individually). Outcomes stay in request order — the same shape
// Promise.all(attempt(quote(...))) produced.
async function quoteWave(
  pc: PublicClient,
  reqs: readonly {
    venue: Venue;
    tokenIn: Address;
    tokenOut: Address;
    amountIn: bigint;
  }[],
): Promise<ReadOutcome<bigint>[]> {
  const first = await runSpecs(
    pc,
    reqs.map((r) => quoteSpec(r.venue, r.tokenIn, r.tokenOut, r.amountIn)),
    evalBatchReads,
  );
  // One immediate re-quote for transient failures: a dropped read used to
  // sink the whole venue this block (~500 quote-error skips observed live).
  const failed = first
    .map((r, i) => (r.ok ? -1 : i))
    .filter((i) => {
      if (i < 0) return false;
      const out = first[i];
      return !out.ok && !isAbortLikeError(out.err);
    });
  if (failed.length === 0) return first;
  const second = await runSpecs(
    pc,
    failed.map((i) => {
      const r = reqs[i];
      return quoteSpec(r.venue, r.tokenIn, r.tokenOut, r.amountIn);
    }),
    evalBatchReads,
  );
  second.forEach((r, j) => {
    if (r.ok) first[failed[j]] = r;
  });
  return first;
}

// ARB_PREFLIGHT_CHECK body: verify the addresses this run is about to quote,
// approve and send to. Runs once at startup — zero per-block cost. Throws
// `preflight <probe>: <why>`; the caller logs preflight-fail and rethrows so
// the run dies before the funding approve.
async function preflightVerify(
  pc: PublicClient,
  eoa: Address,
  executor: Address,
  flashExec: Address | null,
): Promise<void> {
  const codeProbe = async (addr: Address, label: string): Promise<void> => {
    const code = await pc.getCode({ address: addr });
    if (!code || code === "0x") {
      throw new Error(`preflight code ${label}: no bytecode at ${addr}`);
    }
  };
  const codeProbes: Promise<void>[] = [];
  const probe = (addr: Address, label: string) => {
    codeProbes.push(codeProbe(addr, label));
  };

  probe(segment.usdc, "usdc");
  probe(executor, "executor");
  for (const market of segment.markets) {
    probe(market.baseToken, `${market.base}.token`);
    for (const v of market.venues) {
      if (v.kind === "uniswapV3") {
        probe(v.router, `${v.id}.router`);
        probe(v.quoter, `${v.id}.quoter`);
      } else if (v.kind === "curveTwocrypto") {
        probe(v.pool, `${v.id}.pool`);
      } else {
        probe(v.vault, `${v.id}.vault`);
        probe(v.queries, `${v.id}.queries`);
      }
    }
  }
  for (const [base, feed] of Object.entries(edgeFeeds)) {
    probe(feed, `feed.${base}`);
  }
  // Each stable probe group is gated on the legs that consume it — a config
  // that only runs lst-arb must not be blocked by a missing Liquity address
  // it will never touch (matrix tested in defense-math.test.ts).
  const { redeemOrSlow, lstOn, atomicOn } = stableProbeGroups({
    redeemEnabled,
    slowEnabled,
    lstEnabled,
    lstArbEnabled,
  });
  if (redeemOrSlow) {
    probe(stableCfg.eusd, "eusd");
    probe(stableCfg.eusdPool, "eusdPool");
    probe(stableCfg.troveManager, "troveManager");
    probe(stableCfg.priceFeed, "priceFeed");
    probe(stableCfg.redemptionHelper, "redemptionHelper");
  }
  if (atomicOn) {
    probe(stableCfg.aavePool, "aavePool"); // only the atomic leg flash-borrows
    if (atomicAddr) probe(atomicAddr, "atomicRedeem");
  }
  if (lstOn) {
    probe(stableCfg.lstVault, "lstVault");
    probe(stableCfg.lstPool, "lstPool");
  }
  if (flashExec) {
    probe(flashExec, "flashExecutor");
    probe(stableCfg.aavePool, "aavePool"); // the lane flash-borrows from it
  }
  await Promise.all(codeProbes);

  // Identity probes beyond "has code": catch a real-but-wrong contract at a
  // configured address. Each is one view call, all after the code probes so a
  // wrong-kind contract surfaces as a revert here, not a silent pass.
  const execOwner = await pc
    .readContract({
      address: executor,
      abi: ownerViewAbi,
      functionName: "owner",
    })
    .catch((err) => {
      throw new Error(
        `preflight executor-owner: ${executor} has no owner() — not an ArbExecutor (${String(err).slice(0, 120)})`,
      );
    });
  if (execOwner.toLowerCase() !== eoa.toLowerCase()) {
    throw new Error(
      `preflight executor-owner: ${executor} owner ${execOwner} != wallet ${eoa} — refusing to approve/pull`,
    );
  }
  if (flashExec) {
    // Same ownership pin as the pull executor: run() is onlyOwner, so a
    // flash contract owned by anyone else can never fire — and an owned-
    // elsewhere contract at this address means a stale env.
    const flashOwner = await pc
      .readContract({
        address: flashExec,
        abi: ownerViewAbi,
        functionName: "owner",
      })
      .catch((err) => {
        throw new Error(
          `preflight flashExecutor-owner: ${flashExec} has no owner() — not an ArbFlashExecutor (${String(err).slice(0, 120)})`,
        );
      });
    if (flashOwner.toLowerCase() !== eoa.toLowerCase()) {
      throw new Error(
        `preflight flashExecutor-owner: ${flashExec} owner ${flashOwner} != wallet ${eoa} — refusing to run`,
      );
    }
    // Ownership alone is not enough after a rotation: the immutables were
    // baked at deploy, so an old-segment executor would pass the owner check
    // and then revert every send against its retired pool/USDC.
    const [flashPool, flashUsdc] = await Promise.all([
      pc.readContract({
        address: flashExec,
        abi: flashExecutorViewAbi,
        functionName: "aavePool",
      }),
      pc.readContract({
        address: flashExec,
        abi: flashExecutorViewAbi,
        functionName: "usdc",
      }),
    ]);
    if (flashPool.toLowerCase() !== stableCfg.aavePool.toLowerCase()) {
      throw new Error(
        `preflight flashExecutor-aavePool: ${flashExec} wired to ${flashPool} != ${stableCfg.aavePool} — stale deploy, run --deploy-flash`,
      );
    }
    if (flashUsdc.toLowerCase() !== segment.usdc.toLowerCase()) {
      throw new Error(
        `preflight flashExecutor-usdc: ${flashExec} wired to ${flashUsdc} != ${segment.usdc} — stale deploy, run --deploy-flash`,
      );
    }
  }
  // owner() proves ownership, not identity — any contract can return our
  // wallet. Exercise the execute surface with a no-op payload (pull 0, no
  // calls, zero profit floor, nothing to sweep): only an ArbExecutor runs it
  // to completion. Sent from the wallet so onlyOwner passes; one extra view.
  await pc
    .readContract({
      address: executor,
      abi: executorAbi,
      functionName: "execute",
      account: eoa,
      args: [[], segment.usdc, 0n, segment.usdc, 0n, []],
    })
    .catch((err) => {
      throw new Error(
        `preflight executor-execute: no-op execute() reverted — ${executor} is not an ArbExecutor (${String(err).slice(0, 120)})`,
      );
    });

  const coinsProbe = async (
    pool: Address,
    index: number,
    want: Address,
    label: string,
  ): Promise<void> => {
    const got = await pc.readContract({
      address: pool,
      abi: coinsViewAbi,
      functionName: "coins",
      args: [BigInt(index)],
    });
    if (got.toLowerCase() !== want.toLowerCase()) {
      throw new Error(
        `preflight coins ${label}: ${pool}.coins(${index}) = ${got}, expected ${want}`,
      );
    }
  };

  const pairProbes: Promise<void>[] = [];
  for (const market of segment.markets) {
    for (const v of market.venues) {
      if (v.kind === "curveTwocrypto") {
        pairProbes.push(
          coinsProbe(v.pool, v.usdcIndex, segment.usdc, `${v.id}.usdc`),
          coinsProbe(v.pool, v.baseIndex, market.baseToken, `${v.id}.base`),
        );
      } else if (v.kind === "balancerV2") {
        const label = `${v.id}.poolId`;
        const want = [segment.usdc, market.baseToken];
        pairProbes.push(
          pc
            .readContract({
              address: v.vault,
              abi: balancerPoolTokensAbi,
              functionName: "getPoolTokens",
              args: [v.poolId],
            })
            .then((res) => {
              const tokens = (res[0] as readonly Address[]).map((t) =>
                t.toLowerCase(),
              );
              for (const w of want) {
                if (!tokens.includes(w.toLowerCase())) {
                  throw new Error(
                    `preflight ${label}: ${v.poolId} missing ${w}`,
                  );
                }
              }
            }),
        );
      }
    }
    const feed = edgeFeeds[market.base];
    if (feed) {
      const label = `feed.${market.base}`;
      pairProbes.push(
        pc
          .readContract({
            address: feed,
            abi: feedAbi,
            functionName: "latestAnswer",
          })
          .then((ans) => {
            if (ans <= 0n) {
              throw new Error(`preflight ${label}: latestAnswer ${ans} <= 0`);
            }
          }),
      );
    }
  }
  if (redeemOrSlow) {
    pairProbes.push(
      coinsProbe(stableCfg.eusdPool, stableCfg.eusdIndex, stableCfg.eusd, "eusdPool.eusd"),
      coinsProbe(stableCfg.eusdPool, stableCfg.usdcIndex, segment.usdc, "eusdPool.usdc"),
    );
  }
  if (lstOn && wethToken) {
    pairProbes.push(
      coinsProbe(stableCfg.lstPool, stableCfg.lstPoolWethIndex, wethToken, "lstPool.weth"),
      coinsProbe(stableCfg.lstPool, stableCfg.lstPoolLstIndex, stableCfg.lstVault, "lstPool.lst"),
    );
  }
  if (atomicOn && atomicAddr) {
    const atomic = atomicAddr;
    const { addrPins, indexPins } = atomicPinPlan(
      stableCfg,
      segment.usdc,
      wethToken,
    );
    for (const { fn, want } of addrPins) {
      pairProbes.push(
        pc
          .readContract({
            address: atomic,
            abi: atomicRedeemViewAbi,
            functionName: fn,
          })
          .then((got) => {
            if ((got as Address).toLowerCase() !== want.toLowerCase()) {
              throw new Error(
                `preflight atomicRedeem.${fn}: ${got} != ${want} — stale redeploy`,
              );
            }
          }),
      );
    }
    for (const { fn, want } of indexPins) {
      pairProbes.push(
        pc
          .readContract({
            address: atomic,
            abi: atomicRedeemViewAbi,
            functionName: fn,
          })
          .then((got) => {
            if (BigInt(got as bigint) !== BigInt(want)) {
              throw new Error(
                `preflight atomicRedeem.${fn}: ${got} != ${want} — stale redeploy`,
              );
            }
          }),
      );
    }
    if (wethToken) {
      // wethPool has no config field of its own — prove the pinned
      // pool+indices resolve to WETH and USDC via coins().
      pairProbes.push(
        (async () => {
          const [pool, wethIndex, wethUsdcIndex] = await Promise.all([
            pc.readContract({
              address: atomic,
              abi: atomicRedeemViewAbi,
              functionName: "wethPool",
            }),
            pc.readContract({
              address: atomic,
              abi: atomicRedeemViewAbi,
              functionName: "wethIndex",
            }),
            pc.readContract({
              address: atomic,
              abi: atomicRedeemViewAbi,
              functionName: "wethUsdcIndex",
            }),
          ]);
          await coinsProbe(
            pool,
            Number(wethIndex),
            wethToken,
            "atomicRedeem.wethPool.weth",
          );
          await coinsProbe(
            pool,
            Number(wethUsdcIndex),
            segment.usdc,
            "atomicRedeem.wethPool.usdc",
          );
        })(),
      );
    }
  }
  await Promise.all(pairProbes);
}

// The spender an EOA-direct sweep leg needs an allowance to on each venue
// kind — the contract the swap call itself targets (unlike the executor path,
// where every venue pulls through ArbExecutor's own approve+swap calls).
function sweepSpender(venue: Venue): Address {
  if (venue.kind === "uniswapV3") return venue.router;
  if (venue.kind === "curveTwocrypto") return venue.pool;
  return venue.vault;
}

// [to, data] for one direct EOA swap on a venue — the same calldata legCalls
// builds for the executor path, minus the approve (the EOA's own grants carry
// it) and with recipient = the EOA instead of the executor contract.
function sweepSwapCall(
  venue: Venue,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  minOut: bigint,
  recipient: Address,
  deadline: bigint,
): { to: Address; data: Hex } {
  if (venue.kind === "uniswapV3") {
    return {
      to: venue.router,
      data: encodeFunctionData({
        abi: swapRouterAbi,
        functionName: "exactInputSingle",
        args: [
          {
            tokenIn,
            tokenOut,
            fee: venue.fee,
            recipient,
            deadline,
            amountIn,
            amountOutMinimum: minOut,
            sqrtPriceLimitX96: 0n,
          },
        ],
      }),
    };
  }
  if (venue.kind === "curveTwocrypto") {
    const buying = tokenIn === segment.usdc;
    return {
      to: venue.pool,
      data: encodeFunctionData({
        abi: curveTwocryptoAbi,
        functionName: "exchange",
        args: [
          BigInt(buying ? venue.usdcIndex : venue.baseIndex),
          BigInt(buying ? venue.baseIndex : venue.usdcIndex),
          amountIn,
          minOut,
        ],
      }),
    };
  }
  return {
    to: venue.vault,
    data: encodeFunctionData({
      abi: balancerVaultAbi,
      functionName: "swap",
      args: [
        {
          poolId: venue.poolId,
          kind: 0, // GIVEN_IN
          assetIn: tokenIn,
          assetOut: tokenOut,
          amount: amountIn,
          userData: "0x",
        },
        {
          sender: recipient,
          fromInternalBalance: false,
          recipient,
          toInternalBalance: false,
        },
        minOut,
        deadline,
      ],
    }),
  };
}

// One stableswap-ng get_dy as a batchable spec (int128 coin indices — the eUSD
// and LST pools revert on the uint256 twocrypto selector).
function stableQuoteSpec(
  pool: Address,
  i: number,
  j: number,
  dx: bigint,
): EvalCallSpec<bigint> {
  try {
    return {
      to: pool,
      data: encodeFunctionData({
        abi: curveStableAbi,
        functionName: "get_dy",
        args: [BigInt(i), BigInt(j), dx],
      }),
      label: "get_dy",
      decode: (ret) =>
        decodeFunctionResult({
          abi: curveStableAbi,
          functionName: "get_dy",
          data: ret,
        }),
    };
  } catch (err) {
    return brokenSpec("get_dy", err);
  }
}

// [approve, exchange] for one leg on a stableswap-ng pool, tokenIn -> tokenOut at
// the pool's own coin indices.
function stableLegCalls(
  pool: Address,
  tokenIn: Address,
  i: number,
  j: number,
  amountIn: bigint,
  minOut: bigint,
): Call[] {
  return [
    approveCall(tokenIn, pool, amountIn),
    {
      target: pool,
      data: encodeFunctionData({
        abi: curveStableAbi,
        functionName: "exchange",
        args: [BigInt(i), BigInt(j), amountIn, minOut],
      }),
    },
  ];
}

// ---- plan types -----------------------------------------------------------

interface Candidate {
  market: ArbMarket;
  buy: Venue;
  sell: Venue;
  baseOut: bigint;
  sellIn: bigint;
  usdcBack: bigint;
  profit: bigint;
}

interface Plan {
  c: Candidate;
  data: Hex;
  gas: bigint;
  net: bigint;
  // set on plans the thin-band lane built (ARB_THIN_BAND): same shape and
  // send path as a pair plan, marked so the event stream can tell a thin
  // fill from a main-tier one.
  thin?: true;
  // set on plans the flash-funded lane built (ARB_FLASH_BAND): an
  // ArbFlashExecutor.run() payload instead of execute(), sent to the flash
  // contract (`to`) rather than the pull executor. `flashSize` is the
  // borrowed principal for logging.
  flash?: true;
  to?: Address;
  flashSize?: bigint;
  // Quoted USDC profit after the flash premium but before gas. Candidate
  // `c.profit` is the self-funded-size quote and can be negative even when
  // the borrowed-size plan is strongly positive, so flash-sent needs this.
  flashGross?: bigint;
  // set on plans the multi-pair bundler built (ARB_MULTI_PAIR): one
  // execute() covering N pair candidates' legs; N is logged as `multi`.
  // `bases` keeps every bundled market — `c` alone stores only the first,
  // and the degraded-feed gate needs each one. `bandKeys` keeps every
  // constituent's band key for the revert brake: `c` alone would let a
  // cooled band ride inside a bundle keyed on an un-cooled first pair.
  multi?: number;
  bases?: string[];
  bandKeys?: string[];
}

// One quoted single leg against fair. amountIn/amountOut are in token units (USDC for a
// buy, base for a sell); fair is USD-8dec per whole base; scale = 10^baseDecimals;
// edgeUsd8 is the gross mark-to-fair edge of the quoted output over the priced input.
// `spike` marks a candidate quoted at an EDGE_SPIKE_SIZES size — set only on
// armed blocks, so every event field that keys off it stays absent otherwise.
interface EdgeCand {
  market: ArbMarket;
  venue: Venue;
  direction: "buy" | "sell";
  amountIn: bigint;
  amountOut: bigint;
  fair: bigint;
  scale: bigint;
  notionalUsd8: bigint;
  edgeUsd8: bigint;
  edgeBps: bigint;
  spike?: boolean;
  shrunk?: boolean;
  // Armed by the informed-flow backrun detector (BACKRUN_* envs): a venue
  // that just absorbed informed flow, quoted as a rebalancing leg toward
  // fair. Same estimate -> floor -> simulate -> exit-gate path as every
  // other edge candidate.
  backrun?: boolean;
}

interface EdgePlan {
  e: EdgeCand;
  data: Hex;
  gas: bigint;
  gasUsdc: bigint;
  net: bigint; // USDC units
}

// One ladder entry for the eUSD loop: USDC flash principal -> eUSD out -> ETH from
// the redemption -> USDC back. profit = unwindOut - owed (USDC units); the tx is a
// direct run() call on AtomicRedeem, not an execute() — the flash loan supplies the
// principal, so no owner pull or approval is involved.
interface RedeemCand {
  size: bigint; // USDC flash principal (6dp)
  eusdOut: bigint;
  feeWad: bigint;
  unwindOut: bigint;
  owed: bigint;
  profit: bigint;
}

interface RedeemPlan {
  leg: "eusd-redeem";
  c: RedeemCand;
  data: Hex;
  gas: bigint;
  gasUsdc: bigint;
  net: bigint; // USDC units
}

// One EOA tx inside the mint bundle. `value` is nonzero only on openTrove —
// Liquity takes collateral as native ETH, so the WETH collateral rides a
// withdraw leg in front of it.
interface MintStep {
  to: Address;
  data: Hex;
  value: bigint;
  gas: bigint;
}

// The eUSD mint->sell candidate: `debtEusdWei` is the draw (what openTrove
// mints to the owner and the pool sell's dx); compositeWei is the debt the
// Trove books (draw + borrowing fee + gas compensation — the number ICR and
// MIN_NET_DEBT check); collWei the WETH posted at the target ICR.
interface MintCand {
  debtEusdWei: bigint;
  compositeWei: bigint;
  collWei: bigint;
  usdcOut: bigint;
  premiumBps: bigint;
  profit: bigint; // usdcOut - debt-at-par, USDC units
}

interface MintPlan {
  // "eusd-mint" is the open+sell bundle; "eusd-mint-close" is the optional
  // closeTrove housekeeping send (EUSD_MINT_CLOSE_TROVE) — ranked at net 0
  // so it only takes the slot when nothing profitable wants it.
  leg: "eusd-mint" | "eusd-mint-close";
  c: MintCand | null;
  steps: MintStep[];
  gas: bigint;
  gasUsdc: bigint;
  net: bigint; // USDC units
}

// One LST buy candidate. "weth" pulls the owner's WETH straight into the pool's
// WETH->LST exchange; "usdc" pulls USDC, hops USDC->WETH on wethVenue, then
// WETH->LST on the LST pool. notionalUsd8 is the leg's USD-8dec cost basis
// (USDC pulled, or WETH pulled valued at the fair feed); edgeUsd8 = the quoted
// LST's value at the vault rate over that notional.
interface LstCand {
  pull: "weth" | "usdc";
  pullToken: Address;
  pullAmount: bigint;
  wethVenue: Venue | null; // the USDC->WETH venue, null on the weth path
  wethIn: bigint;
  lstOut: bigint;
  usd8PerLst: bigint;
  notionalUsd8: bigint;
  edgeUsd8: bigint;
}

interface LstPlan {
  leg: "lst";
  c: LstCand;
  data: Hex;
  gas: bigint;
  gasUsdc: bigint;
  net: bigint; // USDC units
}

// One LST mint->sell candidate, the LST leg run backwards. "weth" pulls the
// owner's WETH, deposits it into the vault and sells the minted shares into
// the pool; "usdc" pulls USDC, hops USDC->WETH on wethVenue first. wethIn is
// the conservative deposit input (hop-1 quote discounted by slippage on the
// usdc path); sellDx is the quoted mint discounted by LST_ARB_MINT_DRIFT_PPM.
// notionalUsd8 is the pull's USD-8dec cost basis (USDC at $1, WETH at fair);
// edgeUsd8 = the quoted sell proceeds valued at fair over that basis, plus
// hopSurplus on the usdc pull (hop-1's raw quote minus the buffered wethIn —
// WETH the hop leaves in the executor that sweeps as profit).
interface LstArbCand {
  pull: "weth" | "usdc";
  pullToken: Address;
  pullAmount: bigint;
  wethVenue: Venue | null; // the USDC->WETH venue, null on the weth path
  wethIn: bigint;
  hopSurplus: bigint; // hopOut - wethIn on the usdc pull; 0 on the weth pull
  minted: bigint; // convertToShares(wethIn) at quote time — log field
  sellDx: bigint;
  sellOut: bigint; // pool get_dy(lstIndex->wethIndex, sellDx)
  wethFair: bigint;
  notionalUsd8: bigint;
  edgeUsd8: bigint;
}

interface LstArbPlan {
  leg: "lst-arb";
  c: LstArbCand;
  data: Hex;
  gas: bigint;
  gasUsdc: bigint;
  net: bigint; // USDC units
}

// One LST carry-entry candidate: buy shares below the vault rate and hand
// them to the exit lane — the entry itself never sells. Two routes produce
// the shares per pull: "pool" is the LST pool's WETH->LST exchange (buy the
// discount), "vault" is the vault's own deposit (win only when its implied
// per-share cost sits under the pool's — at par minting it never does, but
// the check runs every block). Pull/token/notional/edge fields carry the
// same meaning as the LST discount leg's LstCand.
type LstCarryRoute = "pool" | "vault";

interface LstCarryCand {
  pull: "weth" | "usdc";
  route: LstCarryRoute;
  pullToken: Address;
  pullAmount: bigint;
  wethVenue: Venue | null; // the USDC->WETH venue, null on the weth pull
  wethIn: bigint;
  lstOut: bigint; // quoted shares out: pool get_dy or vault convertToShares
  usd8PerLst: bigint;
  notionalUsd8: bigint;
  edgeUsd8: bigint;
}

interface LstCarryPlan {
  leg: "lst-carry";
  c: LstCarryCand;
  data: Hex;
  gas: bigint;
  gasUsdc: bigint;
  net: bigint; // USDC units
}

// ---- eUSD slow (non-atomic) redemption leg ---------------------------------
// The same loop as eusd-redeem but spread over sequential EOA txs instead of
// the flash-borrowed AtomicRedeem call: buy eUSD on the pool with the owner's
// own USDC (phase "buy"), redeem it via the helper at par minus fee next block
// ("redeem"), then wrap the ETH payout and unwind WETH -> USDC on the twocrypto
// pool ("unwind"). Without the flash premium and the single-tx estimate
// margin the all-in gas is roughly half the atomic path's, so the leg nets
// positive on the shallow discounts the atomic ladder must skip.
//
// SlowState is the in-memory position journal — one open position at a time.
// On restart the runner cannot attribute a WETH/ETH balance to this leg
// (both are normal inventory for the edge/LST legs), so only a non-zero eUSD
// balance resumes the unwind; anything else is left alone.
type SlowPhase = "idle" | "bought" | "redeemed";

interface SlowState {
  phase: SlowPhase;
  usdcIn: bigint; // USDC the buy spent (6dp); 0 on a resume
  eusdHeld: bigint; // actual balance seen at redeem time (18dp)
  ethExpected: bigint; // ETH bound for the wrap (Redeemed event, else the entry model)
  wrappedWei: bigint; // WETH the wrap produced (== the deposit value)
  entryBlock: bigint; // block the buy landed (resume: 0)
  attempts: number; // consecutive send/estimate failures on this phase
  cooldownUntil: bigint; // parked phases and entries pause until this block
}

// One quoted entry candidate for the slow buy: USDC in -> eUSD out -> modeled
// ETH from the redemption -> quoted USDC back. gross = unwindOut - size (no
// flash premium — the principal is the owner's own USDC).
interface SlowCand {
  size: bigint;
  eusdOut: bigint;
  feeWad: bigint;
  ethWei: bigint; // modeled ETH out of the redemption (18dp)
  unwindOut: bigint;
  gross: bigint;
  discBps: bigint;
}

// Sleeve-guard per-market state. `window` holds the last
// SLEEVE_GUARD_LOOKBACK_BLOCKS fair samples (usd8); `cd` is the cooldown the
// trigger arms. `unwind` is the market's curveTwocrypto pool — the same route
// eusd-redeem-slow unwinds through — so the guard needs no new venue config.
// The same record carries the edge-buy drawdown throttle: `ddBps` is the
// window's current peak drawdown (the shared signal) and `buySuppressed` is
// the throttle's hysteresis state. A market without an unwind pool is still
// tracked (its window feeds the throttle) — the guard just never unwinds it.
interface GuardMarket {
  market: ArbMarket;
  feed: Address;
  scale: bigint; // 10^baseDecimals
  unwind?: Extract<Venue, { kind: "curveTwocrypto" }>;
  window: bigint[];
  cd: GuardCooldown;
  fair: bigint; // last fresh fair sample (usd8); 0 = none/stale this block
  ddBps: bigint; // current peak drawdown in bps (the shared regime signal)
  buySuppressed: boolean; // edge-buy throttle hysteresis state
}

interface SlowPlan {
  leg: "eusd-redeem-slow";
  c: SlowCand;
  data: Hex; // the pool exchange calldata the EOA sends
  gas: bigint; // buy-tx gas limit (estimate * 1.3)
  gasUsdc: bigint; // all-phase gas forecast in USDC units
  net: bigint; // gross - gasUsdc, USDC units
}

// ---- sweep (non-atomic) venue-spread leg -------------------------------------
// The same market x buyVenue x sellVenue spread the pair scan consumes, taken
// as two direct EOA router/pool/vault calls instead of one ArbExecutor.execute
// — for the thin spreads whose gross cannot cover the atomic route's assert +
// sweep gas. The trade-off vs atomic is leg risk: once leg-1 lands the bought
// base is the EOA's own inventory until leg-2 sells it, so the leg caps sizes
// small (SWEEP_MAX_USD), floors leg-2's minOut at principal+gas+net
// (leg2FloorUsdc — the same bar the atomic assert enforces), re-quotes a
// rescue venue on a leg-2 revert, and bounds what is left as a SweepResidual
// for the next block's fair-floored unwind.
interface SweepCand {
  market: ArbMarket;
  size: bigint; // USDC in (6dp)
  buy: Venue;
  sell: Venue;
  baseOut: bigint; // this block's buy quote at size — also leg-2's max sell input
  leg1MinOut: bigint; // leg-1 minOut: max(slippage bound, floor-covering fill)
  usdcBack: bigint; // best sell quote at the full baseOut
  spreadBps: bigint; // (usdcBack - size)/size
  fair: bigint; // USD8 per whole base token this block
  scale: bigint; // 10^baseDecimals
  leg2FloorUsdc: bigint; // leg-2 minOut = size + two-leg gas + net floor
  deadline: bigint;
  // True when the rung came from the scaled ladder — marks the round trip as
  // a drift sample for SWEEP_SCALE_DRIFT_ADAPT (base rungs never feed it).
  scaled: boolean;
  // True when the plan came from the EDGE_PLAIN_FALLBACK tail entry — tagged
  // into the send-site fields so live monitoring counts fallback fires
  // separately from ordinary sweeps.
  plainFallback?: boolean;
}

interface SweepPlan {
  kind: "sweep";
  c: SweepCand;
  leg1To: Address;
  leg1Data: Hex;
  leg1Gas: bigint;
  gas: bigint; // leg1Gas + modeled leg-2 — firstAffordable's upfront bound
  gasUsdc: bigint; // modeled two-leg gas in USDC units
  net: bigint; // usdcBack - size - gasUsdc, USDC units
}

// Bounded base-inventory leftover after a failed round trip: leg-1 landed but
// neither leg-2 nor the rescue could exit at/above the fair floor. One slot —
// while a residual is open every new sweep entry is paused, which caps total
// sweep inventory risk at SWEEP_MAX_USD at fair. Unwinds next block on the
// best venue clearing SWEEP_UNWIND_MIN_FAIR_BPS vs fair; send/estimate
// failures park it for SWEEP_UNWIND_RETRY_BLOCKS, floor misses just re-eval
// next block (reads only). The journal persists to SWEEP_RESIDUAL_PATH so a
// crash + watchdog relaunch resumes the unwind instead of forgetting the
// position; it is also stamped "open" while a round trip is in flight (leg-1
// sent/landed, leg-2 unresolved) so a mid-trip stop still restores the
// unwind. A file stamped above the (reset) chain's tip drops as stale.
interface SweepResidual {
  market: ArbMarket;
  amount: bigint; // base units attributed to the failed round trip
  fairUsd8: bigint; // its fair value when recorded — the log bound
  entryBlock: bigint;
  cooldownUntil: bigint;
  attempts: number;
}

// [approve, swap] for the leg plus an execute() arg list whose profit floor guarantees
// the landed fill is worth (at fair) at least the input's fair value + floorUsd8 — i.e.
// floorUsd8 = gas + EDGE_MIN_ALPHA makes a landed tx provably net-positive, and the
// contract assert reverts anything worse. Buy floors are base units, sell floors USDC.
function edgeExecuteArgs(
  e: EdgeCand,
  floorUsd8: bigint,
  executor: Address,
  deadline: bigint,
) {
  if (e.direction === "buy") {
    const floorBase = buyFloorBase(
      e.notionalUsd8,
      floorUsd8,
      e.scale,
      e.fair,
    );
    const calls = legCalls(
      segment.usdc,
      e.venue,
      segment.usdc,
      e.market.baseToken,
      e.amountIn,
      floorBase, // swap minOut = the floor the contract asserts anyway
      executor,
      deadline,
    );
    return [
      calls,
      segment.usdc,
      e.amountIn,
      e.market.baseToken,
      floorBase,
      [e.market.baseToken],
    ] as const;
  }
  // usdcOut must cover the pulled base valued at fair plus the floor.
  const floorUsdc = sellFloorUsdc(e.amountIn, e.fair, floorUsd8, e.scale);
  const calls = legCalls(
    segment.usdc,
    e.venue,
    e.market.baseToken,
    segment.usdc,
    e.amountIn,
    floorUsdc,
    executor,
    deadline,
  );
  return [
    calls,
    e.market.baseToken,
    e.amountIn,
    segment.usdc,
    floorUsdc,
    [segment.usdc],
  ] as const;
}

// Same floor idiom as edgeExecuteArgs, except the profit token is LST itself:
// floorUsd8 is converted into LST units at the vault rate, so a landed fill is
// worth (notional + floorUsd8) once held LST is marked through the queue. The
// floor doubles as the LST exchange's min_dy, so a pool that slips past it
// reverts the whole tx.
function lstExecuteArgs(
  c: LstCand,
  floorUsd8: bigint,
  executor: Address,
  deadline: bigint,
) {
  const floorLst = lstFloorUnits(c.notionalUsd8, floorUsd8, c.usd8PerLst);
  if (c.pull === "weth" || wethToken === undefined) {
    const calls = stableLegCalls(
      stableCfg.lstPool,
      c.pullToken,
      stableCfg.lstPoolWethIndex,
      stableCfg.lstPoolLstIndex,
      c.wethIn,
      floorLst,
    );
    return [
      calls,
      c.pullToken,
      c.pullAmount,
      stableCfg.lstVault,
      floorLst,
      [c.pullToken],
    ] as const;
  }
  const calls: Call[] = [
    // Hop 1 sells USDC for WETH on the best venue; its minOut is wethIn, the
    // conservative hop-2 input — any excess WETH sweeps to the owner as dust.
    ...legCalls(
      segment.usdc,
      c.wethVenue as Venue,
      segment.usdc,
      wethToken,
      c.pullAmount,
      c.wethIn,
      executor,
      deadline,
    ),
    ...stableLegCalls(
      stableCfg.lstPool,
      wethToken,
      stableCfg.lstPoolWethIndex,
      stableCfg.lstPoolLstIndex,
      c.wethIn,
      floorLst,
    ),
  ];
  return [
    calls,
    c.pullToken,
    c.pullAmount,
    stableCfg.lstVault,
    floorLst,
    [wethToken],
  ] as const;
}

// The mint->sell leg's floor, in WETH (the profit token). On the USDC pull the
// hop's slippage buffer leaves surplus WETH in the executor, so the exchange
// only has to cover basis + floor MINUS the planned surplus — the execute()
// minProfit assert is what bounds the settle to basis + floor overall: a hop
// that fills at its own minOut (no surplus) still reverts any sell under it.
// For the WETH pull the basis is wethIn itself (execute()'s `before` is
// measured after the pull, so profit = sell proceeds - wethIn); for the USDC
// pull it is the USDC notional priced at the quote's fair feed. floorUsd8 =
// gas + LST_ARB_MIN_NET_USD in USD8, converted ceil like lstFloorUnits.
function lstArbExecuteArgs(
  c: LstArbCand,
  floorUsd8: bigint,
  executor: Address,
  deadline: bigint,
) {
  const floorWeth = lstArbWethFloor(floorUsd8, c.wethFair);
  const basisWeth =
    c.pull === "weth" ? c.wethIn : lstArbWethFloor(c.notionalUsd8, c.wethFair);
  const settleFloor = basisWeth + floorWeth;
  const minOut =
    settleFloor > c.hopSurplus ? settleFloor - c.hopSurplus : 0n;
  // `before` = pullAmount for the WETH pull, 0 for the USDC pull (the executor
  // starts the block holding no WETH) — so minProfit = settleFloor - before.
  const minProfit = c.pull === "weth" ? floorWeth : settleFloor;
  const mintCalls: Call[] = [
    approveCall(wethToken as Address, stableCfg.lstVault, c.wethIn),
    {
      target: stableCfg.lstVault,
      data: encodeFunctionData({
        abi: lstVaultMintAbi,
        functionName: "deposit",
        args: [c.wethIn, executor],
      }),
    },
    approveCall(stableCfg.lstVault, stableCfg.lstPool, c.sellDx),
    {
      target: stableCfg.lstPool,
      data: encodeFunctionData({
        abi: curveStableAbi,
        functionName: "exchange",
        args: [
          BigInt(stableCfg.lstPoolLstIndex),
          BigInt(stableCfg.lstPoolWethIndex),
          c.sellDx,
          minOut,
        ],
      }),
    },
  ];
  if (c.pull === "weth" || wethToken === undefined) {
    return [
      mintCalls,
      c.pullToken,
      c.pullAmount,
      wethToken as Address,
      minProfit,
      [stableCfg.lstVault],
    ] as const;
  }
  const calls: Call[] = [
    // Hop 1 sells USDC for WETH on the best venue; its minOut is wethIn, the
    // conservative deposit input — any excess WETH sweeps to the owner as dust.
    ...legCalls(
      segment.usdc,
      c.wethVenue as Venue,
      segment.usdc,
      wethToken,
      c.pullAmount,
      c.wethIn,
      executor,
      deadline,
    ),
    ...mintCalls,
  ];
  return [
    calls,
    c.pullToken,
    c.pullAmount,
    wethToken,
    minProfit,
    [stableCfg.lstVault],
  ] as const;
}

// The carry-entry's floor idiom is the LST leg's exactly: profitToken is the
// share token and floorUsd8 converts into share units at the vault rate, so
// a landed fill is worth (notional + floorUsd8) once the exit lane carries
// the shares to par — execute()'s minProfit is the whole assert, and on the
// pool route floorLst doubles as the exchange's min_dy. The vault route has
// no min-out param on deposit(): the same minProfit catches a mint-rate move.
function lstCarryExecuteArgs(
  c: LstCarryCand,
  floorUsd8: bigint,
  executor: Address,
  deadline: bigint,
) {
  const floorLst = lstFloorUnits(c.notionalUsd8, floorUsd8, c.usd8PerLst);
  const entryCalls: Call[] =
    c.route === "pool"
      ? stableLegCalls(
          stableCfg.lstPool,
          wethToken as Address,
          stableCfg.lstPoolWethIndex,
          stableCfg.lstPoolLstIndex,
          c.wethIn,
          floorLst,
        )
      : [
          approveCall(wethToken as Address, stableCfg.lstVault, c.wethIn),
          {
            target: stableCfg.lstVault,
            data: encodeFunctionData({
              abi: lstVaultMintAbi,
              functionName: "deposit",
              args: [c.wethIn, executor],
            }),
          },
        ];
  if (c.pull === "weth" || wethToken === undefined) {
    return [
      entryCalls,
      c.pullToken,
      c.pullAmount,
      stableCfg.lstVault,
      floorLst,
      [c.pullToken],
    ] as const;
  }
  const calls: Call[] = [
    // Hop 1 sells USDC for WETH on the best venue; its minOut is wethIn, the
    // conservative entry input — any excess WETH sweeps to the owner as dust.
    ...legCalls(
      segment.usdc,
      c.wethVenue as Venue,
      segment.usdc,
      wethToken,
      c.pullAmount,
      c.wethIn,
      executor,
      deadline,
    ),
    ...entryCalls,
  ];
  return [
    calls,
    c.pullToken,
    c.pullAmount,
    stableCfg.lstVault,
    floorLst,
    [wethToken],
  ] as const;
}

// Held-position pool exit: pull the owner's LST shares, approve+exchange on
// the stableswap pool. min_dy = slipped offer but never below the fair
// floor — a moved quote reverts instead of filling deeper than the
// discount cap; minProfit binds the same WETH bound on the
// executor's before/after assert. Any leftover shares sweep back to the
// owner via sweepTokens.
function lstExitSellArgs(
  sellDx: bigint,
  minDyWei: bigint,
  executor: Address,
) {
  const calls: Call[] = [
    approveCall(stableCfg.lstVault, stableCfg.lstPool, sellDx),
    {
      target: stableCfg.lstPool,
      data: encodeFunctionData({
        abi: curveStableAbi,
        functionName: "exchange",
        args: [
          BigInt(stableCfg.lstPoolLstIndex),
          BigInt(stableCfg.lstPoolWethIndex),
          sellDx,
          minDyWei,
        ],
      }),
    },
  ];
  return [
    calls,
    stableCfg.lstVault,
    sellDx,
    wethToken as Address,
    minDyWei,
    [stableCfg.lstVault],
  ] as const;
}

// ---- runner ---------------------------------------------------------------

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const ONCE = args.includes("--once");
const DEPLOY = args.includes("--deploy");
const DEPLOY_REDEEM = args.includes("--deploy-redeem");
const DEPLOY_FLASH = args.includes("--deploy-flash");

const rpcUrl = envStr("RPC_URL", "https://ascon-rpc.nyx.foundation/");
const segmentRaw: SegmentConfig = process.env.ARB_VENUES
  ? parseSegmentConfig(process.env.ARB_VENUES)
  : DEFAULT_SEGMENT;
// ARB_BASES: whole-instance base filter (see the header env docs). Unset =
// all markets, byte-identical to before; downstream code reads
// segment.markets and is unchanged. A base missing from the segment filters
// to nothing, matching how an absent WETH already disables wethToken paths.
const arbBaseFilter = new Set(
  envStr("ARB_BASES", "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== ""),
);
const segment: SegmentConfig =
  arbBaseFilter.size === 0
    ? segmentRaw
    : {
        ...segmentRaw,
        markets: segmentRaw.markets.filter((m) => arbBaseFilter.has(m.base)),
      };
const usdcCap = parseUnits(envStr("BAND_MAX_USDC", "30000"), 6);
const minProfit = parseUnits(envStr("BAND_MIN_PROFIT_USD", "10"), 6);
// Thin-band atomic lane (ARB_THIN_BAND, default off): env + window/floor
// resolution lives in thin-band-math.ts. Disabled parses nothing else, so a
// malformed THIN_BAND_* knob can only kill a run that asked for the lane.
const thinBand = parseThinBandEnv(process.env);
// Flash-funded band lane (ARB_FLASH_BAND, default off): env resolution is
// flat here like thinBand's — with the gate unset nothing else is read, so
// a missing/malformed ARB_FLASH_EXECUTOR_ADDRESS can only stop a run that
// asked for the lane.
const flashBandEnabled = envStr("ARB_FLASH_BAND", "0") === "1";
const flashExecAddr = flashBandEnabled
  ? (envStr("ARB_FLASH_EXECUTOR_ADDRESS") as Address)
  : null;
// Parsed only when the lane is on — a malformed unused knob cannot stop a
// run that never asked for the flash path (same convention as thinBand).
const flashBandMaxUsdc = flashBandEnabled
  ? parseUnits(envStr("FLASH_BAND_MAX_USDC", "50000"), 6)
  : 0n;
// Optional flash ladder. Empty keeps the legacy single probe at
// FLASH_BAND_MAX_USDC; entries are clamped there by parseUsdcLadder. Larger
// rungs can win on absolute net even when their bps margin is thinner, while
// smaller rungs catch bands whose depth disappears before the cap.
const flashBandSizeLadder = flashBandEnabled
  ? parseUsdcLadder(envStr("FLASH_BAND_SIZES_USD", ""), flashBandMaxUsdc)
  : [];
// Optional scored-wallet recipient for exact flash profits. ArbFlashExecutor
// must sweep profits to its owner (the lane EOA), where practice scoring does
// not count them. When this is set, a successful flash send immediately
// forwards the positive token deltas proved by that transaction's own receipt
// — never pre-existing inventory — to the recipient. Unset keeps the legacy
// behavior for lanes already owned by the scored wallet.
const flashProfitSweepRaw = envStr("FLASH_PROFIT_SWEEP_TO", "");
if (
  flashBandEnabled &&
  flashProfitSweepRaw &&
  (!isAddress(flashProfitSweepRaw) ||
    flashProfitSweepRaw.toLowerCase() === zeroAddress)
)
  throw new Error("FLASH_PROFIT_SWEEP_TO must be a nonzero valid address");
const flashProfitSweepTo = flashBandEnabled
  ? ((flashProfitSweepRaw || null) as Address | null)
  : null;
// Conservative gas reserve for the post-fill USDC+base profit transfers when
// the recipient is a different wallet. The exact token mix is known only after
// the fill; overestimating slightly is safer than admitting a trade whose net
// falls below BAND_MIN_PROFIT_USD after the required scoring transfer.
const flashProfitSkimGas = flashBandEnabled
  ? BigInt(envStr("FLASH_PROFIT_SKIM_GAS", "130000"))
  : 0n;
if (flashProfitSkimGas < 0n)
  throw new Error("FLASH_PROFIT_SKIM_GAS must be nonnegative");
// Flash-only base scope. Unlike ARB_BASES this does not narrow edge,
// sleeve-guard or self-funded pair coverage: it only prevents two parallel
// runner EOAs from racing the same borrowed-principal flash candidate.
const flashBaseFilter = new Set(
  envStr("FLASH_BASES", "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== ""),
);
// Explicit 0 is a real setting (breaker off / no mute) — `||` would
// collapse it to the default, so parse with an explicit finite check.
const flashBandFailTripRaw = Number(envStr("FLASH_BAND_FAIL_TRIP", "3"));
const flashBandFailTrip = flashBandEnabled
  ? Number.isFinite(flashBandFailTripRaw) && flashBandFailTripRaw >= 0
    ? Math.floor(flashBandFailTripRaw)
    : 3
  : 0;
const flashBandMuteRaw = Number(envStr("FLASH_BAND_MUTE_BLOCKS", "60"));
const flashBandMuteBlocks = flashBandEnabled
  ? BigInt(Number.isFinite(flashBandMuteRaw) && flashBandMuteRaw >= 0 ? Math.floor(flashBandMuteRaw) : 60)
  : 0n;
// Multi-pair bundle (ARB_MULTI_PAIR, default off): when two or more
// self-funded pair candidates clear the net gate on the same block,
// concatenate their legs into ONE execute() — one pull of the summed
// principal, one fee payment, per-leg minOut floors kept verbatim. The
// contract already runs any Call[] in order, so this is a candidate-build
// change only. Stealth: the bundle only forms when singles are already
// profitable, so the sent tx shape stays rare rather than constant.
const multiPair = parseMultiPairEnv({
  ARB_MULTI_PAIR: envStr("ARB_MULTI_PAIR", "0"),
  ARB_MULTI_PAIR_MAX: envStr("ARB_MULTI_PAIR_MAX", "2"),
});
const ethUsd = BigInt(envStr("ARB_ETH_USD", "3000"));
const approvalRounds = BigInt(envStr("ARB_APPROVAL_ROUNDS", "10"));
const slippageBps = BigInt(envStr("ARB_SLIPPAGE_BPS", "300"));
// Flash size makes the legacy 300bps quote buffer dominate thin atomic bands.
// FLASH_SLIPPAGE_BPS is flash-only so the self-funded lanes keep their
// existing revert/ residual tradeoff while the measured flash lane uses a
// tighter buffer. It still bounds both the buy minOut and the sell input.
const flashSlippageBps = flashBandEnabled
  ? BigInt(envStr("FLASH_SLIPPAGE_BPS", slippageBps.toString()))
  : slippageBps;
// FLASH_FAST_PATH=1 is an explicit flash-only operator mode: discovery
// re-quotes at the flash size are authoritative, so the tiny self-funded
// discovery waves are skipped entirely. It is invalid with the thin lane,
// which still consumes those self-sized candidate quotes.
const flashFastPath = envStr("FLASH_FAST_PATH", "0") === "1";
if (flashFastPath && !(flashBandEnabled && flashExecAddr))
  throw new Error(
    "FLASH_FAST_PATH=1 requires ARB_FLASH_BAND=1 and ARB_FLASH_EXECUTOR_ADDRESS",
  );
if (flashFastPath && thinBand.enabled)
  throw new Error("FLASH_FAST_PATH=1 requires ARB_THIN_BAND=0");
if (flashFastPath && usdcCap >= minProfit)
  throw new Error("FLASH_FAST_PATH=1 requires BAND_MAX_USDC below BAND_MIN_PROFIT_USD");
// The owner-balance read is only safe to omit when ops explicitly declares
// the lane flash-only. FLASH_FAST_PATH alone is a discovery-mode flag; keeping
// the read as the default avoids silently disabling any other lane an operator
// combines with it.
const skipOwnerUsdcRead =
  flashFastPath && envStr("ARB_SKIP_OWNER_USDC_READ", "0") === "1";
const feeCap = BigInt(envStr("ARB_FEE_CAP_WEI", "5000000000"));
const priorityBid = BigInt(envStr("ARB_PRIORITY_BID_WEI", "5000000000"));
// Dynamic profit-scaled bidding (ARB_DYNAMIC_FEE=1). Off by default: nothing
// below changes. On: an entry send's tip is max(its lane's flat bid, the
// plan's expected net x ARB_FEE_PROFIT_SHARE spread over the plan's gas) —
// the same budget/gas idiom as the bot's BID_SHARE. Rivals scale bids with
// expected profit and win the same-block ordering race, and once the
// chain's maxPriorityFeeWei cap is lifted a flat bid stops competing
// entirely. The share is a decimal resolved to 1e-6 so the fee math stays
// bigint.
const dynamicFee = envStr("ARB_DYNAMIC_FEE", "0") !== "0";
const feeProfitShareScaled = BigInt(
  Math.round(Number(envStr("ARB_FEE_PROFIT_SHARE", "0.15")) * 1_000_000),
);
const pollMs = Number(envStr("ARB_POLL_MS", "500"));
const deadlineSecs = BigInt(envStr("ARB_DEADLINE_SECS", "60"));
const logPath = envStr("ARB_LOG_PATH", "executor-runner.jsonl");
const edgeEnabled = envStr("EDGE_ENABLED", "1") !== "0";
const edgeSellEnabled =
  edgeEnabled && envStr("EDGE_SELL_ENABLED", "0") !== "0";
const edgeLeg = parseUnits(envStr("EDGE_LEG_USDC", "4000"), 6);
const edgeMinAlpha = parseUnits(envStr("EDGE_MIN_ALPHA_USD", "4"), 6);
const edgeMaxBaseUsd8 = parseUnits(envStr("EDGE_MAX_BASE_USD", "40000"), 8);
const edgeStaleSecs = BigInt(envStr("EDGE_FEED_STALE_SECS", "30"));
// Degraded-feed band (header env docs): a feed answer stale vs the strict
// bound but still inside EDGE_FEED_DEGRADED_SECS lets lanes keep quoting, and
// the block's send then needs a wider net margin instead of idling. 0 = off.
const edgeDegradedSecs = BigInt(envStr("EDGE_FEED_DEGRADED_SECS", "0"));
const edgeDegradedMultBps = BigInt(
  envStr("EDGE_DEGRADED_PROFIT_MULT_BPS", "15000"),
);
// Per-eval degraded markers, keyed by the feed the plan quoted on: a base
// market's feed in `degradedBases`, the WETH feed (LST lanes/exit) in
// `wethDegraded`. The margin gate penalizes only the plan whose own feed was
// degraded — an unrelated market's stale feed never widens a fresh plan's
// floor.
const degradedBases = new Set<string>();
let wethDegraded = false;
const edgeFeedsRaw: Record<string, Address> = process.env.EDGE_FEEDS
  ? parseFeedsConfig(process.env.EDGE_FEEDS)
  : DEFAULT_FEEDS;
// ARB_BASES scoping: preflight probes every edgeFeeds entry, so an
// unscoped map would let a missing feed on a filtered-out base stop the
// whole instance (e.g. a WBTC lane blocked by a dead WETH feed it never
// trades). Unset ARB_BASES keeps the full map, byte-identical to before.
const edgeFeeds: Record<string, Address> =
  arbBaseFilter.size === 0
    ? edgeFeedsRaw
    : (Object.fromEntries(
        Object.entries(edgeFeedsRaw).filter(([base]) =>
          arbBaseFilter.has(base),
        ),
      ) as Record<string, Address>);
// `let`: the adaptive tuner re-seats this floor at block granularity
// (alpha high defaults to the configured EDGE_MIN_ALPHA_USD).
let edgeMinAlphaUsd8 = edgeMinAlpha * USD8_PER_USDC;
// Adaptive sizing for abnormally large quotes (see the header env docs): when
// a base-size quote's edge exceeds EDGE_SPIKE_BPS the same venue x direction
// is re-quoted at the EDGE_SPIKE_SIZES ladder through the same batched wave
// mechanism, and the larger leg competes with the base decision on simulated
// net-of-gas under every existing gate. With no sizes configured the feature
// is inert — edgePullMaxUsdc = edgeLeg and nothing below changes.
const edgeSpikeBps = BigInt(envStr("EDGE_SPIKE_BPS", "60"));
// Implausible-quote guard: an edge quote above this bps is treated as a broken
// read (mis-scaled reserves / wrong pool), not an opportunity — a mature venue
// never fills at a markup like that to fair. The first cap (5000bps) still
// let through ~23-47% "edges" that halted the same way post-merge: quoted
// +$900-1900 profit on a $4k leg, real fill at cost, ~$15-64 actual loss.
// Real cross-venue edges on these devnet pools run well under 1%, so 1000bps
// (10%) keeps every plausible quote and rejects the broken ones. 0 disables.
const edgeImplausibleBps = BigInt(
  envStr("EDGE_IMPLAUSIBLE_BPS", EDGE_IMPLAUSIBLE_DEFAULT_BPS.toString()),
);
const edgeSpikeMaxUsdc = parseUnits(envStr("EDGE_SPIKE_MAX_USDC", "30000"), 6);
const edgeSpikeSizes = parseUsdcLadder(
  envStr("EDGE_SPIKE_SIZES", "12000,20000,30000"),
  edgeSpikeMaxUsdc,
);
const edgePullMaxUsdc = edgeSpikeSizes.reduce(
  (m, s) => (s > m ? s : m),
  edgeLeg,
);
// Drawdown-regime gate on edge buy legs (see the header env docs): while the
// rolling fair window's peak drawdown sits at/above this floor, buy-direction
// edge legs are skipped or shrunk — in a violent downtrend the venue quotes
// they chase are stale/cascading, so buying only accumulates inventory that
// keeps marking down. It reads the SAME per-market window the sleeve guard
// maintains (one peak tracker, no second one), which is why the tracker runs
// whenever the guard OR this gate is on. Sell and pair legs never see it.
// "0" disables the gate; it also rides on EDGE_ENABLED (no buys to gate).
const edgeBuyDrawdownBps = BigInt(envStr("EDGE_BUY_DRAWDOWN_BPS", "150"));
// Resume floor for the gate's hysteresis: suppression holds until the
// drawdown recovers below this. Hysteresis needs RESUME < DRAWDOWN — a resume
// at/above the trigger would release on the next observed block and flap the
// gate at half rate, so it clamps down to the trigger (plain threshold).
const edgeBuyResumeBps = (() => {
  const r = BigInt(envStr("EDGE_BUY_RESUME_BPS", "60"));
  if (r < 0n) return 0n;
  return r < edgeBuyDrawdownBps ? r : edgeBuyDrawdownBps;
})();
// Fraction of the normal buy size kept while suppressed (bps; 0 = skip the
// leg outright). Clamped to [0, 10000] — a value >10000 would UPSIZE buys
// inside the regime the gate exists to protect against.
const edgeBuyDrawdownScale = (() => {
  const s = BigInt(envStr("EDGE_BUY_DRAWDOWN_SCALE", "0"));
  return s < 0n ? 0n : s > 10_000n ? 10_000n : s;
})();
const edgeBuyThrottleEnabled = edgeEnabled && edgeBuyDrawdownBps > 0n;
// Executable-exit gate on edge buy legs (see the header env docs): the
// minProfit floor asserts the fill is worth cost+floor at the ORACLE FAIR —
// a mark, not a price. When every venue sits below fair, a floor-honoring
// buy books +edge at mark while its realizable exit is already underwater
// (the phantom-edge regime). With the gate on, a buy additionally requires
// the best quoted resale of its bought amount across the market's venues to
// cover notional + gas + alpha by EDGE_EXIT_MIN_BPS — i.e. the leg must be
// worth more than it costs in the markets that actually pay.
const edgeExitGate = edgeEnabled && envStr("EDGE_EXIT_GATE", "1") !== "0";
const edgeExitMinBps = BigInt(envStr("EDGE_EXIT_MIN_BPS", "0"));
// Mark-relative exit floor (header env docs): the best resale across venues
// must additionally reach (1 - EDGE_EXIT_FAIR_BPS/10000) of the floor fill's
// value at the oracle fair. "0" disables — cost cover alone decides.
const edgeExitFairBps = BigInt(envStr("EDGE_EXIT_FAIR_BPS", "0"));
// Shrink retry for uncovered edge buys (see the header env docs): an
// exit-uncovered leg at notional N is re-quoted once at N/2 — halving cuts
// the required cover while the resale px per unit improves on impact, so a
// smaller leg can clear the gate where the full one could not. One retry
// bounds the cost at two extra waves plus one simulate per failed plan.
const edgeShrinkRetry = edgeExitGate && envStr("EDGE_SHRINK_RETRY", "1") !== "0";
const edgeShrinkMinUsd8 =
  parseUnits(envStr("EDGE_SHRINK_MIN_USD", "2000"), 6) * USD8_PER_USDC;
// Informed-flow backrun lane (see the header env docs): per band (market +
// venue) the edge scan's own quotes give last block's px — a move past
// BACKRUN_TRIGGER_BPS while fair moved under half that means informed flow
// landed on the venue and left it off fair, so ONE rebalancing leg toward
// fair is quoted at BACKRUN_MAX_USDC through the same clamps and gates.
// It rides on EDGE_ENABLED (no quote wave to track without it). The lane is
// hard-disabled here, not just defaulted off: devnet fills show the trigger is
// adverse selection under post-gap dynamics, and an ops env must not be able
// to re-enable it accidentally before the trigger is redesigned.
const BACKRUN_HARD_DISABLED: boolean = true;
const backrunEnabled =
  !BACKRUN_HARD_DISABLED &&
  edgeEnabled &&
  envStr("BACKRUN_ENABLED", "0") !== "0";
const backrunTriggerBps = BigInt(envStr("BACKRUN_TRIGGER_BPS", "40"));
const backrunCooldownBlocks = BigInt(envStr("BACKRUN_COOLDOWN_BLOCKS", "5"));
const backrunMaxUsdc = (() => {
  const raw = envStr("BACKRUN_MAX_USDC", "");
  return raw === "" ? edgePullMaxUsdc : parseUnits(raw, 6);
})();
// Largest single pull the bounded grants must cover: an armed leg — spike
// or backrun — may pull up to this in one transferFrom, so the startup
// grants and idle-block top-ups are sized to it. A disabled backrun lane does
// not inflate the grant envelope.
const pullMaxUsdc =
  backrunEnabled && backrunMaxUsdc > edgePullMaxUsdc
    ? backrunMaxUsdc
    : edgePullMaxUsdc;
// Realized-vs-quoted divergence breaker (see the header env docs): every
// edge send's measured outcome (Transfer-log deltas marked at the block's
// best exit price, minus charged gas) is summed against its quoted net.
// When the open shortfall reaches EDGE_DIV_HALT_USD the scan halts for
// EDGE_DIV_HALT_BLOCKS blocks — a sustained phantom bleed bounds out at
// ~halt + one leg instead of running for hours unmeasured. After the halt
// the ledger settles at EDGE_DIV_RESUME_USD so a one-off bad fill cannot
// re-trip the gate every send. "0" disables the breaker.
const edgeDivHaltUsd8 = parseUnits(envStr("EDGE_DIV_HALT_USD", "100"), 8);
const edgeDivResumeUsd8 = parseUnits(envStr("EDGE_DIV_RESUME_USD", "0"), 8);
const edgeDivHaltBlocks = BigInt(envStr("EDGE_DIV_HALT_BLOCKS", "150"));
// Measured-outcome ledger: each send's receipt Transfer logs are decoded
// into the wallet's realized token deltas and logged next to the quoted net
// (event "reconcile"). Zero extra RPC — the receipt already carries the
// movements. "0" disables the accounting (and the breaker it feeds).
const reconcileEnabled = envStr("RECONCILE_ENABLED", "1") !== "0";
// GMX_LANE=1 under --dry-run falls back to the observe path so plan previews
// still emit; live sends stay suppressed via gmxLaneLive below.
const gmxLaneObserve =
  envStr("GMX_LANE_OBSERVE", "0") === "1" ||
  (envStr("GMX_LANE", "0") === "1" && DRY_RUN);
// Live mode (GMX_LANE=1): the gate's plans become real orders — create via
// ExchangeRouter multicall, track positions through Reader.getPosition, and
// decrease once the basis closes, flips, or ages out. Observe mode stays the
// default: GMX_LANE unset/off runs exactly the old logging path.
// --dry-run must never sign: every other lane gates sends on DRY_RUN, so the
// live switch is suppressed here rather than at each send site.
const gmxLaneLive = envStr("GMX_LANE", "0") === "1" && !DRY_RUN;
const gmxLaneOn = gmxLaneObserve || gmxLaneLive;
// Lane config parses ONLY when the lane is on: a malformed override must not
// kill the runner for every lane that is enabled — a disabled lane's config
// is dead config.
const gmxLaneAddrs: GmxLaneAddrs = {
  ...DEFAULT_GMX_LANE_ADDRS,
  ...(gmxLaneOn && process.env.GMX_LANE_ADDRS
    ? (JSON.parse(process.env.GMX_LANE_ADDRS) as Partial<GmxLaneAddrs>)
    : {}),
};
// These two parse under gmxLaneOn only — dead config must never abort the
// runner, and a malformed override on a disabled lane is a disabled lane.
const gmxLaneMaxLeverage = gmxLaneOn
  ? BigInt(envStr("GMX_LANE_MAX_LEVERAGE", "2"))
  : 0n;
const gmxLaneMaxPositionUsd8 = gmxLaneOn
  ? parseUnits(envStr("GMX_LANE_MAX_POSITION_USD", "50000"), 8)
  : 0n;
const gmxLaneKnobs: Partial<GmxLaneKnobs> = gmxLaneOn
  ? {
      edgeBps: BigInt(envStr("GMX_LANE_EDGE_BPS", "15")),
      headroomBps: BigInt(envStr("GMX_LANE_HEADROOM_BPS", "200")),
      delayBps: BigInt(envStr("GMX_LANE_DELAY_BPS", "8")),
      maxOrderUsd8: parseUnits(envStr("GMX_LANE_MAX_ORDER_USD", "25000"), 8),
      minOrderUsd8: parseUnits(envStr("GMX_LANE_MIN_ORDER_USD", "8000"), 8),
      maxLeverage: gmxLaneMaxLeverage,
      maxPositionUsd8: gmxLaneMaxPositionUsd8,
      execFeeUsd8: parseUnits(envStr("GMX_LANE_EXEC_FEE_USD", "25"), 8),
    }
  : {};
// Bounded collateral allowance for the Router: the book can never pull more
// than the position cap at the max leverage — bound the approve at
// maxPosition/maxLeverage (usdc units = usd8 / 100) instead of maxUint256.
// Each sendTokens spends the allowance, so the live loop tops it back up
// when a planned order's collateral would exceed what remains.
const gmxApproveBoundUsdc =
  gmxLaneMaxLeverage > 0n
    ? (gmxLaneMaxPositionUsd8 / gmxLaneMaxLeverage) / 100n
    : 0n;
const gmxLaneObserveUsdc = gmxLaneObserve
  ? parseUnits(envStr("GMX_LANE_OBSERVE_USDC", "1000000"), 6)
  : 0n;
// Live-only lifecycle knobs. closeBps: |mark-fair| below which the captured
// basis is considered realized and the position is closed (also the flip
// threshold — deviation past it in the opposite direction cuts the position
// rather than holding directional risk into a reversal). maxHoldBlocks caps
// the directional exposure when neither close condition fires. createStale
// is how long a mined create waits for the keeper before the lane assumes
// cancellation and re-gates.
const gmxLaneCloseBps = BigInt(envStr("GMX_LANE_CLOSE_BPS", "5"));
const gmxLaneCloseSlipBps = BigInt(envStr("GMX_LANE_CLOSE_SLIP_BPS", "100"));
const gmxLaneMaxHoldBlocks = BigInt(envStr("GMX_LANE_MAX_HOLD_BLOCKS", "600"));
const gmxLaneCreateStaleBlocks = BigInt(
  envStr("GMX_LANE_CREATE_STALE_BLOCKS", "30"),
);
const gmxLaneGasLimit = BigInt(envStr("GMX_LANE_GAS_LIMIT", "3000000"));

const gmxWatchEnabled = envStr("GMX_WATCH", "0") === "1";
const gmxWatchMinFreeUsd8 = parseUnits(envStr("GMX_WATCH_MIN_FREE_USD", "50000"), 8);
const gmxWatchDeviationBps = BigInt(envStr("GMX_WATCH_DEVIATION_BPS", "25"));
const gmxWatchFlowDropUsd8 = parseUnits(envStr("GMX_WATCH_FLOW_DROP_USD", "1000"), 8);
const gmxWatchAddrs: GmxWatchAddrs = {
  ...DEFAULT_GMX_WATCH_ADDRS,
  ...(process.env.GMX_WATCH_ADDRS
    ? (JSON.parse(process.env.GMX_WATCH_ADDRS) as Partial<GmxWatchAddrs>)
    : {}),
  ...(process.env.GMX_WATCH_FLOW_ACCOUNT
    ? { flowAccount: process.env.GMX_WATCH_FLOW_ACCOUNT as Address }
    : {}),
};

// Stable legs (see header): eUSD redemption loop + LST discount leg. Both default
// OFF and share STABLE_MIN_NET_USD as the net-of-gas fire floor.
const stableCfg: StableConfig = process.env.STABLE_CONFIG
  ? parseStableConfig(process.env.STABLE_CONFIG)
  : DEFAULT_STABLE;
const redeemEnabled = envStr("REDEEM_ENABLED", "0") !== "0";
const atomicAddr = (process.env.ATOMIC_REDEEM_ADDRESS ?? null) as Address | null;
const redeemMaxUsdc = parseUnits(envStr("REDEEM_MAX_USDC", "20000"), 6);
const redeemSizes = envStr("REDEEM_SIZES_USD", "1000,3000,8000,20000")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s !== "")
  .map((s) => parseUnits(s, 6))
  .filter((s) => s <= redeemMaxUsdc);
const redeemPoolShareBps = BigInt(envStr("REDEEM_POOL_SHARE_BPS", "6000"));
const eusdMaxUnits = parseUnits(envStr("EUSD_MAX_UNITS", "20000"), 18);
const redeemSlippageBps = BigInt(envStr("REDEEM_SLIPPAGE_BPS", "50"));
const redeemMaxIter = BigInt(envStr("REDEEM_MAX_ITER", "30"));
const redeemPremiumHeadroomBps = BigInt(
  envStr("REDEEM_PREMIUM_HEADROOM_BPS", "2"),
);
// eUSD mint->sell arb leg (EUSD_MINT_ENABLED): the redemption loop run
// backwards. When the eUSD/USDC pool pays MORE than $1 per eUSD net of its
// swap fee, mint eUSD at par through BorrowerOperations.openTrove (WETH
// collateral) and sell it into the pool — three sequential EOA txs (WETH
// withdraw, openTrove, exchange) sent as one same-block bundle. ArbExecutor
// cannot carry msg.value into openTrove, so this leg is EOA-direct like the
// slow redeemer. Off by default; shares STABLE_MIN_NET_USD as the net floor.
const eusdMintEnabled = envStr("EUSD_MINT_ENABLED", "0") !== "0";
const eusdMintMinBps = BigInt(envStr("EUSD_MINT_MIN_BPS", "50"));
const eusdMintMaxUsdWei = parseUnits(envStr("EUSD_MINT_MAX_USD", "5000"), 18);
const eusdMintCooldownBlocks = BigInt(
  envStr("EUSD_MINT_COOLDOWN_BLOCKS", "5"),
);
const eusdMintMaxTroves = Number(envStr("EUSD_MINT_MAX_TROVES", "1"));
const eusdMintSlippageBps = BigInt(envStr("EUSD_MINT_SLIPPAGE_BPS", "50"));
// Collateral is posted at MCR x this ratio — a margin over the 110% liquidation
// line so the trove survives ordinary WETH drift (default 15000 = ~165% ICR).
const eusdMintTargetIcrBps = BigInt(
  envStr("EUSD_MINT_TARGET_ICR_BPS", "15000"),
);
const eusdMintMaxFeeBps = BigInt(envStr("EUSD_MINT_MAX_FEE_BPS", "500"));
// Provisional gas limits for bundle steps whose success depends on earlier
// steps landing (openTrove needs the withdrawn ETH, the exchange needs the
// minted eUSD) — estimateGas against the unchanged wallet state would reject
// them, so they carry fixed bounds like the other legs' follow-gas knobs.
const eusdMintOpenGas = BigInt(envStr("EUSD_MINT_OPEN_GAS", "800000"));
const eusdMintSellGas = BigInt(envStr("EUSD_MINT_SELL_GAS", "350000"));
// When 1: a held trove is closed once the owner's eUSD balance covers its net
// debt. Default keeps the position (collateral stays posted, debt outstanding).
const eusdMintCloseTrove = envStr("EUSD_MINT_CLOSE_TROVE", "0") !== "0";
const lstEnabled = envStr("LST_ENABLED", "0") !== "0";
const lstMaxUnits = parseUnits(envStr("LST_MAX_UNITS", "2"), 18);
const lstHoldMaxUnits = parseUnits(envStr("LST_HOLD_MAX_UNITS", "10"), 18);
// The scorer marks held LST at the vault rate only while the withdrawal queue
// can pay before the run's horizon; a congested queue falls back to the pool's
// exit quote and the booked edge is gone. Buys pause when the vault's own
// estimate exceeds this bound (default 288 = 12x the 24-block floor).
const lstQueueMaxBlocks = BigInt(envStr("LST_QUEUE_MAX_BLOCKS", "288"));
// Optional epoch horizon: when set, buys also stop once block + estimated
// queue wait would pass it — the same `block + delay <= horizon` bound the
// scorer applies before crediting LST at the vault rate. The horizon lives in
// the off-chain run manifest, which this runner cannot read, so it stays an
// operator knob: set it to the epoch's end block at deploy. Default 0 leaves
// only the congestion bound on — the residual then is buys in the run's final
// queue-delay blocks marking at pool exit, a loss bounded to the venue
// spread + gas rather than the notional (the LST still exits at market).
const lstHorizonBlock = BigInt(envStr("LST_HORIZON_BLOCK", "0"));
const stableMinNetUsdc = parseUnits(envStr("STABLE_MIN_NET_USD", "5"), 6);
const stableMinNetUsd8 = stableMinNetUsdc * USD8_PER_USDC;

// LST mint -> pool-sell micro-arb (see the header note): the same vault/pool
// pair as LST_ENABLED run backwards. Enabled by default, but the 200bps edge
// floor keeps it armed only for large dislocations; the leg still gates every
// fire on the live quote and simulate, so a closed window costs only a
// reverted send's gas.
const lstArbEnabled = envStr("LST_ARB_ENABLED", "1") !== "0";
const lstArbMaxWeth = parseUnits(envStr("LST_ARB_MAX_WETH", "5"), 18);
const lstArbSizes = envStr("LST_ARB_SIZES_WETH", "0.5,1,2,5")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s !== "")
  .map((s) => parseUnits(s, 18))
  .filter((s) => s > 0n && s <= lstArbMaxWeth);
// Pre-net-gate edge filter in bps: a size whose gross sits under this is not
// even estimated — keeps the eval cheap while the premium is closed.
const lstArbMinEdgeBps = BigInt(envStr("LST_ARB_MIN_EDGE_BPS", "200"));
const lstArbMinNetUsd8 =
  parseUnits(envStr("LST_ARB_MIN_NET_USD", "1"), 6) * USD8_PER_USDC;
// Sell-size buffer for a vault-rate accrual landing between quote and send
// (one tick ~1e-6 of the mint). Unsold shares sweep back to the owner.
const lstArbDriftPpm = BigInt(envStr("LST_ARB_MINT_DRIFT_PPM", "10"));

// ---- held-LST lifecycle ("lst-exit") --------------------------------------
// The mint/buy legs sweep shares to the owner and stop; this lane owns what
// happens to them next. Per block: one aggregate probe (balance + open
// withdrawal requests), then — only while a position exists — a second wave
// for the fair feed, vault rate, full-size pool exit quote, the vault's own
// wait estimate and the pull allowance.
//
//   - Pool sell fires only at/above the fair floor:
//     convertToAssets(shares) x (1 - LST_EXIT_MAX_DISCOUNT_BPS), and only with
//     net-of-gas >= LST_EXIT_MIN_NET_USD. The send goes through ArbExecutor
//     (pull LST -> approve+exchange; min_dy AND minProfit both bound the
//     floor, atomic like every other leg).
//   - requestWithdraw fires only inside the window that can still finalize by
//     the derived horizon: the vault's estimateDelayBlocks + the
//     LST_QUEUE_MARGIN_BLOCKS pad must fit, and the send opens
//     LST_QUEUE_LEAD_BLOCKS ahead of the latest safe block — queueing as late
//     as safely possible keeps the carry (a request locks the rate at request
//     time) and keeps the pool-sell option alive longest. The estimate is
//     re-read every block: a dust requestWithdraw bumps queueDrainBlock, so a
//     cached claimableAt is a lie.
//   - claimAllWithdrawals fires whenever a request's claimableAt <= block.
//   - The reconcile pxMarks write happens while ANY shares sit on the owner
//     (not only while a buy leg is enabled): rate while the queue still fits
//     the horizon, else the pool's full-size exit quote — the stale/absent
//     mark was the -$11k ledger artifact.
//
// The horizon is the manifest's day grid: day k ends at startedAt +
// (k+1) x dayHours on the wall clock, converted to blocks via
// chain.blockTimeSec — the same dayBlocksRemaining math the scorer applies.
// LST_EXIT_MANIFEST_PATH (default ERIS_MANIFEST, then ~/.ascon/manifest.json)
// points at it; LST_HORIZON_BLOCK > 0 overrides. No manifest -> horizon 0 and
// the queue path never auto-fires (a request that cannot prove finalization
// is never worth a send; the sell/claim actions still run).
const lstExitEnabled = envStr("LST_EXIT_ENABLED", "1") !== "0";
const lstExitMaxDiscountBps = BigInt(envStr("LST_EXIT_MAX_DISCOUNT_BPS", "15"));
const lstExitMinNetUsd8 =
  parseUnits(envStr("LST_EXIT_MIN_NET_USD", "1"), 6) * USD8_PER_USDC;
const lstExitSellSlippageBps = BigInt(
  envStr("LST_EXIT_SELL_SLIPPAGE_BPS", "10"),
);
const lstExitMinUnits = parseUnits(envStr("LST_EXIT_MIN_UNITS", "0.01"), 18);
const lstQueueMarginBlocks = BigInt(envStr("LST_QUEUE_MARGIN_BLOCKS", "48"));
const lstQueueLeadBlocks = BigInt(envStr("LST_QUEUE_LEAD_BLOCKS", "64"));
const lstExitRetryBlocks = BigInt(envStr("LST_EXIT_RETRY_BLOCKS", "16"));
const lstExitEagerSell = envStr("LST_EXIT_EAGER_SELL", "0") !== "0";
const lstExitEagerGas = BigInt(envStr("LST_EXIT_EAGER_GAS", "500000"));
const lstExitManifestPath = envStr("LST_EXIT_MANIFEST_PATH", "");

// ---- LST carry-entry leg (env block above has the design notes) ------------
// Buys discounted shares into the hold cap and hands them to the exit lane —
// the scorer-side value is the pool-discount-to-queue-par spread the exit
// lane now monetizes, sized to the queue's own throughput (the cap defaults
// to 2 units because a deeper pile cannot drain faster anyway). The leg
// refuses to enter unless the queue it feeds can still pay: exit lane
// enabled AND the cap-size wait estimate fitting inside the derived
// horizon — under congestion the buy only locks in the pool's own discount.
const lstCarryEnabled = envStr("LST_CARRY_ENABLED", "0") !== "0";
const lstCarryMaxSharesUnits = parseUnits(
  envStr("LST_CARRY_MAX_SHARES_UNITS", "2"),
  18,
);
const lstCarryMaxWeth = parseUnits(envStr("LST_CARRY_MAX_WETH", "2"), 18);
const lstCarryMinSpreadBps = BigInt(envStr("LST_CARRY_MIN_SPREAD_BPS", "10"));
// Downstream cost the exit lane spends carrying the bought shares to par:
// one requestWithdraw send plus an amortized share of the claimAll batch,
// priced at the runner's entry fee (feeFields), not this leg's low bid —
// those sends don't get the carry discount, so a thin spread must cover them.
const lstCarryExitGasUnits = BigInt(
  envStr("LST_CARRY_EXIT_GAS", "500000"),
);
const lstCarryMinNetUsd8 =
  parseUnits(envStr("LST_CARRY_MIN_NET_USD", "1"), 6) * USD8_PER_USDC;
// One exit send's size: the carry cap is sized to what the queue can
// drain, so an over-cap holding unwinds a tranche a block — each send
// prices its own depth instead of the whole pile's (a 5x-cap pile's
// full-size pool quote and queue wait can never clear, which is what
// stranded the lane). Unset defaults to the carry cap; "0" disables
// tranching (one send covers the position).
const lstExitTrancheMaxUnits =
  envStr("LST_EXIT_TRANCHE_UNITS", "") === ""
    ? lstCarryMaxSharesUnits
    : parseUnits(envStr("LST_EXIT_TRANCHE_UNITS", "0"), 18);

// Slow eUSD redemption leg (see the SlowState comment above): same pool->helper
// ->unwind loop as eusd-redeem but as sequential EOA txs, so it clears on the
// shallow discounts whose gross cannot cover the atomic path's ~2x gas. Shares
// STABLE_MIN_NET_USD as the net floor and REDEEM_SLIPPAGE_BPS / REDEEM_MAX_ITER
// / EUSD_MAX_UNITS / REDEEM_POOL_SHARE_BPS as bounds.
const slowEnabled = envStr("EUSD_SLOW_ENABLED", "0") !== "0";
const slowMaxUsdc = parseUnits(envStr("EUSD_SLOW_MAX_USDC", "3000"), 6);
const slowSizes = envStr("EUSD_SLOW_SIZES_USD", "500,1000,2000")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s !== "")
  .map((s) => parseUnits(s, 6))
  .filter((s) => s <= slowMaxUsdc);
// Minimum pool-implied discount (eusdDiscountBps on the buy quote) before a
// size is even priced out — keeps the leg from grinding the fee ratchet on a
// pool that is effectively at par.
const slowMinBps = BigInt(envStr("EUSD_SLOW_MIN_BPS", "30"));
// Blocks a slow entry must wait after an atomic eusd-redeem send: the atomic
// buy already consumed the discount, so chasing the same window would just be
// a stale quote. The atomic leg itself is untouched — it stays the weapon for
// the deep episodes where its single-tx certainty wins.
const slowDeferBlocks = BigInt(envStr("EUSD_SLOW_DEFER_BLOCKS", "12"));
// Follow-up gas forecast for the entry net-gate (redeem + wrap + unwind);
// 0 -> SLOW_FOLLOW_GAS, the measured per-phase budget in stable-math.ts.
const slowFollowGas = BigInt(envStr("EUSD_SLOW_FOLLOW_GAS", "0")) || SLOW_FOLLOW_GAS;
// Failed sends/estimates before a phase parks for EUSD_SLOW_DEFER_BLOCKS —
// the position stays open and retries once per window; entries stay blocked
// while any phase is live so principal can never stack behind a stuck exit.
const slowMaxAttempts = Number(envStr("EUSD_SLOW_MAX_ATTEMPTS", "12"));
// The redeem payout lands as native ETH which must be wrapped for the
// twocrypto unwind — keep this much ETH back for future gas, never wrap it.
const SLOW_GAS_RESERVE_WEI = parseUnits("0.005", 18);

// Persist-type depeg detection (depeg-math.ts): a rolling K-of-M window over
// the pool-implied discount keeps both redemption legs off single-block
// flicker and stays armed through the fade — it disarms only after M
// consecutive discount-free blocks, so a shallow-but-persistent depeg keeps
// being evaluated while the redemption fee is still decaying. K=1,M=1
// degenerates back to a single-block trigger.
const depegMinBps = BigInt(envStr("EUSD_DEPEG_MIN_BPS", "20"));
const depegK = Math.max(1, Number(envStr("EUSD_DEPEG_K", "3")) || 0);
const depegM = BigInt(envStr("EUSD_DEPEG_M", "8"));
// The atomic leg's flicker cost is a reverted tx's gas, so a deep single-block
// quote still fires without the detector being armed — the crash-spread
// harvests this segment all landed at zero persistence. The slow leg holds
// real principal across 2-3 txs and gets no override: armed only. Set this to
// 0 to restore the old unconditional atomic trigger, or very high to make the
// atomic leg armed-only.
const atomicDeepNetUsdc = parseUnits(
  envStr("EUSD_DEPEG_ATOMIC_DEEP_NET_USD", "25"),
  6,
);
const depeg = depegNew(depegMinBps, depegK, depegM);
// Effective shallow band once armed: sizes quoting down to depegMinBps still
// price out (the net gate remains the real arbiter) instead of being thrown
// away at the unarmed slowMinBps threshold.
const slowEntryMinBps = depegMinBps < slowMinBps ? depegMinBps : slowMinBps;
// depeg-watch ETA search horizon: one week of decay. A crossing beyond it is
// reported ">cap" — the window will long be gone either way, but it is not
// "never" the way a sub-floor target is.
const DEPEG_ETA_CAP_MINUTES = 10_080n;

// Sleeve guard (see the header env docs): a trailing stop-loss on the base
// sleeve the edge fills leave behind. While a fair downtrend is confirmed it
// sends at most one unwind/approve tx per market per block — it runs right
// after advanceSlow so slow phases still own the slot, and each market's slot
// only preempts the leg ranking when the guard actually has a tx to send.
// Selling is the only discretion it gets; it never re-buys, and a market in
// cooldown suppresses new edge buys into that sleeve.
const sleeveGuardEnabled = envStr("SLEEVE_GUARD_ENABLED", "0") !== "0";
// Fair drawdown under the rolling lookback peak that arms the guard.
const guardDrawdownBps = BigInt(envStr("SLEEVE_GUARD_DRAWDOWN_BPS", "150"));
// Rolling fair window the peak/low/slope come from (clamped to >= 1 — a 0
// would leave observeFair an empty window to stat over).
const guardLookbackBlocks = Math.max(
  1,
  Number(envStr("SLEEVE_GUARD_LOOKBACK_BLOCKS", "30")),
);
// Bps off the episode low that ends the cooldown (also the V-shape skip).
const guardResumeBps = BigInt(envStr("SLEEVE_GUARD_RESUME_BPS", "75"));
// Blocks without a fresh trigger before a live cooldown ages out.
const guardIdleBlocks = BigInt(
  envStr("SLEEVE_GUARD_IDLE_BLOCKS", String(guardLookbackBlocks)),
);
// Per-block unwind cap in whole USDC.
const guardMaxUnwindUsd8 =
  parseUnits(envStr("SLEEVE_GUARD_MAX_UNWIND_USDC", "4000"), 6) * USD8_PER_USDC;
// minDy tolerance on the unwind swap; same shape as REDEEM_SLIPPAGE_BPS.
const guardSlippageBps = BigInt(envStr("SLEEVE_GUARD_SLIPPAGE_BPS", "100"));
// Venue-vs-fair bound: a chunk whose unwind quote falls more than this far
// under its fair notional waits for convergence instead of selling into a
// dislocated pool, default 150 = 1.5%.
const guardMaxDiscountBps = BigInt(envStr("SLEEVE_GUARD_MAX_DISCOUNT_BPS", "150"));
// Gas sanity bound: a chunk whose estimated gas costs more than this share of
// its USDC notional waits for a cheaper block, default 100 = 1%.
const guardMaxGasBps = BigInt(envStr("SLEEVE_GUARD_MAX_GAS_BPS", "100"));

// Fuel guard (see the header env docs): below MIN_ETH_WEI the runner stops
// spending the tank on anything but the sleeve-guard's protective unwind,
// emits fuel-low, and — with MIN_ETH_REFUEL — unwraps just enough WETH at
// 0 gwei to reach the target. The external watchdog's ~2min-poll unwrap is
// the backstop for the WETH-empty case (and for the process being down):
// a duplicate unwrap at 0 gwei is idempotent and free, so the two never
// contend destructively — at worst one tx loses a nonce race and retries
// inside the watchdog's own poll window.
const minEthWei = BigInt(envStr("MIN_ETH_WEI", "10000000000000000"));
const fuelGuardEnabled = minEthWei > 0n;
const minEthRefuel = envStr("MIN_ETH_REFUEL", "1") !== "0";
const minEthRefuelTarget = (() => {
  const target = BigInt(envStr("MIN_ETH_REFUEL_TARGET_WEI", "20000000000000000"));
  return target > minEthWei ? target : minEthWei;
})();
const minEthRefuelGas = BigInt(envStr("MIN_ETH_REFUEL_GAS", "45000"));
const minEthRefuelCooldown = BigInt(
  envStr("MIN_ETH_REFUEL_COOLDOWN_BLOCKS", "6"),
);
const minEthLogBlocks = BigInt(envStr("MIN_ETH_LOG_BLOCKS", "60"));

// The WETH leg of the segment config: USDC->WETH venues for the LST two-hop pull,
// the unwind venue AtomicRedeem is built against, and the LST vault's asset.
// Resolved against the ARB_BASES-filtered segment so base-scoped lanes keep
// their WETH legs unwound/unquoted only when their own *_ENABLED knobs allow.
const wethMarket = findMarket(segment.markets, "WETH");
const wethToken = wethMarket?.baseToken;
if (
  eusdMintEnabled &&
  (!stableCfg.borrowerOperations || !stableCfg.sortedTroves || !wethToken)
) {
  throw new Error(
    "EUSD_MINT_ENABLED=1 needs STABLE_CONFIG borrowerOperations + sortedTroves " +
      "and a WETH market in ARB_VENUES (openTrove posts WETH collateral)",
  );
}
// The fuel refuel's WETH resolves against the UNFILTERED segment: ARB_BASES
// scoping (e.g. a WBTC-only lane) drops WETH from `segment`, and resolving
// there silently disabled the in-runner unwrap — fuel-low events forever with
// no fuel-refuel, while the EOA still held WETH it could burn at 0 gwei.
const refuelWethToken = findMarket(segmentRaw.markets, "WETH")?.baseToken;

// ARB_EVAL_BATCH: collapse each eval read wave into ONE eth_call through the
// state-override aggregate reader (eval-batch.ts) instead of N slot-bounded
// calls — ~70 gateway reads per block become ~15. Set "0" to force the old
// per-call path (escape hatch for a gateway that rejects state overrides —
// the batch path already falls back per-call when its request fails).
const evalBatchReads = envStr("ARB_EVAL_BATCH", "1") !== "0";

// Rate-limit shaping for the shared RPC key (see the transport wrapper
// below): ARB_EVAL_MIN_RPC_GAP_MS spaces request dispatches so a block-head
// wave does not land as one burst (default 30; "0" disables), and
// ARB_EVAL_RPC_RETRIES bounds retries on 429/rate-limit errors for idempotent
// reads — the backoff holds the limiter slot, so retries cannot stack load
// (default 3; "0" disables). ARB_EVAL_RPC_TIMEOUT_MS bounds each read/
// simulate/estimate wave independently of eth_send* (default 0 =
// disabled, preserving the transport timeout). Non-integer or negative envs fall back to the defaults,
// matching parseEvalConcurrency's no-NaN rule.
const envInt = (name: string, def: number): number => {
  const n = Number(envStr(name, String(def)).trim());
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : def;
};
const evalRpcGapMs = envInt("ARB_EVAL_MIN_RPC_GAP_MS", 30);
const evalRpcRetries = envInt("ARB_EVAL_RPC_RETRIES", 3);
// Reads/simulations that cannot answer inside this budget are already stale
// on a 2s chain; abort them instead of letting one gateway stall consume the
// whole block pipeline. eth_send* keeps the transport's full timeout because
// an ambiguous send is worse than a late receipt. 0 disables the override.
const configuredEvalRpcTimeoutMs = envInt("ARB_EVAL_RPC_TIMEOUT_MS", 0);
// Startup identity probes and initialization keep the transport's slower
// timeout: aborting one transient startup read at the fast-lane budget would
// otherwise restart a correctly configured lane in a loop. The tight budget
// activates only after initialization, before the first block evaluation.
let evalRpcTimeoutMs = 60_000;
// viem's receipt waiter reads more than eth_getTransactionReceipt while it
// polls and checks replacement/block progress. Receipt waits are post-send
// accounting, not freshness-sensitive evaluation. Call this with the separate
// receipt client so its auxiliary reads cannot share or poison the eval
// client's in-flight request cache.
async function waitForReceiptUncapped(
  pc: PublicClient,
  args: Parameters<PublicClient["waitForTransactionReceipt"]>[0],
) {
  return await pc.waitForTransactionReceipt(args);
}

// ARB_PREFLIGHT_CHECK / ARB_REVERT_TRIP / ARB_REVERT_MUTE_BLOCKS — see the
// header env docs. Both are startup/code-path guards, not quote inputs:
// neither adds a read to the per-block eval wave.
const preflightCheck = envStr("ARB_PREFLIGHT_CHECK", "1") !== "0";
const revertTrip = BigInt(envStr("ARB_REVERT_TRIP", "0"));
const revertMuteBlocks = BigInt(envStr("ARB_REVERT_MUTE_BLOCKS", "60"));
// Same-band revert brake + thin-margin send floor (header docs). Send-side
// gates on the ranked list — neither adds a read to the per-block eval wave.
const bandRevertCooldownBlocks = BigInt(
  envStr("ARB_BAND_REVERT_COOLDOWN_BLOCKS", "30"),
);
const sendMinNetUsd8 = parseUnits(envStr("SEND_MIN_NET_USD", "1"), 8);

// 2-tx sweeper leg (see the header env docs): direct-EOA USDC->base->USDC
// venue-spread arb on the same quotes the pair scan consumes, for spreads that
// net below the atomic route's gas+floor breakeven.
const sweepEnabled = envStr("SWEEP_ENABLED", "1") !== "0";
const sweepMode = parseSweepModeEnv(envStr("SWEEP_MODE", "auto"));
const sweepBases = new Set(
  envStr("SWEEP_BASES", "WETH,WBTC")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== ""),
);
const sweepMaxUsdc = parseUnits(envStr("SWEEP_MAX_USD", "800"), 6);
const sweepSizes = parseUsdcLadder(
  envStr("SWEEP_SIZES_USD", "200,400,800"),
  sweepMaxUsdc,
);
// Opt-in scaled rungs (SWEEP_SCALE_* — see the header env docs). All-off
// defaults keep the base-ladder path byte-identical: no extra sizes are
// parsed, no extra quotes are made, the grant envelope is unchanged.
const sweepScaleArmBps = BigInt(envStr("SWEEP_SCALE_ARM_BPS", "0"));
const sweepScaleMaxUsdcRaw = envStr("SWEEP_SCALE_MAX_USD", "");
// `let`: the adaptive sweep-cap policy re-seats the scaled ceiling (never
// above the configured value) and re-derives the rung ladder under it.
let sweepScaleMaxUsdc =
  sweepScaleMaxUsdcRaw === ""
    ? sweepMaxUsdc
    : parseUnits(sweepScaleMaxUsdcRaw, 6);
const sweepScaleSizesRaw = envStr("SWEEP_SCALE_SIZES_USD", "");
let sweepScaleSizes = parseUsdcLadder(sweepScaleSizesRaw, sweepScaleMaxUsdc);
// Optional absolute floor and drift allowance on the scaled rung's own edge
// floor (header docs). A zero drift coefficient lets the first larger rungs
// measure the configured band; adaptation can still tighten that floor once
// completed round trips supply samples.
const sweepScaleMinEdgeBps = BigInt(envStr("SWEEP_SCALE_MIN_EDGE_BPS", "0"));
const sweepScaleDriftBpsPerKusd = BigInt(
  envStr("SWEEP_SCALE_DRIFT_BPS_PER_KUSD", "0"),
);
// Bounded feedback on that knob (SWEEP_SCALE_DRIFT_ADAPT — header docs):
// measured per-$1,000 drift from completed scaled round trips can raise the
// coefficient within [static, MAX]; it can never drop below the operator's
// floor. All-off defaults keep the static path byte-identical — no samples
// recorded, no gate change.
const sweepScaleDriftAdapt = envStr("SWEEP_SCALE_DRIFT_ADAPT", "0") === "1";
const sweepScaleDriftAdaptMax = BigInt(
  envStr("SWEEP_SCALE_DRIFT_ADAPT_MAX", "50"),
);
const sweepScaleDriftAdaptMinSamples = envInt(
  "SWEEP_SCALE_DRIFT_ADAPT_MIN_SAMPLES",
  6,
);
// WINDOW=0 means "no memory": samples are dropped on arrival so the
// quantile never engages — the static floor applies verbatim. A positive
// window below MIN_SAMPLES would silently never reach the threshold, so
// it clamps up to MIN_SAMPLES instead of configuring an inert guard.
const sweepScaleDriftAdaptWindowEnv = envInt(
  "SWEEP_SCALE_DRIFT_ADAPT_WINDOW",
  24,
);
const sweepScaleDriftAdaptWindow =
  sweepScaleDriftAdaptWindowEnv > 0
    ? Math.max(sweepScaleDriftAdaptWindowEnv, sweepScaleDriftAdaptMinSamples)
    : 0;
// Trailing per-kUSD drift samples (bps), memory-only by design — a
// crash + relaunch resumes on the static floor rather than trusting a
// stale window.
const sweepScaledDriftSamples: bigint[] = [];
const sweepScaledDriftEffBpsPerKusd = (): bigint =>
  sweepScaleDriftAdapt
    ? adaptiveDriftBpsPerKusd(
        sweepScaledDriftSamples,
        sweepScaleDriftBpsPerKusd,
        sweepScaleDriftAdaptMax,
        sweepScaleDriftAdaptMinSamples,
      )
    : sweepScaleDriftBpsPerKusd;
// ---- in-agent adaptive tuning (ADAPT_*, adaptive.ts) ----------------------
// Replaces the external edge-tuner.sh cron job: the same skip-net / reconcile
// signals the runner already logs now retune EDGE_MIN_ALPHA_USD and the sweep
// scale ceiling once per block, and a per-lane revert monitor damps
// pathological venues by scaling their floors. All thresholds are ADAPT_*
// envs; ADAPT_ENABLED=0 restores the static env values verbatim.
const adaptive = new AdaptiveTuner({
  ...DEFAULT_ADAPTIVE_CONFIG,
  enabled: envStr("ADAPT_ENABLED", "1") !== "0",
  windowBlocks: BigInt(envInt("ADAPT_WINDOW_BLOCKS", 3600)),
  edgeLossUsd8: parseUnits(envStr("ADAPT_EDGE_LOSS_USD", "20"), 8),
  alphaLowUsd8: parseUnits(envStr("ADAPT_ALPHA_LOW_USD", "2"), 8),
  alphaMidUsd8: parseUnits(envStr("ADAPT_ALPHA_MID_USD", "3"), 8),
  // The high tier IS the configured floor — adaptation never exceeds it.
  alphaHighUsd8: process.env.ADAPT_ALPHA_HIGH_USD
    ? parseUnits(process.env.ADAPT_ALPHA_HIGH_USD, 8)
    : edgeMinAlphaUsd8,
  skipnetGe2Usd8: parseUnits(envStr("ADAPT_SKIPNET_GE2_USD", "2"), 8),
  skipnetGe2Count: envInt("ADAPT_SKIPNET_GE2_COUNT", 40),
  skipnetGe3Usd8: parseUnits(envStr("ADAPT_SKIPNET_GE3_USD", "3"), 8),
  skipnetGe3Count: envInt("ADAPT_SKIPNET_GE3_COUNT", 20),
  sweepLossUsd8: parseUnits(envStr("ADAPT_SWEEP_LOSS_USD", "30"), 8),
  sweepCapLowUsdc: parseUnits(envStr("ADAPT_SWEEP_CAP_LOW_USD", "3200"), 6),
  // The high tier IS the configured ceiling — adaptation only tightens.
  sweepCapHighUsdc: process.env.ADAPT_SWEEP_CAP_HIGH_USD
    ? parseUnits(process.env.ADAPT_SWEEP_CAP_HIGH_USD, 6)
    : sweepScaleMaxUsdc,
  laneWindowBlocks: BigInt(envInt("ADAPT_LANE_WINDOW_BLOCKS", 600)),
  laneMinSamples: envInt("ADAPT_LANE_MIN_SAMPLES", 6),
  laneRevertBps: BigInt(envStr("ADAPT_LANE_REVERT_BPS", "5000")),
  laneMarginBps: BigInt(envStr("ADAPT_LANE_MARGIN_BPS", "15000")),
});
// Modeled execute+approve gas charged to quotes that fail the alpha floor
// before any estimate runs — keeps below-floor skip-net rows honest without
// an extra RPC. ~300k covers the measured execute range with room to spare.
const edgeModelGas = BigInt(envStr("ADAPT_EDGE_MODEL_GAS", "300000"));
// Venue-scoped lane keys, shared by the revert monitor's feed (reconcileSend)
// and the floor lookups below.
const adaptLaneOf = (kind: string, venueId: string | undefined): string =>
  `${kind}:${venueId ?? "-"}`;
// A lane's effective edge alpha floor: the tuned floor times the lane's
// damping margin (ADAPT_BPS when healthy).
const edgeAlphaUsd8For = (venueId: string): bigint =>
  (edgeMinAlphaUsd8 * adaptive.marginBpsFor(adaptLaneOf("edge", venueId))) /
  ADAPT_BPS;
// A sweep round trip touches two lanes — the buy leg's venue and the sell
// leg's venue. Dampen on EITHER going pathological: the floor uses the
// stricter margin (a lane that is eating reverts anywhere in the trip
// raises the bar for the whole trade).
const sweepMinNetUsdcFor = (buyVenueId: string, sellVenueId: string): bigint => {
  const buyMargin = adaptive.marginBpsFor(adaptLaneOf("sweep", buyVenueId));
  const sellMargin = adaptive.marginBpsFor(adaptLaneOf("sweep", sellVenueId));
  const margin = buyMargin > sellMargin ? buyMargin : sellMargin;
  return (sweepMinNetUsdc * margin) / ADAPT_BPS;
};

// Grant envelope = max(legacy cap, scaled ceiling). The ceiling only counts
// when scaling can actually arm (threshold + extra rungs configured) — a bare
// SWEEP_SCALE_MAX_USD must not enlarge every approval for trades that can
// never fire. Equals sweepMaxUsdc exactly whenever the scale ladder is off.
const sweepEntryCap = sweepScaleConfigured(
  sweepScaleArmBps,
  sweepScaleSizes,
)
  ? sweepEntryCapUsdc(sweepMaxUsdc, sweepScaleMaxUsdc)
  : sweepMaxUsdc;
// Round-trip spread floor before a sweep is even priced — below it the cheap
// path's own gas + leg risk is not worth it either.
const sweepMinEdgeBps = BigInt(envStr("SWEEP_MIN_EDGE_BPS", "10"));
// Unscaled entries are small but still carry the same jump/rescue tail; their
// floor can therefore be tightened independently of the scaled ladder, whose
// floor already includes size drift measurements.
const sweepBaseMinEdgeBps = BigInt(
  envStr("SWEEP_BASE_MIN_EDGE_BPS", sweepMinEdgeBps.toString()),
);
// Net-of-gas fire floor for the round trip (USDC units).
const sweepMinNetUsdc = parseUnits(envStr("SWEEP_MIN_NET_USD", "0.25"), 6);
// Fee knobs for the direct EOA sends: the chain charges the WHOLE bid (blocks
// order by maxFeePerGas, no market clearing — sdk/src/feeRule.ts), so the
// sweep bids low like the measured rivals; SWEEP_FEE_CAP_WEI still clamps
// under ARB_FEE_CAP_WEI.
const sweepFeeBidWei = BigInt(envStr("SWEEP_FEE_BID_WEI", "100000000")); // 0.1 gwei
const sweepFeeCapWei = (() => {
  const v = BigInt(envStr("SWEEP_FEE_CAP_WEI", "1000000000")); // 1 gwei
  return v < feeCap ? v : feeCap;
})();
// The carry leg's own fee knobs — same reasoning as the sweep legs': the
// gross per entry is a few dollars, so bidding the runner's 0.5-gwei cap
// donates the spread back on a whole-bid chain.
const carryFeeBidWei = BigInt(envStr("LST_CARRY_FEE_BID_WEI", "100000000")); // 0.1 gwei
const carryFeeCapWei = (() => {
  const v = BigInt(envStr("LST_CARRY_FEE_CAP_WEI", "500000000")); // 0.5 gwei
  return v < feeCap ? v : feeCap;
})();
// Modeled gas for the mode decision and the eval net gate: the atomic route's
// all-in estimate (execute+assert+sweep; 198-392k measured on this segment ->
// 400k default) and the sweep's leg-2 direct swap (~113k/leg measured on the
// clean-arb rival -> 200k default padding). Leg-1 gets a live estimate.
const sweepAtomicGas = BigInt(envStr("SWEEP_ATOMIC_GAS", "400000"));
const sweepLeg2Gas = BigInt(envStr("SWEEP_LEG2_GAS", "200000"));
// Leg-failure cooldown (agent.ts missStreak/muteUntil pattern): after
// SWEEP_LEG_FAIL_TRIP consecutive degraded round trips the market's entries
// mute for SWEEP_LEG_MUTE_BLOCKS; a clean or rescued landing resets the
// streak while the revert still feeds the mode's revert-rate window.
const sweepFailTrip = envInt("SWEEP_LEG_FAIL_TRIP", 3);
const sweepMuteBlocks = BigInt(envStr("SWEEP_LEG_MUTE_BLOCKS", "60"));
// Spread persistence detector — same K-of-M shape as the depeg persist
// (depeg-math.ts) applied to the market's quoted round-trip spread: auto mode
// sweeps only once the thin spread proves persistent, not a flicker.
const sweepPersistMinBps = BigInt(envStr("SWEEP_PERSIST_MIN_BPS", "10"));
const sweepPersistK = Math.max(1, envInt("SWEEP_PERSIST_K", 3));
const sweepPersistM = BigInt(envStr("SWEEP_PERSIST_M", "8"));
// Auto-mode stress thresholds (sweep-mode.ts): venue-vs-fair divergence and
// the shared rolling drawdown at/above which sweeps pause; leg failures
// inside SWEEP_MODE_FAIL_WINDOW at/above which the leg pauses itself.
const sweepModeMaxDivBps = BigInt(envStr("SWEEP_MODE_MAX_DIV_BPS", "150"));
const sweepModeMaxSpreadBps = BigInt(envStr("SWEEP_MODE_MAX_SPREAD_BPS", "40"));
const sweepModeMaxDdBps = BigInt(envStr("SWEEP_MODE_MAX_DD_BPS", "150"));
const sweepModeMaxFailures = envInt("SWEEP_MODE_MAX_FAILURES", 2);
const sweepModeFailWindow = BigInt(envStr("SWEEP_MODE_FAIL_WINDOW", "30"));
// Plain-swap fallback (header env docs): after the ranked attempts exhaust,
// one clean-arb-shaped round trip on a persistent spread the executor path
// vetoes. Same safety gates except the mode routing it exists to bypass.
const plainFallbackEnabled = envStr("EDGE_PLAIN_FALLBACK", "0") === "1";
const plainFallbackMaxUsdc = parseUnits(
  envStr("PLAIN_FALLBACK_MAX_USD", "250"),
  6,
);
const plainFallbackSafetyBps = BigInt(
  envStr("PLAIN_FALLBACK_SAFETY_BPS", "60"),
);
// Signed floor vs fair for the residual unwind (same convention as
// BAND_SELL_MIN_FAIR_BPS): a residual sells only once a venue pays at least
// fair*(1+bps) — default -50 = up to 0.5% under fair, bounded, never a dump.
const sweepUnwindMinFairBps = BigInt(
  envStr("SWEEP_UNWIND_MIN_FAIR_BPS", "-50"),
);
// Failed unwind reads/estimates park the residual for this many blocks per
// attempt; floor misses just re-evaluate next block (reads only). Failed sends
// use the conservative default below because the broadcast outcome is uncertain.
const sweepUnwindRetryBlocks = BigInt(
  envStr("SWEEP_UNWIND_RETRY_BLOCKS", "12"),
);
const sweepUnwindSendRetryBlocks = BigInt(
  envStr("SWEEP_UNWIND_SEND_RETRY_BLOCKS", "12"),
);

// Log lanes: the eval pipeline below fires its independent reads concurrently,
// but the JSONL stream must stay identical to the serial order it replaces.
// Each parallel unit runs inside a lane — its logLine calls buffer into a
// per-unit array carried by AsyncLocalStorage through the unit's awaited
// calls — and the lanes flush in unit order when the wave resolves, so events
// appear exactly where the serial loop emitted them (a unit that throws still
// leaves the lines it produced, matching the serial prefix). Lanes nest: a
// wave inside a laned unit flushes into the enclosing lane, not the file.
function emitLine(line: string): void {
  appendFileSync(logPath, `${line}\n`);
  console.log(line);
}

const evalLanes = new EvalLanes(emitLine);

function writeLine(line: string): void {
  evalLanes.writeLine(line);
}

function logLine(record: Record<string, unknown>): void {
  writeLine(JSON.stringify({ ts: new Date().toISOString(), ...record }));
}

// The dynamic tip shared by all three lanes: off, or no profit estimate
// (infra/protective sends), the flat bid stands unchanged; on, the tip rises
// to the profit share when it beats the flat bid — never below it, so the
// current fee is the floor the mode can only raise. The lane's own cap still
// clamps the total. The share is a whole-trade fee BUDGET, spread per gas:
// sign tip = share x net / gas, so a raised bid spends at most share x
// expected net and cannot make the plan loss-making.
function dynamicTip(
  flatBid: bigint,
  expectedProfitWei?: bigint,
  gas?: bigint,
): bigint {
  if (
    !dynamicFee ||
    expectedProfitWei === undefined ||
    expectedProfitWei <= 0n ||
    gas === undefined ||
    gas <= 0n
  ) {
    return flatBid;
  }
  const budget = (expectedProfitWei * feeProfitShareScaled) / 1_000_000n;
  const share = budget / gas;
  return share > flatBid ? share : flatBid;
}

function feeFields(
  baseFee: bigint | null,
  expectedProfitWei?: bigint,
  gas?: bigint,
): {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
} {
  const bid =
    (baseFee ?? 0n) + dynamicTip(priorityBid, expectedProfitWei, gas);
  const fee = bid <= feeCap ? bid : feeCap;
  return { maxFeePerGas: fee, maxPriorityFeePerGas: fee };
}

// The sweep legs' fee fields: same whole-bid rule as feeFields (the chain
// charges maxFeePerGas, not a market-clearing price) but with the sweep's own
// low bid and a cap clamped under ARB_FEE_CAP_WEI — rivals land these legs at
// 0.1 gwei, so paying the runner's bid just donates margin.
function sweepFeeFields(
  baseFee: bigint | null,
  expectedProfitWei?: bigint,
  gas?: bigint,
): {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
} {
  const bid =
    (baseFee ?? 0n) + dynamicTip(sweepFeeBidWei, expectedProfitWei, gas);
  const fee = bid <= sweepFeeCapWei ? bid : sweepFeeCapWei;
  return { maxFeePerGas: fee, maxPriorityFeePerGas: fee };
}

// The carry leg's fee fields: same whole-bid rule, its own 0.1-gwei bid and
// the 0.5-gwei cap clamped under ARB_FEE_CAP_WEI.
function carryFeeFields(
  baseFee: bigint | null,
  expectedProfitWei?: bigint,
  gas?: bigint,
): {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
} {
  const bid =
    (baseFee ?? 0n) + dynamicTip(carryFeeBidWei, expectedProfitWei, gas);
  const fee = bid <= carryFeeCapWei ? bid : carryFeeCapWei;
  return { maxFeePerGas: fee, maxPriorityFeePerGas: fee };
}

async function main(): Promise<void> {
  const account = privateKeyToAccount(envStr("AGENT_PRIVATE_KEY") as Hex);
  const headers: Record<string, string> = {};
  const cfId = process.env.CF_ACCESS_CLIENT_ID;
  const cfSecret = process.env.CF_ACCESS_CLIENT_SECRET;
  if (cfId && cfSecret) {
    headers["CF-Access-Client-Id"] = cfId;
    headers["CF-Access-Client-Secret"] = cfSecret;
  }
  if (process.env.ERIS_RPC_HEADERS) {
    try {
      Object.assign(headers, JSON.parse(process.env.ERIS_RPC_HEADERS));
    } catch {
      // malformed ERIS_RPC_HEADERS is ignored, same as sdk/src/chain.ts
    }
  }
  // The gateway does accept JSON-RPC array batches, but it rate-limits on
  // calls per window — a ~30-call array from one eval wave gets a single
  // all-or-nothing 429 (probed 2026-10), and the shared key's other consumers
  // eat the same window. Batching stays off; parallelism is bounded instead:
  // withRpcSlot caps in-flight requests so an eval wave (~35 reads) lands as
  // a few round-trips, never a burst the limiter rejects wholesale.
  const withRpcSlot = makeRpcLimiter(
    parseEvalConcurrency(envStr("ARB_EVAL_CONCURRENCY", "6")),
    evalRpcGapMs,
  );
  const httpTransport = http(rpcUrl, {
    timeout: 60_000,
    // One more retry than before: a burst-limited call (HTTP 429 / -32005)
    // usually clears within a second, and the slot is held across retries so
    // retries cannot pile onto the window.
    retryCount: 3,
    fetchOptions: Object.keys(headers).length ? { headers } : undefined,
    // Same as sdk chain.ts: the gateway 403s eth_fillTransaction and viem pays ~450 ms/send
    // retrying it; excluding it fails locally and viem falls back to the individual calls.
    methods: { exclude: ["eth_fillTransaction"] },
  });
  const makeTransport = (
    receiptLane: boolean,
  ): ReturnType<typeof http> => (opts) => {
    const inner = httpTransport(opts);
    return {
      ...inner,
      request: ((req, reqOpts) => {
        // Receipt polling must outlive the eval budget: the send is already
        // ambiguous, and losing its receipt also loses revert gas accounting
        // and the flash/revert breakers.
        const timeoutReads =
          !receiptLane &&
          evalRpcTimeoutMs > 0 &&
          req.method !== "eth_getTransactionReceipt" &&
          isIdempotentRpcMethod(req.method);
        const controller = timeoutReads ? new AbortController() : null;
        const timer = controller
          ? setTimeout(() => controller.abort(), evalRpcTimeoutMs)
          : null;
        const opts = controller
          ? {
              ...reqOpts,
              signal: reqOpts?.signal
                ? AbortSignal.any([reqOpts.signal, controller.signal])
                : controller.signal,
            }
          : reqOpts;
        return withRpcSlot(() =>
          // Bounded 429 retry inside the slot — the gateway answers a burst
          // with "Request exceeds defined limit", and one failed read used to
          // skip that leg for the whole block. eth_send* never retries.
          runWithRateLimitRetry(() => inner.request(req, opts), {
            method: req.method,
            retries: evalRpcRetries,
          }),
        )
          .catch((err) => {
            if (controller?.signal.aborted || reqOpts?.signal?.aborted) {
              markAbortLikeError(err);
            }
            throw err;
          })
          .finally(() => {
            if (timer) clearTimeout(timer);
          });
      }) as typeof inner.request,
    };
  };
  const transport = makeTransport(false);
  // Receipt polling gets its own client/transport instance. viem deduplicates
  // in-flight reads inside a client; using the eval client here could let an
  // uncapped receipt-wait read become the read the next block evaluation is
  // waiting for. The receipt lane deliberately never uses the eval budget.
  const receiptTransport = makeTransport(true);
  const chain = {
    id: 31337,
    name: "ascon-devnet",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  } as const;
  const pc = createPublicClient({ chain, transport });
  const receiptPc = createPublicClient({ chain, transport: receiptTransport });
  const wc = createWalletClient({ chain, transport, account });

  // Local nonce manager. viem's default is an eth_getTransactionCount("pending")
  // read on EVERY send — a full RPC round-trip (~150-200ms on this gateway)
  // sitting directly on the decide->send critical path, and one that does not
  // even prevent collisions: two senders on the same key can both read the
  // same pending count before either tx reaches the node. The runner is the
  // sole sender on its own key (the legacy shared-key race with bot.ts is
  // documented in the header and fixed in ops by a dedicated EOA), so an
  // in-process counter is exact: seed once from pending, +1 per dispatched
  // tx, serialize allocations through a lock so concurrent sends can never
  // draw the same number. Any send failure drops the counter back to null so
  // the next send resyncs from pending — same recovery rule as
  // runtime/send.ts. This covers both directions of drift: a tx that reached
  // the node despite a lost response (pending count already past our value),
  // and a rejection that consumed nothing (a nonce we must re-offer or every
  // later send queues behind the gap).
  let nextNonce: number | null = null;
  let nonceLock: Promise<unknown> = Promise.resolve();
  // NONCE_DIR opts into the cross-process allocator (nonce-alloc.ts, issue
  // #141): on the shared at EOA the runner races bot.ts and the other owned
  // senders; the file-backed counter means OUR processes can never draw the
  // same number, and reset() on a rejected send reseeds from pending — the
  // same self-heal as the in-process counter.
  const sharedNonce = sharedNonceAllocator();
  function allocNonce(): Promise<number> {
    if (sharedNonce) {
      return sharedNonce.alloc(account.address, () =>
        pc.getTransactionCount({ address: account.address, blockTag: "pending" }),
      );
    }
    const alloc = nonceLock.then(async () => {
      if (nextNonce === null) {
        nextNonce = await pc.getTransactionCount({
          address: account.address,
          blockTag: "pending",
        });
      }
      return nextNonce++;
    });
    nonceLock = alloc.then(
      () => undefined,
      () => undefined,
    );
    return alloc;
  }
  const nonceRejected = async (nonce: number) => {
    if (sharedNonce) await sharedNonce.release(account.address, nonce);
    else nextNonce = null;
  };
  const nonceAcquisitionFailures = new WeakSet<object>();
  const sendTx = async (
    txArgs: Parameters<typeof wc.sendTransaction>[0],
  ): Promise<Hex> => {
    let nonce: number;
    try {
      nonce = await allocNonce();
    } catch (err) {
      if (err !== null && (typeof err === "object" || typeof err === "function")) {
        nonceAcquisitionFailures.add(err as object);
      }
      throw err;
    }
    try {
      return await wc.sendTransaction({ ...txArgs, nonce });
    } catch (err) {
      await nonceRejected(nonce);
      throw err;
    }
  };
  const writeTx = async <T extends Parameters<typeof wc.writeContract>[0]>(
    txArgs: T,
  ) => {
    const nonce = await allocNonce();
    try {
      return await wc.writeContract({ ...txArgs, nonce });
    } catch (err) {
      await nonceRejected(nonce);
      throw err;
    }
  };
  const deployTx = async <T extends Parameters<typeof wc.deployContract>[0]>(
    txArgs: T,
  ) => {
    const nonce = await allocNonce();
    try {
      return await wc.deployContract({ ...txArgs, nonce });
    } catch (err) {
      await nonceRejected(nonce);
      throw err;
    }
  };

  // Cross-process in-flight spends (pending-legs.ts, issue #59): bot.ts's
  // decide() reserves its own sends but cannot see the runner's — a leg
  // sent-but-not-landed commits inventory the bot's sizing can double-spend
  // into a revert. Each send site records its committed outflows right after
  // broadcast and settles the entry when the receipt lands (either status —
  // a revert consumed nothing). PENDING_LEGS_PATH unset => no-op.
  const pendingLegs = pendingLegsWriter();
  const recordLeg = (
    tx: Hex,
    block: bigint,
    outs: Record<string, bigint>,
  ) => {
    pendingLegs?.record(tx, Number(block), outs).catch(() => {});
  };
  const settleLeg = (tx: Hex, block: bigint) => {
    pendingLegs?.settle(tx, Number(block)).catch(() => {});
  };
  // Exec cands carry pull: "weth" | "usdc" — the wallet token they commit.
  const pullSym = (p: string) => (p === "usdc" ? "USDC" : "WETH");

  // Owner base-token balances are read fresh every block: the read rides the
  // same parallel wave as the other eval inputs, so skipping a cache costs
  // only one call of gateway rate budget — and this wallet is shared with the
  // `at` bot, whose sends can move the sleeve between blocks.
  if (DEPLOY) {
    const artifact = JSON.parse(
      readFileSync("out/ArbExecutor.sol/ArbExecutor.json", "utf8"),
    ) as { bytecode: { object: Hex } };
    const hash = await deployTx({
      abi: executorAbi,
      bytecode: artifact.bytecode.object,
      // explicit limit — see deploy-gas.ts (node estimate under-reports deploys)
      gas: DEPLOY_GAS_LIMIT,
      ...feeFields((await pc.getBlock()).baseFeePerGas),
    });
    const receipt = await waitForReceiptUncapped(receiptPc, { hash });
    console.log(`ARB_EXECUTOR_ADDRESS=${receipt.contractAddress}`);
    return;
  }

  if (DEPLOY_REDEEM) {
    // Deploy AtomicRedeem wired to the segment's WETH/USDC twocrypto pool as the
    // unwind venue — same contract map the redeem leg quotes against.
    const wethUnwind = wethMarket?.venues.find((v) => v.kind === "curveTwocrypto");
    if (!wethMarket || !wethToken || !wethUnwind || wethUnwind.kind !== "curveTwocrypto") {
      throw new Error("--deploy-redeem needs a curveTwocrypto WETH venue in the segment config");
    }
    const artifact = JSON.parse(
      readFileSync("out/AtomicRedeem.sol/AtomicRedeem.json", "utf8"),
    ) as { abi: readonly unknown[]; bytecode: { object: Hex } };
    const hash = await deployTx({
      abi: artifact.abi,
      bytecode: artifact.bytecode.object,
      args: [
        stableCfg.aavePool,
        stableCfg.eusdPool,
        BigInt(stableCfg.usdcIndex),
        BigInt(stableCfg.eusdIndex),
        wethUnwind.pool,
        BigInt(wethUnwind.baseIndex),
        BigInt(wethUnwind.usdcIndex),
        stableCfg.redemptionHelper,
        stableCfg.eusd,
        segment.usdc,
        wethToken,
      ],
      // explicit limit — see deploy-gas.ts (estimate was 593k, deploy needs 1.12M)
      gas: DEPLOY_GAS_LIMIT,
      ...feeFields((await pc.getBlock()).baseFeePerGas),
    });
    const receipt = await waitForReceiptUncapped(receiptPc, { hash });
    console.log(`ATOMIC_REDEEM_ADDRESS=${receipt.contractAddress}`);
    return;
  }

  if (DEPLOY_FLASH) {
    // Deploy ArbFlashExecutor wired to the segment's Aave pool and USDC —
    // the same contract map the flash lane borrows from.
    const artifact = JSON.parse(
      readFileSync("out/ArbFlashExecutor.sol/ArbFlashExecutor.json", "utf8"),
    ) as { abi: readonly unknown[]; bytecode: { object: Hex } };
    const hash = await deployTx({
      abi: artifact.abi,
      bytecode: artifact.bytecode.object,
      args: [stableCfg.aavePool, segment.usdc],
      // explicit limit — see deploy-gas.ts (node estimate under-reports deploys)
      gas: DEPLOY_GAS_LIMIT,
      ...feeFields((await pc.getBlock()).baseFeePerGas),
    });
    const receipt = await waitForReceiptUncapped(receiptPc, { hash });
    console.log(`ARB_FLASH_EXECUTOR_ADDRESS=${receipt.contractAddress}`);
    return;
  }

  const executor = envStr("ARB_EXECUTOR_ADDRESS") as Address;

  // Startup contract-identity check (header docs). Before the funding approve
  // grants a pull allowance and before any leg's first send, prove the
  // configured contract map is the one this run means to use — a mistyped or
  // post-rotation-stale address is the deceptive-pool risk we control.
  if (preflightCheck) {
    try {
      await preflightVerify(pc, account.address, executor, flashExecAddr);
      logLine({ event: "preflight-ok" });
    } catch (err) {
      logLine({
        event: "preflight-fail",
        error: String(err).slice(0, 500),
      });
      throw err;
    }
  }

  // Stable-leg startup state. The Aave flash premium is constant per deployment so
  // it is read once; the LST leg's bounded pull allowances are sized once from the
  // vault rate and the WETH fair feed (live values are re-read every block in eval).
  let flashPremiumBps: bigint | null = null;
  // Gas for a flash route/size is stable inside a dislocation apart from small
  // tick effects already covered by the 30% estimate pad. Reusing it avoids one
  // gateway round trip per contender; the final simulate still validates the
  // exact payload and gas limit before any send.
  const FLASH_GAS_CACHE_TTL_BLOCKS = 64n;
  const flashGasCache = new Map<string, { gas: bigint; block: bigint }>();
  // The reserve's aToken — resolved once via getReserveData; supplied USDC
  // sits on the aToken, not the Pool, so liquidity reads go there.
  let flashAToken: Address | null = null;
  // Flash-lane health (ARB_FLASH_BAND): getReserveData is re-read each eval
  // so its configuration bitmask (active/frozen/paused/flashLoanEnabled)
  // gates the quote wave before gas is spent; landed-reverted flash sends
  // also count here and mute the lane after FLASH_BAND_FAIL_TRIP misses.
  let flashFailStreak = 0;
  let flashMutedUntilBlock = 0n;
  let lstLegUsdc = 0n; // USDC the LST two-hop pull may take per trade (6dp)
  let wethApproveTarget = 0n; // WETH units granted for the single-hop pull (18dp)
  // Revert-storm breaker state (ARB_REVERT_TRIP): consecutive
  // landed-but-reverted sends counted in reconcileSend; once the streak trips,
  // new ranked entries sit out until this block. Slow-phase exits and the
  // sleeve guard keep running — they close/protect, not open.
  let revertStreak = 0n;
  let revertMuteUntilBlock = 0n;
  // Same-band revert brake (ARB_BAND_REVERT_COOLDOWN_BLOCKS): a
  // landed-but-reverted band send suppresses re-quoting that exact
  // market+venue+direction band until the block shown — other bands keep
  // trading through the same ranked list. bandMinNetUsd8 is the per-band
  // observed margin floor: each revert ratchets the net the band must beat
  // before it is re-quoted, so a margin that already lost the contest is
  // never re-sent. Memory-only, keyed by bandKeyOf.
  const bandGate = bandGateInit();
  const bandCooldownUntil = bandGate.cooldownUntil;
  const bandMinNetUsd8 = bandGate.minNetUsd8;

  // lst-exit lifecycle state: a bounded retry cooldown after a reverted send
  // (drain slips, moved quotes), a throttle on the hold log line, and the
  // manifest-derived day grid (reloaded at most once per interval).
  let lstExitCooldownUntil = 0n;
  let lstExitLastHoldLog = -9999n;
  // WETH receivable booked by queue sends in THIS session: the claim offsets
  // only what this ledger actually carries, so a request queued by an older
  // run (or ops tooling) still books its payout honestly.
  let lstExitReceivableWei = 0n;
  let lstDayGrid: {
    startedAtMs: number;
    dayHours: number;
    blockTimeSec: number;
    // The run's own period extent (raw manifest fields — resolved to an
    // end block per call by lstPeriodEndBlock): binds tighter than the
    // day grid on the last scored day, and is the only horizon when the
    // manifest carries no day grid (a production epoch ends at a block
    // count, not a wall-clock day).
    periodBlocks: number;
    periodStartBlock: number;
    endsAtMs: number;
  } | null = null;
  let lstDayGridAt = -9999n;

  // Slow-leg in-memory position (one at a time) and the atomic leg's last send —
  // the latter drives EUSD_SLOW_DEFER_BLOCKS so the slow entry never chases a
  // discount its atomic sibling already consumed.
  let slow: SlowState = {
    phase: "idle",
    usdcIn: 0n,
    eusdHeld: 0n,
    ethExpected: 0n,
    wrappedWei: 0n,
    entryBlock: 0n,
    attempts: 0,
    cooldownUntil: 0n,
  };
  let lastAtomicBlock: bigint | null = null;
  // EUSD_MINT lane state: fire cooldown, and the two TroveManager constants
  // cached on first read (same one-shot pattern as flashPremiumBps — retried
  // per block until the read lands so a transient boot failure cannot
  // disable the leg for the run).
  let mintCooldownUntil = 0n;
  let mintMcrWad: bigint | null = null;
  let mintGasCompWei: bigint | null = null;
  // Sweep-leg state: one bounded residual at a time (new entries pause while
  // it is open — total sweep inventory risk caps at SWEEP_MAX_USD at fair),
  // per-market leg-failure cooldowns (agent.ts's missStreak/muteUntil shape),
  // and the per-market spread-persistence detectors the auto mode reads. The
  // residual journals to disk (SWEEP_RESIDUAL_PATH — the load runs below once
  // edgeFeeds/baseDecimals exist) so a restart resumes the unwind; the rest
  // re-derive from the log.
  let sweepResidual: SweepResidual | null = null;
  const sweepFail = new Map<string, SweepFailState>();
  const sweepPersist = new Map<string, DepegState>();
  const sweepFailState = (base: string): SweepFailState => {
    const cur = sweepFail.get(base);
    if (cur) return cur;
    const s = sweepFailNew();
    sweepFail.set(base, s);
    return s;
  };
  const sweepPersistState = (base: string): DepegState => {
    const cur = sweepPersist.get(base);
    if (cur) return cur;
    const s = depegNew(sweepPersistMinBps, sweepPersistK, sweepPersistM);
    sweepPersist.set(base, s);
    return s;
  };
  // Informed-flow backrun state: the last measured quote px per band
  // (market+venue, buy/sell kept separate so each block compares
  // like-for-like) with the fair stamped AT that px's block — a direction
  // whose quote went missing keeps its paired fair, so a re-appearing quote
  // is compared over the true interval, not a shorter one. Plus a per-band
  // cooldown — one rebalancing attempt per informed landing.
  const backrunPrev = new Map<string, BandRecord>();
  const backrunMuteUntil = new Map<string, bigint>();
  // Per-token marks for the reconciliation ledger, refreshed inside the
  // scans that already read them — zero extra RPC. `mark` is the fair the
  // scorer would credit (feed answer / vault rate / par); `exit` is the
  // best REALIZABLE quote the block produced (max sell-quote price per
  // whole unit), falling back to the mark when no exit was quoted — a
  // mark-fallback overstates realizable value, which errs toward *not*
  // tripping the breaker: the gate only fires on measured evidence.
  const pxMarks = new Map<Address, { mark: TokenPx; exit: TokenPx }>();
  // receiptDeltas keys are lowercase — every pxMarks access must use the same
  // normalized key or every measured delta reads as unpriced.
  const pxKey = (t: Address) => t.toLowerCase() as Address;
  const pxMergeExit = (t: Address, exit: TokenPx) => {
    const k = pxKey(t);
    const cur = pxMarks.get(k);
    if (cur) pxMarks.set(k, { mark: cur.mark, exit });
    else pxMarks.set(k, { mark: exit, exit });
  };
  // Base token -> market for the post-trade resale re-quote in reconcileSend.
  const marketByToken = new Map<Address, ArbMarket>();
  for (const m of segment.markets) marketByToken.set(pxKey(m.baseToken), m);
  // eUSD's honest mark is its redemption value: the helper pays ethWei of
  // collateral per eusdWei redeemed, and that ETH prices at the WETH mark.
  // Without an entry the slow leg's eUSD deltas show as unpriced — set it
  // before each reconcile so the spend prices at what redeem actually pays.
  const markEusdRedeemable = (ethWei: bigint, eusdWei: bigint) => {
    if (!wethToken || ethWei <= 0n || eusdWei <= 0n) return;
    const wpx = pxMarks.get(pxKey(wethToken))?.mark;
    if (!wpx) return;
    const px: TokenPx = {
      usd8PerUnit: (ethWei * wpx.usd8PerUnit) / eusdWei,
      scale: WAD,
    };
    if (px.usd8PerUnit <= 0n) return;
    pxMarks.set(pxKey(stableCfg.eusd), { mark: px, exit: px });
  };
  pxMarks.set(pxKey(segment.usdc), {
    mark: { usd8PerUnit: 10n ** 8n, scale: 1_000_000n },
    exit: { usd8PerUnit: 10n ** 8n, scale: 1_000_000n },
  });
  // Divergence breaker ledgers for the edge class (header env docs) — one
  // per base token, so a phantom-edge regime on one market halts that base
  // only instead of freezing the whole class.
  let edgeDivs: DivLedgers = divLedgersInit();
  // The ledger survives restarts when a state path is configured: a crash +
  // watchdog relaunch inside the halt horizon must not silently reopen the
  // edge class. "" disables persistence.
  const divStatePath =
    process.env.EDGE_DIV_STATE_PATH ?? `${logPath}.edge-div.json`;
  if (divStatePath) {
    try {
      edgeDivs = divLedgersParse(readFileSync(divStatePath, "utf8"));
    } catch {
      // missing/corrupt state -> fresh ledger
    }
  }
  const divStateSave = (block: bigint) => {
    if (!divStatePath) return;
    try {
      // Stamp the save height so a file from a reset chain (its savedAt sits
      // above the new chain's tip) is recognized as stale, then write
      // atomically: a crash mid-write must leave the PREVIOUS complete file,
      // not a truncated one the next launch would discard — which would
      // silently reopen a live halt.
      edgeDivs = { ...edgeDivs, savedAtBlock: block };
      const tmp = `${divStatePath}.tmp`;
      writeFileSync(
        tmp,
        `${JSON.stringify(divLedgersSerialize(edgeDivs))}\n`,
      );
      renameSync(tmp, divStatePath);
    } catch {
      // persistence is best-effort — never kill the loop over a write
    }
  };
  // Fuel-guard cursors, negative-seeded so the first low block both logs and
  // refuels immediately (same convention as lastWatchErrBlock below).
  let lastFuelLowBlock = -minEthLogBlocks;
  let lastRefuelBlock = -minEthRefuelCooldown;
  let lastRefuelDisabledBlock = -minEthLogBlocks;
  // Latest breaker state, written inside evaluate() where fuelOk is computed
  // and reset to false at each block's start: the GMX lane (which runs after
  // evaluate returns, in the block loop's finally) gates its discretionary
  // creates on it — under low fuel they can't pay their fee, but closes,
  // cancels and observe-mode reads keep working.
  let lastFuelOk = false;
  if (redeemEnabled && !atomicAddr) {
    logLine({
      event: "stable-skip",
      leg: "eusd-redeem",
      reason: "no-atomic-address",
      hint: "deploy with --deploy-redeem and set ATOMIC_REDEEM_ADDRESS",
    });
  }
  if (
    redeemEnabled &&
    atomicAddr &&
    !wethMarket?.venues.some((v) => v.kind === "curveTwocrypto")
  ) {
    logLine({
      event: "stable-skip",
      leg: "eusd-redeem",
      reason: "config",
      hint: "needs a curveTwocrypto WETH venue for the unwind leg",
    });
  }
  if (redeemEnabled && atomicAddr) {
    try {
      flashPremiumBps = await pc.readContract({
        address: stableCfg.aavePool,
        abi: aavePoolViewAbi,
        functionName: "FLASHLOAN_PREMIUM_TOTAL",
      });
      logLine({
        event: "stable-config",
        leg: "eusd-redeem",
        atomic: atomicAddr,
        flashPremiumBps: flashPremiumBps.toString(),
        sizes: redeemSizes.map((s) => s.toString()),
      });
    } catch (err) {
      logLine({
        event: "stable-skip",
        leg: "eusd-redeem",
        reason: "premium-read-error",
        error: String(err).slice(0, 300),
      });
    }
  }
  if (lstEnabled || lstArbEnabled || lstCarryEnabled) {
    const lstPreflightLeg = lstEnabled
      ? "lst"
      : lstArbEnabled
        ? "lst-arb"
        : "lst-carry";
    if (!wethMarket || !wethToken || !edgeFeeds.WETH) {
      logLine({
        event: "stable-skip",
        leg: lstPreflightLeg,
        reason: "config",
        hint: "needs a WETH market venue and a WETH fair feed",
      });
    } else {
      try {
        const fair = await pc.readContract({
          address: edgeFeeds.WETH,
          abi: feedAbi,
          functionName: "latestAnswer",
        });
        const rateWad = await pc.readContract({
          address: stableCfg.lstVault,
          abi: lstVaultViewAbi,
          functionName: "convertToAssets",
          args: [WAD],
        });
        // The bounded WETH/USDC grants cover whichever enabled leg pulls more:
        // the buy leg targets lstMaxUnits of LST at the rate, the arb leg caps
        // at lstArbMaxWeth of WETH in, and the carry leg at its share cap's
        // par value (all convert to the same USDC bound for the usdc pull).
        const lstBuyWeth = lstEnabled
          ? lstWethForUnits(lstMaxUnits, rateWad)
          : 0n;
        const carryWeth = lstCarryEnabled
          ? lstCarryWethBound(lstCarryMaxSharesUnits, rateWad, lstCarryMaxWeth)
          : 0n;
        const wethTarget = [
          lstArbEnabled ? lstArbMaxWeth : 0n,
          lstBuyWeth,
          carryWeth,
        ].reduce((m, v) => (v > m ? v : m), 0n);
        wethApproveTarget = wethTarget * approvalRounds;
        lstLegUsdc = (wethTarget * fair) / WAD / USD8_PER_USDC;
        if (lstEnabled) {
          logLine({
            event: "stable-config",
            leg: "lst",
            vault: stableCfg.lstVault,
            pool: stableCfg.lstPool,
            rateWad: rateWad.toString(),
            lstLegUsdcUnits: lstLegUsdc.toString(),
            queueMaxBlocks: lstQueueMaxBlocks.toString(),
            horizonBlock: lstHorizonBlock.toString(),
          });
        }
        if (lstArbEnabled) {
          logLine({
            event: "stable-config",
            leg: "lst-arb",
            vault: stableCfg.lstVault,
            pool: stableCfg.lstPool,
            rateWad: rateWad.toString(),
            sizesWeth: lstArbSizes.map((s) => s.toString()),
            maxWeth: lstArbMaxWeth.toString(),
            minEdgeBps: lstArbMinEdgeBps.toString(),
            driftPpm: lstArbDriftPpm.toString(),
            lstLegUsdcUnits: lstLegUsdc.toString(),
          });
        }
        if (lstCarryEnabled) {
          logLine({
            event: "stable-config",
            leg: "lst-carry",
            vault: stableCfg.lstVault,
            pool: stableCfg.lstPool,
            rateWad: rateWad.toString(),
            maxSharesUnits: lstCarryMaxSharesUnits.toString(),
            maxWeth: lstCarryMaxWeth.toString(),
            minSpreadBps: lstCarryMinSpreadBps.toString(),
            exitGasUnits: lstCarryExitGasUnits.toString(),
            lstLegUsdcUnits: lstLegUsdc.toString(),
          });
        }
      } catch (err) {
        logLine({
          event: "stable-skip",
          leg: lstPreflightLeg,
          reason: "startup-read-error",
          error: String(err).slice(0, 300),
        });
      }
    }
  }

  // One-time funding approval: the executor pulls principal via transferFrom.
  // The edge strategy buys with the same USDC allowance, so the bound covers the
  // larger of the pair principal, the edge leg (including its configured spike
  // and backrun sizes) and the LST leg's USDC pull. The same target is reused when a
  // runtime top-up renews an exhausted USDC grant.
  const usdcLegCap =
    edgeEnabled && pullMaxUsdc > usdcCap ? pullMaxUsdc : usdcCap;
  // A multi-pair bundle pulls usdcIn*N in one transferFrom — size the
  // grant for the widest bundle so any routine approve covers it.
  const bundleCap =
    multiPair.enabled
      ? (usdcLegCap > lstLegUsdc ? usdcLegCap : lstLegUsdc) *
        BigInt(multiPair.maxPairs)
      : usdcLegCap > lstLegUsdc
        ? usdcLegCap
        : lstLegUsdc;
  const usdcApproveTarget = bundleCap * approvalRounds;
  // Fuel guard at startup: a restart on an empty tank must not spend the
  // first send on a funding approve and crash on the rejection — skip the
  // grants (the approve-topup path renews them after refuel) and let the
  // loop's fuel-low handling run instead.
  const startupEthWei = fuelGuardEnabled
    ? await pc.getBalance({ address: account.address })
    : 0n;
  const startupFuelOk = !fuelGuardEnabled || startupEthWei >= minEthWei;
  if (!startupFuelOk) {
    logLine({
      event: "fuel-low",
      phase: "startup",
      ethWei: startupEthWei.toString(),
      floorWei: minEthWei.toString(),
    });
  }
  if (!DRY_RUN) {
    const allowance = await pc.readContract({
      address: segment.usdc,
      abi: erc20Abi,
      functionName: "allowance",
      args: [account.address, executor],
    });
    if (startupFuelOk && allowance < usdcApproveTarget) {
      const hash = await writeTx({
        address: segment.usdc,
        abi: erc20Abi,
        functionName: "approve",
        args: [executor, usdcApproveTarget],
        ...feeFields((await pc.getBlock()).baseFeePerGas),
      });
      await waitForReceiptUncapped(receiptPc, { hash });
      logLine({ event: "approve", executor, tx: hash });
    }
  }

  // Same bounded grant on WETH for the LST legs' single-token pull (skipped
  // unless an LST leg is enabled and a startup read already fixed the target).
  if (
    !DRY_RUN &&
    (lstEnabled || lstArbEnabled || lstCarryEnabled) &&
    wethToken &&
    wethApproveTarget > 0n
  ) {
    try {
      const allowance = await pc.readContract({
        address: wethToken,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account.address, executor],
      });
      if (startupFuelOk && allowance < wethApproveTarget) {
        const hash = await writeTx({
          address: wethToken,
          abi: erc20Abi,
          functionName: "approve",
          args: [executor, wethApproveTarget],
          ...feeFields((await pc.getBlock()).baseFeePerGas),
        });
        await waitForReceiptUncapped(receiptPc, { hash });
        logLine({
          event: "stable-approve",
          leg: "lst",
          token: wethToken,
          amountUnits: wethApproveTarget.toString(),
          tx: hash,
        });
      }
    } catch (err) {
      logLine({
        event: "stable-skip",
        leg: "lst",
        reason: "approve-error",
        error: String(err).slice(0, 300),
      });
    }
  }

  // Same bounded grant on the LST shares themselves: the exit lane's pool
  // sell pulls shares owner->executor. Sized off the live balance (the swept
  // pile) plus approvalRounds x the buy-leg hold cap so swept dust keeps
  // clearing without a fresh grant; the runtime approve-topup path renews it
  // when a bigger pile still outruns the bound.
  if (!DRY_RUN && lstExitEnabled) {
    try {
      const held = await pc.readContract({
        address: stableCfg.lstVault,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [account.address],
      });
      if (held >= lstExitMinUnits) {
        const lstApproveTarget = held + approvalRounds * lstHoldMaxUnits;
        const allowance = await pc.readContract({
          address: stableCfg.lstVault,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account.address, executor],
        });
        if (startupFuelOk && allowance < held) {
          const hash = await writeTx({
            address: stableCfg.lstVault,
            abi: erc20Abi,
            functionName: "approve",
            args: [executor, lstApproveTarget],
            ...feeFields((await pc.getBlock()).baseFeePerGas),
          });
          await waitForReceiptUncapped(receiptPc, { hash });
          logLine({
            event: "lst-exit-approve",
            token: stableCfg.lstVault,
            amountUnits: lstApproveTarget.toString(),
            tx: hash,
          });
        }
      }
    } catch (err) {
      logLine({
        event: "lst-exit-skip",
        reason: "approve-error",
        error: String(err).slice(0, 300),
      });
    }
  }

  // Slow-leg bounded grants: the EOA itself calls the pool, the helper and the
  // unwind pool, so each needs its own allowance (unlike the executor legs'
  // pull grants). Sized as max-size * ARB_APPROVAL_ROUNDS, same convention as
  // the executor pull grants; the WETH bound is the entry notional priced at
  // ARB_ETH_USD. Runtime shortfalls re-grant via the approve-topup path.
  if (slowEnabled) {
    const wethUnwind = wethMarket?.venues.find(
      (v) => v.kind === "curveTwocrypto",
    );
    if (!wethUnwind || wethUnwind.kind !== "curveTwocrypto" || !wethToken) {
      logLine({
        event: "stable-skip",
        leg: "eusd-redeem-slow",
        reason: "config",
        hint: "needs a curveTwocrypto WETH venue for the unwind leg",
      });
    } else {
      // WETH bound for the unwind grant: max-size notional priced in ETH
      // (ethUsd is integer USD per ETH; 3,000 USDC -> ~1 ETH at $3,000).
      const slowApproveWeth = usdc6ToWethWei(slowMaxUsdc, ethUsd) * approvalRounds;
      const grants: [Address, Address, bigint, string][] = [
        [segment.usdc, stableCfg.eusdPool, slowMaxUsdc * approvalRounds, "USDC"],
        [
          stableCfg.eusd,
          stableCfg.redemptionHelper,
          slowMaxUsdc * 10n ** 12n * approvalRounds,
          "eUSD",
        ],
        [wethToken, wethUnwind.pool, slowApproveWeth, "WETH"],
      ];
      if (!DRY_RUN) {
        for (const [token, spender, target, label] of grants) {
          try {
            const allowance = await pc.readContract({
              address: token,
              abi: erc20Abi,
              functionName: "allowance",
              args: [account.address, spender],
            });
            if (startupFuelOk && allowance < target) {
              const hash = await writeTx({
                address: token,
                abi: erc20Abi,
                functionName: "approve",
                args: [spender, target],
                ...feeFields((await pc.getBlock()).baseFeePerGas),
              });
              await waitForReceiptUncapped(receiptPc, { hash });
              logLine({
                event: "stable-approve",
                leg: "eusd-redeem-slow",
                token,
                spender,
                label,
                amountUnits: target.toString(),
                tx: hash,
              });
            }
          } catch (err) {
            logLine({
              event: "stable-skip",
              leg: "eusd-redeem-slow",
              reason: "approve-error",
              error: String(err).slice(0, 300),
            });
          }
        }
      }
      // Restart resume: a leftover eUSD balance can only be this leg's
      // interrupted position (the atomic path's eUSD dust is swept to this same
      // EOA but redeeming it is still the right exit). Resume only when the
      // modeled unwind still clears follow-up gas + the net floor — dust worth
      // less than its redeem gas stays put. WETH/ETH balances are NOT resumed:
      // they cannot be attributed to this leg (both are edge/LST inventory).
      try {
        const eusdBal = await pc.readContract({
          address: stableCfg.eusd,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [account.address],
        });
        if (eusdBal > 0n) {
          const [rateWad, priceWad, supplyWei] = await Promise.all([
            pc.readContract({
              address: stableCfg.troveManager,
              abi: troveManagerViewAbi,
              functionName: "getRedemptionRateWithDecay",
            }),
            pc.readContract({
              address: stableCfg.priceFeed,
              abi: liquityPriceFeedAbi,
              functionName: "fetchPrice",
            }),
            pc.readContract({
              address: stableCfg.eusd,
              abi: erc20Abi,
              functionName: "totalSupply",
            }),
          ]);
          const ethWei = redeemEthWei(
            eusdBal,
            redeemFeeWad(rateWad, eusdBal, supplyWei),
            priceWad,
          );
          const unwindOut = await pc.readContract({
            address: wethUnwind.pool,
            abi: curveTwocryptoAbi,
            functionName: "get_dy",
            args: [
              BigInt(wethUnwind.baseIndex),
              BigInt(wethUnwind.usdcIndex),
              ethWei,
            ],
          });
          const baseFee = (await pc.getBlock()).baseFeePerGas ?? 0n;
          const gasUsdc = gasWeiToUsdc6(
            slowFollowGas,
            baseFee + priorityBid,
            ethUsd,
          );
          if (unwindOut >= gasUsdc + stableMinNetUsdc) {
            slow = {
              ...slow,
              phase: "bought",
              eusdHeld: eusdBal,
              ethExpected: ethWei,
            };
            logLine({
              event: "stable-config",
              leg: "eusd-redeem-slow",
              note: "resume-held-eusd",
              eusdWei: eusdBal.toString(),
              unwindOut: unwindOut.toString(),
            });
          } else {
            logLine({
              event: "stable-skip",
              leg: "eusd-redeem-slow",
              reason: "resume-dust",
              eusdWei: eusdBal.toString(),
              unwindOut: unwindOut.toString(),
            });
          }
        }
      } catch (err) {
        logLine({
          event: "stable-skip",
          leg: "eusd-redeem-slow",
          reason: "resume-read-error",
          error: String(err).slice(0, 300),
        });
      }
    }
  }

  // Base-token decimals for the edge leg's unit math (immutable per token; read once).
  // The sleeve guard needs the same scales for its unwind sizing; the sweep
  // leg needs them for its fair px, divergence and residual floors.
  const baseDecimals = new Map<string, bigint>();
  if (edgeEnabled || sleeveGuardEnabled || sweepEnabled) {
    for (const market of segment.markets) {
      if (!edgeFeeds[market.base]) continue;
      try {
        baseDecimals.set(
          market.base,
          BigInt(
            await pc.readContract({
              address: market.baseToken,
              abi: erc20Abi,
              functionName: "decimals",
            }),
          ),
        );
      } catch (err) {
        logLine({
          event: "edge-skip",
          base: market.base,
          reason: "decimals-error",
          error: String(err).slice(0, 300),
        });
      }
    }
  }

  // Fair-tracked markets: one record per segment market with a fair feed and
  // its decimals — the rolling window powers BOTH the sleeve guard's cooldown
  // and the edge-buy drawdown throttle, so the tracker is built when either
  // feature is on. The guard additionally needs the market's curveTwocrypto
  // unwind pool (the same route the slow leg uses): a market missing it is
  // still tracked (the throttle does not unwind, it gates buys), it just
  // never advances a cooldown or sends an unwind. Markets missing feed or
  // decimals are logged once at start and skipped — untracked markets stay
  // unthrottled, the same coverage the guard itself has.
  const guardMarkets: GuardMarket[] = [];
  // The sweep's auto mode reads ddBps as its drawdown-stress signal — the
  // tracker builds for it too so the mode has a real regime read (a market
  // without one is a signal-doubt block, not a calm one).
  const sweepNeedsDrawdown = sweepEnabled && sweepMode === "auto";
  if (sleeveGuardEnabled || edgeBuyThrottleEnabled || sweepNeedsDrawdown) {
    for (const market of segment.markets) {
      const feed = edgeFeeds[market.base];
      const baseDec = baseDecimals.get(market.base);
      const unwind = market.venues.find((v) => v.kind === "curveTwocrypto");
      if (!feed || baseDec === undefined) {
        logLine({
          event: "sleeve-skip",
          base: market.base,
          reason: "no-feed-or-decimals",
        });
        continue;
      }
      if (unwind?.kind !== "curveTwocrypto") {
        if (sleeveGuardEnabled) {
          logLine({
            event: "sleeve-skip",
            base: market.base,
            reason: "no-unwind-venue",
          });
        }
        // Track-only records exist for the throttle — and for the sweep's
        // drawdown signal, which never unwinds through the guard's pool.
        // When neither feature is on, skip exactly as before (no record, no
        // observe read, zero cost).
        if (!edgeBuyThrottleEnabled && !sweepNeedsDrawdown) continue;
      }
      guardMarkets.push({
        market,
        feed,
        scale: 10n ** baseDec,
        unwind: unwind?.kind === "curveTwocrypto" ? unwind : undefined,
        window: [],
        cd: { ...GUARD_IDLE },
        fair: 0n,
        ddBps: 0n,
        buySuppressed: false,
      });
    }
    if (
      sleeveGuardEnabled &&
      guardMarkets.every((g) => g.unwind === undefined)
    ) {
      logLine({
        event: "sleeve-skip",
        reason: "no-markets",
        hint: "no segment market has a feed + curveTwocrypto unwind venue",
      });
    }
  }
  // The edge-buy drawdown throttle looks its market's record up by base inside
  // the per-market scan lane (it advances the window there when the guard is
  // off — the record IS the shared signal tracker).
  const guardMarketsByBase = new Map(
    guardMarkets.map((g) => [g.market.base, g] as const),
  );

  // Residual journal (SWEEP_RESIDUAL_PATH): the open residual survives
  // restarts — a crash + watchdog relaunch resumes the unwind instead of
  // leaving bought base unattributed (same pattern as the edge-div ledger).
  // A file whose savedAtBlock sits above the current tip came from a reset
  // chain — its residual refers to a wallet state that no longer exists, so
  // it drops. "" disables persistence.
  const sweepResidualPath =
    process.env.SWEEP_RESIDUAL_PATH ?? `${logPath}.sweep-residual.json`;
  const sweepResidualSave = (block: bigint, phase?: string) => {
    if (!sweepResidualPath) return;
    try {
      const tmp = `${sweepResidualPath}.tmp`;
      writeFileSync(
        tmp,
        `${JSON.stringify({
          savedAtBlock: block.toString(),
          residual:
            sweepResidual === null
              ? null
              : {
                  base: sweepResidual.market.base,
                  amount: sweepResidual.amount.toString(),
                  fairUsd8: sweepResidual.fairUsd8.toString(),
                  entryBlock: sweepResidual.entryBlock.toString(),
                  cooldownUntil: sweepResidual.cooldownUntil.toString(),
                  attempts: sweepResidual.attempts,
                  phase: phase ?? "residual",
                },
        })}\n`,
      );
      renameSync(tmp, sweepResidualPath);
    } catch {
      // best-effort — never kill the loop over a write
    }
  };
  if (sweepResidualPath) {
    try {
      const j = JSON.parse(readFileSync(sweepResidualPath, "utf8")) as {
        savedAtBlock?: string;
        residual?: {
          base: string;
          amount: string;
          fairUsd8: string;
          entryBlock: string;
          cooldownUntil: string;
          attempts: number;
          phase?: string;
        } | null;
      };
      const saved = j.residual ?? null;
      if (saved) {
        const market = segment.markets.find((m) => m.base === saved.base);
        // Stale-chain check: the wallet state the journal refers to only
        // exists if the chain itself still reaches the recorded height.
        const tip = await pc.getBlockNumber();
        const stale = BigInt(j.savedAtBlock ?? "0") > tip;
        if (
          market &&
          edgeFeeds[saved.base] !== undefined &&
          baseDecimals.has(saved.base) &&
          !stale
        ) {
          sweepResidual = {
            market,
            amount: BigInt(saved.amount),
            fairUsd8: BigInt(saved.fairUsd8),
            entryBlock: BigInt(saved.entryBlock),
            cooldownUntil: BigInt(saved.cooldownUntil),
            attempts: Number(saved.attempts) || 0,
          };
          logLine({
            event: "sweep-residual",
            base: saved.base,
            phase: "restored",
            journalPhase: saved.phase,
            sizeUnits: saved.amount,
            fairUsd: usd8Str(sweepResidual.fairUsd8),
            entryBlock: saved.entryBlock,
          });
        } else {
          logLine({
            event: "sweep-residual",
            base: saved.base,
            phase: "dropped",
            reason: stale ? "stale-chain" : "no-feed-decimals-or-market",
          });
        }
      }
    } catch {
      // missing/corrupt journal -> fresh state
    }
  }

  // Sweep startup grants: bounded USDC -> buy-venue and base -> sell-venue
  // allowances per sweep market — the direct EOA swaps pull from these
  // spenders (the venue's router/pool/vault), not from the executor. Same
  // pattern as the edge/slow grants: one allowance read each, approve only
  // below target, targets bounded to SWEEP_MAX_USD x approvalRounds worth
  // (the base target priced at a one-off feed read per market).
  if (!DRY_RUN && sweepEnabled && sweepMode !== "off") {
    for (const market of segment.markets) {
      if (!sweepBases.has(market.base)) continue;
      const feed = edgeFeeds[market.base];
      const baseDec = baseDecimals.get(market.base);
      if (!feed || baseDec === undefined) {
        logLine({
          event: "sweep-skip",
          base: market.base,
          reason: "no-feed-or-decimals",
        });
        continue;
      }
      const scale = 10n ** baseDec;
      let fair: bigint;
      try {
        const [, answer] = await pc.readContract({
          address: feed,
          abi: feedAbi,
          functionName: "latestRoundData",
        });
        fair = answer;
      } catch (err) {
        logLine({
          event: "sweep-skip",
          base: market.base,
          reason: "approve-fair-error",
          error: String(err).slice(0, 300),
        });
        continue;
      }
      if (fair <= 0n) continue;
      const baseTarget = approveTargetBase(
        sweepEntryCap * USD8_PER_USDC,
        approvalRounds,
        fair,
        scale,
      );
      const grants: [Address, Address, bigint, string][] = [];
      for (const venue of market.venues) {
        const spender = sweepSpender(venue);
        grants.push([
          segment.usdc,
          spender,
          sweepEntryCap * approvalRounds,
          "USDC",
        ]);
        grants.push([market.baseToken, spender, baseTarget, market.base]);
      }
      for (const [token, spender, target, label] of grants) {
        try {
          const allowance = await pc.readContract({
            address: token,
            abi: erc20Abi,
            functionName: "allowance",
            args: [account.address, spender],
          });
          if (startupFuelOk && allowance < target) {
            const hash = await writeTx({
              address: token,
              abi: erc20Abi,
              functionName: "approve",
              args: [spender, target],
              ...feeFields((await pc.getBlock()).baseFeePerGas),
            });
            await waitForReceiptUncapped(receiptPc, { hash });
            logLine({
              event: "sweep-approve",
              base: market.base,
              token,
              spender,
              label,
              amountUnits: target.toString(),
              tx: hash,
            });
          }
        } catch (err) {
          logLine({
            event: "sweep-skip",
            base: market.base,
            reason: "approve-error",
            error: String(err).slice(0, 300),
          });
        }
      }
    }
  }

  // Edge sells pull base from the owner too — a bounded base allowance per market,
  // sized to the largest configured leg (EDGE_LEG_USDC or the spike cap) times
  // ARB_APPROVAL_ROUNDS worth of base at the current fair.
  if (!DRY_RUN && edgeEnabled) {
    for (const market of segment.markets) {
      const feed = edgeFeeds[market.base];
      const baseDec = baseDecimals.get(market.base);
      if (!feed || baseDec === undefined) continue;
      try {
        const fair = await pc.readContract({
          address: feed,
          abi: feedAbi,
          functionName: "latestAnswer",
        });
        if (fair <= 0n) {
          logLine({
            event: "edge-skip",
            base: market.base,
            reason: "approve-feed-nonpositive",
          });
          continue;
        }
        const scale = 10n ** baseDec;
        const target = approveTargetBase(
          pullMaxUsdc * USD8_PER_USDC,
          approvalRounds,
          fair,
          scale,
        );
        const allowance = await pc.readContract({
          address: market.baseToken,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account.address, executor],
        });
        if (allowance < target) {
          const hash = await writeTx({
            address: market.baseToken,
            abi: erc20Abi,
            functionName: "approve",
            args: [executor, target],
            ...feeFields((await pc.getBlock()).baseFeePerGas),
          });
          await waitForReceiptUncapped(receiptPc, { hash });
          logLine({
            event: "edge-approve",
            base: market.base,
            baseToken: market.baseToken,
            amountUnits: target.toString(),
            tx: hash,
          });
        }
      } catch (err) {
        logLine({
          event: "edge-skip",
          base: market.base,
          reason: "approve-error",
          error: String(err).slice(0, 300),
        });
      }
    }
  }

  // Single-leg fair-edge scan: every market x venue x direction, ranked by net of gas.
  // Legs blocked only by pull allowance are collected into approveNeeds so an idle
  // block can renew the bounded grant (see evaluate()).
  //
  // Read pipeline (each market is a lane, so the event stream stays in the same
  // order the old serial loop produced):
  //   A) the market's feed round + owner sleeve balance — one Promise.all;
  //   B) its venue x direction quotes — one Promise.all, events emitted in
  //      venue order after the wave;
  //   C) per-candidate estimate->simulate chains — concurrent lanes whose
  //      approve-needs merge in candidate order after the wave.
  // A failed read still skips only its own market/direction, and every skip
  // keeps its event name and fields.
  async function evalEdgePlans(
    blockNumber: bigint,
    blockTs: bigint,
    deadline: bigint,
    ownerUsdc: bigint,
    maxFeePerGas: bigint,
    approveNeeds: Map<string, ApproveNeed>,
    guardSuppressedBases: ReadonlySet<string>,
    edgeBuyThrottleMarkets: ReadonlyMap<string, GuardMarket>,
  ): Promise<EdgePlan[]> {
    const plans: EdgePlan[] = [];
    if (!edgeEnabled) return plans;
    // A persisted ledger stamped above this chain's height came from a
    // reset devnet (or another chain entirely) — honoring its halt would
    // freeze the class for a foreign chain's horizon. Drop it once.
    if (divLedgersStale(edgeDivs, blockNumber)) {
      const stale = edgeDivs;
      edgeDivs = divLedgersInit();
      divStateSave(blockNumber);
      logLine({
        event: "edge-div-stale",
        block: blockNumber.toString(),
        savedAtBlock: stale.savedAtBlock.toString(),
        droppedHaltedUntil: [
          ...stale.bases.values(),
        ]
          .map((b) => b.haltedUntil.toString())
          .join(","),
      });
    }
    // Divergence breakers are per base: only markets whose base's ledger is
    // inside a live halt horizon are dropped — a halted base skips its quote
    // wave entirely (it spends nothing) while other bases keep quoting.
    const haltedBases = new Set<string>();
    for (const m of segment.markets)
      if (divLedgersHalted(edgeDivs, m.base, blockNumber)) {
        haltedBases.add(m.base);
        const st = divLedgersGet(edgeDivs, m.base);
        logLine({
          event: "edge-skip",
          block: blockNumber.toString(),
          base: m.base,
          reason: "divergence-halt",
          shortfallUsd: usd8Str(st.shortfallUsd8),
          haltedUntil: st.haltedUntil.toString(),
        });
      }
    if (haltedBases.size === segment.markets.length) return plans;
    const annotateEdge = async (
      e: EdgeCand,
      err: unknown,
      needs: Map<string, ApproveNeed>,
    ): Promise<void> => {
      // Mirror the pair path: on --dry-run the funding approve may not exist yet, so
      // the executor's pull reverts — surface the would-be leg with the cause attached.
      const pullToken =
        e.direction === "buy" ? segment.usdc : e.market.baseToken;
      // The annotation read must not kill the eval loop: a failure here only means
      // the allowance is unknown, not that the primary error needs burying.
      let allowance: bigint | null = null;
      try {
        allowance = await pc.readContract({
          address: pullToken,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account.address, executor],
        });
      } catch {
        // fall through — log without the funding fields
      }
      const pullFails = pullWouldFail(allowance, e.amountIn);
      if (pullFails) {
        mergeApproveNeed(needs, {
          token: pullToken,
          amount:
            pullToken === segment.usdc
              ? usdcApproveTarget
              : approveTargetBase(
                  pullMaxUsdc * USD8_PER_USDC,
                  approvalRounds,
                  e.fair,
                  e.scale,
                ),
          label:
            pullToken === segment.usdc ? "USDC" : e.market.base,
          edgeUsd8: e.edgeUsd8,
        });
      }
      logLine({
        event: DRY_RUN && pullFails ? "edge-dry-run" : "edge-skip",
        block: blockNumber.toString(),
        base: e.market.base,
        venue: e.venue.id,
        direction: e.direction,
        reason: "simulate-fail",
        edgeBps: e.edgeBps.toString(),
        pullWouldFail: pullFails || undefined,
        allowanceUnits: allowance?.toString(),
        amountInUnits: e.amountIn.toString(),
        legUsd: e.spike || e.shrunk ? usd8Str(e.notionalUsd8) : undefined,
        hint: pullFails
          ? "executor pull-token allowance below leg size — a live run renews it via approve-topup on an idle block"
          : undefined,
        error: String(err).slice(0, 300),
      });
    };
    // Per-market inputs (same filter as the old loop's feed/decimals continue).
    const marketUnits: { market: ArbMarket; feed: Address; baseDec: bigint }[] =
      [];
    for (const market of segment.markets) {
      if (haltedBases.has(market.base)) continue;
      const feed = edgeFeeds[market.base];
      const baseDec = baseDecimals.get(market.base);
      if (!feed || baseDec === undefined) continue;
      marketUnits.push({ market, feed, baseDec });
    }
    interface MarketScan {
      plans: EdgePlan[];
      needs: ApproveNeed[];
    }
    const emptyScan = (): MarketScan => ({ plans: [], needs: [] });
    const scans = await evalLanes.run(
      marketUnits.map(
        ({ market, feed, baseDec }) =>
          async (): Promise<MarketScan> => {
            const scale = 10n ** baseDec;
            // Phase A: feed round + owner sleeve balance — one request.
            const [feedRes, balRes] = await runSpecs(
              pc,
              [
                readSpec({
                  address: feed,
                  abi: feedAbi,
                  functionName: "latestRoundData",
                }),
                readSpec({
                  address: market.baseToken,
                  abi: erc20Abi,
                  functionName: "balanceOf",
                  args: [account.address],
                }),
              ],
              evalBatchReads,
            );
            if (!feedRes.ok) {
              logLine({
                event: "edge-skip",
                block: blockNumber.toString(),
                base: market.base,
                reason: "feed-error",
                error: String(feedRes.err).slice(0, 300),
              });
              return emptyScan();
            }
            const [, answer, , updatedAt] = feedRes.value as readonly [
              bigint,
              bigint,
              bigint,
              bigint,
              bigint,
            ];
            const ft = feedTier(
              answer,
              updatedAt,
              blockTs,
              edgeStaleSecs,
              edgeDegradedSecs,
            );
            if (ft === 1) degradedBases.add(market.base);
            if (ft === 2) {
              logLine({
                event: "edge-skip",
                block: blockNumber.toString(),
                base: market.base,
                reason: "feed-stale",
                answer: answer.toString(),
                updatedAt: updatedAt.toString(),
                blockTs: blockTs.toString(),
              });
              return emptyScan();
            }
            const fair = answer;
            // Drawdown-regime gate on buys (header env docs): the record's
            // rolling fair window is the shared drawdown signal. When the
            // sleeve guard is ON the observe phase above already pushed this
            // block's sample; when it is OFF this lane's own feed read is the
            // sample — same source, same one-sample-per-block rate, and no
            // extra RPC either way. Feed-stale/error markets skip above
            // without sampling, so their window simply spans a little longer
            // real time, matching the guard's own behaviour.
            const throttleMarket = edgeBuyThrottleMarkets.get(market.base);
            if (throttleMarket !== undefined && !sleeveGuardEnabled) {
              observeThrottleWindow(throttleMarket, fair);
            }
            if (!balRes.ok) {
              // One market's balance read failing must not discard plans built
              // for earlier markets this block.
              logLine({
                event: "edge-skip",
                block: blockNumber.toString(),
                base: market.base,
                reason: "balance-error",
                error: String(balRes.err).slice(0, 300),
              });
              return emptyScan();
            }
            const ownerBase = balRes.value as bigint;
            // Inventory guard: buys pause while held base at fair exceeds
            // EDGE_MAX_BASE_USD, and while the sleeve guard's cooldown on this
            // market is live (re-sleeving waits for the rebound). On top of
            // those, the drawdown-regime gate suppresses buys while the
            // market's record is suppressed: a scale of 0 skips the direction
            // outright, a positive scale shrinks every buy quote to
            // scaleBps/10_000 of normal instead. Reasons stay
            // precedence-ordered — the operative one wins — so a market
            // already covered by an earlier gate reports that reason.
            const heldUsd8 = (ownerBase * fair) / scale;
            const buyAllowedAtCap = buyAllowedAtFair(
              ownerBase,
              fair,
              scale,
              edgeMaxBaseUsd8,
            );
            const throttleDdBps =
              throttleMarket !== undefined && throttleMarket.buySuppressed
                ? throttleMarket.ddBps
                : undefined;
            const buyDrawdownScaled =
              throttleDdBps !== undefined && edgeBuyDrawdownScale > 0n;
            const buyDrawdownBlocked =
              throttleDdBps !== undefined && !buyDrawdownScaled;
            const buyAllowed =
              buyAllowedAtCap &&
              !guardSuppressedBases.has(market.base) &&
              !buyDrawdownBlocked;
            // The throttled base leg: the usual min(owner, cap) size shrunk by
            // the regime scale when the gate is in resize mode.
            const buyInFull = ownerUsdc < edgeLeg ? ownerUsdc : edgeLeg;
            const buyIn = buyDrawdownScaled
              ? throttledBuySizeUsdc(buyInFull, edgeBuyDrawdownScale)
              : buyInFull;
            if (!buyAllowedAtCap) {
              logLine({
                event: "edge-skip",
                block: blockNumber.toString(),
                base: market.base,
                direction: "buy",
                reason: "inventory-cap",
                heldUsd: usd8Str(heldUsd8),
                capUsd: usd8Str(edgeMaxBaseUsd8),
              });
            } else if (guardSuppressedBases.has(market.base)) {
              logLine({
                event: "edge-skip",
                block: blockNumber.toString(),
                base: market.base,
                direction: "buy",
                reason: "sleeve-guard-cooldown",
                heldUsd: usd8Str(heldUsd8),
              });
            } else if (buyDrawdownBlocked) {
              logLine({
                event: "edge-skip",
                block: blockNumber.toString(),
                base: market.base,
                direction: "buy",
                reason: "drawdown-buy-block",
                drawdownBps: (throttleDdBps as bigint).toString(),
                triggerBps: edgeBuyDrawdownBps.toString(),
                resumeBps: edgeBuyResumeBps.toString(),
              });
            } else if (buyDrawdownScaled && buyInFull > 0n) {
              // Resize mode: the leg still quotes, at scaleBps of normal —
              // logged so a shrunken fill is attributable to the gate.
              logLine({
                event: "edge-skip",
                block: blockNumber.toString(),
                base: market.base,
                direction: "buy",
                reason: "drawdown-buy-scale",
                drawdownBps: (throttleDdBps as bigint).toString(),
                scaleBps: edgeBuyDrawdownScale.toString(),
                legUsd: usd8Str(buyInFull * USD8_PER_USDC),
                scaledUsd: usd8Str(buyIn * USD8_PER_USDC),
              });
            }
            const sellIn = sellLegSize(
              ownerBase,
              edgeLeg * USD8_PER_USDC,
              fair,
              scale,
            );
            // Phase B: every venue x direction quote in one request. Events
            // and the candidate list are emitted/built in task order
            // afterwards — identical to awaiting each quote inside the venue
            // loop.
            const qtasks: {
              venue: Venue;
              direction: "buy" | "sell";
              amountIn: bigint;
            }[] = [];
            for (const venue of market.venues) {
              if (buyAllowed && buyIn > 0n) {
                qtasks.push({ venue, direction: "buy", amountIn: buyIn });
              }
              if (sellIn > 0n) {
                qtasks.push({ venue, direction: "sell", amountIn: sellIn });
              }
            }
            const qres = await quoteWave(
              pc,
              qtasks.map((t) => ({
                venue: t.venue,
                tokenIn:
                  t.direction === "buy" ? segment.usdc : market.baseToken,
                tokenOut:
                  t.direction === "buy" ? market.baseToken : segment.usdc,
                amountIn: t.amountIn,
              })),
            );
            const cands: EdgeCand[] = [];
            const recordExecutableSkipNet = (
              direction: "buy" | "sell",
              netUsd8: bigint,
            ) => {
              if (direction === "buy" || edgeSellEnabled)
                adaptive.recordSkipNet(blockNumber, netUsd8);
            };
            const spikeTasks: {
              venue: Venue;
              direction: "buy" | "sell";
              amountIn: bigint;
            }[] = [];
            // Backrun legs armed this block — quoted in the same second wave
            // as the spike ladder and joined to cands under the same gates.
            const backrunTasks: {
              venue: Venue;
              direction: "buy" | "sell";
              amountIn: bigint;
            }[] = [];
            // The block's best realizable mark for this base: the highest
            // sell-quote price any venue returned this wave. It feeds the
            // reconcile ledger's exit-mark and falls back to fair below
            // (a market with no sell quote has no measured exit).
            let bestSellPxUsd8 = 0n;
            // This block's implied px per venue (usd8 per whole base unit),
            // per direction — the backrun lane's block-over-block series.
            const venuePx = new Map<string, { buy: bigint; sell: bigint }>();
            qtasks.forEach((t, i) => {
              const r = qres[i];
              if (!r.ok) {
                logLine({
                  event: "edge-skip",
                  block: blockNumber.toString(),
                  base: market.base,
                  venue: t.venue.id,
                  direction: t.direction,
                  reason: "quote-error",
                  error: String(r.err).slice(0, 300),
                });
                return;
              }
              const notionalUsd8 =
                t.direction === "buy"
                  ? t.amountIn * USD8_PER_USDC
                  : (t.amountIn * fair) / scale;
              const edgeUsd8 =
                t.direction === "buy"
                  ? buyEdgeUsd8(r.value, fair, scale, notionalUsd8)
                  : sellEdgeUsd8(r.value, notionalUsd8);
              const edgeBps = edgeBpsOf(edgeUsd8, notionalUsd8);
              const cand: EdgeCand = {
                market,
                venue: t.venue,
                direction: t.direction,
                amountIn: t.amountIn,
                amountOut: r.value,
                fair,
                scale,
                notionalUsd8,
                edgeUsd8,
                edgeBps,
              };
              logLine({
                event: "edge-quote",
                block: blockNumber.toString(),
                base: market.base,
                venue: t.venue.id,
                direction: t.direction,
                edgeBps: edgeBps.toString(),
                grossUsd: usd8Str(edgeUsd8),
              });
              if (!edgeQuotePlausible(edgeBps, edgeImplausibleBps)) {
                // Quote-vs-fair above the plausibility cap: treated as a bad
                // read. Rejected BEFORE the venuePx series is touched — a
                // phantom quote must not become the market's max-mover for
                // backrun selection, nor inflate bestSellPxUsd8 (the exit
                // mark). Also not a candidate, not spike-arming, and not
                // counted as skip-net, since the "edge" was never realizable.
                logLine({
                  event: "edge-skip",
                  block: blockNumber.toString(),
                  base: market.base,
                  venue: t.venue.id,
                  direction: t.direction,
                  reason: "quote-implausible",
                  edgeBps: edgeBps.toString(),
                  grossUsd: usd8Str(edgeUsd8),
                });
                return;
              }
              const pxEntry = venuePx.get(t.venue.id) ?? {
                buy: 0n,
                sell: 0n,
              };
              if (t.direction === "sell") {
                const pxUsd8 = (r.value * USD8_PER_USDC * scale) / t.amountIn;
                pxEntry.sell = pxUsd8;
                venuePx.set(t.venue.id, pxEntry);
                if (pxUsd8 > bestSellPxUsd8) bestSellPxUsd8 = pxUsd8;
              } else if (r.value > 0n) {
                pxEntry.buy = (t.amountIn * USD8_PER_USDC * scale) / r.value;
                venuePx.set(t.venue.id, pxEntry);
              }
              if (edgeUsd8 >= edgeAlphaUsd8For(t.venue.id)) cands.push(cand);
              // Below-floor quotes count as skip-net opportunities too —
              // without this a high alpha hides the very $2-$4 edges the
              // skip-net rule exists to measure (the runner never reaches
              // the net-gate recording below). No estimate ran for a quote
              // the floor already rejects, so a modeled execute gas
              // (ADAPT_EDGE_MODEL_GAS) stands in — recording the raw gross
              // would count $2 quotes that can never net $2.
              else
                recordExecutableSkipNet(
                  t.direction,
                  edgeUsd8 -
                    gasWeiToUsdc6(edgeModelGas, maxFeePerGas, ethUsd) *
                      USD8_PER_USDC,
                );
              // An abnormally large quote arms the adaptive sizing ladder: the
              // same venue x direction is re-quoted at each EDGE_SPIKE_SIZES
              // entry that still lands above the just-quoted size (capped by
              // EDGE_SPIKE_MAX_USDC and the pullable balance inside
              // spikeAmountIns). At or below EDGE_SPIKE_BPS nothing is queued.
              // Buys also stay inside the EDGE_MAX_BASE_USD inventory headroom:
              // a spike leg may never push held base past the guard's bound.
              // The headroom bounds the buy's base OUTPUT at fair, which is
              // input x (1+edge) — a bigger size can only worsen on the armed
              // quote's bps, so scaling the headroom down by it keeps
              // held + output below the cap whatever size is quoted.
              if (edgeBps > edgeSpikeBps) {
                const headroomUsdc = buyHeadroomUsdc(
                  edgeMaxBaseUsd8 - heldUsd8,
                  edgeBps,
                );
                // A spike-sized buy is still a buy: the drawdown gate shrinks
                // each armed entry to scaleBps of what it could ACTUALLY pull
                // — the scale applies AFTER the balance/headroom caps, the
                // same place the base leg's own min(owner, edgeLeg) cap sits.
                // (Scaling the raw ladder entries instead would let a
                // balance-bound entry clamp to the FULL unscaled balance.)
                for (const amountIn of spikeAmountIns(
                  edgeSpikeSizes,
                  t.amountIn,
                  t.direction === "buy"
                    ? (s) => {
                        const bound = s < headroomUsdc ? s : headroomUsdc;
                        const capped = bound < ownerUsdc ? bound : ownerUsdc;
                        return buyDrawdownScaled
                          ? throttledBuySizeUsdc(capped, edgeBuyDrawdownScale)
                          : capped;
                      }
                    : (s) =>
                        sellLegSize(ownerBase, s * USD8_PER_USDC, fair, scale),
                )) {
                  spikeTasks.push({
                    venue: t.venue,
                    direction: t.direction,
                    amountIn,
                  });
                }
              }
            });
            // Informed-flow backrun detection (header env docs): compare each
            // band's px with last block's like-for-like series. A dislocation
            // past BACKRUN_TRIGGER_BPS with a near-flat fair feed is informed
            // flow landing on the venue — not oracle drift — so the venue now
            // sits off fair and the first rebalancer collects the band. At
            // most one attempt per market per trigger, on the venue with the
            // largest measured dislocation; the band then sits out
            // BACKRUN_COOLDOWN_BLOCKS.
            if (backrunEnabled) {
              let armedVenue: Venue | null = null;
              let armedDirection: "buy" | "sell" = "buy";
              let armedDislocBps = 0n;
              let armedPxUsd8 = 0n;
              const prevNext = new Map<string, BandRecord>();
              for (const venue of market.venues) {
                const key = `${market.base}:${venue.id}`;
                const cur = venuePx.get(venue.id);
                const prev = backrunPrev.get(key);
                if (prev !== undefined && cur !== undefined) {
                  // backrunCompare picks the like-for-like series (sell
                  // first, else buy); each side's stamped fair makes the
                  // venue move and the fair move span identical blocks.
                  const cmp = backrunCompare(prev, cur);
                  if (cmp !== null) {
                    const { armed, dislocBps } = backrunArmed(
                      cmp.pxPrev,
                      cmp.pxNow,
                      cmp.fairPrev,
                      fair,
                      backrunTriggerBps,
                    );
                    const mutedUntil = backrunMuteUntil.get(key) ?? 0n;
                    if (
                      armed &&
                      blockNumber >= mutedUntil &&
                      dislocBps > armedDislocBps
                    ) {
                      armedVenue = venue;
                      armedDirection = backrunDirection(cmp.pxNow, fair);
                      armedDislocBps = dislocBps;
                      armedPxUsd8 = cmp.pxNow;
                    }
                  }
                }
                // Keep the last MEASURED px per direction WITH its stamped
                // fair — a block whose quote was gated out leaves the prior
                // sample pair for the next like-for-like comparison instead
                // of zeroing the series or re-dating it.
                prevNext.set(
                  key,
                  backrunNext(prev, cur ?? { buy: 0n, sell: 0n }, fair),
                );
              }
              for (const [key, rec] of prevNext) backrunPrev.set(key, rec);
              if (armedVenue !== null) {
                logLine({
                  event: "backrun-trigger",
                  block: blockNumber.toString(),
                  base: market.base,
                  venue: armedVenue.id,
                  direction: armedDirection,
                  dislocBps: armedDislocBps.toString(),
                  venuePxUsd: usd8Str(armedPxUsd8),
                  fairUsd: usd8Str(fair),
                });
                if (armedDirection === "buy") {
                  // Same gates as the base edge buy leg — inventory cap,
                  // sleeve-guard cooldown, drawdown gate — then the spike
                  // ladder's headroom/balance clamps at BACKRUN_MAX_USDC.
                  let amountIn = 0n;
                  if (buyAllowedAtCap &&
                      !guardSuppressedBases.has(market.base) &&
                      !buyDrawdownBlocked) {
                    const estEdgeBps = backrunEstEdgeBps(armedPxUsd8, fair);
                    const headroomUsdc = buyHeadroomUsdc(
                      edgeMaxBaseUsd8 - heldUsd8,
                      estEdgeBps,
                    );
                    const bound =
                      backrunMaxUsdc < headroomUsdc
                        ? backrunMaxUsdc
                        : headroomUsdc;
                    const capped = bound < ownerUsdc ? bound : ownerUsdc;
                    amountIn = buyDrawdownScaled
                      ? throttledBuySizeUsdc(capped, edgeBuyDrawdownScale)
                      : capped;
                  }
                  if (amountIn > 0n) {
                    backrunTasks.push({
                      venue: armedVenue,
                      direction: "buy",
                      amountIn,
                    });
                    // The attempt is consumed only once a leg actually
                    // quotes — a trigger a gate blocks retries next block
                    // rather than muting the band on nothing.
                    backrunMuteUntil.set(
                      `${market.base}:${armedVenue.id}`,
                      blockNumber + backrunCooldownBlocks,
                    );
                  } else {
                    logLine({
                      event: "backrun-skip",
                      block: blockNumber.toString(),
                      base: market.base,
                      venue: armedVenue.id,
                      direction: "buy",
                      reason: !buyAllowedAtCap
                        ? "inventory-cap"
                        : guardSuppressedBases.has(market.base)
                          ? "sleeve-guard-cooldown"
                          : buyDrawdownBlocked
                            ? "drawdown-buy-block"
                            : "size-capped-zero",
                    });
                  }
                } else {
                  const amountIn = sellLegSize(
                    ownerBase,
                    backrunMaxUsdc * USD8_PER_USDC,
                    fair,
                    scale,
                  );
                  if (amountIn > 0n) {
                    backrunTasks.push({
                      venue: armedVenue,
                      direction: "sell",
                      amountIn,
                    });
                    backrunMuteUntil.set(
                      `${market.base}:${armedVenue.id}`,
                      blockNumber + backrunCooldownBlocks,
                    );
                  } else {
                    logLine({
                      event: "backrun-skip",
                      block: blockNumber.toString(),
                      base: market.base,
                      venue: armedVenue.id,
                      direction: "sell",
                      reason: "no-base-balance",
                    });
                  }
                }
              }
            }
            pxMarks.set(pxKey(market.baseToken), {
              mark: { usd8PerUnit: fair, scale },
              exit: {
                usd8PerUnit: bestSellPxUsd8 > 0n ? bestSellPxUsd8 : fair,
                scale,
              },
            });
            // Armed legs re-quote in ONE more batched wave — no extra read
            // waves, and nothing below the trigger changes. Spike and
            // backrun candidates join cands and face the same estimate ->
            // floor -> simulate gate; the block's argmax on simulated net
            // picks the size, so a larger leg wins only when its net beats
            // the base leg's, and the base EDGE_LEG_USDC decision is the
            // fallback when no armed size nets.
            const extraTasks = [...spikeTasks, ...backrunTasks];
            if (extraTasks.length > 0) {
              const sres = await quoteWave(
                pc,
                extraTasks.map((t) => ({
                  venue: t.venue,
                  tokenIn:
                    t.direction === "buy" ? segment.usdc : market.baseToken,
                  tokenOut:
                    t.direction === "buy" ? market.baseToken : segment.usdc,
                  amountIn: t.amountIn,
                })),
              );
              spikeTasks.forEach((t, i) => {
                const notionalUsd8 =
                  t.direction === "buy"
                    ? t.amountIn * USD8_PER_USDC
                    : (t.amountIn * fair) / scale;
                const r = sres[i];
                if (!r.ok) {
                  logLine({
                    event: "edge-skip",
                    block: blockNumber.toString(),
                    base: market.base,
                    venue: t.venue.id,
                    direction: t.direction,
                    reason: "spike-quote-error",
                    legUsd: usd8Str(notionalUsd8),
                    error: String(r.err).slice(0, 300),
                  });
                  return;
                }
                const edgeUsd8 =
                  t.direction === "buy"
                    ? buyEdgeUsd8(r.value, fair, scale, notionalUsd8)
                    : sellEdgeUsd8(r.value, notionalUsd8);
                const edgeBps = edgeBpsOf(edgeUsd8, notionalUsd8);
                logLine({
                  event: "edge-spike-quote",
                  block: blockNumber.toString(),
                  base: market.base,
                  venue: t.venue.id,
                  direction: t.direction,
                  legUsd: usd8Str(notionalUsd8),
                  edgeBps: edgeBps.toString(),
                  grossUsd: usd8Str(edgeUsd8),
                });
                if (!edgeQuotePlausible(edgeBps, edgeImplausibleBps)) {
                  logLine({
                    event: "edge-skip",
                    block: blockNumber.toString(),
                    base: market.base,
                    venue: t.venue.id,
                    direction: t.direction,
                    reason: "quote-implausible",
                    edgeBps: edgeBps.toString(),
                    grossUsd: usd8Str(edgeUsd8),
                  });
                  return;
                }
                if (edgeUsd8 >= edgeAlphaUsd8For(t.venue.id)) {
                  cands.push({
                    market,
                    venue: t.venue,
                    direction: t.direction,
                    amountIn: t.amountIn,
                    amountOut: r.value,
                    fair,
                    scale,
                    notionalUsd8,
                    edgeUsd8,
                    edgeBps,
                    spike: true,
                  });
                  // Same modeled-net accounting as the base gate above.
                } else {
                  recordExecutableSkipNet(
                    t.direction,
                    edgeUsd8 -
                      gasWeiToUsdc6(edgeModelGas, maxFeePerGas, ethUsd) *
                        USD8_PER_USDC,
                  );
                }
              });
              // Backrun legs: same floor check and skip-net accounting as the
              // spike ladder — the only difference is what armed them.
              backrunTasks.forEach((t, i) => {
                const r = sres[spikeTasks.length + i];
                const notionalUsd8 =
                  t.direction === "buy"
                    ? t.amountIn * USD8_PER_USDC
                    : (t.amountIn * fair) / scale;
                if (!r.ok) {
                  logLine({
                    event: "backrun-skip",
                    block: blockNumber.toString(),
                    base: market.base,
                    venue: t.venue.id,
                    direction: t.direction,
                    reason: "quote-error",
                    legUsd: usd8Str(notionalUsd8),
                    error: String(r.err).slice(0, 300),
                  });
                  return;
                }
                const edgeUsd8 =
                  t.direction === "buy"
                    ? buyEdgeUsd8(r.value, fair, scale, notionalUsd8)
                    : sellEdgeUsd8(r.value, notionalUsd8);
                const edgeBps = edgeBpsOf(edgeUsd8, notionalUsd8);
                logLine({
                  event: "backrun-quote",
                  block: blockNumber.toString(),
                  base: market.base,
                  venue: t.venue.id,
                  direction: t.direction,
                  legUsd: usd8Str(notionalUsd8),
                  edgeBps: edgeBps.toString(),
                  grossUsd: usd8Str(edgeUsd8),
                });
                if (!edgeQuotePlausible(edgeBps, edgeImplausibleBps)) {
                  logLine({
                    event: "backrun-skip",
                    block: blockNumber.toString(),
                    base: market.base,
                    venue: t.venue.id,
                    direction: t.direction,
                    reason: "quote-implausible",
                    edgeBps: edgeBps.toString(),
                    grossUsd: usd8Str(edgeUsd8),
                  });
                  return;
                }
                if (edgeUsd8 >= edgeAlphaUsd8For(t.venue.id)) {
                  cands.push({
                    market,
                    venue: t.venue,
                    direction: t.direction,
                    amountIn: t.amountIn,
                    amountOut: r.value,
                    fair,
                    scale,
                    notionalUsd8,
                    edgeUsd8,
                    edgeBps,
                    backrun: true,
                  });
                  // Same modeled-net accounting as the base gate above.
                } else {
                  recordExecutableSkipNet(
                    t.direction,
                    edgeUsd8 -
                      gasWeiToUsdc6(edgeModelGas, maxFeePerGas, ethUsd) *
                        USD8_PER_USDC,
                  );
                }
              });
            }
            // Phase C: same two-phase gate as the pair scan, one lane per
            // candidate — estimate gas on the breakeven floor, then rebuild the
            // execute args with the floor raised to gas + min alpha and
            // simulate; a fill that cannot cover both reverts atomically.
            // Sell quotes above are still market data (best-exit marks and the
            // px series), but they become executable candidates only when the
            // sell lane is explicitly enabled.
            const executableCands = cands.filter(
              (e) => e.direction === "buy" || edgeSellEnabled,
            );
            const candNeeds = executableCands.map(
              () => new Map<string, ApproveNeed>(),
            );
            const candPlans = await evalLanes.run(
              executableCands.map(
                (e, i) =>
                  async (): Promise<EdgePlan | null> => {
                    const probe = encodeFunctionData({
                      abi: executorAbi,
                      functionName: "execute",
                      args: edgeExecuteArgs(e, 0n, executor, deadline),
                    });
                    let gas: bigint;
                    try {
                      gas =
                        ((await pc.estimateGas({
                          account: account.address,
                          to: executor,
                          data: probe,
                        })) *
                          130n) /
                        100n;
                    } catch (err) {
                      await annotateEdge(e, err, candNeeds[i]);
                      return null;
                    }
                    // 2026-10-05 rules: 10M gas per tx (was 30M); over-budget is
                    // refused at the RPC gateway.
                    if (gas > 10_000_000n) {
                      logLine({
                        event: "edge-skip",
                        block: blockNumber.toString(),
                        base: market.base,
                        venue: e.venue.id,
                        direction: e.direction,
                        reason: "gas-over-budget",
                        gas: gas.toString(),
                        legUsd: e.spike || e.shrunk
                          ? usd8Str(e.notionalUsd8)
                          : undefined,
                      });
                      return null;
                    }
                    const gasUsdc =
                      (gas * maxFeePerGas * ethUsd * 1_000_000n) / 10n ** 18n;
                    const netUsd8 = e.edgeUsd8 - gasUsdc * USD8_PER_USDC;
                    const alphaUsd8 = edgeAlphaUsd8For(e.venue.id);
                    if (netUsd8 < alphaUsd8) {
                      adaptive.recordSkipNet(blockNumber, netUsd8);
                      logLine({
                        event: "edge-skip",
                        block: blockNumber.toString(),
                        base: market.base,
                        venue: e.venue.id,
                        direction: e.direction,
                        reason: "skip-net",
                        edgeBps: e.edgeBps.toString(),
                        grossUsd: usd8Str(e.edgeUsd8),
                        gasUsd: usd8Str(gasUsdc * USD8_PER_USDC),
                        netUsd: usd8Str(netUsd8),
                        legUsd: e.spike || e.shrunk
                          ? usd8Str(e.notionalUsd8)
                          : undefined,
                      });
                      return null;
                    }
                    const executeArgs = edgeExecuteArgs(
                      e,
                      gasUsdc * USD8_PER_USDC + alphaUsd8,
                      executor,
                      deadline,
                    );
                    try {
                      await pc.simulateContract({
                        account,
                        address: executor,
                        abi: executorAbi,
                        functionName: "execute",
                        args: executeArgs,
                      });
                    } catch (err) {
                      await annotateEdge(e, err, candNeeds[i]);
                      return null;
                    }
                    return {
                      e,
                      data: encodeFunctionData({
                        abi: executorAbi,
                        functionName: "execute",
                        args: executeArgs,
                      }),
                      gas,
                      gasUsdc,
                      net: netUsd8 / USD8_PER_USDC,
                    };
                  },
              ),
            );
            // Phase D: executable-exit gate on buy legs (header env docs).
            // The floor above proves the fill is worth cost+floor AT FAIR —
            // it cannot prove the bought base resells for its cost in the
            // only markets that exist. A buy whose best quoted resale covers
            // notional+gas+alpha pays for itself on immediate exit; anything
            // else is the phantom-edge fill — booked +edge at mark, realized
            // under water. Sell legs need no gate: their output IS the exit.
            if (edgeExitGate) {
              const buyPlans = candPlans.filter(
                (p): p is EdgePlan => p !== null && p.e.direction === "buy",
              );
              if (buyPlans.length > 0) {
                // Gate on the FLOOR fill, not the simulated amountOut: the
                // executor accepts any fill >= floorBase, and pool output is
                // monotone in input size — if the minimum accepted fill
                // resells for its cost, every larger fill does too. Quoting
                // amountOut instead would let a marginal quote pass while a
                // floor-boundary fill lands underwater.
                const floorBaseByPlan = new Map<EdgePlan, bigint>();
                for (const p of buyPlans)
                  floorBaseByPlan.set(
                    p,
                    buyFloorBase(
                      p.e.notionalUsd8,
                      p.gasUsdc * USD8_PER_USDC +
                        edgeAlphaUsd8For(p.e.venue.id),
                      p.e.scale,
                      p.e.fair,
                    ),
                  );
                const exitTasks: { plan: EdgePlan; venue: Venue }[] = [];
                for (const p of buyPlans)
                  for (const venue of p.e.market.venues)
                    exitTasks.push({ plan: p, venue });
                const xres = await quoteWave(
                  pc,
                  exitTasks.map((t) => ({
                    venue: t.venue,
                    tokenIn: t.plan.e.market.baseToken,
                    tokenOut: segment.usdc,
                    amountIn: floorBaseByPlan.get(t.plan) as bigint,
                  })),
                );
                const bestExit = new Map<EdgePlan, bigint>();
                // Measured exit px per base token from this wave — feeds the
                // reconcile exit mark for bases the owner never held (no sell
                // quotes this block would otherwise leave a fair fallback).
                const exitPxByToken = new Map<Address, bigint>();
                exitTasks.forEach((t, i) => {
                  const r = xres[i];
                  if (!r.ok) return;
                  const v = r.value * USD8_PER_USDC;
                  const cur = bestExit.get(t.plan) ?? 0n;
                  if (v > cur) bestExit.set(t.plan, v);
                  const amountIn = floorBaseByPlan.get(t.plan) as bigint;
                  // Mark fills at the EXPECTED fill size, not the floor: a
                  // per-unit px from the smaller floor-size quote would
                  // overvalue fills that landed above it (impact grows with
                  // size), hiding real divergence from the breaker. Dividing
                  // the floor-size resale by amountOut makes the mark a
                  // lower bound for every fill the gate admits.
                  const pxDenom =
                    t.plan.e.amountOut > 0n ? t.plan.e.amountOut : amountIn;
                  const pxUsd8 = exitPxPerUnit(
                    r.value * USD8_PER_USDC,
                    pxDenom,
                    t.plan.e.scale,
                  );
                  if (pxUsd8 > 0n) {
                    const key = pxKey(t.plan.e.market.baseToken);
                    const prev = exitPxByToken.get(key) ?? 0n;
                    if (pxUsd8 > prev) exitPxByToken.set(key, pxUsd8);
                  }
                });
                // Fair-px wave: the SAME venues re-quoted at the EXPECTED
                // fill (amountOut), so the fair floor compares a resale and
                // a requirement over the same quantity. Skipped entirely
                // when the fair floor is off.
                const bestExitFair = new Map<EdgePlan, bigint>();
                if (edgeExitFairBps > 0n) {
                  const fairTasks: { plan: EdgePlan; venue: Venue }[] = [];
                  for (const p of buyPlans)
                    for (const venue of p.e.market.venues)
                      fairTasks.push({ plan: p, venue });
                  const fres = await quoteWave(
                    pc,
                    fairTasks.map((t) => ({
                      venue: t.venue,
                      tokenIn: t.plan.e.market.baseToken,
                      tokenOut: segment.usdc,
                      amountIn:
                        t.plan.e.amountOut > 0n
                          ? t.plan.e.amountOut
                          : (floorBaseByPlan.get(t.plan) as bigint),
                    })),
                  );
                  fairTasks.forEach((t, i) => {
                    const r = fres[i];
                    if (!r.ok) return;
                    const v = r.value * USD8_PER_USDC;
                    const cur = bestExitFair.get(t.plan) ?? 0n;
                    if (v > cur) bestExitFair.set(t.plan, v);
                  });
                }
                for (const [key, pxUsd8] of exitPxByToken) {
                  const scale = buyPlans.find(
                    (p) => pxKey(p.e.market.baseToken) === key,
                  )!.e.scale;
                  pxMergeExit(key, { usd8PerUnit: pxUsd8, scale });
                }
                const uncoveredBuys: EdgePlan[] = [];
                for (const p of buyPlans) {
                  const requiredUsd8 = exitRequirementUsd8(
                    p.e.notionalUsd8 +
                      p.gasUsdc * USD8_PER_USDC +
                      edgeAlphaUsd8For(p.e.venue.id),
                    edgeExitMinBps,
                  );
                  // The fair floor scales with the EXPECTED fill and is
                  // checked against the resale quoted at that same size —
                  // never against the smaller floor-size resale. On
                  // floorBase the bound could never bind: its fair value IS
                  // the cost basis by construction, so a discounted floor on
                  // it is strictly weaker than cost cover. On amountOut it
                  // becomes a per-unit resale-px bound: the deeper the venue
                  // sits under fair (the bigger the booked edge), the more
                  // resale value the gate demands.
                  const fairFloorUsd8 = exitFairFloorUsd8(
                    p.e.amountOut > 0n
                      ? p.e.amountOut
                      : (floorBaseByPlan.get(p) as bigint),
                    p.e.fair,
                    p.e.scale,
                    edgeExitFairBps,
                  );
                  const bestExitUsd8 =
                    edgeExitFairBps > 0n
                      ? bestExitFair.get(p) ?? 0n
                      : (bestExit.get(p) ?? 0n);
                  const costExitUsd8 = bestExit.get(p) ?? 0n;
                  if (
                    !exitCovered(bestExitUsd8, fairFloorUsd8) ||
                    !exitCovered(costExitUsd8, requiredUsd8)
                  ) {
                    // A leg the shrink retry will re-quote at half notional
                    // is not a final skip — the retry path logs its own
                    // outcome (shrink-quote / shrink-uncovered / ...), so an
                    // exit-uncovered row here would count a recovered trade.
                    const retryEligible =
                      edgeShrinkRetry &&
                      p.e.amountIn / 2n > 0n &&
                      (p.e.amountIn / 2n) * USD8_PER_USDC >=
                        edgeShrinkMinUsd8;
                    if (!retryEligible) {
                      logLine({
                        event: "edge-skip",
                        block: blockNumber.toString(),
                        base: p.e.market.base,
                        venue: p.e.venue.id,
                        direction: p.e.direction,
                        reason: "exit-uncovered",
                        edgeBps: p.e.edgeBps.toString(),
                        grossUsd: usd8Str(p.e.edgeUsd8),
                        legUsd: usd8Str(p.e.notionalUsd8),
                        bestExitUsd: usd8Str(bestExitUsd8),
                        requiredUsd: usd8Str(requiredUsd8),
                      });
                    }
                    uncoveredBuys.push(p);
                    const idx = candPlans.indexOf(p);
                    if (idx >= 0) candPlans[idx] = null;
                  }
                }
                // Phase D2: shrink retry — an uncovered leg at notional N can
                // still cover at N/2 (halving cuts the required cover AND
                // lifts the resale px per unit on impact). Real quotes decide:
                // one retry bounds the cost at two extra waves plus one
                // simulate per failed plan, and anything still uncovered drops
                // to the same skip it would have hit anyway.
                if (edgeShrinkRetry && uncoveredBuys.length > 0) {
                  const shrinkTasks = uncoveredBuys
                    .map((p) => ({ p, amountIn: p.e.amountIn / 2n }))
                    .filter(
                      (t) =>
                        t.amountIn > 0n &&
                        t.amountIn * USD8_PER_USDC >= edgeShrinkMinUsd8,
                    );
                  if (shrinkTasks.length > 0) {
                    const bres = await quoteWave(
                      pc,
                      shrinkTasks.map((t) => ({
                        venue: t.p.e.venue,
                        tokenIn: segment.usdc,
                        tokenOut: t.p.e.market.baseToken,
                        amountIn: t.amountIn,
                      })),
                    );
                    interface ShrinkTask {
                      p: EdgePlan;
                      e2: EdgeCand;
                      floorBase: bigint;
                      notionalUsd8: bigint;
                      edgeUsd8: bigint;
                      gas: bigint;
                      gasUsdc: bigint;
                    }
                    const armed: ShrinkTask[] = [];
                    const xTasks: { t: ShrinkTask; venue: Venue }[] = [];
                    for (const [i, t] of shrinkTasks.entries()) {
                      const r = bres[i];
                      if (!r.ok) {
                        logLine({
                          event: "edge-skip",
                          block: blockNumber.toString(),
                          base: t.p.e.market.base,
                          venue: t.p.e.venue.id,
                          direction: t.p.e.direction,
                          reason: "shrink-quote-error",
                          legUsd: usd8Str(t.amountIn * USD8_PER_USDC),
                          error: String(r.err).slice(0, 300),
                        });
                        continue;
                      }
                      const notionalUsd8 = t.amountIn * USD8_PER_USDC;
                      const edgeUsd8 = buyEdgeUsd8(
                        r.value,
                        t.p.e.fair,
                        t.p.e.scale,
                        notionalUsd8,
                      );
                      const e2: EdgeCand = {
                        ...t.p.e,
                        amountIn: t.amountIn,
                        amountOut: r.value,
                        notionalUsd8,
                        edgeUsd8,
                        edgeBps: edgeBpsOf(edgeUsd8, notionalUsd8),
                        shrunk: true,
                      };
                      // Same implausibility cap as the base quote wave — a
                      // phantom edge at half size is still a phantom.
                      if (!edgeQuotePlausible(e2.edgeBps, edgeImplausibleBps)) {
                        logLine({
                          event: "edge-skip",
                          block: blockNumber.toString(),
                          base: e2.market.base,
                          venue: e2.venue.id,
                          direction: e2.direction,
                          reason: "quote-implausible",
                          edgeBps: e2.edgeBps.toString(),
                          grossUsd: usd8Str(e2.edgeUsd8),
                        });
                        continue;
                      }
                      const alphaUsd8 = edgeAlphaUsd8For(e2.venue.id);
                      // Gas must be re-probed on the shrunk execute() args —
                      // a venue swap can cost differently at half size, and
                      // the floor, net check and send record all read this
                      // estimate. Same recipe as Phase C.
                      const probe = encodeFunctionData({
                        abi: executorAbi,
                        functionName: "execute",
                        args: edgeExecuteArgs(e2, 0n, executor, deadline),
                      });
                      let gas: bigint;
                      try {
                        gas =
                          ((await pc.estimateGas({
                            account: account.address,
                            to: executor,
                            data: probe,
                          })) *
                            130n) /
                          100n;
                      } catch (err) {
                        logLine({
                          event: "edge-skip",
                          block: blockNumber.toString(),
                          base: e2.market.base,
                          venue: e2.venue.id,
                          direction: e2.direction,
                          reason: "shrink-gas-error",
                          legUsd: usd8Str(e2.notionalUsd8),
                          error: String(err).slice(0, 300),
                        });
                        continue;
                      }
                      if (gas > 10_000_000n) {
                        logLine({
                          event: "edge-skip",
                          block: blockNumber.toString(),
                          base: e2.market.base,
                          venue: e2.venue.id,
                          direction: e2.direction,
                          reason: "shrink-gas-over-budget",
                          gas: gas.toString(),
                          legUsd: usd8Str(e2.notionalUsd8),
                        });
                        continue;
                      }
                      const gasUsdc =
                        (gas * maxFeePerGas * ethUsd * 1_000_000n) /
                        10n ** 18n;
                      // The floor and the exit probe must describe the same
                      // fill: buyFloorBase on THIS estimate is the minimum
                      // fill execute() accepts, so the exit wave resells
                      // exactly what a floor-boundary fill could leave.
                      const st: ShrinkTask = {
                        p: t.p,
                        e2,
                        floorBase: buyFloorBase(
                          notionalUsd8,
                          gasUsdc * USD8_PER_USDC + alphaUsd8,
                          e2.scale,
                          e2.fair,
                        ),
                        notionalUsd8,
                        edgeUsd8,
                        gas,
                        gasUsdc,
                      };
                      armed.push(st);
                      for (const venue of e2.market.venues)
                        xTasks.push({ t: st, venue });
                    }
                    if (armed.length > 0) {
                      const xres2 = await quoteWave(
                        pc,
                        xTasks.map((t) => ({
                          venue: t.venue,
                          tokenIn: t.t.p.e.market.baseToken,
                          tokenOut: segment.usdc,
                          amountIn: t.t.floorBase,
                        })),
                      );
                      const bestExit2 = new Map<ShrinkTask, bigint>();
                      xTasks.forEach((t, i) => {
                        const r = xres2[i];
                        if (!r.ok) return;
                        const v = r.value * USD8_PER_USDC;
                        const cur = bestExit2.get(t.t) ?? 0n;
                        if (v > cur) bestExit2.set(t.t, v);
                      });
                      // Fair-px wave at the EXPECTED shrunk fill — same
                      // quantity on both sides of the comparison (see the
                      // main gate). Skipped when the fair floor is off.
                      const bestExit2Fair = new Map<ShrinkTask, bigint>();
                      if (edgeExitFairBps > 0n) {
                        const fres2 = await quoteWave(
                          pc,
                          xTasks.map((t) => ({
                            venue: t.venue,
                            tokenIn: t.t.p.e.market.baseToken,
                            tokenOut: segment.usdc,
                            amountIn:
                              t.t.e2.amountOut > 0n
                                ? t.t.e2.amountOut
                                : t.t.floorBase,
                          })),
                        );
                        xTasks.forEach((t, i) => {
                          const r = fres2[i];
                          if (!r.ok) return;
                          const v = r.value * USD8_PER_USDC;
                          const cur = bestExit2Fair.get(t.t) ?? 0n;
                          if (v > cur) bestExit2Fair.set(t.t, v);
                        });
                      }
                      for (const t of armed) {
                        const { e2, gas, gasUsdc } = t;
                        const alphaUsd8 = edgeAlphaUsd8For(e2.venue.id);
                        const netUsd8 =
                          t.edgeUsd8 - gasUsdc * USD8_PER_USDC;
                        const requiredUsd8 = exitRequirementUsd8(
                          t.notionalUsd8 + gasUsdc * USD8_PER_USDC + alphaUsd8,
                          edgeExitMinBps,
                        );
                        const fairFloorUsd8 = exitFairFloorUsd8(
                          e2.amountOut > 0n ? e2.amountOut : t.floorBase,
                          t.p.e.fair,
                          t.p.e.scale,
                          edgeExitFairBps,
                        );
                        const bestExitUsd8 = bestExit2.get(t) ?? 0n;
                        const bestExitFairUsd8 = bestExit2Fair.get(t) ?? 0n;
                        if (
                          netUsd8 < alphaUsd8 ||
                          !exitCovered(bestExitUsd8, requiredUsd8) ||
                          !exitCovered(bestExitFairUsd8, fairFloorUsd8)
                        ) {
                          logLine({
                            event: "edge-skip",
                            block: blockNumber.toString(),
                            base: t.p.e.market.base,
                            venue: t.p.e.venue.id,
                            direction: t.p.e.direction,
                            reason: "shrink-uncovered",
                            edgeBps: edgeBpsOf(
                              t.edgeUsd8,
                              t.notionalUsd8,
                            ).toString(),
                            grossUsd: usd8Str(t.edgeUsd8),
                            legUsd: usd8Str(t.notionalUsd8),
                            bestExitUsd: usd8Str(bestExitUsd8),
                            requiredUsd: usd8Str(requiredUsd8),
                          });
                          continue;
                        }
                        const executeArgs = edgeExecuteArgs(
                          e2,
                          gasUsdc * USD8_PER_USDC + alphaUsd8,
                          executor,
                          deadline,
                        );
                        try {
                          await pc.simulateContract({
                            account,
                            address: executor,
                            abi: executorAbi,
                            functionName: "execute",
                            args: executeArgs,
                          });
                        } catch (err) {
                          logLine({
                            event: "edge-skip",
                            block: blockNumber.toString(),
                            base: e2.market.base,
                            venue: e2.venue.id,
                            direction: e2.direction,
                            reason: "shrink-simulate-fail",
                            legUsd: usd8Str(e2.notionalUsd8),
                            error: String(err).slice(0, 300),
                          });
                          continue;
                        }
                        logLine({
                          event: "edge-shrink-quote",
                          block: blockNumber.toString(),
                          base: e2.market.base,
                          venue: e2.venue.id,
                          direction: e2.direction,
                          legUsd: usd8Str(e2.notionalUsd8),
                          edgeBps: e2.edgeBps.toString(),
                          grossUsd: usd8Str(e2.edgeUsd8),
                          bestExitUsd: usd8Str(bestExitUsd8),
                          requiredUsd: usd8Str(requiredUsd8),
                        });
                        candPlans.push({
                          e: e2,
                          data: encodeFunctionData({
                            abi: executorAbi,
                            functionName: "execute",
                            args: executeArgs,
                          }),
                          gas,
                          gasUsdc,
                          net: netUsd8 / USD8_PER_USDC,
                        });
                      }
                    }
                  }
                }
              }
            }
            const unit = emptyScan();
            for (const p of candPlans) if (p) unit.plans.push(p);
            for (const m of candNeeds) unit.needs.push(...m.values());
            return unit;
          },
      ),
    );
    for (const unit of scans) {
      plans.push(...unit.plans);
      for (const n of unit.needs) mergeApproveNeed(approveNeeds, n);
    }
    plans.sort((a, b) => (a.net > b.net ? -1 : 1));
    if (plans.length === 0) {
      logLine({
        event: "edge-skip",
        block: blockNumber.toString(),
        reason: "no-plan",
      });
    }
    return plans;
  }

  // ---- eUSD redemption loop --------------------------------------------------
  // Ladder REDEEM_SIZES_USD: quote the pool buy, price the redemption at the
  // decayed baseRate plus this redemption's own bump, unwind the ETH on the
  // twocrypto pool, net it against flash repayment (premium + headroom). Only the
  // argmax goes on to a gas estimate. The fire is a direct AtomicRedeem.run() —
  // Aave supplies the principal, so no owner pull or allowance is involved.
  async function evalRedeemPlan(
    blockNumber: bigint,
    maxFeePerGas: bigint,
  ): Promise<RedeemPlan[]> {
    const plans: RedeemPlan[] = [];
    if (!redeemEnabled || !atomicAddr) return plans;
    if (flashPremiumBps === null) {
      // The startup read is one-shot; retry here so a transient RPC failure at
      // boot does not disable the leg for the rest of the run.
      try {
        flashPremiumBps = await pc.readContract({
          address: stableCfg.aavePool,
          abi: aavePoolViewAbi,
          functionName: "FLASHLOAN_PREMIUM_TOTAL",
        });
        logLine({
          event: "stable-config",
          leg: "eusd-redeem",
          atomic: atomicAddr,
          flashPremiumBps: flashPremiumBps.toString(),
          sizes: redeemSizes.map((s) => s.toString()),
        });
      } catch (err) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem",
          reason: "premium-read-error",
          error: String(err).slice(0, 300),
        });
        return plans;
      }
    }
    // Const snapshot: TS does not narrow a `let` into the quote-map closure.
    const premiumBps = flashPremiumBps;
    const wethUnwind = wethMarket?.venues.find(
      (v) => v.kind === "curveTwocrypto",
    );
    if (!wethUnwind || wethUnwind.kind !== "curveTwocrypto") return plans;

    // One request: the four header reads plus every configured size's buy
    // quote — the share-cap filter below applies to the results, so the wave
    // is identical to firing each call separately.
    const w1 = await runSpecs(
      pc,
      [
        readSpec({
          address: stableCfg.troveManager,
          abi: troveManagerViewAbi,
          functionName: "getRedemptionRateWithDecay",
        }),
        readSpec({
          address: stableCfg.priceFeed,
          abi: liquityPriceFeedAbi,
          functionName: "fetchPrice",
        }),
        readSpec({
          address: stableCfg.eusd,
          abi: erc20Abi,
          functionName: "totalSupply",
        }),
        readSpec({
          address: stableCfg.eusd,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [stableCfg.eusdPool],
        }),
        ...redeemSizes.map((size) =>
          stableQuoteSpec(
            stableCfg.eusdPool,
            stableCfg.usdcIndex,
            stableCfg.eusdIndex,
            size,
          ),
        ),
      ],
      evalBatchReads,
    );
    const headErr = w1.slice(0, 4).find((o) => !o.ok);
    if (headErr) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-redeem",
        reason: "read-error",
        error: String(headErr.ok ? "" : headErr.err).slice(0, 300),
      });
      return plans;
    }
    const [rateWad, priceWad, supplyWei, poolEusdWei] = w1
      .slice(0, 4)
      .map((o) => (o as { ok: true; value: unknown }).value as bigint);
    const buyOuts = w1.slice(4);

    // Sizes are bounded by the flash cap, the pool's eUSD share, and the per-loop
    // eUSD unit cap is checked against the quoted eusdOut below.
    const shareCapUsdc = (poolEusdWei * redeemPoolShareBps) / BPS / 10n ** 12n;
    const capUsdc = redeemMaxUsdc < shareCapUsdc ? redeemMaxUsdc : shareCapUsdc;
    const sizes = redeemSizes.filter((s) => s <= capUsdc);
    if (sizes.length === 0) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-redeem",
        reason: "no-size",
        poolEusdWei: poolEusdWei.toString(),
      });
      return plans;
    }

    // Per-size quote-errors and the eUSD-cap gate in size order — the same
    // events the quote wave emitted, deterministic instead of
    // completion-ordered.
    const buys = redeemSizes.map((size, i) => {
      if (size > capUsdc) return null; // not quoted in the size loop either
      const o = buyOuts[i];
      if (!o.ok) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem",
          reason: "quote-error",
          sizeUnits: size.toString(),
          error: String(o.err).slice(0, 300),
        });
        return null;
      }
      return { size, eusdOut: o.value as bigint };
    });
    // The persist detector's block sample: every successful buy quote feeds;
    // depegObserve keeps the smallest-size one (least price impact — closest
    // to the mid the coordinator probes), so the recorded sample never
    // depends on the env ladder's order or which leg's quotes landed first.
    for (const b of buys) {
      if (!b) continue;
      depegObserve(
        depeg,
        blockNumber,
        eusdDiscountBps(b.eusdOut, b.size),
        b.size,
      );
    }
    const unwindFor: {
      b: { size: bigint; eusdOut: bigint };
      feeWad: bigint;
      ethWei: bigint;
    }[] = [];
    for (const b of buys) {
      if (!b) continue;
      if (b.eusdOut > eusdMaxUnits) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem",
          reason: "over-eusd-cap",
          sizeUnits: b.size.toString(),
          eusdOut: b.eusdOut.toString(),
          capUnits: eusdMaxUnits.toString(),
        });
        continue;
      }
      const feeWad = redeemFeeWad(rateWad, b.eusdOut, supplyWei);
      unwindFor.push({
        b,
        feeWad,
        ethWei: redeemEthWei(b.eusdOut, feeWad, priceWad),
      });
    }
    // Unwind quotes for the survivors — one request, then the same per-size
    // event sequence the serial loop produced.
    const unwindOuts = await runSpecs(
      pc,
      unwindFor.map((u) =>
        readSpec({
          address: wethUnwind.pool,
          abi: curveTwocryptoAbi,
          functionName: "get_dy",
          args: [
            BigInt(wethUnwind.baseIndex),
            BigInt(wethUnwind.usdcIndex),
            u.ethWei,
          ],
        }),
      ),
      evalBatchReads,
    );
    const cands: RedeemCand[] = [];
    unwindFor.forEach((u, i) => {
      const b = u.b;
      const o = unwindOuts[i];
      if (!o.ok) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem",
          reason: "unwind-quote-error",
          sizeUnits: b.size.toString(),
          error: String(o.err).slice(0, 300),
        });
        return;
      }
      const feeWad = u.feeWad;
      const unwindOut = o.value as bigint;
      const owed = redeemOwedUsdc(b.size, premiumBps, redeemPremiumHeadroomBps);
      const profit = unwindOut - owed;
      const cand: RedeemCand = {
        size: b.size,
        eusdOut: b.eusdOut,
        feeWad,
        unwindOut,
        owed,
        profit,
      };
      cands.push(cand);
      logLine({
        event: "stable-quote",
        block: blockNumber.toString(),
        leg: "eusd-redeem",
        sizeUnits: b.size.toString(),
        eusdOut: b.eusdOut.toString(),
        feeBps: (feeWad / 10n ** 14n).toString(),
        unwindOut: unwindOut.toString(),
        profitUnits: profit.toString(),
      });
    });
    const ordered = cands
      .filter((c) => c.profit > 0n)
      .sort((a, b) => (a.profit > b.profit ? -1 : a.profit < b.profit ? 1 : 0));
    if (ordered.length === 0) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-redeem",
        reason: cands.length === 0 ? "no-quotes" : "no-positive-quote",
        bestProfitUnits: cands
          .reduce((m, c) => (c.profit > m.profit ? c : m), cands[0])
          ?.profit.toString(),
      });
      return plans;
    }

    // Same two-phase gate as the pair/edge paths, tried highest-profit-first so
    // a size that cannot execute does not discard the window — the next smaller
    // size can still clear. skip-net breaks the ladder (net falls with size).
    for (const cand of ordered) {
      const runArgs = (floorUsdc: bigint) =>
        [
          cand.size,
          {
            eusdMinDy: eusdMinDy(cand.eusdOut, redeemSlippageBps),
            maxIterations: redeemMaxIter,
            usdcMinOut: cand.owed + floorUsdc,
            profitTo: account.address,
          },
        ] as const;
      let gas: bigint;
      try {
        gas =
          ((await pc.estimateGas({
            account: account.address,
            to: atomicAddr,
            data: encodeFunctionData({
              abi: atomicRedeemAbi,
              functionName: "run",
              args: runArgs(0n),
            }),
          })) *
            130n) /
          100n;
      } catch (err) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem",
          reason: "simulate-fail",
          sizeUnits: cand.size.toString(),
          profitUnits: cand.profit.toString(),
          error: String(err).slice(0, 300),
        });
        continue;
      }
      if (gas > 10_000_000n) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem",
          reason: "gas-over-budget",
          gas: gas.toString(),
        });
        continue;
      }
      const gasUsdc = (gas * maxFeePerGas * ethUsd * 1_000_000n) / 10n ** 18n;
      const net = cand.profit - gasUsdc;
      if (net < stableMinNetUsdc) {
        adaptive.recordSkipNet(blockNumber, net * USD8_PER_USDC);
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem",
          reason: "skip-net",
          sizeUnits: cand.size.toString(),
          grossUnits: cand.profit.toString(),
          gasUsdc: gasUsdc.toString(),
          netUnits: net.toString(),
        });
        // A live window that cannot clear yet gets a decay ETA rather than a
        // blind skip: net is ~linear in the fee, so the slack to the floor
        // maps to a target rate, and minutesToFeeWad answers "when" — or
        // "never" when the floor sits below what this discount could cover.
        if (depegArmed(depeg, blockNumber) || depeg.hits.length > 0) {
          const slackWad = feeSlackWad(net, stableMinNetUsdc, cand.size);
          const targetWad = rateWad + slackWad;
          const eta = minutesToFeeWad(
            rateWad,
            targetWad,
            DEPEG_ETA_CAP_MINUTES,
          );
          // A null ETA is ambiguous: the crossing is truly unreachable when
          // the break-even target sits under the 0.5% fee floor; otherwise
          // decay reaches it eventually, just beyond the search cap — label
          // that ">cap", not "never".
          const etaLabel =
            eta !== null
              ? eta.toString()
              : targetWad < REDEMPTION_FEE_FLOOR_WAD
                ? "never"
                : `>${DEPEG_ETA_CAP_MINUTES.toString()}`;
          logLine({
            event: "depeg-watch",
            block: blockNumber.toString(),
            leg: "eusd-redeem",
            hits: depeg.hits.length,
            armed: depegArmed(depeg, blockNumber) ? 1 : 0,
            rateBps: (rateWad / 10n ** 14n).toString(),
            slackBps: (slackWad / 10n ** 14n).toString(),
            etaMinutes: etaLabel,
          });
        }
        break;
      }
      // The persist gate: an unarmed block needs a deep enough net to justify
      // an atomic shot (a revert only burns gas); anything shallower waits for
      // the discount to prove itself across K-of-M blocks.
      if (
        !depegArmed(depeg, blockNumber) &&
        net < atomicDeepNetUsdc
      ) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem",
          reason: "depeg-unarmed",
          sizeUnits: cand.size.toString(),
          netUnits: net.toString(),
          hits: depeg.hits.length,
          deepNetUnits: atomicDeepNetUsdc.toString(),
        });
        break;
      }
      const finalArgs = runArgs(gasUsdc + stableMinNetUsdc);
      try {
        await pc.simulateContract({
          account,
          address: atomicAddr,
          abi: atomicRedeemAbi,
          functionName: "run",
          args: finalArgs,
        });
      } catch (err) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem",
          reason: "simulate-fail",
          sizeUnits: cand.size.toString(),
          profitUnits: cand.profit.toString(),
          error: String(err).slice(0, 300),
        });
        continue;
      }
      plans.push({
        leg: "eusd-redeem",
        c: cand,
        data: encodeFunctionData({
          abi: atomicRedeemAbi,
          functionName: "run",
          args: finalArgs,
        }),
        gas,
        gasUsdc,
        net,
      });
      break;
    }
    return plans;
  }

  // ---- eUSD mint->sell arb leg ---------------------------------------------
  // The redemption loop run backwards: when the eUSD/USDC pool pays over $1
  // per eUSD net of its swap fee, draw eUSD at par through openTrove against
  // WETH collateral and sell the draw into the pool. One in-flight bundle —
  // [WETH.withdraw, openTrove, pool.exchange] — sent as sequential EOA txs
  // (ArbExecutor cannot forward msg.value, so this leg cannot ride the
  // executor). Gross is the sell's over-par proceeds; costs are the
  // one-time borrowing fee inside the booked debt (priced via
  // getBorrowingFeeWithDecay) and the three legs' gas. The Trove stays open
  // unless EUSD_MINT_CLOSE_TROVE=1 and the owner's eUSD covers the net debt.
  async function evalMintPlan(
    blockNumber: bigint,
    maxFeePerGas: bigint,
    needs: Map<string, ApproveNeed>,
  ): Promise<MintPlan[]> {
    const plans: MintPlan[] = [];
    if (!eusdMintEnabled) return plans;
    const borrowerOps = stableCfg.borrowerOperations as Address;
    const sortedTroves = stableCfg.sortedTroves as Address;
    const weth = wethToken as Address;
    if (blockNumber < mintCooldownUntil) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-mint",
        reason: "cooldown",
        until: mintCooldownUntil.toString(),
      });
      return plans;
    }
    // Const snapshot for the quote-wave closure (same TS narrowing caveat as
    // the redeem leg's premiumBps).
    const spec0 = [
      readSpec({
        address: stableCfg.priceFeed,
        abi: liquityPriceFeedAbi,
        functionName: "fetchPrice",
      }),
      readSpec({
        address: stableCfg.troveManager,
        abi: troveManagerViewAbi,
        functionName: "getEntireDebtAndColl",
        args: [account.address],
      }),
      readSpec({
        address: weth,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [account.address],
      }),
      readSpec({
        address: stableCfg.eusd,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [account.address],
      }),
      readSpec({
        address: stableCfg.eusd,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account.address, stableCfg.eusdPool],
      }),
    ];
    if (mintMcrWad === null) {
      spec0.push(
        readSpec({
          address: stableCfg.troveManager,
          abi: troveManagerViewAbi,
          functionName: "MCR",
        }),
        readSpec({
          address: stableCfg.troveManager,
          abi: troveManagerViewAbi,
          functionName: "LUSD_GAS_COMPENSATION",
        }),
      );
    }
    const w0 = await runSpecs(pc, spec0, evalBatchReads);
    const headErr = w0.find((o) => !o.ok);
    if (headErr) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-mint",
        reason: "read-error",
        error: String(headErr.ok ? "" : headErr.err).slice(0, 300),
      });
      return plans;
    }
    const [priceWad, debtAndColl, wethWei, eusdWei, eusdAllowance] = w0
      .slice(0, 5)
      .map((o) => (o as { ok: true; value: unknown }).value);
    if (mintMcrWad === null) {
      mintMcrWad = (w0[5] as { ok: true; value: unknown }).value as bigint;
      mintGasCompWei = (w0[6] as { ok: true; value: unknown }).value as bigint;
      logLine({
        event: "stable-config",
        leg: "eusd-mint",
        borrowerOps,
        sortedTroves,
        mcrBps: (mintMcrWad / 10n ** 14n).toString(),
        gasCompWei: mintGasCompWei.toString(),
      });
    }
    const gasCompWei = mintGasCompWei as bigint;
    const mcrWad = mintMcrWad as bigint;
    const troveDebtWei = (debtAndColl as readonly bigint[])[0];
    const openTroves = troveDebtWei > 0n ? 1 : 0;

    // Close path (EUSD_MINT_CLOSE_TROVE): the trove's net debt is its booked
    // debt minus the gas compensation reserve. It only goes out when the
    // owner already holds enough eUSD to repay — buying eUSD back to close
    // would spend the premium the open leg just captured.
    if (openTroves > 0 && eusdMintCloseTrove) {
      const netDebtWei = troveDebtWei - gasCompWei;
      if ((eusdWei as bigint) >= netDebtWei && netDebtWei > 0n) {
        const closeData = encodeFunctionData({
          abi: borrowerOperationsAbi,
          functionName: "closeTrove",
          args: [],
        });
        let gas: bigint;
        try {
          gas =
            ((await pc.estimateGas({
              account: account.address,
              to: borrowerOps,
              data: closeData,
            })) *
              130n) /
            100n;
        } catch (err) {
          logLine({
            event: "stable-skip",
            block: blockNumber.toString(),
            leg: "eusd-mint-close",
            reason: "simulate-fail",
            error: String(err).slice(0, 300),
          });
          return plans;
        }
        const gasUsdc = (gas * maxFeePerGas * ethUsd * 1_000_000n) / 10n ** 18n;
        plans.push({
          leg: "eusd-mint-close",
          c: null,
          steps: [{ to: borrowerOps, data: closeData, value: 0n, gas }],
          gas,
          gasUsdc,
          net: -gasUsdc,
        });
        return plans;
      }
    }
    if (openTroves >= eusdMintMaxTroves) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-mint",
        reason: "trove-open",
        debtWei: troveDebtWei.toString(),
      });
      return plans;
    }

    // Size: the draw is capped by EUSD_MINT_MAX_USD and by what the owner's
    // WETH collateralizes at MCR x EUSD_MINT_TARGET_ICR_BPS. The borrowing
    // fee is linear in the draw, so a fee-free cap sizes the quote and the
    // fee read on it prices the exact cap.
    const preCapWei = maxDebtForCollWei(
      wethWei as bigint,
      priceWad as bigint,
      mcrWad,
      eusdMintTargetIcrBps,
      gasCompWei,
      0n,
    );
    const preDebtWei =
      eusdMintMaxUsdWei < preCapWei ? eusdMintMaxUsdWei : preCapWei;
    if (preDebtWei <= 0n) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-mint",
        reason: "no-weth",
        wethWei: (wethWei as bigint).toString(),
      });
      return plans;
    }
    const w1 = await runSpecs(
      pc,
      [
        readSpec({
          address: stableCfg.troveManager,
          abi: troveManagerViewAbi,
          functionName: "getBorrowingFeeWithDecay",
          args: [preDebtWei],
        }),
        stableQuoteSpec(
          stableCfg.eusdPool,
          stableCfg.eusdIndex,
          stableCfg.usdcIndex,
          preDebtWei,
        ),
      ],
      evalBatchReads,
    );
    const [feeOut, preQuoteOut] = w1;
    if (!feeOut.ok) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-mint",
        reason: "fee-read-error",
        error: String(feeOut.err).slice(0, 300),
      });
      return plans;
    }
    const preFeeWad = feeOut.value as bigint;
    const preFeeRateWad = (preFeeWad * WAD) / preDebtWei;

    // Final draw: the fee-inclusive collateral cap (fee is linear in the
    // draw, so the pre-read rate sizes it) against the USD ceiling. Only the
    // SIZED draw gets quoted and gated — a quote for a different size prices
    // a sale this wallet will never make.
    const capByColl = maxDebtForCollWei(
      wethWei as bigint,
      priceWad as bigint,
      mcrWad,
      eusdMintTargetIcrBps,
      gasCompWei,
      preFeeRateWad,
    );
    const debtEusdWei =
      eusdMintMaxUsdWei < capByColl ? eusdMintMaxUsdWei : capByColl;
    if (debtEusdWei <= 0n) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-mint",
        reason: "no-weth",
        wethWei: (wethWei as bigint).toString(),
        maxUsdWei: eusdMintMaxUsdWei.toString(),
        preDebtWei: preDebtWei.toString(),
      });
      return plans;
    }

    // Quote and re-measure the fee at the FINAL draw when it differs from the
    // pre-size (collateral bound bit): the pre-quote is stale for a smaller
    // sale and the fee changes with the draw.
    let usdcOut: bigint;
    let feeWad: bigint;
    if (debtEusdWei === preDebtWei) {
      feeWad = preFeeWad;
      if (!preQuoteOut.ok) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-mint",
          reason: "quote-error",
          error: String(preQuoteOut.err).slice(0, 300),
        });
        return plans;
      }
      usdcOut = preQuoteOut.value as bigint;
    } else {
      const o = await runSpecs(
        pc,
        [
          readSpec({
            address: stableCfg.troveManager,
            abi: troveManagerViewAbi,
            functionName: "getBorrowingFeeWithDecay",
            args: [debtEusdWei],
          }),
          stableQuoteSpec(
            stableCfg.eusdPool,
            stableCfg.eusdIndex,
            stableCfg.usdcIndex,
            debtEusdWei,
          ),
        ],
        evalBatchReads,
      );
      if (!o[1].ok) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-mint",
          reason: "quote-error",
          error: String(o[1].ok ? "" : o[1].err).slice(0, 300),
        });
        return plans;
      }
      usdcOut = o[1].value as bigint;
      if (!o[0].ok) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-mint",
          reason: "fee-read-error",
          error: String(o[0].ok ? "" : o[0].err).slice(0, 300),
        });
        return plans;
      }
      feeWad = o[0].value as bigint;
    }

    // The measured borrowing fee must pass the same bound openTrove will
    // enforce on-chain — checking it here keeps a high-fee block from landing
    // the WETH withdraw and dying at the open.
    const feeRateWad = (feeWad * WAD) / debtEusdWei;
    if (feeRateWad * BPS > eusdMintMaxFeeBps * WAD) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-mint",
        reason: "fee-over-max",
        debtWei: debtEusdWei.toString(),
        feeBps: ((feeRateWad * BPS) / WAD).toString(),
        maxFeeBps: eusdMintMaxFeeBps.toString(),
      });
      return plans;
    }

    const v0 = mintGateVerdict({
      debtEusdWei,
      feeWad,
      gasCompWei,
      ethPriceWad: priceWad as bigint,
      mcrWad,
      safetyBps: eusdMintTargetIcrBps,
      usdcOut,
      minBps: eusdMintMinBps,
    });
    if (!v0.fire) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-mint",
        reason: v0.reason,
        wethWei: (wethWei as bigint).toString(),
        maxUsdWei: eusdMintMaxUsdWei.toString(),
        debtWei: debtEusdWei.toString(),
        premiumBps: mintPremiumBps(usdcOut, debtEusdWei).toString(),
      });
      return plans;
    }
    // Economic profit, not just the sell's over-par proceeds: repaying the
    // trove costs the draw PLUS the borrowing fee, and the fee's eUSD must be
    // bought back at the same premium the draw sold at.
    const feeUsdc = (feeWad * usdcOut) / debtEusdWei;
    // The collateral-capped size was solved against the truncated pre-size fee
    // rate, and collForCompositeWei rounds up — its requirement can land a few
    // wei past the wallet's WETH, which would revert the withdraw. Clamp to
    // the balance: the target ICR is a margin over the ~110% MCR the contract
    // enforces, so sitting a wei under target costs nothing.
    const collWei =
      v0.collWei > (wethWei as bigint) ? (wethWei as bigint) : v0.collWei;
    // Clamping is only safe while the target ICR carries margin: with the
    // target set at MCR itself, the wei-scale overshoot above would leave the
    // trove a hair UNDER MCR — the withdraw lands and openTrove reverts,
    // stranding the collateral as ETH. Verify the hard bound exactly.
    if (collWei * (priceWad as bigint) < v0.compositeWei * mcrWad) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-mint",
        reason: "under-mcr",
        wethWei: (wethWei as bigint).toString(),
        collWei: collWei.toString(),
        compositeWei: v0.compositeWei.toString(),
      });
      return plans;
    }
    const cand: MintCand = {
      debtEusdWei,
      compositeWei: v0.compositeWei,
      collWei,
      usdcOut,
      premiumBps: mintPremiumBps(usdcOut, debtEusdWei),
      profit: usdcOut - debtEusdWei / EUSD_PER_USDC - feeUsdc,
    };
    logLine({
      event: "stable-quote",
      block: blockNumber.toString(),
      leg: "eusd-mint",
      debtWei: cand.debtEusdWei.toString(),
      compositeWei: cand.compositeWei.toString(),
      collWei: cand.collWei.toString(),
      premiumBps: cand.premiumBps.toString(),
      usdcOut: usdcOut.toString(),
      profitUnits: cand.profit.toString(),
    });

    if ((eusdAllowance as bigint) < cand.debtEusdWei) {
      mergeApproveNeed(needs, {
        token: stableCfg.eusd,
        spender: stableCfg.eusdPool,
        amount: eusdMintMaxUsdWei * approvalRounds,
        label: "eUSD",
        edgeUsd8: cand.profit * USD8_PER_USDC,
      });
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-mint",
        reason: "allowance",
        debtWei: cand.debtEusdWei.toString(),
        allowanceWei: (eusdAllowance as bigint).toString(),
        hint: "EOA->pool eUSD grant short — an idle block renews it via approve-topup",
      });
      return plans;
    }

    // Insert hints on the COMPOSITE debt — the number the sorted list ranks
    // (same (0,0) seed the sdk adapter uses; a miss only costs extra walk gas).
    const nicr = nicrWei(cand.collWei, cand.compositeWei);
    const hintOut = await runSpecs(
      pc,
      [
        readSpec({
          address: sortedTroves,
          abi: sortedTrovesViewAbi,
          functionName: "findInsertPosition",
          args: [nicr, zeroAddress, zeroAddress],
        }),
      ],
      evalBatchReads,
    );
    if (!hintOut[0].ok) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-mint",
        reason: "hint-read-error",
        error: String(hintOut[0].ok ? "" : hintOut[0].err).slice(0, 300),
      });
      return plans;
    }
    const [upperHint, lowerHint] = (
      hintOut[0] as { ok: true; value: unknown }
    ).value as readonly [Address, Address];

    const stepsData: { to: Address; data: Hex; value: bigint }[] = [
      {
        to: weth,
        data: encodeFunctionData({
          abi: wethWithdrawAbi,
          functionName: "withdraw",
          args: [cand.collWei],
        }),
        value: 0n,
      },
      {
        to: borrowerOps,
        data: encodeFunctionData({
          abi: borrowerOperationsAbi,
          functionName: "openTrove",
          args: [
            (eusdMintMaxFeeBps * WAD) / BPS,
            cand.debtEusdWei,
            upperHint,
            lowerHint,
          ],
        }),
        value: cand.collWei,
      },
      {
        to: stableCfg.eusdPool,
        data: encodeFunctionData({
          abi: curveStableAbi,
          functionName: "exchange",
          args: [
            BigInt(stableCfg.eusdIndex),
            BigInt(stableCfg.usdcIndex),
            cand.debtEusdWei,
            eusdMinDy(cand.usdcOut, eusdMintSlippageBps),
          ],
        }),
        value: 0n,
      },
    ];
    // Only the withdraw can be estimated against live state — openTrove needs
    // the unwrapped ETH and the exchange needs the minted eUSD, so later
    // steps take the fixed EUSD_MINT_*_GAS bounds (also the send's gas limit).
    const steps: MintStep[] = [];
    let gasTotal = 0n;
    for (const [i, s] of stepsData.entries()) {
      if (i === 0) {
        try {
          const g = await pc.estimateGas({
            account: account.address,
            to: s.to,
            data: s.data,
            value: s.value,
          });
          const gas = (g * 130n) / 100n;
          gasTotal += gas;
          steps.push({ ...s, gas });
        } catch (err) {
          logLine({
            event: "stable-skip",
            block: blockNumber.toString(),
            leg: "eusd-mint",
            reason: "simulate-fail",
            debtWei: cand.debtEusdWei.toString(),
            error: `step-0 ${String(err).slice(0, 300)}`,
          });
          return plans;
        }
      } else {
        const gas = i === 1 ? eusdMintOpenGas : eusdMintSellGas;
        gasTotal += gas;
        steps.push({ ...s, gas });
      }
    }
    if (gasTotal > 10_000_000n) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-mint",
        reason: "gas-over-budget",
        gas: gasTotal.toString(),
      });
      return plans;
    }
    const gasUsdc =
      (gasTotal * maxFeePerGas * ethUsd * 1_000_000n) / 10n ** 18n;
    const net = cand.profit - gasUsdc;
    if (net < stableMinNetUsdc) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-mint",
        reason: "skip-net",
        debtWei: cand.debtEusdWei.toString(),
        grossUnits: cand.profit.toString(),
        gasUsdc: gasUsdc.toString(),
        netUnits: net.toString(),
      });
      return plans;
    }
    plans.push({
      leg: "eusd-mint",
      c: cand,
      steps,
      gas: gasTotal,
      gasUsdc,
      net,
    });
    return plans;
  }

  // ---- eUSD slow (non-atomic) redemption leg -------------------------------
  // Same pool -> helper -> unwind loop as eusd-redeem, spread over sequential
  // EOA txs: this eval quotes the buy and forecasts follow-up cost (redeem +
  // wrap + unwind) out of the measured SLOW_*_GAS budget, then the landed
  // position drives advanceSlow() at the top of every later block. No flash
  // principal — the EOA's own USDC buys the discounted eUSD, so gross is
  // unwindOut - size and entry protection is the pool exchange's min_dy; the
  // residual risk is the redemption/unwind quotes drifting while the 2-3 tx
  // sequence is in flight (the operator buyback tail gives ~10 blocks).
  async function evalSlowEntry(
    blockNumber: bigint,
    ownerUsdc: bigint,
    maxFeePerGas: bigint,
    approveNeeds: Map<string, ApproveNeed>,
  ): Promise<SlowPlan[]> {
    const plans: SlowPlan[] = [];
    if (!slowEnabled || slow.phase !== "idle") return plans;
    if (blockNumber < slow.cooldownUntil) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-redeem-slow",
        reason: "cooldown",
        until: slow.cooldownUntil.toString(),
      });
      return plans;
    }
    const wethUnwind = wethMarket?.venues.find(
      (v) => v.kind === "curveTwocrypto",
    );
    if (!wethUnwind || wethUnwind.kind !== "curveTwocrypto") return plans;
    // The atomic sibling consumed this same discount — defer rather than chase
    // a stale quote on eUSD inventory it already redeemed.
    if (
      lastAtomicBlock !== null &&
      slowDefersToAtomic(blockNumber, lastAtomicBlock, slowDeferBlocks)
    ) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-redeem-slow",
        reason: "defer-atomic",
        lastAtomicBlock: lastAtomicBlock.toString(),
      });
      return plans;
    }

    // One request: the four header reads plus every configured size's buy
    // quote (the same wave the atomic leg runs — this leg's own filter set
    // applies to the results below).
    const w1 = await runSpecs(
      pc,
      [
        readSpec({
          address: stableCfg.troveManager,
          abi: troveManagerViewAbi,
          functionName: "getRedemptionRateWithDecay",
        }),
        readSpec({
          address: stableCfg.priceFeed,
          abi: liquityPriceFeedAbi,
          functionName: "fetchPrice",
        }),
        readSpec({
          address: stableCfg.eusd,
          abi: erc20Abi,
          functionName: "totalSupply",
        }),
        readSpec({
          address: stableCfg.eusd,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [stableCfg.eusdPool],
        }),
        ...slowSizes.map((size) =>
          stableQuoteSpec(
            stableCfg.eusdPool,
            stableCfg.usdcIndex,
            stableCfg.eusdIndex,
            size,
          ),
        ),
      ],
      evalBatchReads,
    );
    const headErr = w1.slice(0, 4).find((o) => !o.ok);
    if (headErr) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-redeem-slow",
        reason: "read-error",
        error: String(headErr.ok ? "" : headErr.err).slice(0, 300),
      });
      return plans;
    }
    const [rateWad, priceWad, supplyWei, poolEusdWei] = w1
      .slice(0, 4)
      .map((o) => (o as { ok: true; value: unknown }).value as bigint);
    const buyOuts = w1.slice(4);

    // Size bounds: pool eUSD share (same convention as the atomic path) and the
    // EOA's own USDC — the slow principal is a real balance, not flash-borrowed.
    const shareCapUsdc = (poolEusdWei * redeemPoolShareBps) / BPS / 10n ** 12n;
    const capUsdc =
      slowMaxUsdc < shareCapUsdc
        ? slowMaxUsdc < ownerUsdc
          ? slowMaxUsdc
          : ownerUsdc
        : shareCapUsdc < ownerUsdc
          ? shareCapUsdc
          : ownerUsdc;
    const sizes = slowSizes.filter((s) => s <= capUsdc);
    if (sizes.length === 0) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-redeem-slow",
        reason: "no-size",
        poolEusdWei: poolEusdWei.toString(),
        ownerUsdc: ownerUsdc.toString(),
      });
      return plans;
    }

    // Quote-errors, the eUSD cap, and the discount gate in size order — the
    // same events the serial loops emitted.
    const buys = slowSizes.map((size, i) => {
      if (size > capUsdc) return null;
      const o = buyOuts[i];
      if (!o.ok) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem-slow",
          reason: "quote-error",
          sizeUnits: size.toString(),
          error: String(o.err).slice(0, 300),
        });
        return null;
      }
      return { size, eusdOut: o.value as bigint };
    });
    // Same persist-detector feed as the atomic leg: every successful quote
    // feeds and the smallest size wins the block's sample, so the recorded
    // discount is identical whichever leg's quotes land first.
    for (const b of buys) {
      if (!b) continue;
      depegObserve(
        depeg,
        blockNumber,
        eusdDiscountBps(b.eusdOut, b.size),
        b.size,
      );
    }
    // The slow leg commits real principal across 2-3 sequential txs, so it
    // only enters on a confirmed persistent depeg — no deep-quote override;
    // unarmed blocks stop before the unwind quote wave entirely.
    if (!depegArmed(depeg, blockNumber)) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-redeem-slow",
        reason: "depeg-unarmed",
        hits: depeg.hits.length,
      });
      return plans;
    }
    const unwindFor: {
      b: { size: bigint; eusdOut: bigint };
      discBps: bigint;
      feeWad: bigint;
      ethWei: bigint;
    }[] = [];
    for (const b of buys) {
      if (!b) continue;
      if (b.eusdOut > eusdMaxUnits) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem-slow",
          reason: "over-eusd-cap",
          sizeUnits: b.size.toString(),
          eusdOut: b.eusdOut.toString(),
          capUnits: eusdMaxUnits.toString(),
        });
        continue;
      }
      const discBps = eusdDiscountBps(b.eusdOut, b.size);
      if (discBps < slowEntryMinBps) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem-slow",
          reason: "below-discount",
          sizeUnits: b.size.toString(),
          discBps: discBps.toString(),
        });
        continue;
      }
      const feeWad = redeemFeeWad(rateWad, b.eusdOut, supplyWei);
      unwindFor.push({
        b,
        discBps,
        feeWad,
        ethWei: redeemEthWei(b.eusdOut, feeWad, priceWad),
      });
    }
    const unwindOuts = await runSpecs(
      pc,
      unwindFor.map((u) =>
        readSpec({
          address: wethUnwind.pool,
          abi: curveTwocryptoAbi,
          functionName: "get_dy",
          args: [
            BigInt(wethUnwind.baseIndex),
            BigInt(wethUnwind.usdcIndex),
            u.ethWei,
          ],
        }),
      ),
      evalBatchReads,
    );
    const cands: SlowCand[] = [];
    unwindFor.forEach((u, i) => {
      const b = u.b;
      const o = unwindOuts[i];
      if (!o.ok) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem-slow",
          reason: "unwind-quote-error",
          sizeUnits: b.size.toString(),
          error: String(o.err).slice(0, 300),
        });
        return;
      }
      const unwindOut = o.value as bigint;
      const gross = unwindOut - b.size;
      cands.push({
        size: b.size,
        eusdOut: b.eusdOut,
        feeWad: u.feeWad,
        ethWei: u.ethWei,
        unwindOut,
        gross,
        discBps: u.discBps,
      });
      logLine({
        event: "stable-quote",
        block: blockNumber.toString(),
        leg: "eusd-redeem-slow",
        sizeUnits: b.size.toString(),
        eusdOut: b.eusdOut.toString(),
        discBps: u.discBps.toString(),
        feeBps: (u.feeWad / 10n ** 14n).toString(),
        unwindOut: unwindOut.toString(),
        grossUnits: gross.toString(),
      });
    });
    const ordered = cands
      .filter((c) => c.gross > 0n)
      .sort((a, b) => (a.gross > b.gross ? -1 : a.gross < b.gross ? 1 : 0));
    if (ordered.length === 0) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-redeem-slow",
        reason: cands.length === 0 ? "no-quotes" : "no-positive-quote",
        bestGrossUnits: cands
          .reduce((m, c) => (c.gross > m.gross ? c : m), cands[0])
          ?.gross.toString(),
      });
      return plans;
    }

    // Same two-phase gate as the atomic path: estimate the buy tx, fold in the
    // forecast follow-up gas, then simulate the exchange. The plan kept is the
    // argmax NET over every candidate that passes — sizes are tried
    // largest-gross-first, but per-size gas can differ, so a later smaller
    // size can still win on net.
    let best: SlowPlan | null = null;
    for (const cand of ordered) {
      const exchangeArgs = [
        BigInt(stableCfg.usdcIndex),
        BigInt(stableCfg.eusdIndex),
        cand.size,
        eusdMinDy(cand.eusdOut, redeemSlippageBps),
      ] as const;
      const data = encodeFunctionData({
        abi: curveStableAbi,
        functionName: "exchange",
        args: exchangeArgs,
      });
      let gas: bigint;
      try {
        gas =
          ((await pc.estimateGas({
            account: account.address,
            to: stableCfg.eusdPool,
            data,
          })) *
            130n) /
          100n;
      } catch (err) {
        // A short EOA->pool allowance is the expected failure — register the
        // bounded grant so an idle block renews it via approve-topup.
        let allowance: bigint | null = null;
        try {
          allowance = await pc.readContract({
            address: segment.usdc,
            abi: erc20Abi,
            functionName: "allowance",
            args: [account.address, stableCfg.eusdPool],
          });
        } catch {
          // fall through — the estimate error stands alone in the log
        }
        if (allowance !== null && allowance < cand.size) {
          mergeApproveNeed(approveNeeds, {
            token: segment.usdc,
            spender: stableCfg.eusdPool,
            amount: slowMaxUsdc * approvalRounds,
            label: "USDC",
            edgeUsd8: cand.gross * USD8_PER_USDC,
          });
          logLine({
            event: "stable-skip",
            block: blockNumber.toString(),
            leg: "eusd-redeem-slow",
            reason: "allowance",
            sizeUnits: cand.size.toString(),
            allowanceUnits: allowance.toString(),
            hint: "EOA->pool USDC grant short — an idle block renews it via approve-topup",
          });
        } else {
          logLine({
            event: "stable-skip",
            block: blockNumber.toString(),
            leg: "eusd-redeem-slow",
            reason: "simulate-fail",
            sizeUnits: cand.size.toString(),
            grossUnits: cand.gross.toString(),
            error: String(err).slice(0, 300),
          });
        }
        continue;
      }
      if (gas > 10_000_000n) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem-slow",
          reason: "gas-over-budget",
          gas: gas.toString(),
        });
        continue;
      }
      // All-phase gas: the measured buy estimate plus the forecast follow-ups.
      const gasUsdc = gasWeiToUsdc6(gas + slowFollowGas, maxFeePerGas, ethUsd);
      const net = cand.gross - gasUsdc;
      if (net < stableMinNetUsdc) {
        adaptive.recordSkipNet(blockNumber, net * USD8_PER_USDC);
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem-slow",
          reason: "skip-net",
          sizeUnits: cand.size.toString(),
          grossUnits: cand.gross.toString(),
          gasUsdc: gasUsdc.toString(),
          netUnits: net.toString(),
        });
        continue;
      }
      try {
        await pc.simulateContract({
          account,
          address: stableCfg.eusdPool,
          abi: curveStableAbi,
          functionName: "exchange",
          args: exchangeArgs,
        });
      } catch (err) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem-slow",
          reason: "simulate-fail",
          sizeUnits: cand.size.toString(),
          grossUnits: cand.gross.toString(),
          error: String(err).slice(0, 300),
        });
        continue;
      }
      if (!best || net > best.net) {
        best = {
          leg: "eusd-redeem-slow",
          c: cand,
          data,
          gas,
          gasUsdc,
          net,
        };
      }
    }
    if (best) plans.push(best);
    return plans;
  }

  // Advance a pending slow position one step per block. Returns true when the
  // block's tx slot is spoken for (a send went out); false lets the normal
  // scan compete. Each phase first satisfies its own precondition (allowance,
  // ETH balance) with a dedicated tx, so the sequence tolerates restarts and
  // partial grants. Failures count against EUSD_SLOW_MAX_ATTEMPTS; a saturated
  // phase then parks for EUSD_SLOW_DEFER_BLOCKS and retries once per window —
  // the position never drops to idle with value still held, so fresh entries
  // can never stack behind an unexited eUSD balance.
  async function advanceSlow(
    blockNumber: bigint,
    baseFeePerGas: bigint | null,
  ): Promise<boolean> {
    const fees = feeFields(baseFeePerGas);
    // A saturated phase is parked, not closed: the position keeps its phase
    // (so entries stay blocked — fresh buys must never stack behind an
    // unexited eUSD balance) and cools down, then each window gets exactly one
    // retry since attempts stay saturated. A transient failure (a Liquity
    // redemption pause, a baseFee spike) self-heals without a restart.
    const giveUp = (detail: string): void => {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-redeem-slow",
        phase: slow.phase,
        reason: "give-up",
        detail,
        attempts: slow.attempts,
        cooldownUntil: (blockNumber + slowDeferBlocks).toString(),
      });
      slow.cooldownUntil = blockNumber + slowDeferBlocks;
    };
    if (blockNumber < slow.cooldownUntil) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-redeem-slow",
        phase: slow.phase,
        reason: "phase-cooldown",
        until: slow.cooldownUntil.toString(),
      });
      return false;
    }
    // A failed estimate/send does not consume the slot — another leg may still
    // trade this block; the position simply retries next block.
    const fail = (reason: string, err?: unknown): boolean => {
      slow.attempts += 1;
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "eusd-redeem-slow",
        phase: slow.phase,
        reason,
        attempts: slow.attempts,
        error: err ? String(err).slice(0, 300) : undefined,
      });
      if (slow.attempts >= slowMaxAttempts) giveUp(reason);
      return false;
    };
    const sendApprove = async (
      token: Address,
      spender: Address,
      amount: bigint,
      label: string,
      phase: string,
    ): Promise<boolean> => {
      try {
        const hash = await writeTx({
          address: token,
          abi: erc20Abi,
          functionName: "approve",
          args: [spender, amount],
          ...fees,
        });
        const rc = await waitForReceiptUncapped(receiptPc, { hash });
        logLine({
          event: "stable-approve",
          block: blockNumber.toString(),
          leg: "eusd-redeem-slow",
          phase,
          token,
          spender,
          label,
          amountUnits: amount.toString(),
          tx: hash,
          status: rc.status,
        });
        if (rc.status !== "success") return fail("approve-reverted");
        return true;
      } catch (err) {
        return fail("approve-send-error", err);
      }
    };

    if (slow.phase === "bought") {
      // Refresh the held balance — the pool fill can exceed the modeled
      // eusdOut, and restart resumes enter here with an unknown fill.
      let eusdHeld: bigint;
      try {
        eusdHeld = await pc.readContract({
          address: stableCfg.eusd,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [account.address],
        });
      } catch (err) {
        return fail("balance-read-error", err);
      }
      if (eusdHeld === 0n) {
        // Nothing to redeem (e.g. manually moved): close out the journal.
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "eusd-redeem-slow",
          phase: "bought",
          reason: "nothing-held",
        });
        slow.phase = "idle";
        slow.attempts = 0;
        slow.cooldownUntil = 0n;
        return false;
      }
      slow.eusdHeld = eusdHeld;
      // The helper pulls eUSD via transferFrom — the bounded grant may have
      // been spent by the last cycle; renew it with this block's slot.
      let eusdAllowance: bigint;
      try {
        eusdAllowance = await pc.readContract({
          address: stableCfg.eusd,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account.address, stableCfg.redemptionHelper],
        });
      } catch (err) {
        return fail("allowance-read-error", err);
      }
      if (eusdAllowance < eusdHeld) {
        const bound = slowMaxUsdc * 10n ** 12n * approvalRounds;
        return sendApprove(
          stableCfg.eusd,
          stableCfg.redemptionHelper,
          bound > eusdHeld ? bound : eusdHeld,
          "eUSD",
          "redeem",
        );
      }
      // Fee bound from a fresh read — baseRate decays between blocks.
      let maxFeeWad: bigint;
      try {
        const [rateWad, supplyWei] = await Promise.all([
          pc.readContract({
            address: stableCfg.troveManager,
            abi: troveManagerViewAbi,
            functionName: "getRedemptionRateWithDecay",
          }),
          pc.readContract({
            address: stableCfg.eusd,
            abi: erc20Abi,
            functionName: "totalSupply",
          }),
        ]);
        maxFeeWad = redeemMaxFeeWad(rateWad, eusdHeld, supplyWei);
      } catch (err) {
        return fail("fee-read-error", err);
      }
      const data = encodeFunctionData({
        abi: redemptionHelperAbi,
        functionName: "redeem",
        args: [eusdHeld, maxFeeWad, redeemMaxIter],
      });
      let gas: bigint;
      try {
        gas =
          ((await pc.estimateGas({
            account: account.address,
            to: stableCfg.redemptionHelper,
            data,
          })) *
            130n) /
          100n;
      } catch (err) {
        return fail("redeem-estimate-fail", err);
      }
      if (gas > 10_000_000n) {
        return fail("gas-over-budget", gas);
      }
      let hash: Hex;
      try {
        hash = await sendTx({
          to: stableCfg.redemptionHelper,
          data,
          gas,
          ...fees,
        });
      } catch (err) {
        return fail("redeem-send-fail", err);
      }
      recordLeg(hash, blockNumber, { EUSD: eusdHeld });
      logLine({
        event: "stable-sent",
        block: blockNumber.toString(),
        leg: "eusd-redeem-slow",
        phase: "redeem",
        eusdWei: eusdHeld.toString(),
        tx: hash,
      });
      let rc;
      try {
        rc = await waitForReceiptUncapped(receiptPc, { hash });
      } catch (err) {
        return fail("redeem-receipt-fail", err);
      }
      settleLeg(hash, blockNumber);
      // The exact ETH payout from the helper's Redeemed event — it caps the
      // wrap amount so operational ETH is never touched.
      let ethOut = 0n;
      for (const log of rc.logs) {
        try {
          const ev = decodeEventLog({
            abi: redemptionHelperAbi,
            data: log.data,
            topics: log.topics,
          });
          if (ev.eventName === "Redeemed") {
            ethOut = (ev.args as { ethOut: bigint }).ethOut;
            break;
          }
        } catch {
          // other contracts' logs in the same receipt — skip
        }
      }
      // The slow round trip's expected net sits on the entry row; follow-up
      // phases reconcile with expected=0 so summed rows stay honest. Native
      // ETH carries no event, so the decoded Redeemed payout is passed in as
      // a synthetic delta and eUSD is marked per-SPENT unit at what this
      // redeem paid — the row nets to ~0-gas instead of inventing a lost
      // spend (or invented profit when the spend was partial).
      await reconcileSend({
        kind: "slow",
        tx: hash,
        receipt: rc,
        expectedUsd8: 0n,
        blockNumber,
        detail: { leg: "eusd-redeem-slow", phase: "redeem" },
        extraDeltas: [[NATIVE_TOKEN, ethOut]],
        redeem: { eusd: stableCfg.eusd, ethOut },
      });
      if (rc.status !== "success") {
        logLine({
          event: "stable-reverted",
          leg: "eusd-redeem-slow",
          phase: "redeem",
          tx: hash,
          gasUsed: rc.gasUsed.toString(),
        });
        return fail("redeem-reverted");
      }
      logLine({
        event: "stable-landed",
        leg: "eusd-redeem-slow",
        phase: "redeem",
        tx: hash,
        gasUsed: rc.gasUsed.toString(),
        ethWei: ethOut.toString(),
      });
      slow = {
        ...slow,
        phase: "redeemed",
        eusdHeld: 0n,
        // A parsed payout of 0 keeps the entry-time model as the wrap bound —
        // never fall through to wrapping the EOA's whole ETH balance.
        ethExpected: ethOut > 0n ? ethOut : slow.ethExpected,
        wrappedWei: 0n,
        attempts: 0,
      };
      return true;
    }

    // phase === "redeemed": wrap the ETH payout, then unwind WETH -> USDC.
    const wethUnwind = wethMarket?.venues.find(
      (v) => v.kind === "curveTwocrypto",
    );
    if (!wethToken || !wethUnwind || wethUnwind.kind !== "curveTwocrypto") {
      giveUp("no-unwind-venue");
      return false;
    }
    if (slow.wrappedWei === 0n) {
      let ethBal: bigint;
      try {
        ethBal = await pc.getBalance({ address: account.address });
      } catch (err) {
        return fail("eth-balance-error", err);
      }
      // Cap the wrap at the payout the Redeemed event (or the entry model)
      // reported; keep the gas reserve untouched. The deposit's own gas comes
      // out of the reserve. Without an expected bound we cannot tell leg ETH
      // from operational inventory, so we do not wrap at all.
      const spendable = ethBal - SLOW_GAS_RESERVE_WEI;
      if (spendable <= 0n) return fail("eth-below-reserve");
      if (slow.ethExpected <= 0n) return fail("no-eth-bound");
      const wrapWei =
        slow.ethExpected < spendable ? slow.ethExpected : spendable;
      const data = encodeFunctionData({
        abi: wethWrapAbi,
        functionName: "deposit",
      });
      let gas: bigint;
      try {
        gas =
          ((await pc.estimateGas({
            account: account.address,
            to: wethToken,
            data,
            value: wrapWei,
          })) *
            130n) /
          100n;
      } catch (err) {
        return fail("wrap-estimate-fail", err);
      }
      if (gas > 10_000_000n) {
        return fail("gas-over-budget", gas);
      }
      let hash: Hex;
      try {
        hash = await sendTx({
          to: wethToken,
          data,
          gas,
          value: wrapWei,
          ...fees,
        });
      } catch (err) {
        return fail("wrap-send-fail", err);
      }
      logLine({
        event: "stable-sent",
        block: blockNumber.toString(),
        leg: "eusd-redeem-slow",
        phase: "wrap",
        wei: wrapWei.toString(),
        tx: hash,
      });
      let rc;
      try {
        rc = await waitForReceiptUncapped(receiptPc, { hash });
      } catch (err) {
        return fail("wrap-receipt-fail", err);
      }
      await reconcileSend({
        kind: "slow",
        tx: hash,
        receipt: rc,
        expectedUsd8: 0n,
        blockNumber,
        detail: { leg: "eusd-redeem-slow", phase: "wrap" },
      });
      if (rc.status !== "success") {
        logLine({
          event: "stable-reverted",
          leg: "eusd-redeem-slow",
          phase: "wrap",
          tx: hash,
          gasUsed: rc.gasUsed.toString(),
        });
        return fail("wrap-reverted");
      }
      logLine({
        event: "stable-landed",
        leg: "eusd-redeem-slow",
        phase: "wrap",
        tx: hash,
        gasUsed: rc.gasUsed.toString(),
        wethWei: wrapWei.toString(),
      });
      slow.wrappedWei = wrapWei;
      return true;
    }
    // Unwind the wrapped WETH on the twocrypto pool.
    let wethAllowance: bigint;
    try {
      wethAllowance = await pc.readContract({
        address: wethToken,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account.address, wethUnwind.pool],
      });
    } catch (err) {
      return fail("allowance-read-error", err);
    }
    if (wethAllowance < slow.wrappedWei) {
      const bound = usdc6ToWethWei(slowMaxUsdc, ethUsd) * approvalRounds;
      return sendApprove(
        wethToken,
        wethUnwind.pool,
        bound > slow.wrappedWei ? bound : slow.wrappedWei,
        "WETH",
        "unwind",
      );
    }
    let unwindOut: bigint;
    try {
      unwindOut = await pc.readContract({
        address: wethUnwind.pool,
        abi: curveTwocryptoAbi,
        functionName: "get_dy",
        args: [
          BigInt(wethUnwind.baseIndex),
          BigInt(wethUnwind.usdcIndex),
          slow.wrappedWei,
        ],
      });
    } catch (err) {
      return fail("unwind-quote-error", err);
    }
    const data = encodeFunctionData({
      abi: curveTwocryptoAbi,
      functionName: "exchange",
      args: [
        BigInt(wethUnwind.baseIndex),
        BigInt(wethUnwind.usdcIndex),
        slow.wrappedWei,
        eusdMinDy(unwindOut, redeemSlippageBps),
      ],
    });
    let gas: bigint;
    try {
      gas =
        ((await pc.estimateGas({
          account: account.address,
          to: wethUnwind.pool,
          data,
        })) *
          130n) /
        100n;
    } catch (err) {
      return fail("unwind-estimate-fail", err);
    }
    if (gas > 10_000_000n) {
      return fail("gas-over-budget", gas);
    }
    let hash: Hex;
    try {
      hash = await sendTx({
        to: wethUnwind.pool,
        data,
        gas,
        ...fees,
      });
    } catch (err) {
      return fail("unwind-send-fail", err);
    }
    recordLeg(hash, blockNumber, { WETH: slow.wrappedWei });
    logLine({
      event: "stable-sent",
      block: blockNumber.toString(),
      leg: "eusd-redeem-slow",
      phase: "unwind",
      wethWei: slow.wrappedWei.toString(),
      quotedUsdc: unwindOut.toString(),
      tx: hash,
    });
    let rc;
    try {
      rc = await waitForReceiptUncapped(receiptPc, { hash });
    } catch (err) {
      return fail("unwind-receipt-fail", err);
    }
    settleLeg(hash, blockNumber);
    await reconcileSend({
      kind: "slow",
      tx: hash,
      receipt: rc,
      expectedUsd8: 0n,
      blockNumber,
      detail: { leg: "eusd-redeem-slow", phase: "unwind" },
    });
    if (rc.status !== "success") {
      logLine({
        event: "stable-reverted",
        leg: "eusd-redeem-slow",
        phase: "unwind",
        tx: hash,
        gasUsed: rc.gasUsed.toString(),
      });
      return fail("unwind-reverted");
    }
    logLine({
      event: "stable-landed",
      leg: "eusd-redeem-slow",
      phase: "unwind",
      tx: hash,
      gasUsed: rc.gasUsed.toString(),
      usdcIn: slow.usdcIn.toString(),
      unwindOutQuoted: unwindOut.toString(),
      grossUnits: slow.usdcIn > 0n ? (unwindOut - slow.usdcIn).toString() : undefined,
    });
    // Position closed — entries reopen next block.
    slow = {
      ...slow,
      phase: "idle",
      usdcIn: 0n,
      eusdHeld: 0n,
      ethExpected: 0n,
      wrappedWei: 0n,
      entryBlock: 0n,
      attempts: 0,
      cooldownUntil: 0n,
    };
    return true;
  }

  // ---- sleeve guard ------------------------------------------------------------
  // Trailing stop-loss on the base sleeve (see the header env docs), split
  // into observe and act phases. observeSleeveGuard runs for EVERY tracked
  // market every block — feed sample -> rolling window -> shared drawdown
  // signal — so a market that sends never starves a sibling market's fair
  // window of that block's sample. That same drawdown drives the edge-buy
  // throttle's hysteresis here, so the gate stays fed even while the guard
  // itself is off. The guard's own trigger -> cooldown transitions still only
  // run for a market it can actually unwind. advanceSleeveGuard then sells a
  // capped chunk of the measured sleeve to USDC through the market's
  // curveTwocrypto pool while the cooldown is live; it returns true only when
  // it spent the block's tx slot. A failed read/estimate just retries next
  // block like the slow leg does, without parking.
  // Push one fresh fair sample onto a tracked market's window and advance the
  // edge-buy throttle's hysteresis on it — the shared update used by the edge
  // lane's per-market feed read (every evaluated block) and by the send-block
  // sampler in evaluate (blocks where a slow redemption owns the slot).
  function observeThrottleWindow(g: GuardMarket, fair: bigint): void {
    const { window: win, peak, cur } = observeFair(
      g.window,
      fair,
      guardLookbackBlocks,
    );
    g.window = win;
    g.fair = fair;
    g.ddBps = drawdownBps(peak, cur);
    g.buySuppressed = edgeBuyThrottleNext(
      g.buySuppressed,
      g.ddBps,
      edgeBuyDrawdownBps,
      edgeBuyResumeBps,
    );
  }

  async function observeSleeveGuard(
    g: GuardMarket,
    blockNumber: bigint,
    blockTs: bigint,
    feedRes: ReadOutcome<unknown>,
  ): Promise<void> {
    const base = g.market.base;
    // Fair sample: the same feed the edge leg quotes against. A stale or
    // unreadable feed clears g.fair (so the act phase can't size a chunk off
    // an old price) and is skipped, not pushed — one bad sample must not bend
    // the window's peak/low.
    let fair: bigint;
    if (!feedRes.ok) {
      logLine({
        event: "sleeve-skip",
        block: blockNumber.toString(),
        base,
        reason: "feed-error",
        error: String(feedRes.err).slice(0, 300),
      });
      g.fair = 0n;
      return;
    }
    const [, answer, , updatedAt] = feedRes.value as readonly [
      bigint,
      bigint,
      bigint,
      bigint,
      bigint,
    ];
    const ftSleeve = feedTier(
      answer,
      updatedAt,
      blockTs,
      edgeStaleSecs,
      edgeDegradedSecs,
    );
    if (ftSleeve === 1) degradedBases.add(base);
    if (ftSleeve === 2) {
      logLine({
        event: "sleeve-skip",
        block: blockNumber.toString(),
        base,
        reason: "feed-stale",
        answer: answer.toString(),
        updatedAt: updatedAt.toString(),
        blockTs: blockTs.toString(),
      });
      g.fair = 0n;
      return;
    }
    fair = answer;
    g.fair = fair;

    // Shared drawdown signal (sleeve-guard.ts is pure; the window advances
    // here when the guard is on, inside the edge scan lane when it is off).
    // The edge-buy throttle's Schmitt trigger consumes it first: arm at
    // EDGE_BUY_DRAWDOWN_BPS, hold until the drawdown recovers below
    // EDGE_BUY_RESUME_BPS so dead-cat bounces cannot flap the gate off.
    const { window: win, peak, low, cur } = observeFair(
      g.window,
      fair,
      guardLookbackBlocks,
    );
    g.window = win;
    const ddBps = drawdownBps(peak, cur);
    g.ddBps = ddBps;
    g.buySuppressed = edgeBuyThrottleNext(
      g.buySuppressed,
      ddBps,
      edgeBuyDrawdownBps,
      edgeBuyResumeBps,
    );
    // The guard's trigger + cooldown bookkeeping only runs where it can act:
    // guard enabled AND an unwind pool on this market. Track-only markets
    // (no unwind) keep feeding the shared signal without arming a cooldown.
    if (!sleeveGuardEnabled || !g.unwind) return;
    const hit = guardTriggered(
      peak,
      low,
      cur,
      guardDrawdownBps,
      guardResumeBps,
    );
    const wasActive = g.cd.active;
    const prevSignalLow = g.cd.signalLow;
    const next = guardCooldownNext(
      g.cd,
      blockNumber,
      fair,
      low,
      hit,
      guardResumeBps,
      guardIdleBlocks,
    );
    g.cd = next.cd;
    if (hit && !wasActive) {
      logLine({
        event: "sleeve-guard",
        block: blockNumber.toString(),
        base,
        reason: "triggered",
        drawdownBps: ddBps.toString(),
        peakUsd: usd8Str(peak),
        fairUsd: usd8Str(cur),
      });
    }
    if (next.resumed) {
      logLine({
        event: "sleeve-resume",
        block: blockNumber.toString(),
        base,
        reason: next.resumed,
        signalLowUsd: usd8Str(prevSignalLow),
        fairUsd: usd8Str(cur),
      });
    }
  }

  async function advanceSleeveGuard(
    g: GuardMarket,
    blockNumber: bigint,
    baseFeePerGas: bigint | null,
  ): Promise<boolean> {
    const fees = feeFields(baseFeePerGas);
    const base = g.market.base;
    const fail = (reason: string, err?: unknown): boolean => {
      logLine({
        event: "sleeve-skip",
        block: blockNumber.toString(),
        base,
        reason,
        error: err ? String(err).slice(0, 300) : undefined,
      });
      return false;
    };
    const sendApprove = async (
      token: Address,
      spender: Address,
      amount: bigint,
    ): Promise<boolean> => {
      try {
        const hash = await writeTx({
          address: token,
          abi: erc20Abi,
          functionName: "approve",
          args: [spender, amount],
          ...fees,
        });
        const rc = await waitForReceiptUncapped(receiptPc, { hash });
        logLine({
          event: "sleeve-approve",
          block: blockNumber.toString(),
          base,
          token,
          spender,
          amountUnits: amount.toString(),
          tx: hash,
          status: rc.status,
        });
        if (rc.status !== "success") return fail("approve-reverted");
        return true;
      } catch (err) {
        return fail("approve-send-error", err);
      }
    };

    // Track-only markets (no unwind pool) can never have an active cooldown —
    // observeSleeveGuard skips their trigger phase — but the explicit check
    // also narrows `g.unwind` for the sends below.
    if (!g.cd.active || g.fair <= 0n || !g.unwind) return false;
    const fair = g.fair;

    // 1) Measured sleeve: the owner's actual base balance minus base an
    //    in-flight leg already owns — the slow unwind's wrappedWei on the WETH
    //    market is the only cross-block hold a leg keeps (the atomic path and
    //    edge fills settle inside their own tx).
    let ownerBase: bigint;
    try {
      ownerBase = await pc.readContract({
        address: g.market.baseToken,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [account.address],
      });
    } catch (err) {
      return fail("balance-error", err);
    }
    const reserveBase = g.market.baseToken === wethToken ? slow.wrappedWei : 0n;
    const chunk = unwindChunkBase(
      ownerBase,
      reserveBase,
      guardMaxUnwindUsd8,
      fair,
      g.scale,
    );
    if (chunk <= 0n) return false;
    const notionalUsd8 = (chunk * fair) / g.scale;

    // 2) Bounded pull allowance for the unwind pool — same bounded-approve
    //    shape as the slow leg: cap-worth of base * ARB_APPROVAL_ROUNDS at the
    //    current fair, never below this chunk.
    let allowance: bigint;
    try {
      allowance = await pc.readContract({
        address: g.market.baseToken,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account.address, g.unwind.pool],
      });
    } catch (err) {
      return fail("allowance-read-error", err);
    }
    if (allowance < chunk) {
      const capBase = ((guardMaxUnwindUsd8 * g.scale) / fair) * approvalRounds;
      const approveBase = capBase > chunk ? capBase : chunk;
      if (DRY_RUN) {
        logLine({
          event: "sleeve-guard-dry-run",
          block: blockNumber.toString(),
          base,
          action: "approve",
          spender: g.unwind.pool,
          amountUnits: approveBase.toString(),
          allowanceUnits: allowance.toString(),
        });
        return false;
      }
      return sendApprove(g.market.baseToken, g.unwind.pool, approveBase);
    }

    // 3) Quote, bound the venue discount, fee-check, send the exchange. The
    //    minDy floor covers intra-tx slippage; the discount bound keeps the
    //    guard from dumping into a pool priced far under fair; the gas bound
    //    keeps a cheap devnet block from spending more on fees than the chunk
    //    is worth.
    let unwindOut: bigint;
    try {
      unwindOut = await pc.readContract({
        address: g.unwind.pool,
        abi: curveTwocryptoAbi,
        functionName: "get_dy",
        args: [
          BigInt(g.unwind.baseIndex),
          BigInt(g.unwind.usdcIndex),
          chunk,
        ],
      });
    } catch (err) {
      return fail("unwind-quote-error", err);
    }
    const unwindUsd8 = unwindOut * USD8_PER_USDC;
    const discBps = discountBps(notionalUsd8, unwindUsd8);
    if (discBps > guardMaxDiscountBps) {
      logLine({
        event: "sleeve-skip",
        block: blockNumber.toString(),
        base,
        reason: "venue-discount",
        discountBps: discBps.toString(),
        notionalUsd: usd8Str(notionalUsd8),
        quotedUsd: usd8Str(unwindUsd8),
      });
      return false;
    }
    // minDy = max(quote slippage floor, fair-notional discount floor): the
    // discount bound must hold on the fill, not just the quote — a quote
    // sitting right at MAX_DISCOUNT_BPS would otherwise be allowed to slip
    // another SLIPPAGE_BPS under the configured floor before reverting.
    const minDy = unwindMinDy(
      unwindOut,
      guardSlippageBps,
      notionalUsd8,
      guardMaxDiscountBps,
    );
    const data = encodeFunctionData({
      abi: curveTwocryptoAbi,
      functionName: "exchange",
      args: [
        BigInt(g.unwind.baseIndex),
        BigInt(g.unwind.usdcIndex),
        chunk,
        minDy,
      ],
    });
    let gas: bigint;
    try {
      gas =
        ((await pc.estimateGas({
          account: account.address,
          to: g.unwind.pool,
          data,
        })) *
          130n) /
        100n;
    } catch (err) {
      return fail("unwind-estimate-fail", err);
    }
    if (gas > 10_000_000n) {
      return fail("gas-over-budget", gas);
    }
    const gasUsd8 =
      gasWeiToUsdc6(gas, fees.maxFeePerGas, ethUsd) * USD8_PER_USDC;
    if (gasUsd8 * GUARD_BPS > notionalUsd8 * guardMaxGasBps) {
      logLine({
        event: "sleeve-skip",
        block: blockNumber.toString(),
        base,
        reason: "gas-over-bound",
        gasUsd: usd8Str(gasUsd8),
        notionalUsd: usd8Str(notionalUsd8),
      });
      return false;
    }
    if (DRY_RUN) {
      // Same point the live path sends from — every bound above ran first, so
      // the preview only ever shows a chunk that would really go out.
      logLine({
        event: "sleeve-guard-dry-run",
        block: blockNumber.toString(),
        base,
        action: "unwind",
        baseUnits: chunk.toString(),
        notionalUsd: usd8Str(notionalUsd8),
        quotedUsdc: unwindOut.toString(),
        minDyUsdc: minDy.toString(),
        gasUsd: usd8Str(gasUsd8),
      });
      return false;
    }
    let hash: Hex;
    try {
      hash = await sendTx({
        to: g.unwind.pool,
        data,
        gas,
        ...fees,
      });
    } catch (err) {
      return fail("unwind-send-fail", err);
    }
    recordLeg(hash, blockNumber, { [base]: chunk });
    logLine({
      event: "sleeve-unwind-sent",
      block: blockNumber.toString(),
      base,
      baseUnits: chunk.toString(),
      notionalUsd: usd8Str(notionalUsd8),
      quotedUsdc: unwindOut.toString(),
      tx: hash,
    });
    let rc;
    try {
      rc = await waitForReceiptUncapped(receiptPc, { hash });
    } catch (err) {
      return fail("unwind-receipt-fail", err);
    }
    settleLeg(hash, blockNumber);
    if (rc.status !== "success") {
      logLine({
        event: "sleeve-unwind-reverted",
        block: blockNumber.toString(),
        base,
        tx: hash,
        gasUsed: rc.gasUsed.toString(),
      });
      // A landed-but-reverted unwind frees the block's slot for the other
      // markets/scans, same as a failed slow phase — the cooldown retries
      // this chunk next block.
      return false;
    }
    logLine({
      event: "sleeve-unwind-landed",
      block: blockNumber.toString(),
      base,
      tx: hash,
      gasUsed: rc.gasUsed.toString(),
      baseUnits: chunk.toString(),
      unwindOutQuoted: unwindOut.toString(),
    });
    return true;
  }

  // ---- LST discount leg ------------------------------------------------------
  // The pool can price LST below convertToAssets while held LST is scored at the
  // vault rate through the withdrawal queue — buying below the rate books the gap.
  // Two pulls are scanned: WETH -> LST direct (when the owner holds WETH) and
  // USDC -> WETH -> LST via each WETH venue. minProfit is floored in LST units at
  // the vault rate, so a fill that slips past notional + gas + min net reverts.
  async function evalLstPlans(
    blockNumber: bigint,
    blockTs: bigint,
    deadline: bigint,
    ownerUsdc: bigint,
    maxFeePerGas: bigint,
    approveNeeds: Map<string, ApproveNeed>,
  ): Promise<LstPlan[]> {
    const plans: LstPlan[] = [];
    if (!lstEnabled || !wethMarket || !wethToken || !edgeFeeds.WETH) return plans;

    // One request: feed round, vault rate, and both owner balances.
    const w1 = await runSpecs(
      pc,
      [
        readSpec({
          address: edgeFeeds.WETH,
          abi: feedAbi,
          functionName: "latestRoundData",
        }),
        readSpec({
          address: stableCfg.lstVault,
          abi: lstVaultViewAbi,
          functionName: "convertToAssets",
          args: [WAD],
        }),
        readSpec({
          address: stableCfg.lstVault,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [account.address],
        }),
        readSpec({
          address: wethToken,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [account.address],
        }),
      ],
      evalBatchReads,
    );
    const w1err = w1.find((o) => !o.ok);
    if (w1err) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "lst",
        reason: "read-error",
        error: String(w1err.ok ? "" : w1err.err).slice(0, 300),
      });
      return plans;
    }
    const [, answer, , updatedAt] = (
      w1[0] as { ok: true; value: unknown }
    ).value as readonly [bigint, bigint, bigint, bigint, bigint];
    const ftStable = feedTier(
      answer,
      updatedAt,
      blockTs,
      edgeStaleSecs,
      edgeDegradedSecs,
    );
    if (ftStable === 1) wethDegraded = true;
    if (ftStable === 2) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "lst",
        reason: "feed-stale",
        answer: answer.toString(),
        updatedAt: updatedAt.toString(),
        blockTs: blockTs.toString(),
      });
      return plans;
    }
    const wethFair = answer;
    const rateWad = (w1[1] as { ok: true; value: unknown }).value as bigint;
    const ownerLst = (w1[2] as { ok: true; value: unknown }).value as bigint;
    const ownerWeth = (w1[3] as { ok: true; value: unknown }).value as bigint;
    const usd8PerLst = lstUsd8PerLst(rateWad, wethFair);
    if (usd8PerLst <= 0n) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "lst",
        reason: "bad-rate",
        rateWad: rateWad.toString(),
        wethFair: wethFair.toString(),
      });
      return plans;
    }
    if (ownerLst >= lstHoldMaxUnits) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "lst",
        reason: "inventory-cap",
        heldUnits: ownerLst.toString(),
        capUnits: lstHoldMaxUnits.toString(),
      });
      return plans;
    }

    const wethTarget = lstWethForUnits(lstMaxUnits, rateWad);
    const wethIn = ownerWeth < wethTarget ? ownerWeth : wethTarget;
    const usdcTarget = (wethTarget * wethFair) / WAD / USD8_PER_USDC;
    const usdcIn = ownerUsdc < usdcTarget ? ownerUsdc : usdcTarget;

    // The scorer credits held LST at the vault rate only while the withdrawal
    // queue can pay before the run's horizon — under congestion it marks at the
    // pool's exit quote and the booked edge is gone. Quote the queue's wait at
    // the POST-FILL holding — the exit lane's request covers the shares already
    // held plus this fill, all draining ahead of the horizon — priced at the
    // pull the owner can actually afford (a thin balance buys less than
    // lstMaxUnits and must not be charged the max-size wait). One request
    // carries both queue reads plus the WETH/USDC pull quotes — a congested
    // queue discards the quote outcomes exactly like skipping the calls.
    const usdcAsWethWei = (usdcIn * USD8_PER_USDC * WAD) / wethFair;
    const postFillAssetsWei =
      lstWethForUnits(ownerLst, rateWad) +
      (wethIn > usdcAsWethWei ? wethIn : usdcAsWethWei);
    const qSpecs: EvalCallSpec<unknown>[] = [
      readSpec({
        address: stableCfg.lstVault,
        abi: lstVaultViewAbi,
        functionName: "estimateDelayBlocks",
        args: [postFillAssetsWei],
      }),
      readSpec({
        address: stableCfg.lstVault,
        abi: lstVaultViewAbi,
        functionName: "withdrawalDelayBlocks",
      }),
    ];
    if (wethIn > 0n) {
      qSpecs.push(
        stableQuoteSpec(
          stableCfg.lstPool,
          stableCfg.lstPoolWethIndex,
          stableCfg.lstPoolLstIndex,
          wethIn,
        ),
      );
    }
    if (usdcIn > 0n) {
      for (const venue of wethMarket.venues) {
        qSpecs.push(quoteSpec(venue, segment.usdc, wethToken, usdcIn));
      }
    }
    const w2 = await runSpecs(pc, qSpecs, evalBatchReads);
    let queueDelay: bigint;
    if (w2[0].ok) {
      queueDelay = w2[0].value as bigint;
    } else if (w2[1].ok) {
      queueDelay = w2[1].value as bigint;
    } else {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "lst",
        reason: "queue-delay-read-error",
        error: String(w2[1].ok ? "" : w2[1].err).slice(0, 300),
      });
      return plans;
    }
    // Horizon for the buy gate is the same derived day boundary the exit
    // lane uses (LST_HORIZON_BLOCK when set, else the manifest's day grid) —
    // gating on the raw env alone would leave buys unhorizoned whenever the
    // manifest derivation is the only horizon source, so shares bought late
    // in a day could not drain before scoring and would mark at the pool's
    // exit price instead of the vault rate they were bought against.
    const horizon = lstExitHorizon(blockNumber, blockTs);
    // Horizon 0 (no manifest, no LST_HORIZON_BLOCK) can never prove the buy
    // drains before scoring: stand down like the exit leg rather than strand
    // shares that can only mark at the pool's exit price. The fit check uses
    // the SAME margin the exit lane's requestWithdraw requires — without it a
    // buy landing inside horizon - margin drains past the scorer's bound on
    // the pool quote, the loss this gate exists to prevent.
    if (
      horizon <= 0n ||
      queueDelay > lstQueueMaxBlocks ||
      !lstQueueFits(queueDelay, lstQueueMarginBlocks, blockNumber, horizon)
    ) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "lst",
        reason: "queue-congested",
        queueDelayBlocks: queueDelay.toString(),
        maxBlocks: lstQueueMaxBlocks.toString(),
        horizonBlock: horizon.toString(),
      });
      return plans;
    }

    // Queue-covered LST marks realizable at the vault rate — its reconcile
    // px is honest. WETH's own market lane already wrote a measured exit px;
    // this write fills the gap when no lane priced the token this block —
    // a missing entry would mark a purchase's swept shares unpriced — or
    // refreshes par every block while the exit lane is off (pxMarks outlives
    // the block, so a bare !has check would freeze the first rate forever).
    // When the exit lane marked the position it stays: par only when a
    // queue still fits, pool-exit otherwise — overwriting it here would
    // inflate a congested or horizon-expired holding back to par.
    // The exit mark converts share -> WETH receivable at WETH's own exit px
    // (what venues actually pay for the proceeds), not the fair feed: a
    // fair-priced share mark against market-priced proceeds books a phantom
    // loss of (fair/market - 1) * notional into the divergence counter.
    if (!pxMarks.has(pxKey(stableCfg.lstVault)) || !lstExitEnabled) {
      const wethExitUsd8 =
        (wethToken && pxMarks.get(pxKey(wethToken))?.exit?.usd8PerUnit) ??
        wethFair;
      pxMarks.set(pxKey(stableCfg.lstVault), {
        mark: { usd8PerUnit: usd8PerLst, scale: WAD },
        exit: { usd8PerUnit: lstUsd8PerLst(rateWad, wethExitUsd8), scale: WAD },
      });
    }
    if (wethToken && !pxMarks.has(pxKey(wethToken))) {
      pxMarks.set(pxKey(wethToken), {
        mark: { usd8PerUnit: wethFair, scale: WAD },
        exit: { usd8PerUnit: wethFair, scale: WAD },
      });
    }

    const cands: LstCand[] = [];
    let w2i = 2;

    // WETH pull: owner WETH straight into the pool — no venue fee on entry.
    if (wethIn > 0n) {
      const o = w2[w2i++];
      if (!o.ok) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "lst",
          pull: "weth",
          reason: "quote-error",
          error: String(o.err).slice(0, 300),
        });
      } else {
        const lstOut = o.value as bigint;
        const notionalUsd8 = (wethIn * wethFair) / WAD;
        const edgeUsd8 = lstEdgeUsd8(lstOut, usd8PerLst, notionalUsd8);
        cands.push({
          pull: "weth",
          pullToken: wethToken,
          pullAmount: wethIn,
          wethVenue: null,
          wethIn,
          lstOut,
          usd8PerLst,
          notionalUsd8,
          edgeUsd8,
        });
        logLine({
          event: "stable-quote",
          block: blockNumber.toString(),
          leg: "lst",
          pull: "weth",
          wethIn: wethIn.toString(),
          lstOut: lstOut.toString(),
          edgeBps: edgeBpsOf(edgeUsd8, notionalUsd8).toString(),
          grossUsd: usd8Str(edgeUsd8),
        });
      }
    }

    // USDC pull: hop USDC -> WETH on each WETH venue, then WETH -> LST on the LST
    // pool. The hop-2 input is the hop-1 quote discounted by ARB_SLIPPAGE_BPS —
    // matching the pair scan's conservative chaining; excess WETH sweeps as dust.
    const usdcVenues = usdcIn > 0n ? wethMarket.venues : [];
    const hop1s = usdcVenues.map((v) => ({ venue: v, o: w2[w2i++] }));
    // Hop-2 quote for every venue whose hop-1 quoted — one request.
    const hop2For = hop1s
      .filter((h) => h.o.ok)
      .map((h) => ({
        venue: h.venue,
        hop2In: applySlippage(
          (h.o as { ok: true; value: unknown }).value as bigint,
          slippageBps,
        ),
      }));
    const hop2Outs = await runSpecs(
      pc,
      hop2For.map((h) =>
        stableQuoteSpec(
          stableCfg.lstPool,
          stableCfg.lstPoolWethIndex,
          stableCfg.lstPoolLstIndex,
          h.hop2In,
        ),
      ),
      evalBatchReads,
    );
    // Keyed by the venue OBJECT, not its id — ARB_VENUES can repeat an id,
    // and an id-keyed map would hand venue A venue B's hop-2 quote.
    const hop2ByVenue = new Map(
      hop2For.map((h, i) => [h.venue, { h, o: hop2Outs[i] }]),
    );
    for (const h of hop1s) {
      const venue = h.venue;
      const hop2 = hop2ByVenue.get(venue);
      // One quote-error per venue, whichever hop produced it — same event the
      // serial two-call try/catch emitted.
      const err = !h.o.ok
        ? h.o.err
        : hop2 && !hop2.o.ok
          ? hop2.o.err
          : null;
      if (err !== null) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "lst",
          pull: "usdc",
          venue: venue.id,
          reason: "quote-error",
          error: String(err).slice(0, 300),
        });
        continue;
      }
      const hop2In = hop2!.h.hop2In;
      const lstOut = (hop2!.o as { ok: true; value: unknown }).value as bigint;
      const notionalUsd8 = usdcIn * USD8_PER_USDC;
      const edgeUsd8 = lstEdgeUsd8(lstOut, usd8PerLst, notionalUsd8);
      cands.push({
        pull: "usdc",
        pullToken: segment.usdc,
        pullAmount: usdcIn,
        wethVenue: venue,
        wethIn: hop2In,
        lstOut,
        usd8PerLst,
        notionalUsd8,
        edgeUsd8,
      });
      logLine({
        event: "stable-quote",
        block: blockNumber.toString(),
        leg: "lst",
        pull: "usdc",
        venue: venue.id,
        usdcIn: usdcIn.toString(),
        wethIn: hop2In.toString(),
        lstOut: lstOut.toString(),
        edgeBps: edgeBpsOf(edgeUsd8, notionalUsd8).toString(),
        grossUsd: usd8Str(edgeUsd8),
      });
    }
    if (cands.length === 0) {
      logLine({
        event: "stable-skip",
        block: blockNumber.toString(),
        leg: "lst",
        reason: "no-candidates",
        ownerUsdc: ownerUsdc.toString(),
        ownerWeth: ownerWeth.toString(),
      });
      return plans;
    }

    // Same annotation idiom as the edge path: an allowance-blocked leg is queued
    // for an idle-block top-up rather than sent to its doom.
    const annotateStable = async (c: LstCand, err: unknown): Promise<void> => {
      let allowance: bigint | null = null;
      try {
        allowance = await pc.readContract({
          address: c.pullToken,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account.address, executor],
        });
      } catch {
        // fall through — log without the funding fields
      }
      const pullFails = pullWouldFail(allowance, c.pullAmount);
      if (pullFails) {
        mergeApproveNeed(approveNeeds, {
          token: c.pullToken,
          // The WETH grant is the current pull need times the rounds margin, not
          // the startup-frozen target — the vault rate moves, and a stale target
          // would keep the leg allowance-blocked forever at low ARB_APPROVAL_ROUNDS.
          amount:
            c.pullToken === segment.usdc
              ? usdcApproveTarget
              : c.pullAmount * approvalRounds,
          label: c.pullToken === segment.usdc ? "USDC" : "WETH",
          edgeUsd8: c.edgeUsd8,
        });
      }
      logLine({
        event: DRY_RUN && pullFails ? "stable-dry-run" : "stable-skip",
        block: blockNumber.toString(),
        leg: "lst",
        pull: c.pull,
        venue: c.wethVenue?.id,
        reason: "simulate-fail",
        edgeBps: edgeBpsOf(c.edgeUsd8, c.notionalUsd8).toString(),
        pullWouldFail: pullFails || undefined,
        allowanceUnits: allowance?.toString(),
        pullAmountUnits: c.pullAmount.toString(),
        error: String(err).slice(0, 300),
      });
    };

    // Two-phase floor, same as the edge legs: breakeven estimate, then floor at
    // notional + gas + STABLE_MIN_NET_USD (in LST units) and simulate.
    for (const c of cands) {
      if (c.edgeUsd8 < stableMinNetUsd8) continue; // logged at quote time
      const probe = encodeFunctionData({
        abi: executorAbi,
        functionName: "execute",
        args: lstExecuteArgs(c, 0n, executor, deadline),
      });
      let gas: bigint;
      try {
        gas =
          ((await pc.estimateGas({
            account: account.address,
            to: executor,
            data: probe,
          })) *
            130n) /
          100n;
      } catch (err) {
        await annotateStable(c, err);
        continue;
      }
      if (gas > 10_000_000n) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "lst",
          pull: c.pull,
          reason: "gas-over-budget",
          gas: gas.toString(),
        });
        continue;
      }
      const gasUsdc = (gas * maxFeePerGas * ethUsd * 1_000_000n) / 10n ** 18n;
      const netUsd8 = c.edgeUsd8 - gasUsdc * USD8_PER_USDC;
      if (netUsd8 < stableMinNetUsd8) {
        adaptive.recordSkipNet(blockNumber, netUsd8);
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "lst",
          pull: c.pull,
          venue: c.wethVenue?.id,
          reason: "skip-net",
          edgeBps: edgeBpsOf(c.edgeUsd8, c.notionalUsd8).toString(),
          grossUsd: usd8Str(c.edgeUsd8),
          gasUsd: usd8Str(gasUsdc * USD8_PER_USDC),
          netUsd: usd8Str(netUsd8),
        });
        continue;
      }
      const executeArgs = lstExecuteArgs(
        c,
        gasUsdc * USD8_PER_USDC + stableMinNetUsd8,
        executor,
        deadline,
      );
      try {
        await pc.simulateContract({
          account,
          address: executor,
          abi: executorAbi,
          functionName: "execute",
          args: executeArgs,
        });
      } catch (err) {
        await annotateStable(c, err);
        continue;
      }
      // The pre-quote probe sizes the queue wait from the pull's WETH value,
      // but a discounted pool pays more shares than that value — the exit
      // lane's request covers ownerLst + the fill's actual lstOut, so the
      // surviving candidate is re-probed at its true post-fill holding.
      let fillWait: bigint;
      try {
        fillWait = (await pc.readContract({
          address: stableCfg.lstVault,
          abi: lstVaultViewAbi,
          functionName: "estimateDelayBlocks",
          args: [lstWethForUnits(ownerLst + c.lstOut, rateWad)],
        })) as bigint;
      } catch (err) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "lst",
          pull: c.pull,
          venue: c.wethVenue?.id,
          reason: "queue-delay-read-error",
          error: String(err).slice(0, 300),
        });
        continue;
      }
      if (
        fillWait > lstQueueMaxBlocks ||
        !lstQueueFits(fillWait, lstQueueMarginBlocks, blockNumber, horizon)
      ) {
        logLine({
          event: "stable-skip",
          block: blockNumber.toString(),
          leg: "lst",
          pull: c.pull,
          venue: c.wethVenue?.id,
          reason: "queue-congested",
          queueDelayBlocks: fillWait.toString(),
          maxBlocks: lstQueueMaxBlocks.toString(),
          horizonBlock: horizon.toString(),
        });
        continue;
      }
      plans.push({
        leg: "lst",
        c,
        data: encodeFunctionData({
          abi: executorAbi,
          functionName: "execute",
          args: executeArgs,
        }),
        gas,
        gasUsdc,
        net: netUsd8 / USD8_PER_USDC,
      });
    }
    plans.sort((a, b) => (a.net > b.net ? -1 : 1));
    return plans;
  }

  // LST mint -> pool-sell scan: probe each LST_ARB_SIZES_WETH entry on the WETH
  // pull (deposit WETH, sell the minted shares into the pool) plus the USDC
  // pull at the largest size per WETH venue, then run the same two-phase floor
  // as the lst leg — estimate gas *1.3, net-of-gas >= LST_ARB_MIN_NET_USD, and
  // simulate the floored execute args. The vault rate read doubles as the
  // mint-rate check; every ladder size gets its own convertToShares quote so
  // the sold dx is the exact shares deposit() would mint at read state.
  async function evalLstArbPlans(
    blockNumber: bigint,
    blockTs: bigint,
    deadline: bigint,
    ownerUsdc: bigint,
    maxFeePerGas: bigint,
    approveNeeds: Map<string, ApproveNeed>,
  ): Promise<LstArbPlan[]> {
    const plans: LstArbPlan[] = [];
    if (!lstArbEnabled || lstArbSizes.length === 0 || !wethToken || !edgeFeeds.WETH)
      return plans;

    // One request: feed round, mint rate, owner WETH, and one convertToShares
    // per ladder size.
    const w1 = await runSpecs(
      pc,
      [
        readSpec({
          address: edgeFeeds.WETH,
          abi: feedAbi,
          functionName: "latestRoundData",
        }),
        readSpec({
          address: stableCfg.lstVault,
          abi: lstVaultViewAbi,
          functionName: "convertToAssets",
          args: [WAD],
        }),
        readSpec({
          address: wethToken,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [account.address],
        }),
        ...lstArbSizes.map((s) =>
          readSpec({
            address: stableCfg.lstVault,
            abi: lstVaultViewAbi,
            functionName: "convertToShares",
            args: [s],
          }),
        ),
      ],
      evalBatchReads,
    );
    const w1err = w1.find((o) => !o.ok);
    if (w1err) {
      logLine({
        event: "lst-arb-skip",
        block: blockNumber.toString(),
        reason: "read-error",
        error: String(w1err.ok ? "" : w1err.err).slice(0, 300),
      });
      return plans;
    }
    const [, answer, , updatedAt] = (
      w1[0] as { ok: true; value: unknown }
    ).value as readonly [bigint, bigint, bigint, bigint, bigint];
    const ftLstArb = feedTier(
      answer,
      updatedAt,
      blockTs,
      edgeStaleSecs,
      edgeDegradedSecs,
    );
    if (ftLstArb === 1) wethDegraded = true;
    if (ftLstArb === 2) {
      logLine({
        event: "lst-arb-skip",
        block: blockNumber.toString(),
        reason: "feed-stale",
        answer: answer.toString(),
        updatedAt: updatedAt.toString(),
        blockTs: blockTs.toString(),
      });
      return plans;
    }
    const wethFair = answer;
    const rateWad = (w1[1] as { ok: true; value: unknown }).value as bigint;
    const ownerWeth = (w1[2] as { ok: true; value: unknown }).value as bigint;
    if (wethFair <= 0n || rateWad <= 0n) {
      logLine({
        event: "lst-arb-skip",
        block: blockNumber.toString(),
        reason: "bad-rate",
        rateWad: rateWad.toString(),
        wethFair: wethFair.toString(),
      });
      return plans;
    }
    const usd8PerLst = lstUsd8PerLst(rateWad, wethFair);
    // The LST dust the sell buffer leaves sweeps to the owner and reconciles
    // at the vault rate — refresh every block while the exit lane is off,
    // fill in only when unpriced while it is on (its held-share mark, par
    // only when a same-size queue still fits the horizon, must not be
    // clobbered). Exit basis is WETH's own exit px, not the fair feed — see
    // the note at the queue-leg mark write.
    if (!pxMarks.has(pxKey(stableCfg.lstVault)) || !lstExitEnabled) {
      const wethExitUsd8 =
        (wethToken && pxMarks.get(pxKey(wethToken))?.exit?.usd8PerUnit) ??
        wethFair;
      pxMarks.set(pxKey(stableCfg.lstVault), {
        mark: { usd8PerUnit: usd8PerLst, scale: WAD },
        exit: { usd8PerUnit: lstUsd8PerLst(rateWad, wethExitUsd8), scale: WAD },
      });
    }
    if (!pxMarks.has(pxKey(wethToken))) {
      pxMarks.set(pxKey(wethToken), {
        mark: { usd8PerUnit: wethFair, scale: WAD },
        exit: { usd8PerUnit: wethFair, scale: WAD },
      });
    }

    // Per-size sell quotes for the affordable WETH-pull sizes.
    const wethCands = lstArbSizes
      .map((s, i) => ({
        wethIn: s,
        minted: (w1[3 + i] as { ok: true; value: unknown }).value as bigint,
      }))
      .filter((x) => x.wethIn <= ownerWeth)
      .map((x) => ({ ...x, sellDx: lstArbSellDx(x.minted, lstArbDriftPpm) }))
      .filter((x) => x.sellDx > 0n);

    // USDC pull: one probe per WETH venue at the largest configured size,
    // mirroring the lst leg — the ladder granularity lives on the WETH pull.
    // max() not sizes.at(-1): the ladder is not sorted.
    const lstArbSizeMax = lstArbSizes.reduce((m, s) => (s > m ? s : m), 0n);
    const usdcTarget =
      (lstArbSizeMax * wethFair) / WAD / USD8_PER_USDC;
    const usdcIn = ownerUsdc < usdcTarget ? ownerUsdc : usdcTarget;
    const usdcVenues =
      usdcIn > 0n && wethMarket !== undefined ? wethMarket.venues : [];

    const w2 = await runSpecs(
      pc,
      [
        ...wethCands.map((x) =>
          stableQuoteSpec(
            stableCfg.lstPool,
            stableCfg.lstPoolLstIndex,
            stableCfg.lstPoolWethIndex,
            x.sellDx,
          ),
        ),
        ...usdcVenues.map((v) => quoteSpec(v, segment.usdc, wethToken, usdcIn)),
      ],
      evalBatchReads,
    );

    const cands: LstArbCand[] = [];
    let w2i = 0;
    for (const x of wethCands) {
      const o = w2[w2i++];
      if (!o.ok) {
        logLine({
          event: "lst-arb-skip",
          block: blockNumber.toString(),
          pull: "weth",
          reason: "quote-error",
          error: String(o.err).slice(0, 300),
        });
        continue;
      }
      const sellOut = o.value as bigint;
      const notionalUsd8 = (x.wethIn * wethFair) / WAD;
      const edgeUsd8 = lstArbEdgeUsd8(sellOut, wethFair, notionalUsd8);
      logLine({
        event: "lst-arb-quote",
        block: blockNumber.toString(),
        pull: "weth",
        wethIn: x.wethIn.toString(),
        minted: x.minted.toString(),
        sellDx: x.sellDx.toString(),
        sellOut: sellOut.toString(),
        edgeBps: edgeBpsOf(edgeUsd8, notionalUsd8).toString(),
        grossUsd: usd8Str(edgeUsd8),
      });
      if (edgeBpsOf(edgeUsd8, notionalUsd8) < lstArbMinEdgeBps) continue;
      cands.push({
        pull: "weth",
        pullToken: wethToken,
        pullAmount: x.wethIn,
        wethVenue: null,
        wethIn: x.wethIn,
        hopSurplus: 0n,
        minted: x.minted,
        sellDx: x.sellDx,
        sellOut,
        wethFair,
        notionalUsd8,
        edgeUsd8,
      });
    }

    // USDC pull: each venue's hop-1 quote (w2 tail) -> applySlippage deposit
    // input -> convertToShares -> sell get_dy. Two short waves because the sell
    // size depends on the venue's own hop-1 quote. Venue objects are the map
    // keys, not ids — ARB_VENUES can repeat an id (same idiom as the lst leg).
    const usdcRows = usdcVenues.map((v) => ({ venue: v, o: w2[w2i++] }));
    const hopRows = usdcRows
      .filter((h) => h.o.ok)
      .map((h) => ({
        venue: h.venue,
        hopOut: (h.o as { ok: true; value: unknown }).value as bigint,
        wethIn: applySlippage(
          (h.o as { ok: true; value: unknown }).value as bigint,
          slippageBps,
        ),
      }));
    const mintedOuts = await runSpecs(
      pc,
      hopRows.map((r) =>
        readSpec({
          address: stableCfg.lstVault,
          abi: lstVaultViewAbi,
          functionName: "convertToShares",
          args: [r.wethIn],
        }),
      ),
      evalBatchReads,
    );
    const mintedByVenue = new Map(
      hopRows.map((r, i) => [r.venue, mintedOuts[i]]),
    );
    const sellRows = hopRows
      .map((r) => ({ r, o: mintedByVenue.get(r.venue)! }))
      .filter((x) => x.o.ok)
      .map((x) => ({
        ...x.r,
        minted: (x.o as { ok: true; value: unknown }).value as bigint,
      }))
      .map((x) => ({
        ...x,
        sellDx: lstArbSellDx(x.minted, lstArbDriftPpm),
      }))
      .filter((x) => x.sellDx > 0n);
    const sellOuts = await runSpecs(
      pc,
      sellRows.map((x) =>
        stableQuoteSpec(
          stableCfg.lstPool,
          stableCfg.lstPoolLstIndex,
          stableCfg.lstPoolWethIndex,
          x.sellDx,
        ),
      ),
      evalBatchReads,
    );
    const sellByVenue = new Map(
      sellRows.map((x, i) => [x.venue, sellOuts[i]]),
    );
    for (const h of usdcRows) {
      const venue = h.venue;
      if (!h.o.ok) {
        logLine({
          event: "lst-arb-skip",
          block: blockNumber.toString(),
          pull: "usdc",
          venue: venue.id,
          reason: "quote-error",
          error: String(h.o.err).slice(0, 300),
        });
        continue;
      }
      const row = hopRows.find((x) => x.venue === venue)!;
      const mintedO = mintedByVenue.get(venue)!;
      if (!mintedO.ok) {
        logLine({
          event: "lst-arb-skip",
          block: blockNumber.toString(),
          pull: "usdc",
          venue: venue.id,
          reason: "quote-error",
          error: String(mintedO.err).slice(0, 300),
        });
        continue;
      }
      const sellDx = lstArbSellDx(
        (mintedO as { ok: true; value: unknown }).value as bigint,
        lstArbDriftPpm,
      );
      if (sellDx <= 0n) {
        logLine({
          event: "lst-arb-skip",
          block: blockNumber.toString(),
          pull: "usdc",
          venue: venue.id,
          reason: "zero-mint",
          wethIn: row.wethIn.toString(),
        });
        continue;
      }
      const sellO = sellByVenue.get(venue);
      if (sellO === undefined || !sellO.ok) {
        logLine({
          event: "lst-arb-skip",
          block: blockNumber.toString(),
          pull: "usdc",
          venue: venue.id,
          reason: "quote-error",
          error: String(sellO?.ok ? "" : sellO?.err).slice(0, 300),
        });
        continue;
      }
      const minted = (mintedO as { ok: true; value: unknown }).value as bigint;
      const sellOut = sellO.value as bigint;
      const notionalUsd8 = usdcIn * USD8_PER_USDC;
      // Expected proceeds include the hop surplus: the plan sizes the deposit
      // off the slippage-buffered wethIn, but hop fills at or above minOut
      // leave the extra WETH in the executor, where it sweeps as profit.
      // lstArbExecuteArgs lowers the exchange bound by the same surplus while
      // minProfit still demands basis + floor for the settle as a whole, so
      // this only widens which trades are attempted, never what they settle for.
      const edgeUsd8 = lstArbEdgeUsd8(
        sellOut + (row.hopOut - row.wethIn),
        wethFair,
        notionalUsd8,
      );
      logLine({
        event: "lst-arb-quote",
        block: blockNumber.toString(),
        pull: "usdc",
        venue: venue.id,
        usdcIn: usdcIn.toString(),
        hopOut: row.hopOut.toString(),
        wethIn: row.wethIn.toString(),
        minted: minted.toString(),
        sellDx: sellDx.toString(),
        sellOut: sellOut.toString(),
        edgeBps: edgeBpsOf(edgeUsd8, notionalUsd8).toString(),
        grossUsd: usd8Str(edgeUsd8),
      });
      if (edgeBpsOf(edgeUsd8, notionalUsd8) < lstArbMinEdgeBps) continue;
      cands.push({
        pull: "usdc",
        pullToken: segment.usdc,
        pullAmount: usdcIn,
        wethVenue: venue,
        wethIn: row.wethIn,
        hopSurplus: row.hopOut - row.wethIn,
        minted,
        sellDx,
        sellOut,
        wethFair,
        notionalUsd8,
        edgeUsd8,
      });
    }
    if (cands.length === 0) {
      logLine({
        event: "lst-arb-skip",
        block: blockNumber.toString(),
        reason: "no-candidates",
        ownerUsdc: ownerUsdc.toString(),
        ownerWeth: ownerWeth.toString(),
      });
      return plans;
    }

    // Same annotation idiom as the lst leg: an allowance-blocked fire is queued
    // for an idle-block top-up rather than sent to its doom.
    const annotateLstArb = async (
      c: LstArbCand,
      err: unknown,
    ): Promise<void> => {
      let allowance: bigint | null = null;
      try {
        allowance = await pc.readContract({
          address: c.pullToken,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account.address, executor],
        });
      } catch {
        // fall through — log without the funding fields
      }
      const pullFails = pullWouldFail(allowance, c.pullAmount);
      if (pullFails) {
        mergeApproveNeed(approveNeeds, {
          token: c.pullToken,
          amount:
            c.pullToken === segment.usdc
              ? usdcApproveTarget
              : c.pullAmount * approvalRounds,
          label: c.pullToken === segment.usdc ? "USDC" : "WETH",
          edgeUsd8: c.edgeUsd8,
        });
      }
      logLine({
        event: DRY_RUN && pullFails ? "lst-arb-dry-run" : "lst-arb-skip",
        block: blockNumber.toString(),
        pull: c.pull,
        venue: c.wethVenue?.id,
        reason: "simulate-fail",
        edgeBps: edgeBpsOf(c.edgeUsd8, c.notionalUsd8).toString(),
        pullWouldFail: pullFails || undefined,
        allowanceUnits: allowance?.toString(),
        pullAmountUnits: c.pullAmount.toString(),
        error: String(err).slice(0, 300),
      });
    };

    // Two-phase floor: breakeven estimate, then floor at gas + min-net (in
    // WETH via the fair feed) and simulate — same shape as the lst leg.
    for (const c of cands) {
      if (c.edgeUsd8 < lstArbMinNetUsd8) continue; // logged at quote time
      const probe = encodeFunctionData({
        abi: executorAbi,
        functionName: "execute",
        args: lstArbExecuteArgs(c, 0n, executor, deadline),
      });
      let gas: bigint;
      try {
        gas =
          ((await pc.estimateGas({
            account: account.address,
            to: executor,
            data: probe,
          })) *
            130n) /
          100n;
      } catch (err) {
        await annotateLstArb(c, err);
        continue;
      }
      if (gas > 10_000_000n) {
        logLine({
          event: "lst-arb-skip",
          block: blockNumber.toString(),
          pull: c.pull,
          reason: "gas-over-budget",
          gas: gas.toString(),
        });
        continue;
      }
      const gasUsdc = (gas * maxFeePerGas * ethUsd * 1_000_000n) / 10n ** 18n;
      const netUsd8 = c.edgeUsd8 - gasUsdc * USD8_PER_USDC;
      if (netUsd8 < lstArbMinNetUsd8) {
        adaptive.recordSkipNet(blockNumber, netUsd8);
        logLine({
          event: "lst-arb-skip",
          block: blockNumber.toString(),
          pull: c.pull,
          venue: c.wethVenue?.id,
          reason: "skip-net",
          edgeBps: edgeBpsOf(c.edgeUsd8, c.notionalUsd8).toString(),
          grossUsd: usd8Str(c.edgeUsd8),
          gasUsd: usd8Str(gasUsdc * USD8_PER_USDC),
          netUsd: usd8Str(netUsd8),
        });
        continue;
      }
      const executeArgs = lstArbExecuteArgs(
        c,
        gasUsdc * USD8_PER_USDC + lstArbMinNetUsd8,
        executor,
        deadline,
      );
      try {
        await pc.simulateContract({
          account,
          address: executor,
          abi: executorAbi,
          functionName: "execute",
          args: executeArgs,
        });
      } catch (err) {
        await annotateLstArb(c, err);
        continue;
      }
      plans.push({
        leg: "lst-arb",
        c,
        data: encodeFunctionData({
          abi: executorAbi,
          functionName: "execute",
          args: executeArgs,
        }),
        gas,
        gasUsdc,
        net: netUsd8 / USD8_PER_USDC,
      });
    }
    plans.sort((a, b) => (a.net > b.net ? -1 : 1));
    return plans;
  }

  // LST carry-entry scan: while the exit lane is enabled, buy shares whose
  // fill prices under the vault rate net of gas, up to the hold cap — then
  // hand them to that lane (queue/claim/sell). Entry exists only while the
  // queue still proves the par exit inside the derived horizon: under
  // congestion or with no horizon the buy merely locks in the pool's own
  // discount, so the leg stands down. Each pull source (owner WETH direct,
  // or USDC hopped through a WETH venue) evaluates both entry routes — pool
  // exchange and vault deposit — and keeps the one paying more shares for
  // the same input. The leg has no sell path of its own.
  async function evalLstCarryPlans(
    blockNumber: bigint,
    blockTs: bigint,
    deadline: bigint,
    ownerUsdc: bigint,
    feePerGas: bigint, // this leg's own bid — LST_CARRY_FEE_BID_WEI
    exitFeePerGas: bigint, // the exit lane's bid — the downstream sends' rate
    approveNeeds: Map<string, ApproveNeed>,
  ): Promise<LstCarryPlan[]> {
    const plans: LstCarryPlan[] = [];
    if (
      !lstCarryEnabled ||
      !lstExitEnabled ||
      !wethMarket ||
      !wethToken ||
      !edgeFeeds.WETH
    )
      return plans;

    // One request: feed round, vault rate, and both owner balances.
    const w1 = await runSpecs(
      pc,
      [
        readSpec({
          address: edgeFeeds.WETH,
          abi: feedAbi,
          functionName: "latestRoundData",
        }),
        readSpec({
          address: stableCfg.lstVault,
          abi: lstVaultViewAbi,
          functionName: "convertToAssets",
          args: [WAD],
        }),
        readSpec({
          address: stableCfg.lstVault,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [account.address],
        }),
        readSpec({
          address: wethToken,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [account.address],
        }),
      ],
      evalBatchReads,
    );
    const w1err = w1.find((o) => !o.ok);
    if (w1err) {
      logLine({
        event: "lst-carry-skip",
        block: blockNumber.toString(),
        reason: "read-error",
        error: String(w1err.ok ? "" : w1err.err).slice(0, 300),
      });
      return plans;
    }
    const [, answer, , updatedAt] = (
      w1[0] as { ok: true; value: unknown }
    ).value as readonly [bigint, bigint, bigint, bigint, bigint];
    const ftCarry = feedTier(
      answer,
      updatedAt,
      blockTs,
      edgeStaleSecs,
      edgeDegradedSecs,
    );
    if (ftCarry === 1) wethDegraded = true;
    if (ftCarry === 2) {
      logLine({
        event: "lst-carry-skip",
        block: blockNumber.toString(),
        reason: "feed-stale",
        answer: answer.toString(),
        updatedAt: updatedAt.toString(),
        blockTs: blockTs.toString(),
      });
      return plans;
    }
    const wethFair = answer;
    const rateWad = (w1[1] as { ok: true; value: unknown }).value as bigint;
    const ownerLst = (w1[2] as { ok: true; value: unknown }).value as bigint;
    const ownerWeth = (w1[3] as { ok: true; value: unknown }).value as bigint;
    const usd8PerLst = lstUsd8PerLst(rateWad, wethFair);
    if (usd8PerLst <= 0n) {
      logLine({
        event: "lst-carry-skip",
        block: blockNumber.toString(),
        reason: "bad-rate",
        rateWad: rateWad.toString(),
        wethFair: wethFair.toString(),
      });
      return plans;
    }
    if (ownerLst >= lstCarryMaxSharesUnits) {
      logLine({
        event: "lst-carry-skip",
        block: blockNumber.toString(),
        reason: "hold-cap",
        heldUnits: ownerLst.toString(),
        capUnits: lstCarryMaxSharesUnits.toString(),
      });
      return plans;
    }

    // Size this entry inside the hold cap: the headroom's par value in WETH
    // bounded by the leg's own input cap, then by what each pull can fund.
    const headroomUnits = lstCarryHeadroom(ownerLst, lstCarryMaxSharesUnits);
    const wethCap = lstCarryWethBound(
      headroomUnits,
      rateWad,
      lstCarryMaxWeth,
    );
    const wethIn = ownerWeth < wethCap ? ownerWeth : wethCap;
    const usdcTarget = (wethCap * wethFair) / WAD / USD8_PER_USDC;
    const usdcIn = ownerUsdc < usdcTarget ? ownerUsdc : usdcTarget;

    // The queue-fit gate is this leg's exit proof: the fill it lands is
    // handed to the exit lane's queue path, so price the queue's wait at the
    // FULL cap's asset value — held shares plus this fill could both sit in
    // the queue ahead of it — and require the action-margin fit the queue
    // send itself must meet. Horizon 0 (no manifest) can never prove the
    // exit: the leg stands down entirely.
    const horizon = lstExitHorizon(blockNumber, blockTs);
    const capAssetsWei = lstWethForUnits(lstCarryMaxSharesUnits, rateWad);
    // A discounted fill can mint MORE shares than the headroom the cap-size
    // queue probe prices. When the chosen fill overshoots, re-probe the wait
    // at the actual post-fill holding so the excess can't strand shares past
    // the horizon (the cap-size probe underestimates its wait).
    const postFillQueueFits = async (lstOut: bigint): Promise<boolean> => {
      if (lstOut <= headroomUnits) return true;
      const o = (
        await runSpecs(
          pc,
          [
            readSpec({
              address: stableCfg.lstVault,
              abi: lstVaultViewAbi,
              functionName: "estimateDelayBlocks",
              args: [lstWethForUnits(ownerLst + lstOut, rateWad)],
            }),
          ],
          evalBatchReads,
        )
      )[0];
      if (!o.ok) {
        logLine({
          event: "lst-carry-skip",
          block: blockNumber.toString(),
          reason: "queue-delay-read-error",
          error: String(o.err).slice(0, 300),
        });
        return false;
      }
      const postWait = o.value as bigint;
      if (lstQueueFits(postWait, lstQueueMarginBlocks, blockNumber, horizon))
        return true;
      logLine({
        event: "lst-carry-skip",
        block: blockNumber.toString(),
        reason: "queue-no-fit-postfill",
        queueWaitBlocks: postWait.toString(),
        marginBlocks: lstQueueMarginBlocks.toString(),
        horizonBlock: horizon.toString(),
        postHoldUnits: (ownerLst + lstOut).toString(),
      });
      return false;
    };
    const w2specs: EvalCallSpec<unknown>[] = [
      readSpec({
        address: stableCfg.lstVault,
        abi: lstVaultViewAbi,
        functionName: "estimateDelayBlocks",
        args: [capAssetsWei],
      }),
    ];
    if (wethIn > 0n) {
      w2specs.push(
        stableQuoteSpec(
          stableCfg.lstPool,
          stableCfg.lstPoolWethIndex,
          stableCfg.lstPoolLstIndex,
          wethIn,
        ),
        readSpec({
          address: stableCfg.lstVault,
          abi: lstVaultViewAbi,
          functionName: "convertToShares",
          args: [wethIn],
        }),
      );
    }
    if (usdcIn > 0n) {
      for (const venue of wethMarket.venues) {
        w2specs.push(quoteSpec(venue, segment.usdc, wethToken, usdcIn));
      }
    }
    const w2 = await runSpecs(pc, w2specs, evalBatchReads);
    if (!w2[0].ok) {
      logLine({
        event: "lst-carry-skip",
        block: blockNumber.toString(),
        reason: "queue-delay-read-error",
        error: String(w2[0].err).slice(0, 300),
      });
      return plans;
    }
    const queueWait = w2[0].value as bigint;
    if (!lstQueueFits(queueWait, lstQueueMarginBlocks, blockNumber, horizon)) {
      logLine({
        event: "lst-carry-skip",
        block: blockNumber.toString(),
        reason: "queue-no-fit",
        queueWaitBlocks: queueWait.toString(),
        marginBlocks: lstQueueMarginBlocks.toString(),
        horizonBlock: horizon.toString(),
      });
      return plans;
    }

    // Same reconcile-mark fill-in as the LST leg: queue-covered LST marks at
    // the vault rate, so a purchase's swept shares must not land unpriced.
    // The exit lane owns the mark while it holds a position (and deletes it
    // flat); this only writes it when absent. Exit basis is WETH's own exit
    // px, not the fair feed — see the note at the queue-leg mark write.
    if (!pxMarks.has(pxKey(stableCfg.lstVault))) {
      const wethExitUsd8 =
        (wethToken && pxMarks.get(pxKey(wethToken))?.exit?.usd8PerUnit) ??
        wethFair;
      pxMarks.set(pxKey(stableCfg.lstVault), {
        mark: { usd8PerUnit: usd8PerLst, scale: WAD },
        exit: { usd8PerUnit: lstUsd8PerLst(rateWad, wethExitUsd8), scale: WAD },
      });
    }
    if (!pxMarks.has(pxKey(wethToken))) {
      pxMarks.set(pxKey(wethToken), {
        mark: { usd8PerUnit: wethFair, scale: WAD },
        exit: { usd8PerUnit: wethFair, scale: WAD },
      });
    }

    const cands: LstCarryCand[] = [];
    let w2i = 1;

    // The cheaper-entry chooser: per input, the route paying more shares is
    // strictly better on the same cost basis. The vault route only ever wins
    // while the pool is NOT discounted below the mint rate — the deposit
    // path documents the check anyway rather than assuming it.
    const pickRoute = (
      dy: bigint | null,
      minted: bigint | null,
    ): { route: LstCarryRoute; lstOut: bigint } | null => {
      if (dy === null && minted === null) return null;
      if (dy === null) return { route: "vault", lstOut: minted as bigint };
      if (minted === null) return { route: "pool", lstOut: dy };
      return minted >= dy
        ? { route: "vault", lstOut: minted }
        : { route: "pool", lstOut: dy };
    };

    // WETH pull: owner WETH straight into the entry — no venue fee on the hop.
    if (wethIn > 0n) {
      const dyO = w2[w2i++];
      const mintO = w2[w2i++];
      const dy = dyO.ok ? (dyO.value as bigint) : null;
      const minted = mintO.ok ? (mintO.value as bigint) : null;
      const pick = pickRoute(dy, minted);
      if (pick === null) {
        logLine({
          event: "lst-carry-skip",
          block: blockNumber.toString(),
          pull: "weth",
          reason: "quote-error",
          error: String(!dyO.ok ? dyO.err : mintO.ok ? "" : mintO.err).slice(
            0,
            300,
          ),
        });
      } else if (await postFillQueueFits(pick.lstOut)) {
        const notionalUsd8 = (wethIn * wethFair) / WAD;
        const edgeUsd8 = lstEdgeUsd8(pick.lstOut, usd8PerLst, notionalUsd8);
        cands.push({
          pull: "weth",
          route: pick.route,
          pullToken: wethToken,
          pullAmount: wethIn,
          wethVenue: null,
          wethIn,
          lstOut: pick.lstOut,
          usd8PerLst,
          notionalUsd8,
          edgeUsd8,
        });
        logLine({
          event: "lst-carry-quote",
          block: blockNumber.toString(),
          pull: "weth",
          route: pick.route,
          wethIn: wethIn.toString(),
          lstOut: pick.lstOut.toString(),
          poolDy: dy?.toString(),
          vaultMinted: minted?.toString(),
          edgeBps: edgeBpsOf(edgeUsd8, notionalUsd8).toString(),
          grossUsd: usd8Str(edgeUsd8),
        });
      }
    }

    // USDC pull: hop USDC -> WETH on each WETH venue, then the entry on the
    // hop-2 input. Same conservative chaining as the LST leg — the hop-2
    // input is the hop-1 quote discounted by ARB_SLIPPAGE_BPS.
    const usdcVenues = usdcIn > 0n ? wethMarket.venues : [];
    const hop1s = usdcVenues.map((v) => ({ venue: v, o: w2[w2i++] }));
    const hop2For = hop1s
      .filter((h) => h.o.ok)
      .map((h) => ({
        venue: h.venue,
        hop2In: applySlippage(
          (h.o as { ok: true; value: unknown }).value as bigint,
          slippageBps,
        ),
      }));
    const hop2Outs = await runSpecs(
      pc,
      hop2For.flatMap((h) => [
        stableQuoteSpec(
          stableCfg.lstPool,
          stableCfg.lstPoolWethIndex,
          stableCfg.lstPoolLstIndex,
          h.hop2In,
        ),
        readSpec({
          address: stableCfg.lstVault,
          abi: lstVaultViewAbi,
          functionName: "convertToShares",
          args: [h.hop2In],
        }),
      ]),
      evalBatchReads,
    );
    const hop2ByVenue = new Map(
      hop2For.map((h, i) => [
        h.venue,
        { h, dy: hop2Outs[i * 2], mint: hop2Outs[i * 2 + 1] },
      ]),
    );
    for (const h of hop1s) {
      const venue = h.venue;
      const hop2 = hop2ByVenue.get(venue);
      // The venue is out only when hop-1 failed or BOTH entry routes failed —
      // a dead pool quote still leaves the vault route quotable, and vice
      // versa (pickRoute tolerates the one-sided outcome).
      const err = !h.o.ok
        ? h.o.err
        : hop2 && !hop2.dy.ok && !hop2.mint.ok
          ? hop2.dy.err
          : null;
      if (err !== null || !hop2) {
        logLine({
          event: "lst-carry-skip",
          block: blockNumber.toString(),
          pull: "usdc",
          venue: venue.id,
          reason: "quote-error",
          error: String(err ?? "both entry quotes failed").slice(0, 300),
        });
        continue;
      }
      const hop2In = hop2.h.hop2In;
      const dy = hop2.dy.ok ? (hop2.dy.value as bigint) : null;
      const minted = hop2.mint.ok ? (hop2.mint.value as bigint) : null;
      const pick = pickRoute(dy, minted);
      if (pick === null || !(await postFillQueueFits(pick.lstOut))) continue;
      const notionalUsd8 = usdcIn * USD8_PER_USDC;
      const edgeUsd8 = lstEdgeUsd8(pick.lstOut, usd8PerLst, notionalUsd8);
      cands.push({
        pull: "usdc",
        route: pick.route,
        pullToken: segment.usdc,
        pullAmount: usdcIn,
        wethVenue: venue,
        wethIn: hop2In,
        lstOut: pick.lstOut,
        usd8PerLst,
        notionalUsd8,
        edgeUsd8,
      });
      logLine({
        event: "lst-carry-quote",
        block: blockNumber.toString(),
        pull: "usdc",
        venue: venue.id,
        route: pick.route,
        usdcIn: usdcIn.toString(),
        wethIn: hop2In.toString(),
        lstOut: pick.lstOut.toString(),
        poolDy: dy?.toString(),
        vaultMinted: minted?.toString(),
        edgeBps: edgeBpsOf(edgeUsd8, notionalUsd8).toString(),
        grossUsd: usd8Str(edgeUsd8),
      });
    }
    if (cands.length === 0) {
      logLine({
        event: "lst-carry-skip",
        block: blockNumber.toString(),
        reason: "no-candidates",
        ownerUsdc: ownerUsdc.toString(),
        ownerWeth: ownerWeth.toString(),
      });
      return plans;
    }

    // Same annotation idiom as the stable legs: an allowance-blocked entry is
    // queued for an idle-block top-up rather than sent to its doom.
    const annotateCarry = async (
      c: LstCarryCand,
      err: unknown,
    ): Promise<void> => {
      let allowance: bigint | null = null;
      try {
        allowance = await pc.readContract({
          address: c.pullToken,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account.address, executor],
        });
      } catch {
        // fall through — log without the funding fields
      }
      const pullFails = pullWouldFail(allowance, c.pullAmount);
      if (pullFails) {
        mergeApproveNeed(approveNeeds, {
          token: c.pullToken,
          amount:
            c.pullToken === segment.usdc
              ? usdcApproveTarget
              : c.pullAmount * approvalRounds,
          label: c.pullToken === segment.usdc ? "USDC" : "WETH",
          edgeUsd8: c.edgeUsd8,
        });
      }
      logLine({
        event: DRY_RUN && pullFails ? "lst-carry-dry-run" : "lst-carry-skip",
        block: blockNumber.toString(),
        pull: c.pull,
        route: c.route,
        venue: c.wethVenue?.id,
        reason: "simulate-fail",
        edgeBps: edgeBpsOf(c.edgeUsd8, c.notionalUsd8).toString(),
        pullWouldFail: pullFails || undefined,
        allowanceUnits: allowance?.toString(),
        pullAmountUnits: c.pullAmount.toString(),
        error: String(err).slice(0, 300),
      });
    };

    // Two-phase floor, same as the other legs: breakeven estimate, then floor
    // at notional + gas + LST_CARRY_MIN_NET_USD (in share units) and simulate.
    // The entry's net gate is the spread floor: the fill's vault-rate value
    // must beat its cost basis by LST_CARRY_MIN_SPREAD_BPS net of gas.
    for (const c of cands) {
      if (c.edgeUsd8 < lstCarryMinNetUsd8) continue; // logged at quote time
      const probe = encodeFunctionData({
        abi: executorAbi,
        functionName: "execute",
        args: lstCarryExecuteArgs(c, 0n, executor, deadline),
      });
      let gas: bigint;
      try {
        gas =
          ((await pc.estimateGas({
            account: account.address,
            to: executor,
            data: probe,
          })) *
            130n) /
          100n;
      } catch (err) {
        await annotateCarry(c, err);
        continue;
      }
      if (gas > 10_000_000n) {
        logLine({
          event: "lst-carry-skip",
          block: blockNumber.toString(),
          pull: c.pull,
          reason: "gas-over-budget",
          gas: gas.toString(),
        });
        continue;
      }
      const gasUsdc = (gas * feePerGas * ethUsd * 1_000_000n) / 10n ** 18n;
      // Entry gas at the leg's own bid plus the modeled downstream queue +
      // claim sends at the exit lane's rate — the cycle's all-in cost is what
      // the net gate and the on-chain floor must clear.
      const exitGasUsdc =
        (lstCarryExitGasUnits * exitFeePerGas * ethUsd * 1_000_000n) /
        10n ** 18n;
      const gasUsd8 = (gasUsdc + exitGasUsdc) * USD8_PER_USDC;
      const netUsd8 = c.edgeUsd8 - gasUsd8;
      const netSpreadBps = lstCarryNetSpreadBps(
        c.edgeUsd8,
        gasUsd8,
        c.notionalUsd8,
      );
      if (
        !lstCarryEntryOk({
          edgeUsd8: c.edgeUsd8,
          gasUsd8,
          notionalUsd8: c.notionalUsd8,
          minSpreadBps: lstCarryMinSpreadBps,
          minNetUsd8: lstCarryMinNetUsd8,
        })
      ) {
        logLine({
          event: "lst-carry-skip",
          block: blockNumber.toString(),
          pull: c.pull,
          route: c.route,
          venue: c.wethVenue?.id,
          reason: "skip-net",
          edgeBps: edgeBpsOf(c.edgeUsd8, c.notionalUsd8).toString(),
          netSpreadBps: netSpreadBps.toString(),
          grossUsd: usd8Str(c.edgeUsd8),
          gasUsd: usd8Str(gasUsd8),
          exitGasUsd: usd8Str(exitGasUsdc * USD8_PER_USDC),
          netUsd: usd8Str(netUsd8),
        });
        adaptive.recordSkipNet(blockNumber, netUsd8);
        continue;
      }
      const executeArgs = lstCarryExecuteArgs(
        c,
        gasUsd8 + lstCarryMinNetUsd8,
        executor,
        deadline,
      );
      try {
        await pc.simulateContract({
          account,
          address: executor,
          abi: executorAbi,
          functionName: "execute",
          args: executeArgs,
        });
      } catch (err) {
        await annotateCarry(c, err);
        continue;
      }
      plans.push({
        leg: "lst-carry",
        c,
        data: encodeFunctionData({
          abi: executorAbi,
          functionName: "execute",
          args: executeArgs,
        }),
        gas,
        gasUsdc,
        net: netUsd8 / USD8_PER_USDC,
      });
    }
    plans.sort((a, b) => (a.net > b.net ? -1 : 1));
    return plans;
  }

  // Two-hop pair scan: every market x buyVenue x sellVenue triple. Each
  // triple's sell quote depends on its buy quote (the sell leg sizes to the
  // buy's slippage floor), so a triple is the parallel unit — the 12 triples
  // race in lanes and their events come out in the old nested-loop order.
  // Contenders then estimate->simulate in lanes likewise; each lane's
  // approve-needs merge after the wave, in contender order.
  async function evalPairPlans(
    blockNumber: bigint,
    deadline: bigint,
    usdcIn: bigint,
    ownerUsdc: bigint,
    maxFeePerGas: bigint,
    approveNeeds: Map<string, ApproveNeed>,
  ): Promise<Plan[]> {
    const pairPlans: Plan[] = [];
    // Principal must cover at least the floor a lane will send against. The
    // thin lane's floor is lower than the pair tier's, so with it enabled
    // the bound relaxes to it (the gross filter below still keeps
    // contenders honest per-lane).
    const minPrincipal =
      thinBand.enabled && thinBand.minNetUnits < minProfit
        ? thinBand.minNetUnits
        : minProfit;
    if (usdcIn < minPrincipal) {
      logLine({
        event: "skip",
        block: blockNumber.toString(),
        reason: "owner-usdc-below-min-profit",
        ownerUsdc: ownerUsdc.toString(),
      });
      // With the flash lane armed, a thin wallet is not a dead end: the
      // discovery quotes below still map the market's venue pairs (0-amount
      // quotes just read as zero-profit candidates), and the flash block
      // re-quotes every leg at the borrowed size — borrowed principal needs
      // no owner balance. Self-funded plans still cannot form because
      // contenders stay empty.
      if (!(flashBandEnabled && flashExecAddr)) return pairPlans;
    }
    const triples: { market: ArbMarket; buy: Venue; sell: Venue }[] = [];
    for (const market of segment.markets) {
      for (const buy of market.venues) {
        for (const sell of market.venues) {
          if (buy === sell) continue;
          triples.push({ market, buy, sell });
        }
      }
    }
    // Buy quotes for every triple — one request. A triple's sell leg sizes to
    // its buy's slippage floor (that amount is guaranteed on hand even if the
    // buy fills at its floor; dust above it goes home via sweepTokens as
    // base, not USDC), so sells for the quoting triples follow in a second
    // request. FLASH_FAST_PATH skips both self-sized waves: its candidates
    // are only discovery carriers for the flash-size requote below. The
    // quote-error/candidate sequence otherwise walks triples in order —
    // identical to the per-triple lane output.
    const buyOuts = flashFastPath
      ? []
      : await quoteWave(
          pc,
          triples.map(({ market, buy }) => ({
            venue: buy,
            tokenIn: segment.usdc,
            tokenOut: market.baseToken,
            amountIn: usdcIn,
          })),
        );
    const sellTriples = triples
      .map((t, i) => ({ t, i }))
      .filter(({ i }) => buyOuts[i]?.ok === true)
      .map(({ t, i }) => ({
        t,
        i,
        sellIn: applySlippage(
          (buyOuts[i] as { ok: true; value: bigint }).value,
          slippageBps,
        ),
      }));
    const sellOuts = flashFastPath
      ? []
      : await quoteWave(
          pc,
          sellTriples.map(({ t, sellIn }) => ({
            venue: t.sell,
            tokenIn: t.market.baseToken,
            tokenOut: segment.usdc,
            amountIn: sellIn,
          })),
        );
    const sellBy = new Map(sellTriples.map((s, j) => [s.i, sellOuts[j]]));
    const candidates: Candidate[] = [];
    if (flashFastPath) {
      // A flash-only lane does not need the self-sized round trip merely to
      // enumerate venue pairs. Seed zero-valued candidates for every static
      // triple; the flash ladder below re-quotes each one at borrowed size
      // before any plan can form.
      for (const { market, buy, sell } of triples) {
        candidates.push({
          market,
          buy,
          sell,
          baseOut: 0n,
          sellIn: 0n,
          usdcBack: 0n,
          profit: 0n,
        });
      }
    } else {
      triples.forEach(({ market, buy, sell }, i) => {
        const bo = buyOuts[i];
        if (!bo.ok) {
          logLine({
            event: "quote-error",
            block: blockNumber.toString(),
            base: market.base,
            buy: buy.id,
            sell: sell.id,
            error: String(bo.err).slice(0, 300),
          });
          return;
        }
        const baseOut = bo.value;
        const sellIn = applySlippage(baseOut, slippageBps);
        const so = sellBy.get(i);
        if (!so || !so.ok) {
          logLine({
            event: "quote-error",
            block: blockNumber.toString(),
            base: market.base,
            buy: buy.id,
            sell: sell.id,
            error: String(so && !so.ok ? so.err : "").slice(0, 300),
          });
          return;
        }
        candidates.push({
          market,
          buy,
          sell,
          baseOut,
          sellIn,
          usdcBack: so.value,
          profit: so.value - usdcIn,
        });
      });
    }
    candidates.sort((a, b) => (a.profit > b.profit ? -1 : 1));
    // Same-band revert brake, pre-simulate: a cooled band's candidate drops
    // out here — the pair scan doesn't pay its estimate/simulate waves, and
    // its absence frees the thin/flash lanes below (a cooled main band
    // can't block a thin fill it would never take). The ranked filter
    // remains the backstop for keys built later (edge, sweep).
    const liveCandidates = candidates.filter(
      (c) =>
        !bandCooled(
          bandGate,
          [`pair:${c.market.base}:${c.buy.id}>${c.sell.id}`],
          blockNumber,
        ),
    );
    if (liveCandidates.length !== candidates.length) {
      logLine({
        event: "band-cooldown-skip",
        block: blockNumber.toString(),
        suppressed: (candidates.length - liveCandidates.length).toString(),
      });
    }
    for (const c of flashFastPath ? [] : candidates.slice(0, 6)) {
      logLine({
        event: "quote",
        block: blockNumber.toString(),
        base: c.market.base,
        buy: c.buy.id,
        sell: c.sell.id,
        baseOut: c.baseOut.toString(),
        usdcBack: c.usdcBack.toString(),
        profitUnits: c.profit.toString(),
      });
    }

    // Rank contenders by NET profit, not gross: venue pairs cost different gas, and the
    // tx fee is paid in ETH which the contract's token-delta assert cannot see. Gas is
    // data-independent for this fixed call shape, so estimate once per contender on the
    // gross-floor build, then rebuild with the net-aware floor (minProfit + gasUsdc) and
    // simulate — a fill that cannot cover gas+floor then reverts atomically instead of
    // landing a net loss.
    const contenders = liveCandidates.filter((c) => c.profit >= minProfit);
    if (contenders.length === 0) {
      const best = candidates[0];
      logLine({
        event: "skip",
        block: blockNumber.toString(),
        best: best
          ? `${best.market.base} ${best.buy.id}->${best.sell.id} ${best.profit}`
          : "none",
      });
      // With no downstream lane armed this ends the block's pair eval, as
      // before. When the thin lane is on the flow must continue: it
      // re-scores exactly the candidates this filter dropped (suppression
      // keys on an executable plan, not on a contender). Same for the flash
      // lane: borrowed principal needs no contender — it re-quotes every
      // source candidate at the flash size below.
      if (!thinBand.enabled && !(flashBandEnabled && flashExecAddr)) {
        return pairPlans;
      }
    }
    const buildPlan = (c: Candidate, floor: bigint) => {
      const calls: Call[] = [
        ...legCalls(
          segment.usdc,
          c.buy,
          segment.usdc,
          c.market.baseToken,
          usdcIn,
          c.sellIn,
          executor,
          deadline,
        ),
        ...legCalls(
          segment.usdc,
          c.sell,
          c.market.baseToken,
          segment.usdc,
          c.sellIn,
          usdcIn + floor, // sell leg itself must return principal + floor
          executor,
          deadline,
        ),
      ];
      return {
        executeArgs: [
          calls,
          segment.usdc,
          usdcIn,
          segment.usdc,
          floor,
          [c.market.baseToken],
        ] as const,
      };
    };
    const annotateFunding = async (
      event: string,
      c: Candidate,
      err: unknown,
      needs: Map<string, ApproveNeed>,
    ): Promise<void> => {
      // On a fresh --dry-run the one-time funding approve has not happened, so the
      // pull reverts here; surface the would-be trade with the cause attached.
      // Same as the edge annotator: this secondary read must not abort the
      // remaining contenders and the edge scan on a transient RPC failure.
      let allowance: bigint | null = null;
      try {
        allowance = await pc.readContract({
          address: segment.usdc,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account.address, executor],
        });
      } catch {
        // fall through — log without the funding fields
      }
      const pullFails = pullWouldFail(allowance, usdcIn);
      if (pullFails) {
        mergeApproveNeed(needs, {
          token: segment.usdc,
          amount: usdcApproveTarget,
          label: "USDC",
          edgeUsd8: c.profit * USD8_PER_USDC,
        });
      }
      logLine({
        event: DRY_RUN && pullFails ? "dry-run" : event,
        block: blockNumber.toString(),
        base: c.market.base,
        buy: c.buy.id,
        sell: c.sell.id,
        profitUnits: c.profit.toString(),
        pullWouldFail: pullFails || undefined,
        allowanceUnits: allowance?.toString(),
        ownerUsdcUnits: ownerUsdc.toString(),
        hint: pullFails
          ? "executor USDC allowance below principal — a live run renews it via approve-topup on an idle block"
          : undefined,
        error: String(err).slice(0, 300),
      });
    };
    // One estimate->net->simulate pass over a candidate at a given net
    // floor. The pair tier and the thin-band lane share this path verbatim —
    // the only difference between them is the floor the execute args and the
    // net gate are built against.
    const evalCandidate = async (
      c: Candidate,
      floor: bigint,
      thin: boolean,
      needs: Map<string, ApproveNeed>,
    ): Promise<Plan | null> => {
      const probe = encodeFunctionData({
        abi: executorAbi,
        functionName: "execute",
        args: buildPlan(c, floor).executeArgs,
      });
      let gas: bigint;
      try {
        gas =
          ((await pc.estimateGas({
            account: account.address,
            to: executor,
            data: probe,
          })) *
            130n) /
          100n;
      } catch (err) {
        await annotateFunding("simulate-fail", c, err, needs);
        return null;
      }
      // 2026-10-05 rules: 10M gas per tx (was 30M); over-budget refused at RPC.
      if (gas > 10_000_000n) {
        logLine({
          event: "gas-over-budget",
          block: blockNumber.toString(),
          base: c.market.base,
          gas: gas.toString(),
        });
        return null;
      }
      // fee * gas * $/ETH -> USDC units
      const gasUsdc = (gas * maxFeePerGas * ethUsd * 1_000_000n) / 10n ** 18n;
      const net = c.profit - gasUsdc;
      if (net < floor) {
        adaptive.recordSkipNet(blockNumber, net * USD8_PER_USDC);
        logLine({
          event: "skip-net",
          block: blockNumber.toString(),
          base: c.market.base,
          buy: c.buy.id,
          sell: c.sell.id,
          thin: thin || undefined,
          grossUnits: c.profit.toString(),
          gasUsdc: gasUsdc.toString(),
          netUnits: net.toString(),
        });
        return null;
      }
      const plan = buildPlan(c, floor + gasUsdc);
      const data = encodeFunctionData({
        abi: executorAbi,
        functionName: "execute",
        args: plan.executeArgs,
      });
      try {
        await pc.simulateContract({
          account,
          address: executor,
          abi: executorAbi,
          functionName: "execute",
          args: plan.executeArgs,
        });
      } catch (err) {
        await annotateFunding("simulate-fail", c, err, needs);
        return null;
      }
      return { c, data, gas, net, thin: thin || undefined };
    };
    const candNeeds = contenders.map(() => new Map<string, ApproveNeed>());
    const candPlans =
      contenders.length > 0
        ? await evalLanes.run(
            contenders.map(
              (c, i) => () => evalCandidate(c, minProfit, false, candNeeds[i]),
            ),
          )
        : [];
    for (const p of candPlans) if (p) pairPlans.push(p);
    for (const m of candNeeds) {
      for (const n of m.values()) mergeApproveNeed(approveNeeds, n);
    }

    // Multi-pair bundle (ARB_MULTI_PAIR): when several contenders cleared
    // their own net gate, merge the top ones into a single execute() — one
    // tx instead of several serial sends. Each pair keeps its own sell-leg
    // floor (minProfit + its gas share), the summed minProfit covers the
    // whole bundle, and one revert nukes everything atomically. Principal
    // is the sum of the pairs' usdcIn and must fit the wallet.
    const good = candPlans.filter((p): p is Plan => p !== null);
    // The bundle's transferFrom must also fit the current USDC grant.
    // Feed min(ownerUsdc, allowance) as the affordability budget so a
    // shrinking grant shrinks the bundle instead of disabling it — an
    // idle-block top-up may never fire while profitable singles keep
    // winning the send slot. The read only runs when bundling could
    // form: with the flag off or <2 cleared plans there is nothing to
    // gate, and queuing a need would send a pointless approval.
    let pullAllowance: bigint | null = null;
    if (multiPair.enabled && good.length >= 2) {
      try {
        pullAllowance = await pc.readContract({
          address: segment.usdc,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account.address, executor],
        });
      } catch {
        // unknown — let the simulate below be the gate
      }
    }
    const pullBudget =
      pullAllowance !== null && pullAllowance < ownerUsdc
        ? pullAllowance
        : ownerUsdc;
    const bundle = selectBundle(good, usdcIn, pullBudget, multiPair);
    if (
      !bundle.ok &&
      good.length >= 2 &&
      pullAllowance !== null &&
      pullAllowance < usdcIn * 2n
    ) {
      // Grant-bound, not wallet-bound: queue the wider grant on the
      // idle-block top-up path — usdcApproveTarget is sized for
      // maxPairs pulls up front, so any routine renewal covers bundles.
      mergeApproveNeed(approveNeeds, {
        token: segment.usdc,
        amount: usdcIn * BigInt(multiPair.maxPairs) * approvalRounds,
        label: "USDC multi-pair",
        edgeUsd8:
          good.reduce((s, p) => s + p.c.profit, 0n) * 100n,
      });
      logLine({
        event: "multi-skip",
        block: blockNumber.toString(),
        reason: "pull-allowance-below-pull",
        pairs: good.length,
        allowance: pullAllowance.toString(),
      });
    }
    if (bundle.ok) {
      const picked = bundle.picked;
      const pull = bundle.pull;
      // Estimate the bundle once on a provisional floor, then rebuild
        // with the gas-aware floor — same convention as evalCandidate.
        const provisionalFloor = minProfit * BigInt(picked.length);
        const combinedCalls: Call[] = picked.flatMap((p: Plan) => {
          const bp = buildPlan(p.c, minProfit);
          return bp.executeArgs[0];
        });
        const sweepToks = [
          ...new Set(picked.map((p: Plan) => p.c.market.baseToken)),
        ] as Address[];
        const mkArgs = (floor: bigint) =>
          [
            combinedCalls,
            segment.usdc,
            pull,
            segment.usdc,
            floor,
            sweepToks,
          ] as const;
        try {
          const probe = encodeFunctionData({
            abi: executorAbi,
            functionName: "execute",
            args: mkArgs(provisionalFloor),
          });
          let gas =
            ((await pc.estimateGas({
              account: account.address,
              to: executor,
              data: probe,
            })) *
              130n) /
            100n;
          if (gas > 10_000_000n) {
            logLine({
              event: "multi-gas-over-budget",
              block: blockNumber.toString(),
              gas: gas.toString(),
              pairs: picked.length,
            });
            throw new Error("gas-over-budget");
          }
          const gasUsdc =
            (gas * maxFeePerGas * ethUsd * 1_000_000n) / 10n ** 18n;
          const gross = picked.reduce((s, p) => s + p.c.profit, 0n);
          const net = gross - gasUsdc;
          if (net < minProfit) {
            logLine({
              event: "multi-skip",
              block: blockNumber.toString(),
              reason: "net-below-floor",
              pairs: picked.length,
              netUnits: net.toString(),
            });
          } else {
            const args = mkArgs(provisionalFloor + gasUsdc);
            await pc.simulateContract({
              account,
              address: executor,
              abi: executorAbi,
              functionName: "execute",
              args,
            });
            pairPlans.push({
              c: picked[0]!.c,
              data: encodeFunctionData({
                abi: executorAbi,
                functionName: "execute",
                args,
              }),
              gas,
              net,
              multi: picked.length,
              bases: picked.map((p) => p.c.market.base),
              bandKeys: picked.map(
                (p) =>
                  `pair:${p.c.market.base}:${p.c.buy.id}>${p.c.sell.id}`,
              ),
            });
          }
        } catch (err) {
          logLine({
            event: "multi-simulate-fail",
            block: blockNumber.toString(),
            pairs: picked.length,
            error: String(err).slice(0, 300),
          });
        }
    }

    // Flash-funded band lane (ARB_FLASH_BAND, default off): candidates are
    // re-quoted at min(available Aave USDC liquidity on the reserve's aToken,
    // FLASH_BAND_MAX_USDC) and rebuilt as an ArbFlashExecutor.run() — the
    // verbatim legCalls list, same net-of-gas floor, plus the pool's flash
    // premium charged into the gate. The thin lane keeps its own cheaper
    // floor: its margins are thinner than the premium, so it is untouched.
    // When the flash size cannot beat the self-funded usdcIn the trade is
    // the same round trip plus the premium, so it is not even quoted. Both
    // variants land in pairPlans
    // and the block's net ranking picks the better one — the flash plan
    // wins exactly when the band is deep enough that extra size earns more
    // than premium + the bigger gas bill (the faithful form of "size
    // beyond the BAND_MAX_USDC cap"). Its presence also counts as a main
    // plan for the thin lane's suppression below.
    // Sources: main-tier contenders when they exist — but an empty
    // contender list is not a dead end for borrowed principal: the band may
    // only be profitable at flash size (the very gap this lane covers), or
    // the wallet may be below the principal floor entirely. In that case the
    // WHOLE live candidate list is re-quoted at flashSize — not a top-6
    // slice: the list is ranked by usdcIn-quoted profit, which is exactly
    // the wrong order for picking flash sources (a deep pair reads as a
    // small or negative profit at the self-funded size and would rank out).
    // The net gate below still keeps flash plans honest.
    const inFlashScope = (c: Candidate) =>
      flashBaseFilter.size === 0 || flashBaseFilter.has(c.market.base);
    const scopedContenders = contenders.filter(inFlashScope);
    // Scope before choosing the source pool. Otherwise a WBTC self-funded
    // contender in the main runner can suppress the WETH flash fallback even
    // though FLASH_BASES=WETH will discard that contender. When this lane has
    // no in-scope contender, borrowed size may still make an in-scope live
    // candidate profitable, so fall back to that base's full live list.
    const flashSources =
      scopedContenders.length > 0
        ? scopedContenders
        : liveCandidates.filter(inFlashScope);
    if (
      flashBandEnabled &&
      flashExecAddr &&
      flashSources.length > 0 &&
      !muteActive(
        BigInt(flashBandFailTrip),
        blockNumber,
        flashMutedUntilBlock,
      )
    ) {
      try {
        if (flashPremiumBps === null) {
          // Same lazy read the redeem leg performs — a boot-time RPC hiccup
          // must not disable the lane for the run.
          flashPremiumBps = await pc.readContract({
            address: stableCfg.aavePool,
            abi: aavePoolViewAbi,
            functionName: "FLASHLOAN_PREMIUM_TOTAL",
          });
        }
        // getReserveData is re-read every eval: its configuration field
        // carries the flags that revert a send (paused/frozen/flashloan
        // disabled), so one read is both the aToken resolution AND the
        // pre-send liveness check — cheaper than a failed flashLoanSimple.
        const firstFlashRead = flashAToken === null;
        const reserve = await pc.readContract({
          address: stableCfg.aavePool,
          abi: aavePoolViewAbi,
          functionName: "getReserveData",
          args: [segment.usdc],
        });
        flashAToken = reserve[8] as Address;
        if (firstFlashRead) {
          logLine({
            event: "flash-config",
            block: blockNumber.toString(),
            executor: flashExecAddr,
            aToken: flashAToken,
            flashPremiumBps: flashPremiumBps.toString(),
            maxUsdc: flashBandMaxUsdc.toString(),
            sizesUnits: (flashBandSizeLadder.length > 0
              ? flashBandSizeLadder
              : [flashBandMaxUsdc]
            ).map((x) => x.toString()),
          });
        }
        const cfg = reserve[0] as bigint;
        const reserveOk = flashReserveOk(cfg);
        const aaveLiq = reserveOk
          ? await pc.readContract({
              address: segment.usdc,
              abi: erc20Abi,
              functionName: "balanceOf",
              args: [flashAToken],
            })
          : 0n;
        const flashCap =
          aaveLiq < flashBandMaxUsdc ? aaveLiq : flashBandMaxUsdc;
        const flashSizes = [
          ...new Set(
            (flashBandSizeLadder.length > 0
              ? flashBandSizeLadder
              : [flashBandMaxUsdc]
            )
              .map((s) => (s < flashCap ? s : flashCap))
              .filter((s) => s > 0n),
          ),
        ].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
        const premiumBps = flashPremiumBps;
        if (premiumBps === null) {
          throw new Error("flash premium missing after lazy read");
        }
        if (!reserveOk) {
          logLine({
            event: "flash-skip",
            block: blockNumber.toString(),
            reason: "reserve-flag",
            active: ((cfg >> 56n) & 1n) === 1n ? "1" : "0",
            frozen: ((cfg >> 57n) & 1n) === 1n ? "1" : "0",
            paused: ((cfg >> 60n) & 1n) === 1n ? "1" : "0",
            flashEnabled: ((cfg >> 63n) & 1n) === 1n ? "1" : "0",
          });
        } else if (flashSizes.length === 0 || flashSizes[0] <= usdcIn) {
          logLine({
            event: "flash-skip",
            block: blockNumber.toString(),
            reason: "no-size-gain",
            flashSizeUnits: (flashSizes[0] ?? flashCap).toString(),
            usdcInUnits: usdcIn.toString(),
          });
        } else {
        // Probe the ladder in dependent quote batches. A venue's sell size
        // depends on its buy output; the state-overridden aggregator performs
        // buy -> slippage-floor resize -> sell inside one eth_call per rung.
        const ladderSizes = flashSizes.filter((flashSize) => flashSize > usdcIn);
        interface FlashCand {
          c: Candidate;
          baseOut: bigint;
          sellIn: bigint;
          owed: bigint;
          profit: bigint; // usdcBack - owed (before gas)
        }
        interface FlashQuoteReq {
          flashSize: bigint;
          c: Candidate;
          buyTarget: Address;
          buyData: Hex;
          sellTarget: Address;
          sellData: Hex;
          sellAmountOffset: bigint;
        }
        // Calldata byte offsets include the 4-byte selector. Uniswap's tuple
        // and Curve's args place amountIn in the third word; Balancer's
        // dynamically encoded querySwap tuple places amount at byte 292.
        const sellAmountOffset = (venue: Venue): bigint =>
          venue.kind === "balancerV2" ? 292n : 68n;
        const quoteReqs: FlashQuoteReq[] = [];
        for (const flashSize of ladderSizes) {
          for (const c of flashSources) {
            const buySpec = quoteSpec(
              c.buy,
              segment.usdc,
              c.market.baseToken,
              flashSize,
            );
            // Placeholder amount: the dependent quote contract patches it to
            // the buy output less FLASH_SLIPPAGE_BPS.
            const sellSpec = quoteSpec(
              c.sell,
              c.market.baseToken,
              segment.usdc,
              1n,
            );
            quoteReqs.push({
              flashSize,
              c,
              buyTarget: buySpec.to,
              buyData: buySpec.data,
              sellTarget: sellSpec.to,
              sellData: sellSpec.data,
              sellAmountOffset: sellAmountOffset(c.sell),
            });
          }
        }
        // One aggregate call covers the measured production ladder. Larger
        // experimental ladders are chunked at the size already proven live:
        // ladderSizes is descending, so the first chunk preserves the
        // established 12k-42k rungs and later chunks carry only the added
        // small probes. Chunks run in parallel; a probe-chunk transport
        // failure therefore cannot turn into no-quote outcomes for the
        // established lane. ARB_EVAL_BATCH=0 keeps the old two-wave path: a
        // gateway without state-override support must not lose the lane.
        const flashQuoteBatchMaxChains = 84;
        const quoteBatches: FlashQuoteReq[][] = [];
        for (let i = 0; i < quoteReqs.length; i += flashQuoteBatchMaxChains) {
          quoteBatches.push(quoteReqs.slice(i, i + flashQuoteBatchMaxChains));
        }
        const quoteOuts = evalBatchReads
          ? await (async (): Promise<ReadOutcome<FlashQuoteResult>[]> => {
              // Start probe chunks with the production batch, but never let
              // them delay it: once the first (established-rung) batch is
              // back, use only probe batches that have already settled. A
              // still-pending probe is simply absent for this block; it was
              // added to measure persistent thin bands, not to slow down the
              // proven high-speed ladder. The underlying probe call is still
              // observed so a late failure cannot become an unhandled
              // rejection.
              const settledBatches: (
                | ReadOutcome<FlashQuoteResult>[]
                | undefined
              )[] = quoteBatches.map(() => undefined);
              const batchPromises = quoteBatches.map((batch, i) =>
                runFlashQuoteBatch(pc, batch, flashSlippageBps).then(
                  (outs) => {
                    settledBatches[i] = outs;
                    return outs;
                  },
                ),
              );
              for (let i = 1; i < batchPromises.length; i++) {
                void batchPromises[i].catch(() => undefined);
              }
              const outs: ReadOutcome<FlashQuoteResult>[] = [
                ...(await batchPromises[0]),
              ];
              for (let i = 1; i < quoteBatches.length; i++) {
                const settled = settledBatches[i];
                if (settled) {
                  outs.push(...settled);
                } else {
                  outs.push(
                    ...quoteBatches[i].map(
                      (): ReadOutcome<FlashQuoteResult> => ({
                        ok: false,
                        err: new Error("flash probe quote did not settle first"),
                      }),
                    ),
                  );
                }
              }
              return outs;
            })()
          : (
              await evalLanes.run(
                ladderSizes.map((flashSize) => async () => {
                  const reqs = quoteReqs.filter(
                    (q) => q.flashSize === flashSize,
                  );
                  const buyOuts = await quoteWave(
                    pc,
                    reqs.map((q) => ({
                      venue: q.c.buy,
                      tokenIn: segment.usdc,
                      tokenOut: q.c.market.baseToken,
                      amountIn: q.flashSize,
                    })),
                  );
                  const sellReqs = reqs
                    .map((q, i) => ({ q, i }))
                    .filter(({ i }) => buyOuts[i].ok)
                    .map(({ q, i }) => ({
                      q,
                      i,
                      sellIn: applySlippage(
                        (buyOuts[i] as { ok: true; value: bigint }).value,
                        flashSlippageBps,
                      ),
                    }));
                  const sellOuts = await quoteWave(
                    pc,
                    sellReqs.map(({ q, sellIn }) => ({
                      venue: q.c.sell,
                      tokenIn: q.c.market.baseToken,
                      tokenOut: segment.usdc,
                      amountIn: sellIn,
                    })),
                  );
                  const sellBy = new Map(
                    sellReqs.map((r, j) => [r.i, sellOuts[j]]),
                  );
                  return reqs.map((q, i): ReadOutcome<{
                    baseOut: bigint;
                    usdcOut: bigint;
                  }> => {
                    const bo = buyOuts[i];
                    const so = sellBy.get(i);
                    if (!bo.ok) return { ok: false, err: bo.err };
                    if (!so) {
                      return { ok: false, err: new Error("sell quote missing") };
                    }
                    if (!so.ok) return { ok: false, err: so.err };
                    return {
                      ok: true,
                      value: { baseOut: bo.value, usdcOut: so.value },
                    };
                  });
                }),
              )
            ).flat();
        const candsBySize = new Map<bigint, FlashCand[]>();
        for (const flashSize of ladderSizes) candsBySize.set(flashSize, []);
        quoteReqs.forEach((q, i) => {
          const out = quoteOuts[i];
          if (!out?.ok) return;
          const premiumUnits = (q.flashSize * premiumBps) / 10_000n;
          const sellIn = applySlippage(out.value.baseOut, flashSlippageBps);
          const owed = q.flashSize + premiumUnits;
          candsBySize.get(q.flashSize)!.push({
            c: q.c,
            baseOut: out.value.baseOut,
            sellIn,
            owed,
            profit: out.value.usdcOut - owed,
          });
        });
        interface FlashEvalUnit {
          f: FlashCand;
          flashSize: bigint;
          premiumUnits: bigint;
        }
        const evalUnits: FlashEvalUnit[] = [];
        for (const flashSize of ladderSizes) {
          const flashCands = candsBySize.get(flashSize)!;
          flashCands.sort((a, b) => (a.profit > b.profit ? -1 : 1));
          const flashContenders = flashCands.filter(
            (f) => f.profit >= minProfit,
          );
          if (flashContenders.length === 0) {
            logLine({
              event: "flash-skip",
              block: blockNumber.toString(),
              reason:
                flashCands.length === 0 ? "no-quote" : "no-profitable-cand",
              sizeUnits: flashSize.toString(),
              bestProfitUnits: flashCands[0]?.profit.toString(),
            });
            continue;
          }
          const premiumUnits = (flashSize * premiumBps) / 10_000n;
          for (const f of flashContenders) {
            evalUnits.push({ f, flashSize, premiumUnits });
          }
        }
        // Same estimate->net->simulate shape as evalCandidate. The on-chain
        // assert floors the trip at owed + floor + gasUsdc.
        const evalFlashCandidate = async (
          f: FlashCand,
          flashSize: bigint,
          premiumUnits: bigint,
        ): Promise<Plan | null> => {
          const buildFlash = (floor: bigint) => {
            const calls: Call[] = [
              ...legCalls(
                segment.usdc,
                f.c.buy,
                segment.usdc,
                f.c.market.baseToken,
                flashSize,
                f.sellIn,
                flashExecAddr,
                deadline,
              ),
              ...legCalls(
                segment.usdc,
                f.c.sell,
                f.c.market.baseToken,
                segment.usdc,
                f.sellIn,
                f.owed + floor,
                flashExecAddr,
                deadline,
              ),
            ];
            return [
              calls,
              flashSize,
              segment.usdc,
              floor,
              [f.c.market.baseToken],
            ] as const;
          };
          const probe = encodeFunctionData({
            abi: flashExecutorAbi,
            functionName: "run",
            args: buildFlash(minProfit),
          });
          const gasKey = [
            f.c.market.base,
            f.c.buy.id,
            f.c.sell.id,
            flashSize.toString(),
          ].join(":");
          for (const [key, entry] of flashGasCache) {
            if (blockNumber - entry.block > FLASH_GAS_CACHE_TTL_BLOCKS) {
              flashGasCache.delete(key);
            }
          }
          const estimateRouteGas = async (): Promise<bigint | null> => {
            try {
              const freshGas =
                ((await pc.estimateGas({
                  account: account.address,
                  to: flashExecAddr,
                  data: probe,
                })) *
                  130n) /
                100n;
              flashGasCache.set(gasKey, { gas: freshGas, block: blockNumber });
              return freshGas;
            } catch (err) {
              logLine({
                event: "flash-simulate-fail",
                block: blockNumber.toString(),
                base: f.c.market.base,
                buy: f.c.buy.id,
                sell: f.c.sell.id,
                error: String(err).slice(0, 300),
              });
              return null;
            }
          };
          const cachedGas = flashGasCache.get(gasKey);
          let usedCachedGas = false;
          let gas: bigint | undefined;
          if (
            cachedGas &&
            blockNumber - cachedGas.block <= FLASH_GAS_CACHE_TTL_BLOCKS
          ) {
            gas = cachedGas.gas;
            usedCachedGas = true;
          } else {
            gas = (await estimateRouteGas()) ?? undefined;
            if (gas === undefined) return null;
          }
          const skimGasUsdc =
            flashProfitSweepTo &&
            flashProfitSweepTo.toLowerCase() !== account.address.toLowerCase()
              ? (flashProfitSkimGas *
                  maxFeePerGas *
                  ethUsd *
                  1_000_000n) /
                10n ** 18n
              : 0n;
          const gasCost = (gasLimit: bigint) => {
            const gasUsdc =
              (gasLimit * maxFeePerGas * ethUsd * 1_000_000n) / 10n ** 18n;
            return { gasUsdc, totalGasUsdc: gasUsdc + skimGasUsdc };
          };
          let { gasUsdc, totalGasUsdc } = gasCost(gas);
          let net = f.profit - totalGasUsdc;
          if (net < minProfit && usedCachedGas) {
            // Cached gas can be stale high after tick crossings disappear. A
            // candidate that only fails the floor under the old limit gets one
            // fresh estimate before it is skipped.
            const freshGas = await estimateRouteGas();
            if (freshGas !== null && freshGas !== gas) {
              gas = freshGas;
              ({ gasUsdc, totalGasUsdc } = gasCost(gas));
              net = f.profit - totalGasUsdc;
            }
          }
          if (gas > 10_000_000n) {
            logLine({
              event: "gas-over-budget",
              block: blockNumber.toString(),
              base: f.c.market.base,
              gas: gas.toString(),
              flash: true,
            });
            return null;
          }
          if (net < minProfit) {
            logLine({
              event: "skip-net",
              block: blockNumber.toString(),
              base: f.c.market.base,
              buy: f.c.buy.id,
              sell: f.c.sell.id,
              flash: true,
              grossUnits: f.profit.toString(),
              premiumUnits: premiumUnits.toString(),
              gasUsdc: gasUsdc.toString(),
              skimGasUsdc: skimGasUsdc.toString(),
              netUnits: net.toString(),
            });
            return null;
          }
          const args = buildFlash(minProfit + totalGasUsdc);
          try {
            await pc.simulateContract({
              account,
              address: flashExecAddr,
              abi: flashExecutorAbi,
              functionName: "run",
              args,
              gas,
            });
          } catch (err) {
            logLine({
              event: "flash-simulate-fail",
              block: blockNumber.toString(),
              base: f.c.market.base,
              buy: f.c.buy.id,
              sell: f.c.sell.id,
              error: String(err).slice(0, 300),
            });
            return null;
          }
          return {
            c: f.c,
            data: encodeFunctionData({
              abi: flashExecutorAbi,
              functionName: "run",
              args,
            }),
            gas,
            net,
            flash: true,
            to: flashExecAddr,
            flashSize,
            flashGross: f.profit,
          };
        };
        // FLASH_FAST_PATH exists because freshness is the lane's edge. Try
        // the best gross contender first: gas is nearly constant across the
        // venue routes, so the gross winner is almost always the net winner,
        // and waiting on lower contenders previously delayed the send by
        // their slowest estimate/simulate failure. A failure (or a plan the
        // revert gate will reject) falls through to the next-best contender;
        // cap the stale fallback chain so a bad block cannot consume the next
        // one. The full runner keeps evaluating every contender because flash
        // is only one of several lanes there.
        const flashBandKeys = (
          c: Pick<Candidate, "market" | "buy" | "sell">,
        ): string[] => {
          const key = bandKeyOf("pair", {
            base: c.market.base,
            buy: c.buy.id,
            sell: c.sell.id,
          });
          return key === undefined ? [] : [key];
        };
        const flashPlanPassesBandGate = (p: Plan): boolean => {
          const keys = flashBandKeys(p.c);
          if (keys.length === 0) return true;
          if (bandCooled(bandGate, keys, blockNumber)) return false;
          return (
            p.net * USD8_PER_USDC >=
            bandFloorUsd8(bandGate, keys, sendMinNetUsd8)
          );
        };
        const flashPlans: (Plan | null)[] = [];
        if (flashFastPath) {
          const sortedUnits = [...evalUnits].sort((a, b) =>
            a.f.profit > b.f.profit ? -1 : a.f.profit < b.f.profit ? 1 : 0,
          );
          let attempts = 0;
          const fastEvalStartedMs = Date.now();
          for (const { f, flashSize, premiumUnits } of sortedUnits) {
            if (attempts >= 3) break;
            // Fallbacks are only useful while the quoted block can still be
            // acted on. Do not let a chain of slow failures consume the next
            // block; the next loop re-quotes fresher state instead.
            if (attempts > 0 && Date.now() - fastEvalStartedMs > 900) break;
            const keys = flashBandKeys(f.c);
            if (bandCooled(bandGate, keys, blockNumber)) continue;
            attempts++;
            const [p] = await evalLanes.run([
              () => evalFlashCandidate(f, flashSize, premiumUnits),
            ]);
            if (p && flashPlanPassesBandGate(p)) {
              flashPlans.push(p);
              break;
            }
          }
        } else {
          flashPlans.push(
            ...(await evalLanes.run(
              evalUnits.map(
                ({ f, flashSize, premiumUnits }) => () =>
                  evalFlashCandidate(f, flashSize, premiumUnits),
              ),
            )),
          );
        }
        for (const p of flashPlans) if (p) pairPlans.push(p);
        }
      } catch (err) {
        // A flash-side read failure must not discard the block's other
        // plans — same isolation the other lanes get.
        logLine({
          event: "flash-skip",
          block: blockNumber.toString(),
          reason: "eval-error",
          error: String(err).slice(0, 300),
        });
      }
    }

    // Thin-band lane (ARB_THIN_BAND, default off): when the main tier
    // produced no executable plan this block, the candidates it dropped are
    // re-scored against the thin window ([THIN_BAND_MIN_BPS,
    // THIN_BAND_MAX_BPS)) and the lane's own net floor — same quotes, same
    // atomic buildPlan/execute path, same gas accounting. Suppression keys
    // on pairPlans, not contenders: a fat band that failed its own net gate
    // cannot take the slot, so it must not block a thin fill either.
    const thinCands = selectThinCandidates(
      liveCandidates,
      usdcIn,
      thinBand,
      pairPlans.length > 0,
    );
    if (thinBand.enabled) {
      if (pairPlans.length > 0) {
        logLine({
          event: "thin-skip",
          block: blockNumber.toString(),
          reason: "main-band-present",
          contenders: contenders.length.toString(),
        });
      } else if (thinCands.length === 0) {
        logLine({
          event: "thin-skip",
          block: blockNumber.toString(),
          reason: "no-in-window-candidate",
          bestBps: (candidates[0]
            ? spreadBps(candidates[0].usdcBack, usdcIn)
            : 0n
          ).toString(),
        });
      }
    }
    if (thinCands.length > 0) {
      logLine({
        event: "thin-scan",
        block: blockNumber.toString(),
        eligible: thinCands.length.toString(),
        bestBps: spreadBps(thinCands[0].usdcBack, usdcIn).toString(),
      });
      const thinNeeds = thinCands.map(() => new Map<string, ApproveNeed>());
      const thinPlans = await evalLanes.run(
        thinCands.map(
          (c, i) => () =>
            evalCandidate(c, thinBand.minNetUnits, true, thinNeeds[i]),
        ),
      );
      for (const p of thinPlans) if (p) pairPlans.push(p);
      for (const m of thinNeeds) {
        for (const n of m.values()) mergeApproveNeed(approveNeeds, n);
      }
    }
    pairPlans.sort((a, b) => (a.net > b.net ? -1 : 1));
    if (pairPlans.length === 0) {
      logLine({
        event: "skip",
        block: blockNumber.toString(),
        reason: "no-net-positive-plan",
      });
    }
    return pairPlans;
  }

  // ---- sweep leg --------------------------------------------------------------
  // Direct-EOA 2-tx venue-spread arb (see the header env docs + ops/sweeper.md):
  // the same market x buyVenue x sellVenue spread the pair scan consumes,
  // taken as two sequential EOA swaps for the thin spreads whose gross cannot
  // cover the atomic route's gas+floor breakeven. evalSweepPlans runs inside
  // the block's read wave as its own lane — the other legs never wait on it —
  // and it produces at most one plan per market (the block's best candidate at
  // its best size), which then competes with every other leg's plans on net.
  async function evalSweepPlans(
    blockNumber: bigint,
    blockTs: bigint,
    deadline: bigint,
    usdcIn: bigint,
    // Owner's whole USDC balance — the clean-arb sizing rule's capital base.
    // The band cap lives in usdcIn; the fallback sizes against the wallet.
    ownerUsdc: bigint,
    maxFeePerGas: bigint,
    sweepFeePerGas: bigint,
    approveNeeds: Map<string, ApproveNeed>,
    guardMarketsByBase: ReadonlyMap<string, GuardMarket>,
  ): Promise<SweepPlan[]> {
    const plans: SweepPlan[] = [];
    if (!sweepEnabled || sweepMode === "off" || sweepSizes.length === 0) {
      return plans;
    }
    // One bounded residual at a time: while it is open every new sweep entry
    // pauses (the unwind takes the slow/residual slot instead) — total sweep
    // inventory risk stays capped at SWEEP_MAX_USD at fair.
    if (sweepResidual !== null) {
      logLine({
        event: "sweep-skip",
        block: blockNumber.toString(),
        reason: "residual-open",
        base: sweepResidual.market.base,
        residualFairUsd: usd8Str(sweepResidual.fairUsd8),
      });
      return plans;
    }
    // The atomic route's modeled all-in cost (gas + minProfit floor) — the
    // breakeven the auto mode compares each market's spread against.
    const atomicCostUsdc =
      gasWeiToUsdc6(sweepAtomicGas, maxFeePerGas, ethUsd) + minProfit;
    const usdcSweepTarget = sweepEntryCap * approvalRounds;
    interface MarketScan {
      plans: SweepPlan[];
      needs: ApproveNeed[];
    }
    const emptyScan = (): MarketScan => ({ plans: [], needs: [] });
    const scans = await evalLanes.run(
      segment.markets
        .filter((m) => sweepBases.has(m.base))
        .map(
          (market) =>
            async (): Promise<MarketScan> => {
              const ev = (record: Record<string, unknown>) =>
                logLine({
                  event: "sweep-skip",
                  block: blockNumber.toString(),
                  base: market.base,
                  ...record,
                });
              const feed = edgeFeeds[market.base];
              const baseDec = baseDecimals.get(market.base);
              if (!feed || baseDec === undefined) {
                ev({ reason: "no-feed-or-decimals" });
                return emptyScan();
              }
              const scale = 10n ** baseDec;
              // Leg-failure cooldown: a muted market skips its reads entirely —
              // entries are what the mute stops, and the persist detector
              // decays during the mute, so a re-warmed market re-arms before
              // the first entry (the same trip logic agent.ts uses).
              const fail = sweepFailState(market.base);
              if (sweepMuted(fail, blockNumber)) {
                ev({
                  reason: "leg-mute",
                  until: fail.muteUntil.toString(),
                });
                return emptyScan();
              }
              // Wave A: the fair feed — same read the edge lane's own wave does.
              const [feedRes] = await runSpecs(
                pc,
                [
                  readSpec({
                    address: feed,
                    abi: feedAbi,
                    functionName: "latestRoundData",
                  }),
                ],
                evalBatchReads,
              );
              if (!feedRes.ok) {
                ev({
                  reason: "feed-error",
                  error: String(feedRes.err).slice(0, 300),
                });
                return emptyScan();
              }
              const [, answer, , updatedAt] = feedRes.value as readonly [
                bigint,
                bigint,
                bigint,
                bigint,
                bigint,
              ];
              const ftSweepScan = feedTier(
                answer,
                updatedAt,
                blockTs,
                edgeStaleSecs,
                edgeDegradedSecs,
              );
              if (ftSweepScan === 1) degradedBases.add(market.base);
              if (ftSweepScan === 2) {
                ev({
                  reason: "feed-stale",
                  answer: answer.toString(),
                  updatedAt: updatedAt.toString(),
                });
                return emptyScan();
              }
              const fair = answer;
              // Drawdown for the mode's stress signal: peek the window + this
              // block's fresh sample rather than reading the committed g.ddBps
              // — under the edge throttle the edge lane pushes its sample from
              // its own feed read, so the committed value can lag this lane by
              // a block and a fresh-onset drawdown would slip the veto.
              // Commit the sample here only when no other lane owns the
              // feed. The guard pushes when it is on; the edge lane pushes
              // for EVERY market with a record whenever the guard is off —
              // records now exist for sweep markets even with the throttle
              // flag disabled, so a flag-based gate would double-sample the
              // block and age the peak out twice as fast. A never-fed window
              // would sit at ddBps=0 forever and the mode would read
              // unmeasured stress as calm.
              const ddRecord = guardMarketsByBase.get(market.base);
              let currentDdBps: bigint | null = null;
              if (ddRecord !== undefined) {
                const { peak, cur } = observeFair(
                  ddRecord.window,
                  fair,
                  guardLookbackBlocks,
                );
                currentDdBps = drawdownBps(peak, cur);
                if (!sleeveGuardEnabled && !edgeEnabled) {
                  observeThrottleWindow(ddRecord, fair);
                }
              }
              // Tradeable sizes: the ladder clipped by the block's shared USDC
              // cap (min of owner balance and BAND_MAX_USDC — the sweep stays
              // inside the wallet's inventory discipline like every leg).
              const sizes = sweepSizes.filter((s) => s <= usdcIn);
              if (sizes.length === 0) {
                ev({
                  reason: "usdc-below-sizes",
                  usdcIn: usdcIn.toString(),
                });
                return emptyScan();
              }
              // Wave B: buy quotes at every size x venue — one request.
              const buyTasks: { size: bigint; venue: Venue }[] = [];
              for (const size of sizes) {
                for (const venue of market.venues) {
                  buyTasks.push({ size, venue });
                }
              }
              const buyOuts = await quoteWave(
                pc,
                buyTasks.map((t) => ({
                  venue: t.venue,
                  tokenIn: segment.usdc,
                  tokenOut: market.baseToken,
                  amountIn: t.size,
                })),
              );
              // Per size: EVERY venue's buy quote stays live — the viable
              // pair is (buy venue A, sell venue B != A), and the strongest
              // sell can sit on the same venue as the strongest buy, so
              // collapsing to a single best buy would drop that pair before
              // it is priced. The market's max venue-vs-fair divergence over
              // the quoting venues is a mode signal (a dislocated pool is
              // exactly where a thin spread lies).
              interface BuyQuote {
                venue: Venue;
                baseOut: bigint;
              }
              const buyQuotes = new Map<bigint, BuyQuote[]>();
              let divergence = 0n;
              const divByVenue = new Map<string, bigint>();
              // Per (venue, size) divergence: the market-stress signal uses
              // each venue's max across sizes, but the pair-exemption pick
              // must compare the two leg venues at the CANDIDATE's size —
              // a large-size quote can inflate a venue's stored max and make
              // the wrong leg venue look like the dislocated one.
              const divByVenueSize = new Map<string, Map<bigint, bigint>>();
              buyTasks.forEach((t, i) => {
                const r = buyOuts[i];
                if (!r.ok) {
                  ev({
                    reason: "quote-error",
                    venue: t.venue.id,
                    side: "buy",
                    error: String(r.err).slice(0, 300),
                  });
                  return;
                }
                const px = buyPxUsd8(t.size, r.value, scale);
                const d = divergenceBps(px, fair);
                if (d > divergence) divergence = d;
                if (d > (divByVenue.get(t.venue.id) ?? 0n)) {
                  divByVenue.set(t.venue.id, d);
                }
                let bySize = divByVenueSize.get(t.venue.id);
                if (!bySize) divByVenueSize.set(t.venue.id, (bySize = new Map()));
                if (d > (bySize.get(t.size) ?? 0n)) bySize.set(t.size, d);
                let arr = buyQuotes.get(t.size);
                if (!arr) buyQuotes.set(t.size, (arr = []));
                arr.push({ venue: t.venue, baseOut: r.value });
              });
              // Wave C: sell quotes at the FULL buy output on every other
              // venue — leg-2 sells what leg-1 actually delivered, so probing
              // a slippage-discounted input would shave ARB_SLIPPAGE_BPS off
              // the measured spread and make every thin spread read negative.
              // A same-venue round trip just re-pays the venue's own fee.
              const sellTasks: {
                size: bigint;
                venue: Venue;
                buy: BuyQuote;
              }[] = [];
              for (const [size, buys] of buyQuotes) {
                for (const buy of buys) {
                  for (const venue of market.venues) {
                    if (venue === buy.venue) continue;
                    sellTasks.push({ size, venue, buy });
                  }
                }
              }
              const sellOuts = await quoteWave(
                pc,
                sellTasks.map((t) => ({
                  venue: t.venue,
                  tokenIn: market.baseToken,
                  tokenOut: segment.usdc,
                  amountIn: t.buy.baseOut,
                })),
              );
              interface SweepBest {
                buy: BuyQuote;
                sellVenue: Venue;
                usdcBack: bigint;
                spread: bigint;
              }
              const bestBySize = new Map<bigint, SweepBest>();
              // Every priced pair per size, gross-sorted: when the top pair
              // dies at a gate (mode veto, allowance, estimate, net floor)
              // the block previously dropped every other pair untried —
              // and a top-2 cutoff still drops a viable third pair when the
              // top two share a blocked buy venue (Devin Review on #112).
              const rankedBySize = new Map<bigint, SweepBest[]>();
              sellTasks.forEach((t, i) => {
                const r = sellOuts[i];
                if (!r.ok) {
                  ev({
                    reason: "quote-error",
                    venue: t.venue.id,
                    side: "sell",
                    error: String(r.err).slice(0, 300),
                  });
                  return;
                }
                const next: SweepBest = {
                  buy: t.buy,
                  sellVenue: t.venue,
                  usdcBack: r.value,
                  spread: spreadBps(r.value, t.size),
                };
                let arr = rankedBySize.get(t.size);
                if (!arr) rankedBySize.set(t.size, (arr = []));
                arr.push(next);
                const cur = bestBySize.get(t.size);
                if (!cur || next.usdcBack > cur.usdcBack) {
                  bestBySize.set(t.size, next);
                }
              });
              for (const arr of rankedBySize.values()) {
                arr.sort((a, b) =>
                  a.usdcBack > b.usdcBack ? -1 : a.usdcBack < b.usdcBack ? 1 : 0,
                );
              }
              // Per-size quote events + persist samples — depegObserve keeps
              // the smallest size per block, the least-impacted quote.
              const persist = sweepPersistState(market.base);
              let bestSellPx = 0n;
              for (const [size, b] of bestBySize) {
                const px = sellPxUsd8(b.usdcBack, b.buy.baseOut, scale);
                if (px > bestSellPx) bestSellPx = px;
                depegObserve(persist, blockNumber, b.spread, size);
                logLine({
                  event: "sweep-quote",
                  block: blockNumber.toString(),
                  base: market.base,
                  sizeUsd: usd6Str(size),
                  buy: b.buy.venue.id,
                  sell: b.sellVenue.id,
                  spreadBps: b.spread.toString(),
                  baseOut: b.buy.baseOut.toString(),
                  usdcBackUnits: b.usdcBack.toString(),
                });
              }
              // Exit px marks for the reconcile ledger — the best realizable
              // sell price the block produced (falls back to the fair mark).
              pxMarks.set(pxKey(market.baseToken), {
                mark: { usd8PerUnit: fair, scale },
                exit: {
                  usd8PerUnit: bestSellPx > 0n ? bestSellPx : fair,
                  scale,
                },
              });
              if (bestBySize.size === 0) {
                ev({ reason: "no-candidate" });
                return emptyScan();
              }
              // The market's candidate: argmax gross (usdcBack - size) across
              // the ladder — the biggest absolute spread, not just the
              // biggest bps.
              let cand: (SweepBest & { size: bigint }) | null = null;
              for (const [size, b] of bestBySize) {
                const gross = b.usdcBack - size;
                if (!cand || gross > cand.usdcBack - cand.size) {
                  cand = { size, ...b };
                }
              }
              if (!cand) return emptyScan();
              // Opt-in scaled rungs (SWEEP_SCALE_*): when the base ladder's
              // winning spread-at-size arms the gate, quote the configured
              // bigger sizes in a second wave. A rung earns a slot as a
              // PREFERRED attempt only when it clears the lane's floors AND
              // beats the incumbent on gross — the base candidate is always
              // retained as the fallback attempt behind it. Off by default —
              // unarmed blocks are byte-identical to the base path: no extra
              // reads, no new send types.
              const baseCand = cand;
              const scaledCands: (SweepBest & { size: bigint })[] = [];
              const scaledSizes = armedSweepSizes({
                baseSpreadBps: baseCand.spread,
                armBps: sweepScaleArmBps,
                extraSizes: sweepScaleSizes,
                maxUsd: sweepScaleMaxUsdc,
                capUsd: usdcIn,
                baseSizes: sizes,
              });
              if (scaledSizes.length > 0) {
                // Same shape as waves B/C above, restricted to the armed
                // rungs: exact per-size quotes on every venue pair.
                const scaledBuyTasks: { size: bigint; venue: Venue }[] = [];
                for (const size of scaledSizes) {
                  for (const venue of market.venues) {
                    scaledBuyTasks.push({ size, venue });
                  }
                }
                const scaledBuyOuts = await quoteWave(
                  pc,
                  scaledBuyTasks.map((t) => ({
                    venue: t.venue,
                    tokenIn: segment.usdc,
                    tokenOut: market.baseToken,
                    amountIn: t.size,
                  })),
                );
                const scaledBuys = new Map<bigint, BuyQuote[]>();
                scaledBuyTasks.forEach((t, i) => {
                  const r = scaledBuyOuts[i];
                  if (!r.ok) {
                    ev({
                      reason: "quote-error",
                      venue: t.venue.id,
                      side: "buy",
                      scaled: true,
                      error: String(r.err).slice(0, 300),
                    });
                    return;
                  }
                  let arr = scaledBuys.get(t.size);
                  if (!arr) scaledBuys.set(t.size, (arr = []));
                  arr.push({ venue: t.venue, baseOut: r.value });
                });
                const scaledSellTasks: {
                  size: bigint;
                  venue: Venue;
                  buy: BuyQuote;
                }[] = [];
                for (const [size, buys] of scaledBuys) {
                  for (const buy of buys) {
                    for (const venue of market.venues) {
                      if (venue === buy.venue) continue;
                      scaledSellTasks.push({ size, venue, buy });
                    }
                  }
                }
                const scaledSellOuts = await quoteWave(
                  pc,
                  scaledSellTasks.map((t) => ({
                    venue: t.venue,
                    tokenIn: market.baseToken,
                    tokenOut: segment.usdc,
                    amountIn: t.buy.baseOut,
                  })),
                );
                for (const [i, t] of scaledSellTasks.entries()) {
                  const r = scaledSellOuts[i];
                  if (!r.ok) {
                    ev({
                      reason: "quote-error",
                      venue: t.venue.id,
                      side: "sell",
                      scaled: true,
                      error: String(r.err).slice(0, 300),
                    });
                    continue;
                  }
                  const spread = spreadBps(r.value, t.size);
                  logLine({
                    event: "sweep-quote",
                    block: blockNumber.toString(),
                    base: market.base,
                    sizeUsd: usd6Str(t.size),
                    buy: t.buy.venue.id,
                    sell: t.venue.id,
                    spreadBps: spread.toString(),
                    baseOut: t.buy.baseOut.toString(),
                    usdcBackUnits: r.value.toString(),
                    scaled: true,
                  });
                  // Queue every rung whose gross strictly beats the base
                  // incumbent inside this lane's own gates — divergence/persist/
                  // exit marks intentionally stay on the base ladder (scaled
                  // quotes carry deeper impact and would widen the signals).
                  // Keeping all qualifiers matters when a downstream veto
                  // rejects the widest/highest-gross rung but a smaller one
                  // still clears the mode's spread cap.
                  const incumbent = baseCand;
                  if (
                    scaledRungQualifies({
                      spreadBps: spread,
                      grossUsdc: r.value - t.size,
                      incumbentGrossUsdc: incumbent.usdcBack - incumbent.size,
                      minEdgeBps: sweepMinEdgeBps,
                      driftBpsPerKusd: sweepScaledDriftEffBpsPerKusd(),
                      absoluteMinEdgeBps: sweepScaleMinEdgeBps,
                      atomicCostUsdc,
                      size: t.size,
                      respectAtomicLane: sweepMode === "auto",
                    })
                  ) {
                    scaledCands.push({
                      size: t.size,
                      buy: t.buy,
                      sellVenue: t.venue,
                      usdcBack: r.value,
                      spread,
                    });
                  }
                }
              }
              // Ranked attempts: every size's best pair plus its runner-up
              // and every qualifying scaled rung, ordered by gross
              // (usdcBack - size). Each attempt re-runs every downstream
              // gate, so a vetoed or underfunded top pick falls through to
              // the next candidate in the same block instead of wasting it.
              // Scaled rungs keep their preference by gross — a scaled rung
              // only enters the list when it already beat the incumbent.
              type SweepAttempt = SweepBest & {
                size: bigint;
                scaled: boolean;
                // EDGE_PLAIN_FALLBACK entries sit at the tail of the ranked
                // list: they fire only when every executor-path attempt ahead
                // of them died at a gate, and they skip the mode routing
                // veto (the thing being bypassed) while keeping every safety
                // gate — fallbackGate applies them directly.
                plainFallback?: boolean;
              };
              const attempts: SweepAttempt[] = [];
              for (const scaled of scaledCands) {
                attempts.push({ ...scaled, scaled: true });
              }
              for (const [size, arr] of rankedBySize) {
                for (const b of arr) {
                  attempts.push({ size, ...b, scaled: false });
                }
              }
              const ranked = rankSweepAttempts(attempts);
              // EDGE_PLAIN_FALLBACK: the executor-path attempts above stay
              // ordered by gross; the fallback attempt is appended LAST so it
              // only fires after each of them was vetoed or failed. Every
              // quoted pair is sized by ITS OWN spread — a size the pair's own
              // edge would not pay for is skipped, not borrowed against a
              // better pair's fatter edge at the same rung.
              if (plainFallbackEnabled) {
                const quotedPairs: (SweepBest & {
                  size: bigint;
                  spreadBps: bigint;
                })[] = [];
                for (const [size, arr] of rankedBySize) {
                  for (const b of arr) {
                    quotedPairs.push({ size, ...b, spreadBps: b.spread });
                  }
                }
                const rungs = pickFallbackCandidates(
                  quotedPairs,
                  ownerUsdc,
                  plainFallbackSafetyBps,
                  plainFallbackMaxUsdc,
                );
                // The picker returns pair-level candidates in gross order — a
                // top pair or a whole size that dies at the spread cap,
                // allowance, or estimation falls through to the next payable
                // pair instead of hiding a smaller qualifying one.
                for (const rung of rungs) {
                  ranked.push({
                    size: rung.size,
                    buy: rung.buy,
                    sellVenue: rung.sellVenue,
                    usdcBack: rung.usdcBack,
                    spread: rung.spread,
                    scaled: false,
                    plainFallback: true,
                  });
                }
                if (rungs.length === 0) {
                  ev({
                    reason: "plain-fallback-undersized",
                    capUsd: usd6Str(plainFallbackMaxUsdc),
                  });
                }
              }
              const needs: ApproveNeed[] = [];
              for (const cand of ranked) {
                // The regime decision: chain-derived signals only. The mode's
                // veto applies before any economic gate — a stressed market's
                // thin spread is directional inventory risk, not spread capture.
                // Market-stress divergence exempts the pair's dislocated
                // venue: a single pool off fair while the rest track it is
                // what the spread captures (the (b) case), not market stress.
                // Only the pair's MAX-divergence venue is exempt — if BOTH
                // leg venues are off fair, the other still counts as stress
                // and the gate trips, since two dislocated pools do not
                // bound the residual a failed second leg leaves.
                // Pick the exempt venue and the stress signal at THIS
                // candidate's size — a different rung's quote can inflate a
                // venue's stored max, which would exempt the wrong leg and
                // read pool thinness at a bigger rung as market stress
                // (Devin Review). Scaled rungs have no per-size reading
                // (their quotes stay off the base-ladder signal by design)
                // and fall back to the venue max. Only the pair's MAX-div
                // venue is exempt — if BOTH leg venues are off fair the
                // other still counts as stress and the gate trips.
                const { exemptId: pairExemptId, stressBps: pairExemptDiv } =
                  pairStressAtSize(
                    divByVenueSize,
                    divByVenue,
                    [cand.buy.venue.id, cand.sellVenue.id],
                    cand.size,
                  );
                const signals: SweepSignals = {
                  spreadBps: cand.spread,
                  atomicBreakevenBps: atomicBreakevenBps(
                    atomicCostUsdc,
                    cand.size,
                  ),
                  persistArmed: depegArmed(persist, blockNumber),
                  divergenceBps: pairExemptDiv,
                  drawdownBps: currentDdBps,
                  depegArmed: depegArmed(depeg, blockNumber),
                  recentFailures: sweepRecentFailures(
                    fail,
                    blockNumber,
                    sweepModeFailWindow,
                  ),
                };
                if (cand.plainFallback) {
                  // The fallback bypasses the mode routing decision itself
                  // (that veto is what leaves persistent spreads untaken),
                  // not the safety signals inside it — fallbackGate applies
                  // the same persistence/divergence/drawdown/failure bars.
                  const gate = fallbackGate({
                    persistArmed: signals.persistArmed,
                    depegArmed: signals.depegArmed,
                    spreadBps: cand.spread,
                    minEdgeBps: sweepMinEdgeBps,
                    divergenceBps: pairExemptDiv,
                    maxDivergenceBps: sweepModeMaxDivBps,
                    maxSpreadBps: sweepModeMaxSpreadBps,
                    drawdownBps: currentDdBps,
                    maxDrawdownBps: sweepModeMaxDdBps,
                    recentFailures: signals.recentFailures,
                    maxRecentFailures: sweepModeMaxFailures,
                  });
                  if (!gate.ok) {
                    ev({
                      reason: gate.reason,
                      sizeUsd: usd6Str(cand.size),
                      spreadBps: cand.spread.toString(),
                      divBpsExempt: pairExemptDiv.toString(),
                      ddBps: currentDdBps?.toString() ?? "n/a",
                      recentFailures: signals.recentFailures,
                    });
                    continue;
                  }
                  logLine({
                    event: "plain-fallback-arm",
                    block: blockNumber.toString(),
                    base: market.base,
                    sizeUsd: usd6Str(cand.size),
                    buy: cand.buy.venue.id,
                    sell: cand.sellVenue.id,
                    spreadBps: cand.spread.toString(),
                    persist: signals.persistArmed,
                    divBpsExempt: pairExemptDiv.toString(),
                    ddBps: currentDdBps?.toString() ?? "n/a",
                  });
                } else {
                  const decision = decideSweepMode(sweepMode, signals, {
                    maxDivergenceBps: sweepModeMaxDivBps,
                    maxSpreadBps: sweepModeMaxSpreadBps,
                    maxDrawdownBps: sweepModeMaxDdBps,
                    maxRecentFailures: sweepModeMaxFailures,
                  });
                  logLine({
                    event: "sweep-mode",
                    block: blockNumber.toString(),
                    base: market.base,
                    chosen: decision.mode,
                    why: decision.reasons.join("+"),
                    sizeUsd: usd6Str(cand.size),
                    scaled: cand.scaled,
                    spreadBps: cand.spread.toString(),
                    breakevenBps: signals.atomicBreakevenBps.toString(),
                    persist: signals.persistArmed,
                    driftBpsKusd: sweepScaleDriftAdapt
                      ? sweepScaledDriftEffBpsPerKusd().toString()
                      : undefined,
                    divBps: divergence.toString(),
                    divBpsExempt: pairExemptDiv.toString(),
                    ddBps: signals.drawdownBps?.toString() ?? "n/a",
                    depegArmed: signals.depegArmed,
                    recentFailures: signals.recentFailures,
                  });
                  // "atomic" isn't this lane's job — the pair scan already covers
                  // it; a sub-breakeven sweep is what this leg exists for.
                  if (decision.mode !== "sweep") continue;
                }
                const attemptMinEdgeBps = sweepAttemptMinEdgeBps(
                  cand.scaled,
                  sweepMinEdgeBps,
                  sweepBaseMinEdgeBps,
                );
                if (cand.spread < attemptMinEdgeBps) {
                  ev({
                    reason: "min-edge",
                    spreadBps: cand.spread.toString(),
                    minBps: attemptMinEdgeBps.toString(),
                  });
                  continue;
                }
                // Allowances for the two direct senders — the EOA's own per-venue
                // grants, not the executor pull. A shortfall registers a bounded
                // top-up need (idle blocks renew it) and skips the plan.
                const buySpender = sweepSpender(cand.buy.venue);
                const sellSpender = sweepSpender(cand.sellVenue);
                const [usdcAllowRes, baseAllowRes] = await runSpecs(
                  pc,
                  [
                    readSpec({
                      address: segment.usdc,
                      abi: erc20Abi,
                      functionName: "allowance",
                      args: [account.address, buySpender],
                    }),
                    readSpec({
                      address: market.baseToken,
                      abi: erc20Abi,
                      functionName: "allowance",
                      args: [account.address, sellSpender],
                    }),
                  ],
                  evalBatchReads,
                );
                const usdcOk =
                  usdcAllowRes.ok &&
                  (usdcAllowRes.value as bigint) >= cand.size;
                // Leg-2 sells whatever leg-1 actually delivers — up to the full
                // quoted baseOut — so the sell grant must cover that, not the
                // discounted amount the probe used to quote at.
                const baseOk =
                  baseAllowRes.ok &&
                  (baseAllowRes.value as bigint) >= cand.buy.baseOut;
                if (!usdcOk || !baseOk) {
                  const edgeUsd8 = (cand.usdcBack - cand.size) * USD8_PER_USDC;
                  if (!usdcOk) {
                    needs.push({
                      token: segment.usdc,
                      amount: usdcSweepTarget,
                      label: "USDC",
                      edgeUsd8,
                      spender: buySpender,
                    });
                  }
                  if (!baseOk) {
                    const baseTarget = approveTargetBase(
                      sweepEntryCap * USD8_PER_USDC,
                      approvalRounds,
                      fair,
                      scale,
                    );
                    needs.push({
                      token: market.baseToken,
                      amount:
                        baseTarget > cand.buy.baseOut
                          ? baseTarget
                          : cand.buy.baseOut,
                      label: market.base,
                      edgeUsd8,
                      spender: sellSpender,
                    });
                  }
                  ev({
                    reason: "allowance",
                    venue: !usdcOk ? cand.buy.venue.id : cand.sellVenue.id,
                    side: !usdcOk ? "buy" : "sell",
                    sizeUsd: usd6Str(cand.size),
                  });
                  continue;
                }
                // Leg-1 estimate: proves the buy swap executes as planned
                // (balance + allowance + minOut all checked on-chain). A failing
                // estimate is just a skip — the rescue path belongs to the send
                // phase, where a position already exists.
                const leg1SlipBound = applySlippage(
                  cand.buy.baseOut,
                  slippageBps,
                );
                let leg1 = sweepSwapCall(
                  cand.buy.venue,
                  segment.usdc,
                  market.baseToken,
                  cand.size,
                  leg1SlipBound,
                  account.address,
                  deadline,
                );
                let leg1Gas: bigint;
                try {
                  leg1Gas =
                    ((await pc.estimateGas({
                      account: account.address,
                      to: leg1.to,
                      data: leg1.data,
                    })) *
                      130n) /
                    100n;
                } catch (err) {
                  ev({
                    reason: "estimate-fail",
                    venue: cand.buy.venue.id,
                    sizeUsd: usd6Str(cand.size),
                    error: String(err).slice(0, 300),
                  });
                  continue;
                }
                if (leg1Gas > 10_000_000n) {
                  ev({
                    reason: "gas-over-budget",
                    venue: cand.buy.venue.id,
                    sizeUsd: usd6Str(cand.size),
                    gas: leg1Gas.toString(),
                  });
                  continue;
                }
                const gasUsdc = gasWeiToUsdc6(
                  leg1Gas + sweepLeg2Gas,
                  sweepFeePerGas,
                  ethUsd,
                );
                const net = cand.usdcBack - cand.size - gasUsdc;
                const sweepMinNetEff = sweepMinNetUsdcFor(
                  cand.buy.venue.id,
                  cand.sellVenue.id,
                );
                if (net < sweepMinNetEff) {
                  adaptive.recordSkipNet(blockNumber, net * USD8_PER_USDC);
                  ev({
                    reason: "skip-net",
                    sizeUsd: usd6Str(cand.size),
                    spreadBps: cand.spread.toString(),
                    gasUsdc: gasUsdc.toString(),
                    netUnits: net.toString(),
                    netUsd: usd6Str(net),
                    floorUsd: usd6Str(sweepMinNetEff),
                  });
                  continue;
                }
                // Leg-1's minOut isn't a flat slippage haircut — it is the
                // buy-fill bound below which even a quote-perfect leg-2 can no
                // longer cover principal+gas+minNet. On thin spreads that bound
                // sits just under the quote: a materially worse fill would only
                // strand a position the floor would reject anyway. Rebuild the
                // call when the coupled bound is the stricter one — the estimate
                // still stands (same code path, a tighter minOut only narrows
                // acceptance).
                // Same elevated floor the admission gate used — a damped
                // lane must sign the tighter bound, not the flat floor.
                const floorUsdc = leg2FloorUsdc(
                  cand.size,
                  gasUsdc,
                  sweepMinNetEff,
                );
                const leg1FloorBound = sweepBuyFloorBase(
                  floorUsdc,
                  cand.buy.baseOut,
                  cand.usdcBack,
                );
                const leg1MinOut =
                  leg1FloorBound > leg1SlipBound ? leg1FloorBound : leg1SlipBound;
                if (leg1MinOut !== leg1SlipBound) {
                  leg1 = sweepSwapCall(
                    cand.buy.venue,
                    segment.usdc,
                    market.baseToken,
                    cand.size,
                    leg1MinOut,
                    account.address,
                    deadline,
                  );
                  try {
                    // Re-estimate at the stricter bound — an execution check,
                    // not just a gas number: a quote that drifted below the
                    // floor-covering fill would send a guaranteed revert.
                    await pc.estimateGas({
                      account: account.address,
                      to: leg1.to,
                      data: leg1.data,
                    });
                  } catch (err) {
                    ev({
                      reason: "estimate-fail",
                      venue: cand.buy.venue.id,
                      sizeUsd: usd6Str(cand.size),
                      error: String(err).slice(0, 300),
                    });
                    continue;
                  }
                }
                return {
                  plans: [
                    {
                      kind: "sweep",
                      c: {
                        market,
                        size: cand.size,
                        buy: cand.buy.venue,
                        sell: cand.sellVenue,
                        baseOut: cand.buy.baseOut,
                        leg1MinOut,
                        usdcBack: cand.usdcBack,
                        spreadBps: cand.spread,
                        fair,
                        scale,
                        leg2FloorUsdc: floorUsdc,
                        deadline,
                        scaled: cand.scaled,
                        plainFallback: cand.plainFallback,
                      },
                      leg1To: leg1.to,
                      leg1Data: leg1.data,
                      leg1Gas,
                      gas: leg1Gas + sweepLeg2Gas,
                      gasUsdc,
                      net,
                    },
                  ],
                  needs,
                };
              }
              return { plans: [], needs };
            },
        ),
    );
    for (const unit of scans) {
      plans.push(...unit.plans);
      for (const n of unit.needs) mergeApproveNeed(approveNeeds, n);
    }
    plans.sort((a, b) => (a.net > b.net ? -1 : 1));
    return plans;
  }

  // Leg-2 fallback inside the same block: leg-1 landed, leg-2 reverted or its
  // send failed — re-quote the held base on every venue but the one that just
  // failed, take the best quote that clears the signed fair floor AND has the
  // allowance to pull it, and send one rescue swap. A venue without the grant
  // is ineligible — an approve would land too late to save the block. Returns
  // true only when the round trip completed; the caller books the residual
  // otherwise.
  async function sweepRescue(
    blockNumber: bigint,
    blockTs: bigint,
    deadline: bigint,
    market: ArbMarket,
    baseAmount: bigint,
    failedVenue: Venue,
    fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
    fields: Record<string, unknown>,
  ): Promise<boolean> {
    const feed = edgeFeeds[market.base];
    const baseDec = baseDecimals.get(market.base);
    if (!feed || baseDec === undefined) return false;
    const scale = 10n ** baseDec;
    const venues = market.venues.filter((v) => v !== failedVenue);
    if (venues.length === 0) return false;
    // One wave: feed + every candidate venue's sell quote + its base allowance.
    const [feedRes, ...rest] = await runSpecs(
      pc,
      [
        readSpec({
          address: feed,
          abi: feedAbi,
          functionName: "latestRoundData",
        }),
        ...venues.flatMap((v) => [
          quoteSpec(v, market.baseToken, segment.usdc, baseAmount),
          readSpec({
            address: market.baseToken,
            abi: erc20Abi,
            functionName: "allowance",
            args: [account.address, sweepSpender(v)],
          }),
        ]),
      ],
      evalBatchReads,
    );
    if (!feedRes.ok) {
      logLine({
        event: "sweep-rescue",
        block: blockNumber.toString(),
        ...fields,
        landed: false,
        reason: "feed-error",
        error: String(feedRes.err).slice(0, 300),
      });
      return false;
    }
    const [, answer, , updatedAt] = feedRes.value as readonly [
      bigint,
      bigint,
      bigint,
      bigint,
      bigint,
    ];
    const ftRescue = feedTier(
      answer,
      updatedAt,
      blockTs,
      edgeStaleSecs,
      edgeDegradedSecs,
    );
    if (ftRescue === 1) degradedBases.add(market.base);
    if (ftRescue === 2) {
      logLine({
        event: "sweep-rescue",
        block: blockNumber.toString(),
        ...fields,
        landed: false,
        reason: "feed-stale",
      });
      return false;
    }
    const fair = answer;
    const fairUsd8 = fairValueUsd8(baseAmount, fair, scale);
    let bestVenue: Venue | null = null;
    let bestOut = 0n;
    for (const [i, v] of venues.entries()) {
      const q = rest[i * 2];
      const a = rest[i * 2 + 1];
      if (!q.ok) continue;
      if (!a.ok || (a.value as bigint) < baseAmount) continue;
      const out = q.value as bigint;
      if (out > bestOut) {
        bestOut = out;
        bestVenue = v;
      }
    }
    if (!bestVenue) {
      logLine({
        event: "sweep-rescue",
        block: blockNumber.toString(),
        ...fields,
        landed: false,
        reason: "no-quote-or-allowance",
      });
      return false;
    }
    const quoteUsd8 = bestOut * USD8_PER_USDC;
    if (!clearsFairFloor(quoteUsd8, fairUsd8, sweepUnwindMinFairBps)) {
      // No venue pays the fair floor — the residual is the bounded-loss option.
      logLine({
        event: "sweep-rescue",
        block: blockNumber.toString(),
        ...fields,
        landed: false,
        reason: "no-floor",
        bestVenue: bestVenue.id,
        quoteUsd: usd8Str(quoteUsd8),
        fairUsd: usd8Str(fairUsd8),
      });
      return false;
    }
    const minOutFloor = fairFloorUsdc(fairUsd8, sweepUnwindMinFairBps);
    const minOut =
      applySlippage(bestOut, slippageBps) > minOutFloor
        ? applySlippage(bestOut, slippageBps)
        : minOutFloor;
    const call = sweepSwapCall(
      bestVenue,
      market.baseToken,
      segment.usdc,
      baseAmount,
      minOut,
      account.address,
      deadline,
    );
    let gas: bigint;
    try {
      gas =
        ((await pc.estimateGas({
          account: account.address,
          to: call.to,
          data: call.data,
        })) *
          130n) /
        100n;
    } catch (err) {
      logLine({
        event: "sweep-rescue",
        block: blockNumber.toString(),
        ...fields,
        landed: false,
        reason: "estimate-fail",
        venue: bestVenue.id,
        error: String(err).slice(0, 300),
      });
      return false;
    }
    if (gas > 10_000_000n) {
      logLine({
        event: "sweep-rescue",
        block: blockNumber.toString(),
        ...fields,
        landed: false,
        reason: "gas-over-budget",
        venue: bestVenue.id,
        gas: gas.toString(),
      });
      return false;
    }
    let hash: Hex;
    try {
      hash = await sendTx({
        to: call.to,
        data: call.data,
        gas,
        ...fees,
      });
    } catch (err) {
      logLine({
        event: "sweep-rescue",
        block: blockNumber.toString(),
        ...fields,
        landed: false,
        reason: "send-error",
        venue: bestVenue.id,
        error: String(err).slice(0, 300),
      });
      return false;
    }
    recordLeg(hash, blockNumber, { [market.base]: baseAmount });
    const rc = await waitForReceiptUncapped(receiptPc, { hash });
    settleLeg(hash, blockNumber);
    logLine({
      event:
        rc.status === "success" ? "sweep-landed" : "sweep-reverted",
      leg: "sell",
      phase: "rescue",
      venue: bestVenue.id,
      tx: hash,
      gasUsed: rc.gasUsed.toString(),
    });
    await reconcileSweep({
      kind: "sweep",
      tx: hash,
      receipt: rc,
      expectedUsd8: 0n,
      blockNumber,
      detail: {
        leg: "sweep",
        phase: "rescue",
        base: market.base,
        venue: bestVenue.id,
      },
    });
    if (rc.status !== "success") return false;
    logLine({
      event: "sweep-rescue",
      block: blockNumber.toString(),
      ...fields,
      landed: true,
      venue: bestVenue.id,
      tx: hash,
      baseUnits: baseAmount.toString(),
      fairUsd: usd8Str(fairUsd8),
    });
    return true;
  }

  // The residual unwind: while a sweep residual is open it shares the
  // slow/residual slot (one send per block max). Sells the attributed base on
  // the market's best-quoted venue once its quote clears the signed fair
  // floor — a stop-loss bounds the bleed, it never dumps into a dislocated
  // pool. Sell size is min(attributed, held): a shared wallet that spent some
  // of the residual elsewhere just sells what remains.
  async function advanceSweepResidual(
    blockNumber: bigint,
    blockTs: bigint,
    baseFeePerGas: bigint | null,
  ): Promise<boolean> {
    const r = sweepResidual;
    if (!r) return false;
    const market = r.market;
    const fees = sweepFeeFields(baseFeePerGas);
    // A failed send/estimate parks the residual for SWEEP_UNWIND_RETRY_BLOCKS
    // — the attempt cost a slot even when it never reached the chain.
    const cooldown = (
      reason: string,
      detail?: Record<string, unknown>,
      retryBlocks = sweepUnwindRetryBlocks,
    ): boolean => {
      r.cooldownUntil = blockNumber + retryBlocks;
      r.attempts += 1;
      sweepResidualSave(blockNumber);
      logLine({
        event: "sweep-skip",
        block: blockNumber.toString(),
        base: market.base,
        reason,
        attempts: r.attempts,
        cooldownUntil: r.cooldownUntil.toString(),
        ...detail,
      });
      return false;
    };
    if (blockNumber < r.cooldownUntil) return false;
    const feed = edgeFeeds[market.base];
    const baseDec = baseDecimals.get(market.base);
    if (!feed || baseDec === undefined) {
      logLine({
        event: "sweep-residual",
        block: blockNumber.toString(),
        base: market.base,
        phase: "cleared",
        reason: "no-feed-or-decimals",
      });
      sweepResidual = null;
      sweepResidualSave(blockNumber);
      return false;
    }
    const scale = 10n ** baseDec;
    // Wave 1: held base + fresh fair — the unwind can only sell what is held.
    const [balRes, feedRes] = await runSpecs(
      pc,
      [
        readSpec({
          address: market.baseToken,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [account.address],
        }),
        readSpec({
          address: feed,
          abi: feedAbi,
          functionName: "latestRoundData",
        }),
      ],
      evalBatchReads,
    );
    if (!balRes.ok) return cooldown("balance-error", { error: String(balRes.err).slice(0, 300) });
    const ownerBase = balRes.value as bigint;
    if (ownerBase === 0n) {
      // The wallet consumed the attributed balance elsewhere — nothing left
      // to unwind, close the journal.
      logLine({
        event: "sweep-residual",
        block: blockNumber.toString(),
        base: market.base,
        phase: "cleared",
        reason: "balance-consumed",
        entryBlock: r.entryBlock.toString(),
        fairUsd: usd8Str(r.fairUsd8),
      });
      sweepResidual = null;
      sweepResidualSave(blockNumber);
      return false;
    }
    if (!feedRes.ok) return cooldown("feed-error", { error: String(feedRes.err).slice(0, 300) });
    const [, answer, , updatedAt] = feedRes.value as readonly [
      bigint,
      bigint,
      bigint,
      bigint,
      bigint,
    ];
    const ftCooldown = feedTier(
      answer,
      updatedAt,
      blockTs,
      edgeStaleSecs,
      edgeDegradedSecs,
    );
    if (ftCooldown === 1) degradedBases.add(market.base);
    if (ftCooldown === 2) {
      return cooldown("feed-stale");
    }
    const fair = answer;
    const sellAmount = ownerBase < r.amount ? ownerBase : r.amount;
    // Wave 2: every venue's sell quote at the attributed amount — pick the best.
    const outs = await quoteWave(
      pc,
      market.venues.map((venue) => ({
        venue,
        tokenIn: market.baseToken,
        tokenOut: segment.usdc,
        amountIn: sellAmount,
      })),
    );
    let bestVenue: Venue | null = null;
    let bestOut = 0n;
    for (const [i, v] of market.venues.entries()) {
      const o = outs[i];
      if (o.ok && o.value > bestOut) {
        bestOut = o.value;
        bestVenue = v;
      }
    }
    if (!bestVenue) return cooldown("quote-error");
    const fairUsd8 = fairValueUsd8(sellAmount, fair, scale);
    const quoteUsd8 = bestOut * USD8_PER_USDC;
    if (!clearsFairFloor(quoteUsd8, fairUsd8, sweepUnwindMinFairBps)) {
      // Below the fair floor: hold — reads only, no cooldown. The residual is
      // the bounded-loss option; dumping into a dislocated pool is worse.
      logLine({
        event: "sweep-skip",
        block: blockNumber.toString(),
        base: market.base,
        reason: "residual-floor",
        bestVenue: bestVenue.id,
        quoteUsd: usd8Str(quoteUsd8),
        fairUsd: usd8Str(fairUsd8),
        minFairBps: sweepUnwindMinFairBps.toString(),
      });
      return false;
    }
    // The unwind's spender grant — same bounded target the entry eval
    // registers. An approve tx owns the slot like every other send.
    let allowance: bigint;
    try {
      allowance = await pc.readContract({
        address: market.baseToken,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account.address, sweepSpender(bestVenue)],
      });
    } catch (err) {
      return cooldown("allowance-read-error", {
        error: String(err).slice(0, 300),
      });
    }
    if (allowance < sellAmount) {
      const target = approveTargetBase(
        sweepEntryCap * USD8_PER_USDC,
        approvalRounds,
        fair,
        scale,
      );
      try {
        const hash = await writeTx({
          address: market.baseToken,
          abi: erc20Abi,
          functionName: "approve",
          args: [
            sweepSpender(bestVenue),
            target > sellAmount ? target : sellAmount,
          ],
          ...fees,
        });
        const rc = await waitForReceiptUncapped(receiptPc, { hash });
        logLine({
          event: "sweep-approve",
          block: blockNumber.toString(),
          base: market.base,
          token: market.baseToken,
          spender: sweepSpender(bestVenue),
          amountUnits: (target > sellAmount ? target : sellAmount).toString(),
          tx: hash,
          status: rc.status,
        });
        if (rc.status !== "success") return cooldown("approve-reverted");
        // The unwind itself retries next block — one send per slot.
        return true;
      } catch (err) {
        return cooldown("approve-send-error", {
          error: String(err).slice(0, 300),
        });
      }
    }
    const minOutFloor = fairFloorUsdc(fairUsd8, sweepUnwindMinFairBps);
    const minOut =
      applySlippage(bestOut, slippageBps) > minOutFloor
        ? applySlippage(bestOut, slippageBps)
        : minOutFloor;
    const call = sweepSwapCall(
      bestVenue,
      market.baseToken,
      segment.usdc,
      sellAmount,
      minOut,
      account.address,
      blockTs + deadlineSecs,
    );
    let gas: bigint;
    try {
      gas =
        ((await pc.estimateGas({
          account: account.address,
          to: call.to,
          data: call.data,
        })) *
          130n) /
        100n;
    } catch (err) {
      return cooldown("unwind-estimate-fail", {
        venue: bestVenue.id,
        error: String(err).slice(0, 300),
      });
    }
    if (gas > 10_000_000n) {
      return cooldown("gas-over-budget", {
        venue: bestVenue.id,
        gas: gas.toString(),
      });
    }
    let hash: Hex;
    try {
      hash = await sendTx({
        to: call.to,
        data: call.data,
        gas,
        ...fees,
      });
    } catch (err) {
      return cooldown(
        "unwind-send-fail",
        {
          venue: bestVenue.id,
          error: String(err).slice(0, 300),
        },
        err !== null &&
          (typeof err === "object" || typeof err === "function") &&
          nonceAcquisitionFailures.has(err as object)
          ? sweepUnwindRetryBlocks
          : sweepUnwindSendRetryBlocks,
      );
    }
    recordLeg(hash, blockNumber, { [market.base]: sellAmount });
    logLine({
      event: "sweep-sent",
      block: blockNumber.toString(),
      leg: "sell",
      phase: "unwind",
      base: market.base,
      venue: bestVenue.id,
      sellAmountUnits: sellAmount.toString(),
      quotedUsdc: bestOut.toString(),
      tx: hash,
    });
    const rc = await waitForReceiptUncapped(receiptPc, { hash });
    settleLeg(hash, blockNumber);
    logLine({
      event: rc.status === "success" ? "sweep-landed" : "sweep-reverted",
      leg: "sell",
      phase: "unwind",
      venue: bestVenue.id,
      tx: hash,
      gasUsed: rc.gasUsed.toString(),
    });
    await reconcileSweep({
      kind: "sweep",
      tx: hash,
      receipt: rc,
      expectedUsd8: 0n,
      blockNumber,
      detail: {
        leg: "sweep",
        phase: "unwind",
        base: market.base,
        venue: bestVenue.id,
      },
    });
    if (rc.status !== "success") {
      sweepFailRecord(
        sweepFailState(market.base),
        blockNumber,
        true,
        sweepFailTrip,
        sweepMuteBlocks,
      );
      return cooldown("unwind-reverted");
    }
    logLine({
      event: "sweep-residual",
      block: blockNumber.toString(),
      base: market.base,
      phase: "cleared",
      reason: "unwound",
      sellAmountUnits: sellAmount.toString(),
      quoteUsd: usd8Str(quoteUsd8),
      fairUsd: usd8Str(fairUsd8),
      entryBlock: r.entryBlock.toString(),
      tx: hash,
    });
    sweepResidual = null;
    sweepResidualSave(blockNumber);
    return true;
  }

  // In-runner fuel self-rescue (MIN_ETH_REFUEL): a 0-gwei WETH.withdraw for
  // the smaller of the deficit and the inventory. Every step fails soft — the
  // cooldown advances on the attempt, not on success, so a broken send can
  // never loop tighter than MIN_ETH_REFUEL_COOLDOWN_BLOCKS. Races with the
  // external watchdog's own 0-gwei unwrap are benign by construction: the
  // unwrap is idempotent (losing a nonce race or reverting on WETH already
  // drained costs 0 at maxFeePerGas 0), and the watchdog stays the sole
  // recovery once WETH itself is empty.
  async function maybeFuelRefuel(
    blockNumber: bigint,
    ethWei: bigint,
  ): Promise<void> {
    if (!minEthRefuel) return;
    if (!refuelWethToken) {
      // Refuel is structurally impossible on this lane (no WETH market in the
      // segment at all). Emit a throttled row so the jsonl shows refuel was
      // disabled by config, not merely never attempted.
      if (
        intervalDue(blockNumber, lastRefuelDisabledBlock, minEthLogBlocks)
      ) {
        lastRefuelDisabledBlock = blockNumber;
        logLine({
          event: "fuel-refuel",
          block: blockNumber.toString(),
          phase: "disabled",
          reason: "no-weth-market",
        });
      }
      return;
    }
    if (!intervalDue(blockNumber, lastRefuelBlock, minEthRefuelCooldown)) {
      return;
    }
    lastRefuelBlock = blockNumber;
    let wethBal: bigint;
    try {
      wethBal = await pc.readContract({
        address: refuelWethToken,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [account.address],
      });
    } catch (err) {
      logLine({
        event: "fuel-refuel",
        block: blockNumber.toString(),
        phase: "read-fail",
        error: String(err).slice(0, 300),
      });
      return;
    }
    const amount = refuelAmountWei(
      wethBal,
      deficitToTargetWei(ethWei, minEthRefuelTarget),
    );
    if (amount <= 0n) {
      // WETH is empty (or ETH already recovered): nothing a 0-gwei unwrap can
      // do — the external watchdog's fallback sources take it from here.
      logLine({
        event: "fuel-refuel",
        block: blockNumber.toString(),
        phase: "no-source",
        wethWei: wethBal.toString(),
      });
      return;
    }
    if (DRY_RUN) {
      logLine({
        event: "fuel-refuel",
        block: blockNumber.toString(),
        phase: "dry-run",
        wei: amount.toString(),
      });
      return;
    }
    let hash: Hex;
    try {
      hash = await sendTx({
        to: refuelWethToken,
        data: encodeFunctionData({
          abi: wethWithdrawAbi,
          functionName: "withdraw",
          args: [amount],
        }),
        gas: minEthRefuelGas,
        maxFeePerGas: 0n,
        maxPriorityFeePerGas: 0n,
      });
    } catch (err) {
      logLine({
        event: "fuel-refuel",
        block: blockNumber.toString(),
        phase: "send-fail",
        wei: amount.toString(),
        error: String(err).slice(0, 300),
      });
      return;
    }
    logLine({
      event: "fuel-refuel",
      block: blockNumber.toString(),
      phase: "sent",
      wei: amount.toString(),
      tx: hash,
    });
    let rc;
    try {
      rc = await waitForReceiptUncapped(receiptPc, { hash });
    } catch (err) {
      logLine({
        event: "fuel-refuel",
        block: blockNumber.toString(),
        phase: "receipt-fail",
        tx: hash,
        error: String(err).slice(0, 300),
      });
      return;
    }
    logLine({
      event: "fuel-refuel",
      block: blockNumber.toString(),
      phase: rc.status === "success" ? "landed" : "reverted",
      tx: hash,
      gasUsed: rc.gasUsed.toString(),
    });
  }

  // Realized-vs-quoted reconciliation (header env docs). The receipt's own
  // Transfer logs carry this send's exact wallet deltas — unaffected by the
  // band bot's concurrent traffic on the shared EOA — marked two ways: the
  // fair mark the scorer credits (what the quote promised) and the block's
  // best realizable exit quote (what it could actually convert to). Charged
  // gas nets out of the measured side. Every send lands a `reconcile` row so
  // promised and measured net sit in the same stream; edge legs additionally
  // feed the divergence breaker.
  async function reconcileSend(opts: {
    kind:
      | "edge"
      | "pair"
      | "stable"
      | "lst-carry"
      | "slow"
      | "lst-exit"
      | "sweep";
    tx: Hex;
    receipt: {
      status: string;
      gasUsed: bigint;
      effectiveGasPrice?: bigint;
      logs: readonly ReceiptLogLike[];
      // Included on real receipts; optional for unit-test shims that fake a
      // landing without a block number.
      blockNumber?: bigint;
    };
    expectedUsd8: bigint;
    blockNumber: bigint;
    detail?: Record<string, unknown>;
    // Deltas the logs cannot express — native-ETH flows carry no event. The
    // redeem phase passes the payout it decoded from the helper's Redeemed
    // event here so the ledger sees the ETH leg of the round trip.
    extraDeltas?: readonly (readonly [Address, bigint])[];
    // Additional same-round-trip transaction cost the primary receipt cannot
    // carry — the flash-profit skim transfers are separate transactions.
    extraGasUsd8?: bigint;
    // Redemption reconcile: the helper may spend less eUSD than was held
    // (the rest refunds), so the eUSD mark is derived inside from the
    // receipt's actual spend and this decoded payout — per-SPENT unit, not
    // per-held, or a partial redeem books the refund as profit.
    redeem?: { eusd: Address; ethOut: bigint };
  }): Promise<void> {
    const { receipt } = opts;
    // ARB_REVERT_TRIP streak: reconciled ENTRY sends count, success or
    // revert. The trip mutes NEW ranked entries only — this runs inside
    // reconcile, after the send, so it can never preempt the send that just
    // fired. Exits are streak-neutral: slow follow-up phases keep firing
    // during a mute anyway, so letting their reverts count could only mute
    // unrelated entries — it cannot stop the bleed it would react to.
    // Sleeve unwinds, approves and refuels don't reconcile here at all.
    if (revertTrip > 0n) {
      const prevStreak = revertStreak;
      const step = revertStreakStep({
        status: receipt.status,
        exit: isExitSend(opts.kind, opts.detail?.phase),
        streak: revertStreak,
        trip: revertTrip,
        muteBlocks: revertMuteBlocks,
        blockNumber: opts.blockNumber,
      });
      revertStreak = step.streak;
      if (step.muteUntilBlock !== undefined) {
        revertMuteUntilBlock = step.muteUntilBlock;
        logLine({
          event: "revert-mute",
          block: opts.blockNumber.toString(),
          streak: (prevStreak + 1n).toString(),
          mutedUntil: revertMuteUntilBlock.toString(),
          gasUsed: receipt.gasUsed.toString(),
        });
      }
    }
    // Same-band revert brake + observed-margin floor: a reverted band entry
    // cools its exact band down and ratchets the net that band must beat
    // before it is re-quoted; a landed send re-opens the band and resets
    // the floor. A multi bundle carries every constituent's key in
    // detail.bands — one revert cools all of them — but its combined net is
    // not attributable, so it ratchets no constituent's floor (single-band
    // sends only). Exit sends are neutral —
    // they close state the revert left behind, they are not a fresh contest
    // loss — and a sweep leg-1's success is mid-trip, not a band result:
    // its leg-2 can still revert, so it neither records nor clears.
    // Non-band kinds carry no key and pass through.
    const bandKeys = bandKeysOf(opts.kind, opts.detail);
    if (
      bandKeys.length > 0 &&
      !bandNeutralSend(opts.kind, opts.detail, receipt.status === "success")
    ) {
      const cooledKeys = bandGateRecord(bandGate, bandKeys, {
        success: receipt.status === "success",
        block: opts.blockNumber,
        cooldownBlocks: bandRevertCooldownBlocks,
        expectedUsd8: opts.expectedUsd8,
      });
      for (const k of cooledKeys) {
        logLine({
          event: "band-cooldown",
          block: opts.blockNumber.toString(),
          band: k,
          until: bandCooldownUntil.get(k)!.toString(),
          gasUsed: receipt.gasUsed.toString(),
        });
      }
    }
    // Adaptive lane health: every reconciled send's receipt counts against
    // its kind:venue lane — status only, so this still works when the ledger
    // itself is off.
    adaptive.recordReceipt(
      opts.blockNumber,
      adaptLaneOf(
        opts.kind,
        (opts.detail?.venue ?? opts.detail?.buy ?? opts.detail?.leg ??
          opts.detail?.action) as string | undefined,
      ),
      receipt.status !== "success",
    );
    if (!reconcileEnabled) return;
    const gasUsd8 =
      (receipt.gasUsed *
        (receipt.effectiveGasPrice ?? 0n) *
        ethUsd *
        10n ** 8n) /
        10n ** 18n +
      (opts.extraGasUsd8 ?? 0n);
    const deltas = receiptDeltas(
      receipt.logs,
      account.address,
      wethToken,
    );
    for (const [token, delta] of opts.extraDeltas ?? [])
      deltas.set(token, (deltas.get(token) ?? 0n) + delta);
    // Native ETH has no mark of its own — resolve it at the WETH entry so
    // wrap/unwrap pairs and the redeem payout price on the same basis.
    const pxOf = (t: Address) =>
      pxMarks.get(t === NATIVE_TOKEN && wethToken ? pxKey(wethToken) : t);
    // Mark the eUSD actually SPENT at this redeem's payout ratio: the spend
    // and the ETH leg then cancel exactly regardless of partial redemption.
    if (opts.redeem && wethToken) {
      const eusdSpent = -(deltas.get(pxKey(opts.redeem.eusd)) ?? 0n);
      const wpx = pxOf(wethToken)?.mark;
      const usd8PerUnit =
        wpx === undefined
          ? 0n
          : redeemSpentPx(opts.redeem.ethOut, eusdSpent, wpx.usd8PerUnit);
      if (usd8PerUnit > 0n) {
        const px: TokenPx = { usd8PerUnit, scale: WAD };
        pxMarks.set(pxKey(opts.redeem.eusd), { mark: px, exit: px });
      }
    }
    // Held inventory prices at what venues pay for THIS realized amount, not
    // the gate-time per-unit bound: a floor-boundary fill under a floor-size
    // resale px understates the ledger (false breaker trips), a larger fill
    // overstates it (hidden divergence). One post-trade wave re-quotes each
    // positive market-base delta at its own size; failure keeps the stored
    // bound, which errs toward showing divergence.
    const requoted = new Map<Address, bigint>(); // pxKey -> best USDC resale
    const reqs: { token: Address; venue: Venue; amount: bigint }[] = [];
    for (const [t, d] of deltas) {
      if (d <= 0n || t === NATIVE_TOKEN) continue;
      const m = marketByToken.get(pxKey(t));
      if (!m) continue;
      for (const venue of m.venues) reqs.push({ token: t, venue, amount: d });
    }
    if (reqs.length > 0) {
      try {
        const outs = await quoteWave(
          pc,
          reqs.map((r) => ({
            venue: r.venue,
            tokenIn: r.token,
            tokenOut: segment.usdc,
            amountIn: r.amount,
          })),
        );
        outs.forEach((o, i) => {
          if (!o.ok) return;
          const key = pxKey(reqs[i].token);
          if (o.value > (requoted.get(key) ?? 0n)) requoted.set(key, o.value);
        });
      } catch {
        // wave failed wholesale — the pxMarks bound stays the exit mark.
      }
    }
    const exitOverride = new Map<Address, TokenPx>();
    for (const [t, d] of deltas) {
      const r = d > 0n && t !== NATIVE_TOKEN ? requoted.get(pxKey(t)) : undefined;
      if (r !== undefined) exitOverride.set(t, resalePx(r * USD8_PER_USDC, d));
    }
    // An LST pool sell pays WETH — mark the share leg on the SAME basis the
    // +WETH leg gets here. The stored mark encodes the pre-send quote
    // converted at the fair feed (and possibly an older WETH px); deriving
    // it from this send's own poolOut and the current WETH exit px keeps
    // both legs on one basis, so only real slippage books as divergence.
    if (
      opts.kind === "lst-exit" &&
      (opts.detail?.action as string | undefined) === "sell" &&
      wethToken
    ) {
      const poolOut = BigInt((opts.detail?.poolOut as string) ?? "0");
      const shares = BigInt((opts.detail?.shares as string) ?? "0");
      const wpx =
        (wethToken && exitOverride.get(wethToken)) ?? pxOf(wethToken)?.exit;
      if (poolOut > 0n && shares > 0n && wpx && wpx.scale > 0n) {
        const shareExitPx = lstShareExitPx(poolOut, shares, wpx);
        for (const [t, d] of deltas)
          if (d < 0n && pxKey(t) === pxKey(stableCfg.lstVault))
            exitOverride.set(t, shareExitPx);
      }
    }
    const fair = valueDeltaUsd8(deltas, (t) => pxOf(t)?.mark);
    const exit = valueDeltaUsd8(
      deltas,
      (t) => exitOverride.get(t) ?? pxOf(t)?.exit,
    );
    const realizedNetUsd8 =
      receipt.status === "success" ? exit.valueUsd8 - gasUsd8 : -gasUsd8;
    // Adaptive loss rules: edge/sweep realized nets drive the alpha tier and
    // the sweep cap on the next block's tick.
    adaptive.recordPnl(opts.blockNumber, opts.kind, realizedNetUsd8);
    if (opts.kind === "edge") {
      const divBase =
        typeof opts.detail?.base === "string"
          ? opts.detail.base
          : DIV_SHARED_BASE;
      const wasHalted = divLedgersHalted(
        edgeDivs,
        divBase,
        opts.blockNumber,
      );
      edgeDivs = divLedgersRecord(
        edgeDivs,
        divBase,
        opts.expectedUsd8,
        realizedNetUsd8,
        edgeDivHaltUsd8,
        edgeDivResumeUsd8,
        edgeDivHaltBlocks,
        opts.blockNumber,
      );
      // A crash + watchdog relaunch must not silently reopen a live halt.
      divStateSave(opts.blockNumber);
      const baseLedger = divLedgersGet(edgeDivs, divBase);
      if (!wasHalted && divHalted(baseLedger, opts.blockNumber)) {
        logLine({
          event: "edge-halt",
          block: opts.blockNumber.toString(),
          base: divBase,
          shortfallUsd: usd8Str(baseLedger.shortfallUsd8),
          haltedUntil: baseLedger.haltedUntil.toString(),
          tx: opts.tx,
        });
      }
    }
    const unpriced = [...new Set([...fair.unpriced, ...exit.unpriced])];
    // The per-token resale quotes behind the exit mark, so a divergence row
    // can be explained from the log alone (e.g. a thin-venue requote making a
    // clean fill look like under-delivery).
    const exitQuoteUsd = [...requoted.entries()]
      .map(([t, r]) => `${t}=${usd8Str(r * USD8_PER_USDC)}`)
      .join(",");
    logLine({
      event: "reconcile",
      kind: opts.kind,
      tx: opts.tx,
      status: receipt.status,
      expectedUsd: usd8Str(opts.expectedUsd8),
      measuredFairUsd: usd8Str(fair.valueUsd8),
      measuredExitUsd: usd8Str(exit.valueUsd8),
      gasUsd: usd8Str(gasUsd8),
      realizedNetUsd: usd8Str(realizedNetUsd8),
      // Blocks between the send's eval block and the block the receipt
      // landed in — the staleness window MEV extraction and price drift
      // act on. Absent when the receipt carries no block number.
      landDelay:
        opts.receipt.blockNumber !== undefined
          ? (opts.receipt.blockNumber - opts.blockNumber).toString()
          : undefined,
      divUsd: usd8Str(opts.expectedUsd8 - realizedNetUsd8),
      divShortfallUsd:
        opts.kind === "edge"
          ? usd8Str(
              divLedgersGet(
                edgeDivs,
                typeof opts.detail?.base === "string"
                  ? opts.detail.base
                  : DIV_SHARED_BASE,
              ).shortfallUsd8,
            )
          : undefined,
      unpriced: unpriced.length > 0 ? unpriced.join(",") : undefined,
      exitQuotes: exitQuoteUsd || undefined,
      ...opts.detail,
    });
  }

  // ---- held-LST lifecycle driver (env block above has the design notes) ----

  // The day-boundary horizon: LST_HORIZON_BLOCK wins when set; else the
  // manifest's wall-clock day grid turned into blocks. The manifest is a
  // local file — re-read at most once per interval (operators can rotate
  // segments mid-run); a missing/broken file just disables the queue path.
  function lstExitHorizon(blockNumber: bigint, blockTs: bigint): bigint {
    if (lstHorizonBlock > 0n) return lstHorizonBlock;
    if (blockNumber - lstDayGridAt >= 900n) {
      lstDayGridAt = blockNumber;
      try {
        const path =
          lstExitManifestPath !== ""
            ? lstExitManifestPath
            : (process.env.ERIS_MANIFEST ??
              `${process.env.HOME}/.ascon/manifest.json`);
        const m = JSON.parse(readFileSync(path, "utf8")) as {
          period?: {
            startedAt?: string;
            endsAt?: string;
            dayHours?: number;
            blocks?: number;
            startBlock?: number;
          };
          chain?: { blockTimeSec?: number };
        };
        const startedAtMs = Date.parse(m.period?.startedAt ?? "");
        const endsAtMs = Date.parse(m.period?.endsAt ?? "");
        const dayHours = Number(m.period?.dayHours ?? 0);
        const blockTimeSec = Number(m.chain?.blockTimeSec ?? 0);
        const periodBlocks = Number(m.period?.blocks ?? 0);
        const periodStartBlock = Number(m.period?.startBlock ?? 0);
        // The grid is usable when either the day boundary math works
        // (startedAt + dayHours + blockTimeSec) or the run's own end is
        // derivable — a production epoch has no day grid but still ends.
        const hasDayGrid =
          Number.isFinite(startedAtMs) && dayHours > 0 && blockTimeSec > 0;
        const hasPeriodEnd =
          (periodBlocks > 0 && periodStartBlock > 0) || endsAtMs > 0;
        lstDayGrid =
          hasDayGrid || hasPeriodEnd
            ? {
                startedAtMs,
                dayHours,
                blockTimeSec,
                periodBlocks,
                periodStartBlock,
                endsAtMs,
              }
            : null;
        if (lstDayGrid) {
          logLine({
            event: "lst-exit-manifest",
            block: blockNumber.toString(),
            path,
            startedAt: m.period?.startedAt,
            endsAt: m.period?.endsAt,
            dayHours,
            blockTimeSec,
            periodStartBlock,
            periodBlocks,
          });
        }
      } catch {
        lstDayGrid = null;
      }
    }
    if (!lstDayGrid) return 0n;
    const dayEnd = lstDayEndBlock(
      blockNumber,
      blockTs,
      lstDayGrid.startedAtMs,
      lstDayGrid.dayHours,
      lstDayGrid.blockTimeSec,
    );
    // The run's own end binds tighter than the next day boundary on the
    // final scored day — and is the only horizon without a day grid.
    const periodEnd = lstPeriodEndBlock({
      blockNumber,
      blockTsSec: blockTs,
      periodBlocks: lstDayGrid.periodBlocks,
      periodStartBlock: lstDayGrid.periodStartBlock,
      endsAtMs: lstDayGrid.endsAtMs,
      blockTimeSec: lstDayGrid.blockTimeSec,
    });
    if (periodEnd > 0n) {
      return dayEnd > 0n && dayEnd < periodEnd ? dayEnd : periodEnd;
    }
    return dayEnd;
  }

  // Per-block lifecycle eval + optional send. Runs after the fuel gate and
  // the sleeve guard, before the six-lane scan, on the same single-sender
  // block loop (one tx per block — the slot-owner convention: returning true
  // means the send went out and the scans stand down).
  async function advanceLstExit(
    blockNumber: bigint,
    blockTs: bigint,
    baseFeePerGas: bigint | null,
    maxFeePerGas: bigint,
    ethWei: bigint,
    approveNeeds: Map<string, ApproveNeed>,
  ): Promise<boolean> {
    if (!lstExitEnabled || !wethToken) return false;
    try {
      // w1: held shares + every open request, one aggregate read.
      const w1 = await runSpecs(
        pc,
        [
          readSpec({
            address: stableCfg.lstVault,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [account.address],
          }),
          readSpec({
            address: stableCfg.lstVault,
            abi: lstVaultViewAbi,
            functionName: "openRequestsOf",
            args: [account.address],
          }),
        ],
        evalBatchReads,
      );
      if (!w1[0].ok && !w1[1].ok) {
        logLine({
          event: "lst-exit-skip",
          block: blockNumber.toString(),
          reason: "probe-fail",
          error: String(w1[0].ok ? w1[1].err : w1[0].err).slice(0, 300),
        });
        return false;
      }
      const shares = w1[0].ok ? (w1[0].value as bigint) : 0n;
      let claimableAssets = 0n;
      let pendingAssets = 0n;
      let nextClaimableAt = 0n;
      let openRequests = 0;
      if (w1[1].ok) {
        const [, reqAssets, reqAts] = w1[1].value as readonly [
          bigint[],
          bigint[],
          bigint[],
        ];
        openRequests = reqAssets.length;
        for (let i = 0; i < reqAssets.length; i++) {
          if (reqAts[i] <= blockNumber) claimableAssets += reqAssets[i];
          else {
            pendingAssets += reqAssets[i];
            if (nextClaimableAt === 0n || reqAts[i] < nextClaimableAt)
              nextClaimableAt = reqAts[i];
          }
        }
      }
      if (shares <= 0n && openRequests === 0) {
        // Flat is proven only when BOTH reads succeeded — a failed balanceOf
        // or openRequestsOf leaves the position unknown, and dropping the
        // mark then would let a par fill-in price a holding the probe could
        // not see (e.g. a congested-queue pile at yesterday's exit px).
        if (w1[0].ok && w1[1].ok)
          pxMarks.delete(pxKey(stableCfg.lstVault));
        return false;
      }

      const horizon = lstExitHorizon(blockNumber, blockTs);
      // w2: fair feed + vault rate always (the mark needs both); the
      // position reads only while holding. The wait estimate takes assets,
      // not shares — scale up ~2% so the input never underestimates the
      // drain (the ceil in the vault's own math is the error bound anyway).
      const holding = shares >= lstExitMinUnits;
      const specs: EvalCallSpec<unknown>[] = [
        readSpec({
          address: edgeFeeds.WETH as Address,
          abi: feedAbi,
          functionName: "latestRoundData",
        }),
        readSpec({
          address: stableCfg.lstVault,
          abi: lstVaultViewAbi,
          functionName: "convertToAssets",
          args: [WAD],
        }),
      ];
      if (holding) {
        specs.push(
          readSpec({
            address: stableCfg.lstVault,
            abi: lstVaultViewAbi,
            functionName: "convertToAssets",
            args: [shares],
          }),
          stableQuoteSpec(
            stableCfg.lstPool,
            stableCfg.lstPoolLstIndex,
            stableCfg.lstPoolWethIndex,
            shares,
          ),
          readSpec({
            address: stableCfg.lstVault,
            abi: lstVaultViewAbi,
            functionName: "estimateDelayBlocks",
            args: [(shares * 102n) / 100n],
          }),
          readSpec({
            address: stableCfg.lstVault,
            abi: erc20Abi,
            functionName: "allowance",
            args: [account.address, executor],
          }),
        );
      }
      const w2 = await runSpecs(pc, specs, evalBatchReads);
      let wethFair = 0n;
      if (w2[0].ok) {
        const [, answer, , updatedAt] = w2[0].value as readonly [
          bigint,
          bigint,
          bigint,
          bigint,
          bigint,
        ];
        const ftWeth = feedTier(
          answer,
          updatedAt,
          blockTs,
          edgeStaleSecs,
          edgeDegradedSecs,
        );
        if (ftWeth === 1) wethDegraded = true;
        if (ftWeth !== 2) wethFair = answer;
      }
      const rateWad = w2[1].ok ? (w2[1].value as bigint) : 0n;
      const shareAssets =
        holding && w2.length > 2 && w2[2].ok ? (w2[2].value as bigint) : 0n;
      const poolOut =
        holding && w2.length > 3 && w2[3].ok ? (w2[3].value as bigint) : 0n;
      const waitBlocks =
        holding && w2.length > 4 && w2[4].ok
          ? (w2[4].value as bigint)
          : undefined;
      const lstAllowance =
        holding && w2.length > 5 && w2[5].ok ? (w2[5].value as bigint) : 0n;

      // The send sizes to the unwind tranche, not the pile: an over-cap
      // holding unwinds a tranche a block, each send pricing its own
      // depth — the full-size pool quote and queue wait of a 5x-cap pile
      // can never clear, which is what stalls the lane at hold-cap. The
      // mark above still prices the whole position; only the action's
      // quote/floor/wait move to the tranche.
      const sendShares = holding
        ? lstExitTrancheUnits(shares, lstExitTrancheMaxUnits)
        : 0n;
      let sendAssets = shareAssets;
      let sendPoolOut = poolOut;
      let sendWait = waitBlocks;
      if (holding && sendShares < shares) {
        const tw = await runSpecs(
          pc,
          [
            readSpec({
              address: stableCfg.lstVault,
              abi: lstVaultViewAbi,
              functionName: "convertToAssets",
              args: [sendShares],
            }),
            stableQuoteSpec(
              stableCfg.lstPool,
              stableCfg.lstPoolLstIndex,
              stableCfg.lstPoolWethIndex,
              sendShares,
            ),
            readSpec({
              address: stableCfg.lstVault,
              abi: lstVaultViewAbi,
              functionName: "estimateDelayBlocks",
              args: [(sendShares * 102n) / 100n],
            }),
          ],
          evalBatchReads,
        );
        sendAssets = tw[0].ok ? (tw[0].value as bigint) : 0n;
        sendPoolOut = tw[1].ok ? (tw[1].value as bigint) : 0n;
        sendWait = tw[2].ok ? (tw[2].value as bigint) : undefined;
      }

      // The reconcile mark for the held pile — written while ANY shares sit
      // on the owner, queue-covered or not, so a Transfer delta can never
      // price off a missing/stale entry again.
      if (shares > 0n && wethFair > 0n && rateWad > 0n) {
        const markWad = lstShareMarkWad({
          shares,
          shareAssetsWei: shareAssets,
          rateWad,
          exitWei: poolOut > 0n ? poolOut : undefined,
          waitBlocks,
          block: blockNumber,
          horizon,
        });
        if (markWad !== undefined && markWad > 0n) {
          const markUsd8 = lstUsd8PerLst(markWad, wethFair);
          // The sell pays WETH, which reconcile re-prices at its real resale
          // quote — mark the share leg on that same exit basis (WETH's own
          // stored exit px) or a fair-vs-market gap books a phantom loss of
          // the whole notional into the divergence counter.
          const wethExitUsd8 =
            pxMarks.get(pxKey(wethToken))?.exit?.usd8PerUnit ?? wethFair;
          const exitUsd8 =
            poolOut > 0n
              ? lstUsd8PerLst(
                  lstShareExitPxWad(poolOut, shares),
                  wethExitUsd8,
                )
              : lstUsd8PerLst(markWad, wethExitUsd8);
          pxMarks.set(pxKey(stableCfg.lstVault), {
            mark: { usd8PerUnit: markUsd8, scale: WAD },
            exit: { usd8PerUnit: exitUsd8, scale: WAD },
          });
        }
      }
      // The queue path books the locked assets as a WETH receivable — make
      // sure WETH carries a mark when no other lane wrote one.
      if (wethFair > 0n && !pxMarks.has(pxKey(wethToken))) {
        pxMarks.set(pxKey(wethToken), {
          mark: { usd8PerUnit: wethFair, scale: WAD },
          exit: { usd8PerUnit: wethFair, scale: WAD },
        });
      }

      // Sends pause through the revert cooldown; the probe and mark writes
      // above do not — other sends still reconcile the held position off a
      // fresh price, not whatever the failed block left behind.
      if (blockNumber < lstExitCooldownUntil) return false;

      // Decision order: claim anything matured; a pool offer at/above the
      // full vault rate beats the carry to the queue — take it now; inside
      // the queue's safe window, request the withdrawal; when the queue can
      // no longer prove finalization inside the horizon the pool is the only
      // out left — sell at/above the floor; otherwise hold (scored at rate
      // while the queue still fits, pool exit when it does not).
      const queueFits =
        horizon > 0n &&
        sendWait !== undefined &&
        lstQueueFits(sendWait, lstQueueMarginBlocks, blockNumber, horizon);
      const eagerFloorWei = lstExitEagerSell
        ? lstExitEagerFloorWei(
            lstExitFloorWei(sendAssets, lstExitMaxDiscountBps),
            lstExitMinNetUsd8 +
              gasWeiToUsdc6(lstExitEagerGas, maxFeePerGas, ethUsd) *
                USD8_PER_USDC,
            wethFair,
          )
        : undefined;
      const action = lstExitAction({
        claimableAssets,
        holding,
        shareAssetsWei: sendAssets,
        poolOutWei: sendPoolOut,
        floorWei: lstExitFloorWei(sendAssets, lstExitMaxDiscountBps),
        eagerFloorWei,
        queueDue:
          horizon > 0n &&
          sendWait !== undefined &&
          lstQueueDue(
            sendWait,
            lstQueueMarginBlocks,
            lstQueueLeadBlocks,
            blockNumber,
            horizon,
          ),
        queueFits,
      });

      if (action === "hold") {
        if (intervalDue(blockNumber, lstExitLastHoldLog, 60n)) {
          lstExitLastHoldLog = blockNumber;
          logLine({
            event: "lst-exit-hold",
            block: blockNumber.toString(),
            shares: shares.toString(),
            sendShares: sendShares.toString(),
            shareAssets: shareAssets.toString(),
            sendAssets: sendAssets.toString(),
            poolOut: poolOut.toString(),
            sendPoolOut: sendPoolOut.toString(),
            claimableAssets: claimableAssets.toString(),
            pendingAssets: pendingAssets.toString(),
            nextClaimableAt: nextClaimableAt.toString(),
            waitBlocks: waitBlocks?.toString(),
            horizonBlock: horizon.toString(),
            openRequests: openRequests.toString(),
          });
        }
        return false;
      }

      let to: Address;
      let data: Hex;
      // Reconcile-only synthetic deltas (applied only on a landed send — a
      // reverted tx emits no Transfer logs and must book nothing).
      let extraDeltas: [Address, bigint][] | undefined;
      // How much of the in-session receivable a claim unwinds on success.
      let receivableUnwind = 0n;
      let floorWei = 0n;
      let netUsd8 = 0n;
      if (action === "sell") {
        floorWei = lstExitFloorWei(sendAssets, lstExitMaxDiscountBps);
        // An offer that only cleared the eager branch fills against the
        // eager bound — bound at the discount floor a slipped fill could
        // land the whole margin under water.
        const sellFloorWei = lstExitSellFloorWei({
          poolOutWei: sendPoolOut,
          shareAssetsWei: sendAssets,
          floorWei,
          eagerFloorWei,
          queueFits,
        });
        const minDyWei = lstExitMinDyWei(
          sendPoolOut,
          sellFloorWei,
          lstExitSellSlippageBps,
        );
        // Bounded pull allowance: a short grant lands as an approve-need
        // for the idle-block top-up instead of a doomed send.
        if (lstAllowance < sendShares) {
          mergeApproveNeed(approveNeeds, {
            token: stableCfg.lstVault,
            spender: executor,
            amount: sendShares * approvalRounds,
            label: "LST",
            edgeUsd8: lstExitNetUsd8(sendPoolOut, floorWei, wethFair, 0n),
          });
          logLine({
            event: "lst-exit-skip",
            block: blockNumber.toString(),
            reason: "allowance",
            shares: sendShares.toString(),
            allowanceUnits: lstAllowance.toString(),
            hint: "LST->executor pull grant short — an idle block renews it via approve-topup",
          });
          return false;
        }
        to = executor;
        data = encodeFunctionData({
          abi: executorAbi,
          functionName: "execute",
          args: lstExitSellArgs(sendShares, minDyWei, executor),
        });
      } else if (action === "queue") {
        to = stableCfg.lstVault;
        data = encodeFunctionData({
          abi: lstVaultExitAbi,
          functionName: "requestWithdraw",
          args: [sendShares],
        });
        // The shares burn is a form change, not a spend: book the locked
        // assets as a WETH receivable so the ledger value stays continuous
        // (the claim offsets it back below).
        extraDeltas = [[wethToken, sendAssets]];
      } else {
        to = stableCfg.lstVault;
        data = encodeFunctionData({
          abi: lstVaultExitAbi,
          functionName: "claimAllWithdrawals",
          args: [],
        });
        // The receivable booked at request time unwinds as the real WETH
        // lands — capped at what this session booked, so a request queued
        // elsewhere still books the payout it adds here.
        receivableUnwind = lstReceivableUnwind(
          claimableAssets,
          lstExitReceivableWei,
        );
        if (receivableUnwind > 0n)
          extraDeltas = [[wethToken, -receivableUnwind]];
      }

      let gas: bigint;
      try {
        gas =
          ((await pc.estimateGas({
            account: account.address,
            to,
            data,
          })) *
            130n) /
          100n;
      } catch (err) {
        logLine({
          event: "lst-exit-skip",
          block: blockNumber.toString(),
          action,
          reason: "estimate-fail",
          shares: sendShares.toString(),
          error: String(err).slice(0, 300),
        });
        return false;
      }
      if (gas > 10_000_000n) {
        logLine({
          event: "lst-exit-skip",
          block: blockNumber.toString(),
          action,
          reason: "gas-over-budget",
          gas: gas.toString(),
        });
        return false;
      }
      const gasUsd8 =
        gasWeiToUsdc6(gas, maxFeePerGas, ethUsd) * USD8_PER_USDC;
      if (action === "sell") {
        netUsd8 = lstExitNetUsd8(sendPoolOut, floorWei, wethFair, gasUsd8);
        // A degraded WETH feed widens the exit floor too — the sell bypasses
        // the ranked-plan gate, so the margin check lives here as well.
        const degradedShort =
          wethDegraded &&
          !degradedMarginOk(netUsd8, lstExitMinNetUsd8, edgeDegradedMultBps);
        if (wethFair <= 0n || netUsd8 < lstExitMinNetUsd8 || degradedShort) {
          logLine({
            event: "lst-exit-skip",
            block: blockNumber.toString(),
            action,
            reason:
              wethFair <= 0n
                ? "feed-stale"
                : netUsd8 < lstExitMinNetUsd8
                  ? "net-below-floor"
                  : "degraded-feed-margin",
            poolOut: sendPoolOut.toString(),
            floorWei: floorWei.toString(),
            netUsd: usd8Str(netUsd8),
            minNetUsd: usd8Str(lstExitMinNetUsd8),
          });
          return false;
        }
      }
      if (action === "claim") {
        // Dust guard: a claim smaller than its own gas never pays — it
        // stays claimable and retried as more accrues.
        const claimUsd8 = (claimableAssets * wethFair) / WAD;
        if (wethFair <= 0n || claimUsd8 < gasUsd8) {
          logLine({
            event: "lst-exit-skip",
            block: blockNumber.toString(),
            action,
            reason: wethFair <= 0n ? "feed-stale" : "dust-claim",
            claimableAssets: claimableAssets.toString(),
            gasUsd: usd8Str(gasUsd8),
          });
          return false;
        }
      }
      if (fuelGuardEnabled && ethWei < gas * maxFeePerGas) {
        logLine({
          event: "send-skip",
          block: blockNumber.toString(),
          kind: "lst-exit",
          action,
          reason: "eth below tx upfront cost",
          upfrontWei: (gas * maxFeePerGas).toString(),
          ethWei: ethWei.toString(),
        });
        return false;
      }
      const fields: Record<string, unknown> = {
        shares: sendShares.toString(),
        totalShares: shares.toString(),
        shareAssets: sendAssets.toString(),
        poolOut: sendPoolOut.toString(),
        floorWei: floorWei.toString(),
        claimableAssets: claimableAssets.toString(),
        pendingAssets: pendingAssets.toString(),
        horizonBlock: horizon.toString(),
        gasUsd: usd8Str(gasUsd8),
      };
      if (action === "sell") fields.netUsd = usd8Str(netUsd8);
      if (DRY_RUN) {
        logLine({
          event: "lst-exit-dry-run",
          block: blockNumber.toString(),
          action,
          ...fields,
        });
        return true;
      }
      // The send is split on dispatch: a writeContract/sendTransaction throw
      // is pre-flight (the tx never left — the slot stays free for the
      // scans); anything after `hash` exists consumed the slot regardless of
      // what receipt/reconcile does next.
      let hash: Hex;
      try {
        hash = await sendTx({
          to,
          data,
          gas,
          ...feeFields(baseFeePerGas),
        });
      } catch (err) {
        lstExitCooldownUntil = blockNumber + lstExitRetryBlocks;
        logLine({
          event: "lst-exit-skip",
          block: blockNumber.toString(),
          action,
          reason: "send-error",
          error: String(err).slice(0, 300),
        });
        return false;
      }
      if (action !== "claim")
        recordLeg(hash, blockNumber, { LST: sendShares });
      logLine({
        event: "lst-exit-sent",
        block: blockNumber.toString(),
        action,
        tx: hash,
        ...fields,
      });
      try {
        const receipt = await waitForReceiptUncapped(receiptPc, { hash });
        settleLeg(hash, blockNumber);
        if (receipt.status !== "success")
          lstExitCooldownUntil = blockNumber + lstExitRetryBlocks;
        else {
          if (action === "queue") lstExitReceivableWei += sendAssets;
          if (receivableUnwind > 0n)
            lstExitReceivableWei -= receivableUnwind;
        }
        logLine({
          event:
            receipt.status === "success"
              ? "lst-exit-landed"
              : "lst-exit-reverted",
          block: blockNumber.toString(),
          action,
          tx: hash,
          gasUsed: receipt.gasUsed.toString(),
        });
        try {
          await reconcileSend({
            kind: "lst-exit",
            tx: hash,
            receipt,
            expectedUsd8: action === "sell" ? netUsd8 : -gasUsd8,
            blockNumber,
            detail: { action, ...fields },
            extraDeltas:
              receipt.status === "success" ? extraDeltas : undefined,
          });
        } catch (err) {
          logLine({
            event: "lst-exit-error",
            block: blockNumber.toString(),
            action,
            tx: hash,
            reason: "reconcile-error",
            error: String(err).slice(0, 300),
          });
        }
      } catch (err) {
        lstExitCooldownUntil = blockNumber + lstExitRetryBlocks;
        logLine({
          event: "lst-exit-error",
          block: blockNumber.toString(),
          action,
          tx: hash,
          reason: "receipt-error",
          error: String(err).slice(0, 300),
        });
      }
      return true;
    } catch (err) {
      logLine({
        event: "lst-exit-skip",
        block: blockNumber.toString(),
        reason: "eval-error",
        error: String(err).slice(0, 300),
      });
      return false;
    }
  }

  // The ledger is not the state machine: a reconcileSend failure must never
  // fall into a send-path catch, where it would be mistaken for a failed or
  // reverted leg — a landed leg-2 that failed to LOG still sold the base, and
  // misreading it would book a residual over inventory that is gone.
  async function reconcileSweep(
    opts: Parameters<typeof reconcileSend>[0],
  ): Promise<void> {
    try {
      await reconcileSend(opts);
    } catch (err) {
      logLine({
        event: "sweep-skip",
        reason: "reconcile-error",
        error: String(err).slice(0, 300),
      });
    }
  }

  async function evaluate(blockNumber: bigint): Promise<void> {
    degradedBases.clear();
    wethDegraded = false;
    // Adaptive tuning tick (block granularity): re-seat the edge alpha floor
    // and the sweep scale ceiling from the rolling windows; the sweep rung
    // ladder is re-derived only when the cap actually moved.
    const adaptTick = adaptive.tick(blockNumber);
    edgeMinAlphaUsd8 = adaptTick.alphaUsd8;
    if (adaptTick.sweepCapUsdc !== sweepScaleMaxUsdc) {
      sweepScaleMaxUsdc = adaptTick.sweepCapUsdc;
      sweepScaleSizes = parseUsdcLadder(sweepScaleSizesRaw, sweepScaleMaxUsdc);
    }
    if (adaptTick.changed) {
      logLine({
        event: "adaptive-tune",
        block: blockNumber.toString(),
        alphaUsd: usd8Str(adaptTick.alphaUsd8),
        sweepCapUsd: usd6Str(adaptTick.sweepCapUsdc),
        dampedLanes:
          adaptTick.dampedLanes.length > 0
            ? adaptTick.dampedLanes.join(",")
            : undefined,
      });
    }
    // Block header and owner USDC are independent — one batch round-trip.
    const [block, ownerUsdc, ethWei] = await Promise.all([
      pc.getBlock({ blockNumber }),
      // Trade the smaller of the configured cap and what the owner can
      // actually pull.
      skipOwnerUsdcRead
        ? // The dedicated flash lane is validated with BAND_MAX_USDC below
          // the profit floor and every inventory-bearing scan disabled, so
          // owner USDC can never form a plan there. Reading it anyway costs
          // one RPC in every freshness-critical block and was a recurring
          // AbortError source under gateway congestion.
          Promise.resolve(0n)
        : pc.readContract({
            address: segment.usdc,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [account.address],
          }),
      // Fuel guard balance read — skipped outright at MIN_ETH_WEI=0 so a
      // disabled guard keeps the old RPC wave (and the old event stream)
      // exactly. The send-skip gate below shares this read.
      fuelGuardEnabled
        ? pc.getBalance({ address: account.address })
        : Promise.resolve(0n),
    ]);
    const deadline = block.timestamp + deadlineSecs;
    const usdcIn = ownerUsdc < usdcCap ? ownerUsdc : usdcCap;
    const { maxFeePerGas } = feeFields(block.baseFeePerGas);
    // The sweep legs' own fee fields — same whole-bid rule, lower bid.
    const sweepFeePerGas = sweepFeeFields(block.baseFeePerGas).maxFeePerGas;
    // Same for the carry leg: it cost-models and sends at its own 0.1-gwei
    // bid (LST_CARRY_FEE_BID_WEI), not the runner's entry bid.
    const carryFeePerGas = carryFeeFields(block.baseFeePerGas).maxFeePerGas;
    // Low-fuel circuit breaker: while the tank is under MIN_ETH_WEI, every
    // discretionary send below is paused — a send that cannot pay its fee
    // fails pre-flight anyway, so pausing costs nothing but stops the
    // loop-error spam and leaves the remaining wei to the two things that
    // still matter: the 0-gwei refuel (free) and the sleeve-guard's unwind
    // (exempt — the whole point of the tank is that a protective send keeps
    // working to the last wei; it self-limits at zero balance anyway).
    const fuelOk = fuelOkAt(ethWei, minEthWei);
    lastFuelOk = fuelOk;
    if (
      !fuelOk &&
      intervalDue(blockNumber, lastFuelLowBlock, minEthLogBlocks)
    ) {
      lastFuelLowBlock = blockNumber;
      logLine({
        event: "fuel-low",
        block: blockNumber.toString(),
        ethWei: ethWei.toString(),
        floorWei: minEthWei.toString(),
      });
    }
    // The refuel itself waits below, after the sleeve guard's act loop: its
    // receipt wait must never sit in front of a protective unwind send.
    // A pending slow position or an open sweep residual owns the slot:
    // redeem/wrap/unwind of the bought eUSD and the residual's fair-floored
    // base unwind both outrank any fresh entry. On a failed step the scan
    // below still runs (both return false) so a stuck position cannot starve
    // the other legs. DRY_RUN never advances — no sends, no state.
    if (
      !DRY_RUN &&
      ((fuelOk &&
        slow.phase !== "idle" &&
        (await advanceSlow(blockNumber, block.baseFeePerGas))) ||
        // The residual's fair-floored unwind is protective — like the sleeve
        // guard's unwind it keeps trying under low fuel (a losing position
        // must not wait on a refuel); the send self-limits to admission or
        // cooldowns when the wallet truly cannot pay.
        (sweepResidual !== null &&
          (await advanceSweepResidual(
            blockNumber,
            block.timestamp,
            block.baseFeePerGas,
          ))))
    ) {
      // A pending position owns the slot — no scan (and no fair sample) runs
      // this block. The throttle's window still wants the sample: a crash
      // inside a slow-send burst is exactly the regime it exists for, and a
      // skipped sample could hide the arm entirely. One batched read covers
      // every tracked market. Guard off: commit the sample — the window is
      // throttle-only and the lane pushes it on every evaluated block. Guard
      // on: PEEK only — the record is shared with the guard's own trigger,
      // and a committed sample the guard never had on main could arm a
      // cooldown main wouldn't; the throttle's hysteresis still sees the
      // transient through the peeked drawdown.
      if (edgeBuyThrottleEnabled) {
        const feedOuts = await runSpecs(
          pc,
          guardMarkets.map((g) =>
            readSpec({
              address: g.feed,
              abi: feedAbi,
              functionName: "latestRoundData",
            }),
          ),
          evalBatchReads,
        );
        for (const [i, g] of guardMarkets.entries()) {
          const r = feedOuts[i];
          if (!r.ok) continue;
          const [, answer, , updatedAt] = r.value as readonly [
            bigint,
            bigint,
            bigint,
            bigint,
            bigint,
          ];
          const ftGuard = feedTier(
            answer,
            updatedAt,
            block.timestamp,
            edgeStaleSecs,
            edgeDegradedSecs,
          );
          if (ftGuard === 1) degradedBases.add(g.market.base);
          if (ftGuard === 2) continue;
          if (sleeveGuardEnabled) {
            const { peak, cur } = observeFair(
              g.window,
              answer,
              guardLookbackBlocks,
            );
            g.ddBps = drawdownBps(peak, cur);
            g.buySuppressed = edgeBuyThrottleNext(
              g.buySuppressed,
              g.ddBps,
              edgeBuyDrawdownBps,
              edgeBuyResumeBps,
            );
          } else {
            observeThrottleWindow(g, answer);
          }
        }
      }
      return;
    }
    // Sleeve guard, observe phase: every tracked market samples its feed every
    // block so a market that sends never starves a sibling market's window of
    // that sample. The window also feeds the edge-buy throttle — but when the
    // guard is off, the edge scan's own per-market feed read pushes the sample
    // instead, so the throttle costs no extra RPC in either deployment. Act
    // phase stays guard-only: while a market's cooldown is live it spends the
    // block's slot on one unwind/approve send (first market in segment order
    // wins); with no cooldown or an empty sleeve every call returns false and
    // the scans below run untouched. DRY_RUN observes and previews via
    // sleeve-guard-dry-run but never sends.
    if (sleeveGuardEnabled) {
      // The per-market samples are independent — one request fetches every
      // feed, then per-market lanes keep each market's events (and its catch)
      // in segment order.
      const feedOuts = await runSpecs(
        pc,
        guardMarkets.map((g) =>
          readSpec({
            address: g.feed,
            abi: feedAbi,
            functionName: "latestRoundData",
          }),
        ),
        evalBatchReads,
      );
      await evalLanes.run(
        guardMarkets.map(
          (g, i) => async () => {
            try {
              await observeSleeveGuard(
                g,
                blockNumber,
                block.timestamp,
                feedOuts[i],
              );
            } catch (err) {
              // A guard-side failure must not discard this block's leg work —
              // log and fall through to the scans, mirroring the edge eval
              // catch.
              logLine({
                event: "sleeve-skip",
                block: blockNumber.toString(),
                base: g.market.base,
                reason: "observe-error",
                error: String(err).slice(0, 300),
              });
            }
          },
        ),
      );
      for (const g of guardMarkets) {
        try {
          if (await advanceSleeveGuard(g, blockNumber, block.baseFeePerGas)) {
            // The unwind sent first — its send never waits on the refuel —
            // but the refuel still takes its cooldown slot on the way out:
            // an unwind firing every block must not starve the rescue that
            // keeps it funded.
            if (!fuelOk) await maybeFuelRefuel(blockNumber, ethWei);
            return;
          }
        } catch (err) {
          logLine({
            event: "sleeve-skip",
            block: blockNumber.toString(),
            base: g.market.base,
            reason: "eval-error",
            error: String(err).slice(0, 300),
          });
        }
      }
    }
    // Low fuel: everything from here on either scans for or sends a
    // discretionary trade, so the block ends. The guard's observe/act above
    // already ran — its cooldown tracking stays warm and its unwind can still
    // fire while any wei remain — and only then does the refuel spend its
    // cooldown slot, so a protective send never queues behind a receipt wait.
    if (!fuelOk) {
      await maybeFuelRefuel(blockNumber, ethWei);
      return;
    }
    // Edge buys into a sleeve stay paused while that market's guard cooldown
    // is live — re-sleeving resumes on the rebound, not on a fresh dip.
    const guardSuppressedBases = new Set(
      guardMarkets.filter((g) => g.cd.active).map((g) => g.market.base),
    );
    // Legs blocked purely by pull allowance land here; an otherwise-idle block
    // spends its tx slot renewing the bounded grant. Keys are token[:spender] —
    // EOA-direct legs (eusd-redeem-slow) grant their own spender, not the executor.
    // Each scan collects into its own lane map so a leg's needs land in the
    // same slot they would have under the old serial order; they fold into
    // this map after the wave, in scan order.
    const approveNeeds = new Map<string, ApproveNeed>();

    // Held-LST lifecycle: when the EOA carries swept shares (or an open
    // withdrawal), one send a block goes to claim / queue / pool-exit ahead
    // of the entry scans. The eval also refreshes the held-LST reconcile mark
    // every block it sees a position — the write is independent of whether a
    // send fires.
    const lstExitNeeds = new Map<string, ApproveNeed>();
    if (
      await advanceLstExit(
        blockNumber,
        block.timestamp,
        block.baseFeePerGas,
        maxFeePerGas,
        ethWei,
        lstExitNeeds,
      )
    )
      return;

    // All seven scans are independent read pipelines — run them in one wave.
    // Each scan's log lines buffer in a lane and flush in the serial order
    // (pair -> edge -> redeem -> lst -> lst-arb -> slow -> sweep -> mint), so the event
    // stream is identical to awaiting them one by one. The pair scan keeps its
    // old semantics: a throw there aborts the block's eval (loop-error), while
    // the other six scans still catch their own eval-error events.
    const pairNeeds = new Map<string, ApproveNeed>();
    const edgeNeeds = new Map<string, ApproveNeed>();
    const lstNeeds = new Map<string, ApproveNeed>();
    const lstArbNeeds = new Map<string, ApproveNeed>();
    const lstCarryNeeds = new Map<string, ApproveNeed>();
    const slowNeeds = new Map<string, ApproveNeed>();
    const sweepNeeds = new Map<string, ApproveNeed>();
    const mintNeeds = new Map<string, ApproveNeed>();
    const pairLane: string[] = [];
    const edgeLane: string[] = [];
    const redeemLane: string[] = [];
    const lstLane: string[] = [];
    const lstArbLane: string[] = [];
    const lstCarryLane: string[] = [];
    const slowLane: string[] = [];
    const sweepLane: string[] = [];
    const mintLane: string[] = [];
    const [
      pairPlans,
      edgePlans,
      redeemPlans,
      lstPlans,
      lstArbPlans,
      lstCarryPlans,
      slowPlans,
      mintPlans,
      sweepPlans,
    ] = await Promise.all([
        evalLanes.runInLane(pairLane, () =>
          evalPairPlans(
            blockNumber,
            deadline,
            usdcIn,
            ownerUsdc,
            maxFeePerGas,
            pairNeeds,
          ),
        ),
        evalLanes.runInLane(edgeLane, async (): Promise<EdgePlan[]> => {
          // Single-leg fair-edge scan runs alongside: same block, same
          // executor, competing on net-of-gas. Both sides log their own skips;
          // at most one tx goes out. An edge-side RPC failure must not discard
          // pair plans already built this block.
          try {
            return await evalEdgePlans(
              blockNumber,
              block.timestamp,
              deadline,
              ownerUsdc,
              maxFeePerGas,
              edgeNeeds,
              guardSuppressedBases,
              guardMarketsByBase,
            );
          } catch (err) {
            logLine({
              event: "edge-skip",
              block: blockNumber.toString(),
              reason: "eval-error",
              error: String(err).slice(0, 300),
            });
            return [];
          }
        }),
        evalLanes.runInLane(redeemLane, async (): Promise<RedeemPlan[]> => {
          // The stable legs scan in the same pass — each isolated behind its
          // own try/catch so a quoting failure on one cannot discard the
          // others' plans.
          try {
            return await evalRedeemPlan(blockNumber, maxFeePerGas);
          } catch (err) {
            logLine({
              event: "stable-skip",
              block: blockNumber.toString(),
              leg: "eusd-redeem",
              reason: "eval-error",
              error: String(err).slice(0, 300),
            });
            return [];
          }
        }),
        evalLanes.runInLane(lstLane, async (): Promise<LstPlan[]> => {
          try {
            return await evalLstPlans(
              blockNumber,
              block.timestamp,
              deadline,
              ownerUsdc,
              maxFeePerGas,
              lstNeeds,
            );
          } catch (err) {
            logLine({
              event: "stable-skip",
              block: blockNumber.toString(),
              leg: "lst",
              reason: "eval-error",
              error: String(err).slice(0, 300),
            });
            return [];
          }
        }),
        evalLanes.runInLane(lstArbLane, async (): Promise<LstArbPlan[]> => {
          try {
            return await evalLstArbPlans(
              blockNumber,
              block.timestamp,
              deadline,
              ownerUsdc,
              maxFeePerGas,
              lstArbNeeds,
            );
          } catch (err) {
            logLine({
              event: "lst-arb-skip",
              block: blockNumber.toString(),
              reason: "eval-error",
              error: String(err).slice(0, 300),
            });
            return [];
          }
        }),
        evalLanes.runInLane(
          lstCarryLane,
          async (): Promise<LstCarryPlan[]> => {
            // The carry-entry scan: same block, same executor, competing on
            // net-of-gas. Costs its gas at the leg's own low bid, not the
            // runner's entry fee.
            try {
              return await evalLstCarryPlans(
                blockNumber,
                block.timestamp,
                deadline,
                ownerUsdc,
                carryFeePerGas,
                maxFeePerGas,
                lstCarryNeeds,
              );
            } catch (err) {
              logLine({
                event: "lst-carry-skip",
                block: blockNumber.toString(),
                reason: "eval-error",
                error: String(err).slice(0, 300),
              });
              return [];
            }
          },
        ),
        evalLanes.runInLane(slowLane, async (): Promise<SlowPlan[]> => {
          try {
            return await evalSlowEntry(
              blockNumber,
              ownerUsdc,
              maxFeePerGas,
              slowNeeds,
            );
          } catch (err) {
            logLine({
              event: "stable-skip",
              block: blockNumber.toString(),
              leg: "eusd-redeem-slow",
              reason: "eval-error",
              error: String(err).slice(0, 300),
            });
            return [];
          }
        }),
        evalLanes.runInLane(mintLane, async (): Promise<MintPlan[]> => {
          // The mint->sell arb scans in the same wave: openTrove + sell vs
          // the other legs' one send slot, competing on net-of-gas.
          try {
            return await evalMintPlan(blockNumber, maxFeePerGas, mintNeeds);
          } catch (err) {
            logLine({
              event: "stable-skip",
              block: blockNumber.toString(),
              leg: "eusd-mint",
              reason: "eval-error",
              error: String(err).slice(0, 300),
            });
            return [];
          }
        }),
        evalLanes.runInLane(sweepLane, async (): Promise<SweepPlan[]> => {
          // The sweep scan runs alongside the other legs: same block, same
          // send slot, competing on net-of-gas. Its reads never delay them —
          // the lane is just one more concurrent unit in the wave.
          try {
            return await evalSweepPlans(
              blockNumber,
              block.timestamp,
              deadline,
              usdcIn,
              ownerUsdc,
              maxFeePerGas,
              sweepFeePerGas,
              sweepNeeds,
              guardMarketsByBase,
            );
          } catch (err) {
            logLine({
              event: "sweep-skip",
              block: blockNumber.toString(),
              reason: "eval-error",
              error: String(err).slice(0, 300),
            });
            return [];
          }
        }),
      ]);
    for (const lane of [
      pairLane,
      edgeLane,
      redeemLane,
      lstLane,
      lstArbLane,
      lstCarryLane,
      slowLane,
      sweepLane,
      mintLane,
    ]) {
      for (const line of lane) writeLine(line);
    }
    for (const needs of [
      pairNeeds,
      edgeNeeds,
      lstNeeds,
      lstArbNeeds,
      lstCarryNeeds,
      slowNeeds,
      lstExitNeeds,
      sweepNeeds,
      mintNeeds,
    ]) {
      for (const n of needs.values()) mergeApproveNeed(approveNeeds, n);
    }
    type Ranked =
      | { kind: "pair"; net: bigint; plan: Plan }
      | { kind: "edge"; net: bigint; plan: EdgePlan }
      | { kind: "stable"; net: bigint; plan: RedeemPlan | LstPlan | LstArbPlan }
      | { kind: "lst-carry"; net: bigint; plan: LstCarryPlan }
      | { kind: "slow"; net: bigint; plan: SlowPlan }
      | { kind: "sweep"; net: bigint; plan: SweepPlan }
      | { kind: "mint"; net: bigint; plan: MintPlan };
    const ranked: Ranked[] = [
      ...pairPlans.map((plan): Ranked => ({ kind: "pair", net: plan.net, plan })),
      ...edgePlans.map((plan): Ranked => ({ kind: "edge", net: plan.net, plan })),
      ...redeemPlans.map(
        (plan): Ranked => ({ kind: "stable", net: plan.net, plan }),
      ),
      ...lstPlans.map(
        (plan): Ranked => ({ kind: "stable", net: plan.net, plan }),
      ),
      ...lstArbPlans.map(
        (plan): Ranked => ({ kind: "stable", net: plan.net, plan }),
      ),
      ...lstCarryPlans.map(
        (plan): Ranked => ({ kind: "lst-carry", net: plan.net, plan }),
      ),
      ...slowPlans.map((plan): Ranked => ({ kind: "slow", net: plan.net, plan })),
      ...sweepPlans.map(
        (plan): Ranked => ({ kind: "sweep", net: plan.net, plan }),
      ),
      ...mintPlans.map((plan): Ranked => ({ kind: "mint", net: plan.net, plan })),
    ];
    ranked.sort((a, b) => (a.net > b.net ? -1 : 1));
    // Revert-storm mute (ARB_REVERT_TRIP): drop new entries while muted, then
    // fall through to the approve-topup path — a bounded grant renewal is
    // infra, not an entry, and stays allowed during the mute.
    if (muteActive(revertTrip, blockNumber, revertMuteUntilBlock)) {
      if (ranked.length > 0) {
        logLine({
          event: "send-skip",
          block: blockNumber.toString(),
          kind: ranked[0].kind,
          reason: "revert-mute",
          mutedUntil: revertMuteUntilBlock.toString(),
          suppressed: ranked.length.toString(),
        });
      }
      ranked.length = 0;
    }
    // Same-band revert brake + thin-margin floor
    // (ARB_BAND_REVERT_COOLDOWN_BLOCKS / SEND_MIN_NET_USD): drop a band send
    // whose exact key sits inside its post-revert cooldown, or whose
    // simulated net-of-gas margin is under the static floor — or under a
    // margin that already reverted on that band (observed floor + 1; a
    // bundle must beat every constituent's floor). A quote that thin is a
    // likely-reverting send, so it is skipped rather than sent. Keyed
    // narrowly: other bands and lanes keep trading, and a cooled top plan
    // yields the slot to the next-ranked contender.
    const rankedBandKeys = (p: Ranked): string[] => {
      if (p.kind === "pair") {
        if (p.plan.bandKeys) return p.plan.bandKeys;
        const k = bandKeyOf("pair", {
          base: p.plan.c.market.base,
          buy: p.plan.c.buy.id,
          sell: p.plan.c.sell.id,
        });
        return k === undefined ? [] : [k];
      }
      if (p.kind === "edge") {
        const k = bandKeyOf("edge", {
          base: p.plan.e.market.base,
          venue: p.plan.e.venue.id,
          direction: p.plan.e.direction,
        });
        return k === undefined ? [] : [k];
      }
      if (p.kind === "sweep") {
        const k = bandKeyOf("sweep", {
          base: p.plan.c.market.base,
          buy: p.plan.c.buy.id,
          sell: p.plan.c.sell.id,
        });
        return k === undefined ? [] : [k];
      }
      return [];
    };
    if (
      ranked.length > 0 &&
      (bandRevertCooldownBlocks > 0n ||
        sendMinNetUsd8 > 0n ||
        bandCooldownUntil.size > 0 ||
        bandMinNetUsd8.size > 0)
    ) {
      const gated = gateBandPlans(
        ranked,
        rankedBandKeys,
        (p) => p.net * USD8_PER_USDC,
        bandGate,
        sendMinNetUsd8,
        blockNumber,
      );
      if (gated.kept.length !== ranked.length) {
        logLine({
          event: "send-skip",
          block: blockNumber.toString(),
          reason: "band-gate",
          cooled: gated.cooled.toString(),
          thin: gated.thin.toString(),
        });
        ranked.length = 0;
        ranked.push(...gated.kept);
      }
    }
    // Upfront-cost gate (below the fuel floor's pause): every send below signs
    // gas x maxFeePerGas that the mempool charges against the EOA's native
    // balance at admission. Take the best-ranked plan the balance can still
    // fund -- a top plan that is priced out must not starve cheaper affordable
    // plans behind it. The fuel floor stops everything under MIN_ETH_WEI; this
    // is the precise per-plan check for a lowered floor or an unusually big
    // gas limit (a guaranteed rejection used to abort the whole block eval as
    // loop-error -- 4.6k of those during the wallet-drain incident).
    // fuelGuardEnabled keeps it honest: at MIN_ETH_WEI=0 the ethWei placeholder
    // is 0, and the old throw keeps the disabled-guard semantics exactly.
    // Per-plan fee for the upfront-cost gate: legs sign their own lane fee,
    // and under ARB_DYNAMIC_FEE an entry may sign ABOVE the flat bid —
    // pricing only the flat bid here would admit sends the wallet cannot
    // fund (their raised tip still dies at mempool admission).
    const upfrontFeePerGas = (p: Ranked): bigint => {
      const profitWei = usdc6ToWethWei(p.net, ethUsd);
      if (p.kind === "lst-carry") {
        return carryFeeFields(block.baseFeePerGas, profitWei, p.plan.gas)
          .maxFeePerGas;
      }
      if (p.kind === "sweep") {
        return sweepFeeFields(block.baseFeePerGas, profitWei, p.plan.gas)
          .maxFeePerGas;
      }
      return feeFields(block.baseFeePerGas, profitWei, p.plan.gas)
        .maxFeePerGas;
    };
    const firstAffordable = ranked.findIndex(
      (p) => !fuelGuardEnabled || ethWei >= p.plan.gas * upfrontFeePerGas(p),
    );
    if (ranked.length > 0 && firstAffordable !== 0) {
      const priced = ranked[0];
      logLine({
        event: "send-skip",
        block: blockNumber.toString(),
        kind: priced.kind,
        reason: "eth below tx upfront cost",
        upfrontWei: (priced.plan.gas * upfrontFeePerGas(priced)).toString(),
        ethWei: ethWei.toString(),
        skipped: (firstAffordable < 0
          ? ranked.length
          : firstAffordable
        ).toString(),
      });
    }
    const top = firstAffordable < 0 ? undefined : ranked[firstAffordable];
    // Degraded-feed margin: this block quoted on a stale-but-usable feed, so
    // the send must clear a wider profit floor rather than firing at the
    // normal band. Applies to the top-ranked plan as a whole — degrading the
    // margin, never the tx shape, keeps the change single-pointed.
    // Only the plan whose own feed was degraded pays the wider floor: market
    // feeds map by base (edge/sweep/pair), LST legs to the WETH feed, and the
    // eUSD redeem legs price off the redemption contract — no feed at all.
    const planFeedDegraded = (p: Ranked): boolean => {
      if (p.kind === "edge") return degradedBases.has(p.plan.e.market.base);
      if (p.kind === "sweep") return degradedBases.has(p.plan.c.market.base);
      if (p.kind === "pair")
        return (p.plan.bases ?? [p.plan.c.market.base]).some((b) =>
          degradedBases.has(b),
        );
      if (p.kind === "lst-carry") return wethDegraded;
      if (p.kind === "stable") return p.plan.leg !== "eusd-redeem" && wethDegraded;
      return false;
    };
    if (top && planFeedDegraded(top) && !degradedMarginOk(top.net, minProfit, edgeDegradedMultBps)) {
      logLine({
        event: "send-skip",
        block: blockNumber.toString(),
        kind: top.kind,
        reason: "degraded-feed-margin",
        net: top.net.toString(),
        floor: ((minProfit * edgeDegradedMultBps) / 10_000n).toString(),
      });
      return;
    }
    if (!top) {
      // No executable trade this block: if a leg was blocked purely by pull
      // allowance, spend the slot renewing the bounded grant so the strategy
      // resumes next block instead of idling until a restart re-approves.
      const need = chooseTopupNeed(approveNeeds.values());
      if (!need) return;
      if (DRY_RUN) {
        logLine({
          event: "approve-topup",
          block: blockNumber.toString(),
          token: need.token,
          base: need.label,
          amountUnits: need.amount.toString(),
          dryRun: true,
        });
        return;
      }
      // Approves are EOA txs like the trades: writeContract estimates gas with
      // the fee fields attached, so the node's balance/feePerGas cap (and the
      // mempool's gas*fee <= balance admission rule) reject the send while the
      // wallet can't fund it. ~60k gas headroom covers an ERC20 approve. Same
      // fuelGuardEnabled caveat as the send-skip gate below: at MIN_ETH_WEI=0
      // the ethWei placeholder is 0 and the old send-error path keeps the
      // disabled-guard semantics.
      const approveUpfrontWei = 60_000n * maxFeePerGas;
      if (fuelGuardEnabled && ethWei < approveUpfrontWei) {
        logLine({
          event: "send-skip",
          block: blockNumber.toString(),
          kind: "approve",
          reason: "eth below tx upfront cost",
          upfrontWei: approveUpfrontWei.toString(),
          ethWei: ethWei.toString(),
        });
        return;
      }
      try {
        const spender = need.spender ?? executor;
        const hash = await writeTx({
          address: need.token,
          abi: erc20Abi,
          functionName: "approve",
          args: [spender, need.amount],
          ...feeFields(block.baseFeePerGas),
        });
        const receipt = await waitForReceiptUncapped(receiptPc, { hash });
        logLine({
          event: "approve-topup",
          block: blockNumber.toString(),
          token: need.token,
          spender,
          base: need.label,
          amountUnits: need.amount.toString(),
          tx: hash,
          status: receipt.status,
        });
      } catch (err) {
        logLine({
          event: "approve-topup",
          block: blockNumber.toString(),
          token: need.token,
          base: need.label,
          amountUnits: need.amount.toString(),
          status: "send-error",
          error: String(err).slice(0, 300),
        });
      }
      return;
    }

    if (top.kind === "stable") {
      const best = top.plan;
      // Per-leg detail fields for the log line (cheap, always JSON-safe).
      const fields: Record<string, unknown> =
        best.leg === "eusd-redeem"
          ? {
              sizeUnits: best.c.size.toString(),
              eusdOut: best.c.eusdOut.toString(),
              feeBps: (best.c.feeWad / 10n ** 14n).toString(),
              unwindOut: best.c.unwindOut.toString(),
              owed: best.c.owed.toString(),
              profitUnits: best.c.profit.toString(),
            }
          : best.leg === "lst-arb"
            ? {
                pull: best.c.pull,
                venue: best.c.wethVenue?.id,
                pullAmountUnits: best.c.pullAmount.toString(),
                wethIn: best.c.wethIn.toString(),
                hopSurplus: best.c.hopSurplus.toString(),
                sellDx: best.c.sellDx.toString(),
                sellOut: best.c.sellOut.toString(),
                edgeBps: edgeBpsOf(
                  best.c.edgeUsd8,
                  best.c.notionalUsd8,
                ).toString(),
                grossUsd: usd8Str(best.c.edgeUsd8),
              }
            : {
                pull: best.c.pull,
                venue: best.c.wethVenue?.id,
                pullAmountUnits: best.c.pullAmount.toString(),
                wethIn: best.c.wethIn.toString(),
                lstOut: best.c.lstOut.toString(),
                edgeBps: edgeBpsOf(
                  best.c.edgeUsd8,
                  best.c.notionalUsd8,
                ).toString(),
                grossUsd: usd8Str(best.c.edgeUsd8),
              };
      // The lst-arb leg logs under its own event family (lst-arb-quote/-skip in
      // eval; -dry-run/-submit/-landed/-reverted here) so the micro-arb's thin
      // margins stay separable from the slower stable legs in the JSONL.
      const ev = best.leg === "lst-arb" ? "lst-arb" : "stable";
      if (DRY_RUN) {
        logLine({
          event: `${ev}-dry-run`,
          block: blockNumber.toString(),
          leg: best.leg,
          gasUsdc: best.gasUsdc.toString(),
          netUnits: best.net.toString(),
          netUsd: usd6Str(best.net),
          ...fields,
        });
        return;
      }
      // The redeem loop calls AtomicRedeem.run() directly (it supplies its own
      // principal via the flash loan); the LST legs go through ArbExecutor.
      // atomicAddr is non-null here: evalRedeemPlan only yields a plan when set.
      const to =
        best.leg === "eusd-redeem" ? (atomicAddr as Address) : executor;
      const stableHash = await sendTx({
        to,
        data: best.data,
        gas: best.gas,
        ...feeFields(
          block.baseFeePerGas,
          usdc6ToWethWei(best.net, ethUsd),
          best.gas,
        ),
      });
      logLine({
        event: best.leg === "lst-arb" ? "lst-arb-submit" : `${ev}-sent`,
        block: blockNumber.toString(),
        leg: best.leg,
        gasUsdc: best.gasUsdc.toString(),
        netUnits: best.net.toString(),
        netUsd: usd6Str(best.net),
        tx: stableHash,
        ...fields,
      });
      if (best.leg !== "eusd-redeem")
        recordLeg(stableHash, blockNumber, {
          [pullSym(best.c.pull)]: best.c.pullAmount,
        });
      const stableReceipt = await waitForReceiptUncapped(receiptPc, {
        hash: stableHash,
      });
      settleLeg(stableHash, blockNumber);
      logLine({
        event:
          stableReceipt.status === "success"
            ? `${ev}-landed`
            : `${ev}-reverted`,
        leg: best.leg,
        tx: stableHash,
        gasUsed: stableReceipt.gasUsed.toString(),
      });
      await reconcileSend({
        kind: "stable",
        tx: stableHash,
        receipt: stableReceipt,
        expectedUsd8: best.net * USD8_PER_USDC,
        blockNumber,
        detail: { leg: best.leg },
      });
      // The atomic buy already consumed this discount — the slow leg defers
      // fresh entries for EUSD_SLOW_DEFER_BLOCKS rather than chase a stale quote.
      if (best.leg === "eusd-redeem") lastAtomicBlock = blockNumber;
      return;
    }

    if (top.kind === "mint") {
      const best = top.plan;
      const fields: Record<string, unknown> =
        best.c === null
          ? {}
          : {
              debtWei: best.c.debtEusdWei.toString(),
              compositeWei: best.c.compositeWei.toString(),
              collWei: best.c.collWei.toString(),
              premiumBps: best.c.premiumBps.toString(),
              usdcOut: best.c.usdcOut.toString(),
              profitUnits: best.c.profit.toString(),
            };
      if (DRY_RUN) {
        logLine({
          event: "stable-dry-run",
          block: blockNumber.toString(),
          leg: best.leg,
          gasUsdc: best.gasUsdc.toString(),
          netUnits: best.net.toString(),
          netUsd: usd6Str(best.net),
          ...fields,
        });
        return;
      }
      // EOA-direct bundle: the steps are nonce-ordered EOA txs, sent in
      // sequence inside this one eval slot (openTrove needs msg.value, which
      // ArbExecutor's call list cannot forward). A reverted step aborts the
      // rest — a dead withdraw leaves the WETH, a dead openTrove leaves the
      // unwrapped ETH, and a dead exchange leaves the minted eUSD for the
      // next block's trove-open gate.
      const mintFeeFields = feeFields(
        block.baseFeePerGas,
        usdc6ToWethWei(best.net, ethUsd),
        best.gas,
      );
      let lastReceipt: {
        status: string;
        gasUsed: bigint;
        effectiveGasPrice?: bigint;
        logs: readonly ReceiptLogLike[];
      } | null = null;
      let lastHash: Hex | null = null;
      let failedStep = -1;
      for (const [i, step] of best.steps.entries()) {
        const hash = await sendTx({
          to: step.to,
          data: step.data,
          value: step.value,
          gas: step.gas,
          ...mintFeeFields,
        });
        if (i === 0 && best.c !== null)
          recordLeg(hash, blockNumber, { WETH: best.c.collWei });
        const receipt = await waitForReceiptUncapped(receiptPc, { hash });
        if (i === 0) settleLeg(hash, blockNumber);
        logLine({
          event:
            receipt.status === "success" ? "stable-sent" : "stable-reverted",
          leg: best.leg,
          step: i,
          tx: hash,
          gasUsed: receipt.gasUsed.toString(),
          ...fields,
        });
        if (receipt.status !== "success") {
          failedStep = i;
          lastHash = hash;
          lastReceipt = receipt;
          break;
        }
        lastHash = hash;
        lastReceipt = receipt;
      }
      if (lastHash !== null && lastReceipt !== null) {
        await reconcileSend({
          kind: "stable",
          tx: lastHash,
          receipt: lastReceipt,
          expectedUsd8:
            failedStep < 0 ? best.net * USD8_PER_USDC : 0n,
          blockNumber,
          detail: {
            leg: best.leg,
            ...(failedStep < 0 ? {} : { failedStep }),
          },
        });
      }
      // A fully landed bundle (or the close send) consumes the slot either
      // way — the cooldown throttles re-entry, never retries inside it.
      mintCooldownUntil = blockNumber + eusdMintCooldownBlocks;
      return;
    }

    if (top.kind === "lst-carry") {
      const best = top.plan;
      const fields: Record<string, unknown> = {
        pull: best.c.pull,
        route: best.c.route,
        venue: best.c.wethVenue?.id,
        pullAmountUnits: best.c.pullAmount.toString(),
        wethIn: best.c.wethIn.toString(),
        lstOut: best.c.lstOut.toString(),
        edgeBps: edgeBpsOf(best.c.edgeUsd8, best.c.notionalUsd8).toString(),
        grossUsd: usd8Str(best.c.edgeUsd8),
      };
      if (DRY_RUN) {
        logLine({
          event: "lst-carry-dry-run",
          block: blockNumber.toString(),
          gasUsdc: best.gasUsdc.toString(),
          netUnits: best.net.toString(),
          netUsd: usd6Str(best.net),
          ...fields,
        });
        return;
      }
      // The send bids this leg's own fee fields (0.1 gwei default) — the
      // whole bid is charged, so the runner's entry bid would donate the
      // spread back.
      const carryHash = await sendTx({
        to: executor,
        data: best.data,
        gas: best.gas,
        ...carryFeeFields(
          block.baseFeePerGas,
          usdc6ToWethWei(best.net, ethUsd),
          best.gas,
        ),
      });
      logLine({
        event: "lst-carry-sent",
        block: blockNumber.toString(),
        gasUsdc: best.gasUsdc.toString(),
        netUnits: best.net.toString(),
        netUsd: usd6Str(best.net),
        tx: carryHash,
        ...fields,
      });
      recordLeg(carryHash, blockNumber, {
        [pullSym(best.c.pull)]: best.c.pullAmount,
      });
      const carryReceipt = await waitForReceiptUncapped(receiptPc, {
        hash: carryHash,
      });
      settleLeg(carryHash, blockNumber);
      logLine({
        event:
          carryReceipt.status === "success"
            ? "lst-carry-landed"
            : "lst-carry-reverted",
        tx: carryHash,
        gasUsed: carryReceipt.gasUsed.toString(),
      });
      await reconcileSend({
        kind: "lst-carry",
        tx: carryHash,
        receipt: carryReceipt,
        expectedUsd8: best.net * USD8_PER_USDC,
        blockNumber,
        detail: { leg: "lst-carry", pull: best.c.pull, route: best.c.route },
      });
      return;
    }

    if (top.kind === "slow") {
      const best = top.plan;
      const fields: Record<string, unknown> = {
        sizeUnits: best.c.size.toString(),
        eusdOut: best.c.eusdOut.toString(),
        discBps: best.c.discBps.toString(),
        feeBps: (best.c.feeWad / 10n ** 14n).toString(),
        unwindOut: best.c.unwindOut.toString(),
        grossUnits: best.c.gross.toString(),
      };
      if (DRY_RUN) {
        logLine({
          event: "stable-dry-run",
          block: blockNumber.toString(),
          leg: best.leg,
          gasUsdc: best.gasUsdc.toString(),
          netUnits: best.net.toString(),
          netUsd: usd6Str(best.net),
          ...fields,
        });
        return;
      }
      // The buy is a bare pool exchange from the EOA — the slippage floor is
      // the min_dy baked into plan.data. The landed position hands off to
      // advanceSlow on the next block.
      const slowHash = await sendTx({
        to: stableCfg.eusdPool,
        data: best.data,
        gas: best.gas,
        ...feeFields(
          block.baseFeePerGas,
          usdc6ToWethWei(best.net, ethUsd),
          best.gas,
        ),
      });
      logLine({
        event: "stable-sent",
        block: blockNumber.toString(),
        leg: best.leg,
        phase: "buy",
        gasUsdc: best.gasUsdc.toString(),
        netUnits: best.net.toString(),
        netUsd: usd6Str(best.net),
        tx: slowHash,
        ...fields,
      });
      recordLeg(slowHash, blockNumber, { USDC: best.c.size });
      const slowReceipt = await waitForReceiptUncapped(receiptPc, {
        hash: slowHash,
      });
      settleLeg(slowHash, blockNumber);
      logLine({
        event:
          slowReceipt.status === "success"
            ? "stable-landed"
            : "stable-reverted",
        leg: best.leg,
        phase: "buy",
        tx: slowHash,
        gasUsed: slowReceipt.gasUsed.toString(),
      });
      // Price the bought eUSD at its modeled redemption value so the entry
      // row compares spend (-USDC) against what the position redeems for,
      // not the pool's discount mark.
      markEusdRedeemable(best.c.ethWei, best.c.eusdOut);
      await reconcileSend({
        kind: "slow",
        tx: slowHash,
        receipt: slowReceipt,
        expectedUsd8: best.net * USD8_PER_USDC,
        blockNumber,
        detail: { leg: best.leg, phase: "buy" },
      });
      if (slowReceipt.status === "success") {
        slow = {
          phase: "bought",
          usdcIn: best.c.size,
          eusdHeld: best.c.eusdOut,
          ethExpected: best.c.ethWei,
          wrappedWei: 0n,
          entryBlock: blockNumber,
          attempts: 0,
          cooldownUntil: 0n,
        };
      }
      return;
    }

    if (top.kind === "sweep") {
      const best = top.plan;
      const c = best.c;
      // Leg-1's cash deltas for exact round-trip measurement — only
      // COMPLETED round trips produce a clean pair; a reverted or rescued
      // leg-2 leaves no clean pair, and the residual path books those losses.
      let sweepBuyReal: {
        usdcDelta: bigint; // leg-1's USDC outflow (negative), 6dp
        gasUsed: bigint;
        effectiveGasPrice: bigint;
        size: bigint;
      } | null = null;
      const fields: Record<string, unknown> = {
        base: c.market.base,
        buy: c.buy.id,
        sell: c.sell.id,
        sizeUnits: c.size.toString(),
        sizeUsd: usd6Str(c.size),
        spreadBps: c.spreadBps.toString(),
        usdcBackUnits: c.usdcBack.toString(),
        gasUsdc: best.gasUsdc.toString(),
        netUnits: best.net.toString(),
        netUsd: usd6Str(best.net),
        plainFallback: c.plainFallback ? true : undefined,
      };
      if (DRY_RUN) {
        logLine({
          event: "sweep-dry-run",
          block: blockNumber.toString(),
          ...fields,
        });
        return;
      }
      const fees = sweepFeeFields(
        block.baseFeePerGas,
        usdc6ToWethWei(best.net, ethUsd),
        best.gas,
      );
      const failState = sweepFailState(c.market.base);
      // One degraded-round-trip record per block — the streak feeds the mute,
      // the recent window feeds the mode's revert-rate signal. A clean or
      // rescued landing resets the streak; the revert still stays counted.
      const recordFail = (failed: boolean) => {
        if (
          sweepFailRecord(
            failState,
            blockNumber,
            failed,
            sweepFailTrip,
            sweepMuteBlocks,
          )
        ) {
          logLine({
            event: "sweep-skip",
            block: blockNumber.toString(),
            ...fields,
            reason: "leg-mute-tripped",
            until: failState.muteUntil.toString(),
          });
        }
      };
      // In-flight journal BEFORE leg-1 goes out: from here until the round
      // trip closes, a crash or watchdog kill must not forget the position.
      // The amount is a cap (leg-1's quoted output) — the restore path
      // unwinds min(held balance, amount), which self-corrects for a reverted
      // or partial leg-1 and for a leg-2 that landed before the stop.
      sweepResidual = {
        market: c.market,
        amount: c.baseOut,
        fairUsd8: fairValueUsd8(c.baseOut, c.fair, c.scale),
        entryBlock: blockNumber,
        cooldownUntil: 0n,
        attempts: 0,
      };
      sweepResidualSave(blockNumber, "open");
      // Leg 1: USDC -> base on the buy venue — a reverted leg-1 costs only its
      // gas; no position exists. Its failure still counts toward the mute and
      // the revert-rate window (the quote it trusted went stale).
      let leg1Hash: Hex;
      try {
        leg1Hash = await sendTx({
          to: best.leg1To,
          data: best.leg1Data,
          gas: best.leg1Gas,
          ...fees,
        });
        recordLeg(leg1Hash, blockNumber, { USDC: c.size });
      } catch (err) {
        logLine({
          event: "sweep-skip",
          block: blockNumber.toString(),
          ...fields,
          reason: "leg1-send-error",
          error: String(err).slice(0, 300),
        });
        // Never reached the chain — no position to unwind.
        sweepResidual = null;
        sweepResidualSave(blockNumber);
        recordFail(true);
        return;
      }
      logLine({
        event: "sweep-sent",
        block: blockNumber.toString(),
        leg: "buy",
        tx: leg1Hash,
        ...fields,
      });
      const rc1 = await waitForReceiptUncapped(receiptPc, { hash: leg1Hash });
      settleLeg(leg1Hash, blockNumber);
      logLine({
        event: rc1.status === "success" ? "sweep-landed" : "sweep-reverted",
        leg: "buy",
        tx: leg1Hash,
        gasUsed: rc1.gasUsed.toString(),
      });
      await reconcileSweep({
        kind: "sweep",
        tx: leg1Hash,
        receipt: rc1,
        expectedUsd8: best.net * USD8_PER_USDC,
        blockNumber,
        detail: {
          leg: "sweep",
          phase: "buy",
          base: c.market.base,
          buy: c.buy.id,
          sell: c.sell.id,
        },
      });
      if (rc1.status === "success") {
        // Stash leg-1's exact cash deltas — pairing receipts at leg-2 keeps
        // the measurement mark-free: a completed round trip holds no base, so
        // realized net = both legs' USDC deltas minus both legs' gas. The
        // reconcile rows' exit marks never enter the measurement.
        sweepBuyReal = {
          usdcDelta:
            receiptDeltas(rc1.logs, account.address, wethToken).get(
              pxKey(segment.usdc),
            ) ?? 0n,
          gasUsed: rc1.gasUsed,
          effectiveGasPrice: rc1.effectiveGasPrice ?? 0n,
          size: c.size,
        };
      }
      if (rc1.status !== "success") {
        // Reverted leg-1 moved nothing — drop the in-flight journal entry.
        sweepResidual = null;
        sweepResidualSave(blockNumber);
        recordFail(true);
        return;
      }
      // The amount leg-2 sells is the base the receipt actually moved to the
      // EOA — never the whole sleeve: other legs' inventory is not ours.
      const baseReceived =
        receiptDeltas(rc1.logs, account.address, wethToken).get(
          pxKey(c.market.baseToken),
        ) ?? 0n;
      if (baseReceived <= 0n) {
        // A landed tx that moved nothing measurable is still a degraded round
        // trip — treat it as a leg failure, not a residual (no position).
        logLine({
          event: "sweep-skip",
          block: blockNumber.toString(),
          ...fields,
          reason: "no-base-received",
        });
        sweepResidual = null;
        sweepResidualSave(blockNumber);
        recordFail(true);
        return;
      }
      // Re-stamp the journal at the amount the receipt actually delivered.
      sweepResidual.amount = baseReceived;
      sweepResidual.fairUsd8 = fairValueUsd8(baseReceived, c.fair, c.scale);
      sweepResidualSave(blockNumber, "open");
      // Leg 2: base -> USDC on the sell venue, floored at principal+gas+net —
      // the same provable-profit bar the atomic route's assert enforces, as
      // the EOA swap's amountOutMinimum. An estimate that reverts (the venue
      // moved past the floor) goes straight to the rescue path below.
      const leg2 = sweepSwapCall(
        c.sell,
        c.market.baseToken,
        segment.usdc,
        baseReceived,
        c.leg2FloorUsdc,
        account.address,
        c.deadline,
      );
      let leg2Gas: bigint;
      try {
        leg2Gas =
          ((await pc.estimateGas({
            account: account.address,
            to: leg2.to,
            data: leg2.data,
          })) *
            130n) /
          100n;
      } catch {
        leg2Gas = 0n; // the floor no longer clears — rescue decides below
      }
      let rc2: {
        status: string;
        gasUsed: bigint;
        effectiveGasPrice?: bigint;
        logs: readonly ReceiptLogLike[];
      } | null = null;
      if (leg2Gas > 0n && leg2Gas <= 10_000_000n) {
        // Re-floor with leg-1's LANDED gas and leg-2's real estimate: the
        // eval floor priced leg-2 at the SWEEP_LEG2_GAS model — a sell that
        // actually costs more would still "clear" a floor that no longer
        // covers its own gas. The minOut is the only change vs the estimated
        // call (same path), so the estimate stays the send's gas limit.
        const realGasUsdc = gasWeiToUsdc6(
          rc1.gasUsed + leg2Gas,
          fees.maxFeePerGas,
          ethUsd,
        );
        const floor2 = leg2FloorUsdc(
          c.size,
          realGasUsdc,
          sweepMinNetUsdcFor(c.buy.id, c.sell.id),
        );
        const leg2Send =
          floor2 === c.leg2FloorUsdc
            ? leg2
            : sweepSwapCall(
                c.sell,
                c.market.baseToken,
                segment.usdc,
                baseReceived,
                floor2,
                account.address,
                c.deadline,
              );
        try {
          const leg2Hash = await sendTx({
            to: leg2Send.to,
            data: leg2Send.data,
            gas: leg2Gas,
            ...fees,
          });
          recordLeg(leg2Hash, blockNumber, { [c.market.base]: baseReceived });
          logLine({
            event: "sweep-sent",
            block: blockNumber.toString(),
            leg: "sell",
            tx: leg2Hash,
            ...fields,
          });
          rc2 = await waitForReceiptUncapped(receiptPc, { hash: leg2Hash });
          settleLeg(leg2Hash, blockNumber);
          logLine({
            event:
              rc2.status === "success" ? "sweep-landed" : "sweep-reverted",
            leg: "sell",
            tx: leg2Hash,
            gasUsed: rc2.gasUsed.toString(),
            netUsd: usd6Str(best.net),
          });
          await reconcileSweep({
            kind: "sweep",
            tx: leg2Hash,
            receipt: rc2,
            expectedUsd8: 0n,
            blockNumber,
            detail: {
              leg: "sweep",
              phase: "sell",
              base: c.market.base,
              buy: c.buy.id,
              sell: c.sell.id,
            },
          });
          if (sweepBuyReal !== null && rc2.status === "success") {
            const usdcDelta2 =
              receiptDeltas(rc2.logs, account.address, wethToken).get(
                pxKey(segment.usdc),
              ) ?? 0n;
            const gasUsd8 =
              ((sweepBuyReal.gasUsed * sweepBuyReal.effectiveGasPrice +
                rc2.gasUsed * (rc2.effectiveGasPrice ?? 0n)) *
                ethUsd *
                10n ** 8n) /
              10n ** 18n;
            const realizedNetUsd8 =
              (sweepBuyReal.usdcDelta + usdcDelta2) * USD8_PER_USDC - gasUsd8;
            const driftBpsPerKusd = driftToBpsPerKusd(
              best.net * USD8_PER_USDC - realizedNetUsd8,
              sweepBuyReal.size,
            );
            logLine({
              event: "sweep-roundtrip",
              block: blockNumber.toString(),
              tx: leg2Hash,
              buyTx: leg1Hash,
              ...fields,
              scaled: c.scaled ? true : undefined,
              realizedNetUsd: usd8Str(realizedNetUsd8),
              driftBpsPerKusd: driftBpsPerKusd.toString(),
            });
            if (sweepScaleDriftAdapt && c.scaled) {
              pushDriftSample(
                sweepScaledDriftSamples,
                driftBpsPerKusd,
                sweepScaleDriftAdaptWindow,
              );
            }
            sweepBuyReal = null;
          }
        } catch (err) {
          logLine({
            event: "sweep-skip",
            block: blockNumber.toString(),
            ...fields,
            reason: "leg2-send-error",
            error: String(err).slice(0, 300),
          });
          rc2 = null;
        }
      }
      if (rc2?.status === "success") {
        // Round trip closed clean — drop the in-flight journal entry.
        sweepResidual = null;
        sweepResidualSave(blockNumber);
        recordFail(false);
        return;
      }
      // Degraded round trip: leg-2 never went out or reverted. Record the leg
      // failure first (it stays in the revert window even if the rescue
      // lands), then re-quote every other venue for the rescue exit.
      recordFail(true);
      // The rescue is protective — it bids the flat sweep bid, not the
      // entry's profit-scaled tip (no profit estimate remains once leg-2
      // cannot clear its floor).
      const rescued = await sweepRescue(
        blockNumber,
        block.timestamp,
        c.deadline,
        c.market,
        baseReceived,
        c.sell,
        sweepFeeFields(block.baseFeePerGas),
        fields,
      );
      if (rescued) {
        // Exit landed — the in-flight journal entry is done.
        sweepResidual = null;
        sweepResidualSave(blockNumber);
        recordFail(false);
        return;
      }
      // Bounded residual: what leg-1 actually delivered is all that was at
      // risk — entries stay paused while it is open.
      sweepResidual = {
        market: c.market,
        amount: baseReceived,
        fairUsd8: fairValueUsd8(baseReceived, c.fair, c.scale),
        entryBlock: blockNumber,
        cooldownUntil: 0n,
        attempts: 0,
      };
      sweepResidualSave(blockNumber);
      logLine({
        event: "sweep-residual",
        block: blockNumber.toString(),
        ...fields,
        sizeUnits: baseReceived.toString(),
        fairUsd: usd8Str(sweepResidual.fairUsd8),
      });
      return;
    }

    if (top.kind === "edge") {
      const best = top.plan;
      if (DRY_RUN) {
        logLine({
          event: "edge-dry-run",
          block: blockNumber.toString(),
          base: best.e.market.base,
          venue: best.e.venue.id,
          direction: best.e.direction,
          edgeBps: best.e.edgeBps.toString(),
          grossUsd: usd8Str(best.e.edgeUsd8),
          gasUsdc: best.gasUsdc.toString(),
          netUnits: best.net.toString(),
          netUsd: usd6Str(best.net),
          legUsd:
            best.e.spike || best.e.shrunk || best.e.backrun
              ? usd8Str(best.e.notionalUsd8)
              : undefined,
          backrun: best.e.backrun || undefined,
        });
        return;
      }
      const edgeHash = await sendTx({
        to: executor,
        data: best.data,
        gas: best.gas,
        ...feeFields(
          block.baseFeePerGas,
          usdc6ToWethWei(best.net, ethUsd),
          best.gas,
        ),
      });
      recordLeg(edgeHash, blockNumber, {
        [best.e.direction === "buy" ? "USDC" : best.e.market.base]:
          best.e.amountIn,
      });
      logLine({
        event: "edge-sent",
        block: blockNumber.toString(),
        base: best.e.market.base,
        venue: best.e.venue.id,
        direction: best.e.direction,
        edgeBps: best.e.edgeBps.toString(),
        netUnits: best.net.toString(),
        netUsd: usd6Str(best.net),
        legUsd:
          best.e.spike || best.e.shrunk || best.e.backrun
            ? usd8Str(best.e.notionalUsd8)
            : undefined,
        backrun: best.e.backrun || undefined,
        tx: edgeHash,
      });
      const edgeReceipt = await waitForReceiptUncapped(receiptPc, { hash: edgeHash });
      settleLeg(edgeHash, blockNumber);
      logLine({
        event:
          edgeReceipt.status === "success" ? "edge-landed" : "edge-reverted",
        tx: edgeHash,
        gasUsed: edgeReceipt.gasUsed.toString(),
      });
      await reconcileSend({
        kind: "edge",
        tx: edgeHash,
        receipt: edgeReceipt,
        expectedUsd8: best.net * USD8_PER_USDC,
        blockNumber,
        detail: {
          base: best.e.market.base,
          venue: best.e.venue.id,
          direction: best.e.direction,
        },
      });
      return;
    }

    const best = top.plan;
    if (DRY_RUN) {
      logLine({
        event: "dry-run",
        block: blockNumber.toString(),
        base: best.c.market.base,
        buy: best.c.buy.id,
        sell: best.c.sell.id,
        thin: best.thin || undefined,
        flash: best.flash || undefined,
        multi: best.multi || undefined,
        flashSizeUnits: best.flashSize?.toString(),
        profitUnits: best.flash
          ? best.flashGross?.toString()
          : best.c.profit.toString(),
        gasUsdc: (best.flash
          ? (best.flashGross ?? 0n) - best.net
          : best.c.profit - best.net
        ).toString(),
        netUnits: best.net.toString(),
      });
      return;
    }

    const hash = await sendTx({
      to: best.to ?? executor,
      data: best.data,
      gas: best.gas,
      ...feeFields(
        block.baseFeePerGas,
        usdc6ToWethWei(best.net, ethUsd),
        best.gas,
      ),
    });
    logLine({
      event: best.flash ? "flash-sent" : best.thin ? "thin-sent" : "sent",
      block: blockNumber.toString(),
      base: best.c.market.base,
      buy: best.c.buy.id,
      sell: best.c.sell.id,
      spreadBps: best.thin
        ? spreadBps(best.c.usdcBack, usdcIn).toString()
        : undefined,
      multi: best.multi || undefined,
      flashSizeUnits: best.flashSize?.toString(),
      profitUnits: best.flash
        ? best.flashGross?.toString()
        : best.c.profit.toString(),
      netUnits: best.net.toString(),
      tx: hash,
    });
    // Flash legs supply their own principal; thin/band legs pull usdcIn
    // USDC per pair — a multi bundle covers N pairs in one execute().
    if (!best.flash)
      recordLeg(hash, blockNumber, {
        USDC: usdcIn * BigInt(best.multi ?? 1),
      });
    const receipt = await waitForReceiptUncapped(receiptPc, { hash });
    settleLeg(hash, blockNumber);
    logLine({
      event: receipt.status === "success" ? "landed" : "reverted",
      tx: hash,
      thin: best.thin || undefined,
      flash: best.flash || undefined,
      multi: best.multi || undefined,
      gasUsed: receipt.gasUsed.toString(),
    });
    let flashSkimGasUsd8 = 0n;
    if (
      best.flash &&
      flashProfitSweepTo &&
      receipt.status === "success" &&
      flashProfitSweepTo.toLowerCase() !== account.address.toLowerCase()
    ) {
      // ArbFlashExecutor sweeps each touched profit token directly to the
      // owner inside the flash tx. Forward exactly those contract-to-owner
      // transfers, never net owner deltas: even if a venue or token moved
      // pre-existing inventory in the same tx, this skim cannot include it.
      const deltas = transferDeltasFrom(
        receipt.logs,
        flashExecAddr ?? zeroAddress,
        account.address,
      );
      for (const [token, delta] of deltas) {
        if (delta <= 0n || token === NATIVE_TOKEN) continue;
        try {
          const skimHash = await writeTx({
            address: token,
            abi: erc20Abi,
            functionName: "transfer",
            args: [flashProfitSweepTo, delta],
            ...feeFields(block.baseFeePerGas),
          });
          // Do not evaluate the next trade while this transfer is pending:
          // owner-balance reads still include the outgoing profit, so a small
          // lane balance could be double-spent into a revert. Successful flash
          // fills are rare enough that one confirmation costs less than that
          // failure mode.
          const skimReceipt = await waitForReceiptUncapped(receiptPc, {
            hash: skimHash,
          });
          flashSkimGasUsd8 +=
            (skimReceipt.gasUsed *
              (skimReceipt.effectiveGasPrice ?? 0n) *
              ethUsd *
              10n ** 8n) /
            10n ** 18n;
          logLine({
            event: "flash-profit-skim",
            block: blockNumber.toString(),
            sourceTx: hash,
            tx: skimHash,
            status: skimReceipt.status,
            gasUsed: skimReceipt.gasUsed.toString(),
            token,
            amountUnits: delta.toString(),
            to: flashProfitSweepTo,
          });
        } catch (err) {
          logLine({
            event: "flash-profit-skip",
            block: blockNumber.toString(),
            sourceTx: hash,
            token,
            amountUnits: delta.toString(),
            error: String(err).slice(0, 300),
          });
        }
      }
    }
    // A reverted flash send paid gas for nothing (paused reserve, liquidity
    // pulled between eval and send): after FLASH_BAND_FAIL_TRIP consecutive
    // misses the lane sits out FLASH_BAND_MUTE_BLOCKS (#93).
    if (best.flash) {
      const step = revertStreakStep({
        streak: BigInt(flashFailStreak),
        status: receipt.status,
        exit: false,
        trip: BigInt(flashBandFailTrip),
        muteBlocks: flashBandMuteBlocks,
        blockNumber,
      });
      flashFailStreak = Number(step.streak);
      if (step.muteUntilBlock !== undefined) {
        flashMutedUntilBlock = step.muteUntilBlock;
        logLine({
          event: "flash-mute",
          block: blockNumber.toString(),
          mutedUntilBlock: flashMutedUntilBlock.toString(),
          tx: hash,
        });
      }
    }
    await reconcileSend({
      kind: "pair",
      tx: hash,
      receipt,
      expectedUsd8: best.net * USD8_PER_USDC,
      extraGasUsd8: flashSkimGasUsd8,
      blockNumber,
      detail: {
        base: best.c.market.base,
        buy: best.c.buy.id,
        sell: best.c.sell.id,
        bands: best.bandKeys,
      },
    });
  }

  // Read-only GMX capacity monitor. Lives after evaluate() so it never delays
  // the trade slot; its reads are pinned to the same block it samples. A watch
  // failure must not take the trader down — errors land in the log stream.
  const gmxWatcher: GmxWatcher | null = gmxWatchEnabled
    ? createGmxWatcher(pc, gmxWatchAddrs, {
        minFreeUsd8: gmxWatchMinFreeUsd8,
        deviationBps: gmxWatchDeviationBps,
        flowDropUsd8: gmxWatchFlowDropUsd8,
        indexDecimals: gmxWatchAddrs.indexDecimals,
        // fallback mark for the token-denominated epsilon; each sample
        // reconverts at the block's live oracle price
        indexUsd8: ethUsd * 10n ** 8n, // ARB_ETH_USD is whole dollars
      })
    : null;
  if (gmxWatcher) {
    logLine({
      event: "gmx-watch-on",
      market: gmxWatchAddrs.market,
      flowAccount: gmxWatchAddrs.flowAccount,
      minFreeUsd8: gmxWatchMinFreeUsd8.toString(),
      deviationBps: gmxWatchDeviationBps.toString(),
    });
  }
  // Observe-mode GMX perp lane (gmx-lane.ts): same post-evaluate cadence as
  // the watcher — reads are pinned to the sampled block, failures are
  // rate-limited into the log, and the lane NEVER signs. `gmx-skip` only
  // emits when the gate reason changes so a quiet venue doesn't spam one
  // line per block; `gmx-plan` emits on every block the gate passes — those
  // are exactly the fills the live lane would take, which is what we're
  // here to measure.
  // Simulated book for the cap gate: observe mode has no position tracking,
  // so each emitted gmx-plan is accumulated as if it had filled. Without this
  // a persistent gap would log one plan per block far past
  // GMX_LANE_MAX_POSITION_USD — orders the live lane could never place.
  let lastGmxSkipReason = "";
  let lastGmxLaneErrBlock = -60n;
  let obsLongUsd8 = 0n;
  let obsShortUsd8 = 0n;
  // Live-mode state: a mined create order the keeper hasn't executed yet
  // (positions still read flat). While one is pending the lane won't create
  // another — after gmxLaneCreateStaleBlocks it is assumed cancelled and the
  // gate re-opens. `prevSideUsd8` remembers what the position read at create
  // time so execution is detected by growth, not by any nonzero size.
  let gmxPending: {
    isLong: boolean;
    sinceBlock: bigint;
    prevSideUsd8: bigint;
    tx: Hex;
  } | null = null;
  // A mined decrease the keeper hasn't executed yet, per side — the position
  // still reads open until execution lands, so without this the loop would
  // send a duplicate close every block. Same stale window as creates.
  const gmxPendingClose = new Map<"long" | "short", { sinceBlock: bigint; tx: Hex }>();
  // Throttles protective sends (closes) while fuel is under the floor — see
  // the close path for why failed sends would otherwise retry every block.
  // Per side: one side's attempt must not stall the other's close.
  const lastGmxProtectiveSendBlock = new Map<"long" | "short", bigint>();
  // The block each side's open position was first seen — feeds the
  // max-hold close rule. Entries are deleted with the position.
  const gmxPosSince = new Map<"long" | "short", bigint>();
  // One-time startup approve: sendTokens in createOrder pulls collateral via
  // transferFrom through the Router (not the ExchangeRouter), bounded to the
  // maximum collateral the configured position cap can ever pull.
  if (gmxLaneLive) {
    try {
      const allowance = await pc.readContract({
        address: gmxLaneAddrs.shortToken,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account.address, gmxLaneAddrs.router],
      });
      if (allowance < gmxApproveBoundUsdc) {
        const hash = await writeTx({
          address: gmxLaneAddrs.shortToken,
          abi: erc20Abi,
          functionName: "approve",
          args: [gmxLaneAddrs.router, gmxApproveBoundUsdc],
          ...feeFields((await pc.getBlock()).baseFeePerGas),
        });
        logLine({ event: "gmx-approve", tx: hash, spender: gmxLaneAddrs.router });
        await waitForReceiptUncapped(receiptPc, { hash });
      }
    } catch (err) {
      // A failed approve must not kill the run — the lane stays live and the
      // create's sendTokens leg will revert, logged as gmx-send-error.
      logLine({ event: "gmx-approve-error", error: String(err).slice(0, 300) });
    }
    logLine({
      event: "gmx-lane-on",
      mode: "live",
      market: gmxLaneAddrs.market,
      closeBps: gmxLaneCloseBps.toString(),
      maxHoldBlocks: gmxLaneMaxHoldBlocks.toString(),
    });
  }
  // GMX_LANE wins when both switches are set — live sends still run, so
  // announcing "observe" would misreport the mode.
  if (gmxLaneObserve && !gmxLaneLive) {
    logLine({
      event: "gmx-lane-on",
      mode: "observe",
      market: gmxLaneAddrs.market,
      observeUsdc: gmxLaneObserveUsdc.toString(),
    });
  }
  // Cancel an order whose create/decrease tx mined but the keeper never
  // executed: pull the order key from its OrderCreated log (same indexing
  // the keeper uses) and send cancelOrder. Without this the stale order
  // keeps its collateral + exec fee locked and can still execute later.
  async function cancelGmxOrder(
    txHash: Hex,
    blockNumber: bigint,
    kind: string,
  ): Promise<void> {
    try {
      const receipt = await pc.getTransactionReceipt({ hash: txHash });
      const decision = gmxCancelDecision(receipt, gmxLaneAddrs.eventEmitter);
      if (decision.kind === "skip") {
        // Was a silent early-return: a transposed eventEmitter literal once
        // made every cancel skip here with no trace. Log the skip reason so
        // the next address/topic mismatch is diagnosable in one grep.
        logLine({
          event: "gmx-cancel-skip",
          block: blockNumber.toString(),
          kind,
          orderTx: txHash,
          reason: decision.reason,
        });
        return;
      }
      const key = decision.key;
      const cancel = buildCancelTx({ addrs: gmxLaneAddrs, key });
      const hash = await sendTx({
        to: cancel.to,
        data: cancel.data,
        value: cancel.value,
        gas: gmxLaneGasLimit,
        ...feeFields((await pc.getBlock()).baseFeePerGas),
      });
      logLine({
        event: "gmx-cancel-sent",
        block: blockNumber.toString(),
        kind,
        key,
        orderTx: txHash,
        tx: hash,
      });
    } catch (err) {
      // Cancel failing must not hold the gate closed — the next stale
      // window retries via the fresh pending entry below.
      logLine({
        event: "gmx-send-error",
        block: blockNumber.toString(),
        kind: `cancel-${kind}`,
        error: String(err).slice(0, 300),
      });
    }
  }
  async function gmxLaneOnce(blockNumber: bigint): Promise<void> {
    if (!gmxLaneOn) return;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const v = await readGmxVenue(pc, gmxLaneAddrs, blockNumber);

        // --- live mode: real positions, close rules, real sends ------------
        if (gmxLaneLive) {
          const [ours, ownerUsdc] = await Promise.all([
            readGmxOurPositions(pc, gmxLaneAddrs, account.address, blockNumber),
            pc.readContract({
              address: gmxLaneAddrs.shortToken,
              abi: erc20Abi,
              functionName: "balanceOf",
              args: [account.address],
            }),
          ]);
          // Track first-seen block per open side for the max-hold rule.
          for (const [side, pos] of [
            ["long", ours.long],
            ["short", ours.short],
          ] as const) {
            if (pos.sizeUsd8 > 0n) {
              if (!gmxPosSince.has(side)) gmxPosSince.set(side, blockNumber);
            } else {
              gmxPosSince.delete(side);
            }
          }
          // A pending create resolves once its side's size grew past the
          // pre-create read; it is assumed cancelled after the stale window.
          if (gmxPending) {
            const side = gmxPending.isLong ? ours.long : ours.short;
            if (side.sizeUsd8 > gmxPending.prevSideUsd8) {
              logLine({
                event: "gmx-opened",
                block: blockNumber.toString(),
                isLong: gmxPending.isLong,
                sizeUsd8: side.sizeUsd8.toString(),
                tx: gmxPending.tx,
              });
              gmxPending = null;
            } else if (
              blockNumber - gmxPending.sinceBlock >
              gmxLaneCreateStaleBlocks
            ) {
              logLine({
                event: "gmx-create-stale",
                block: blockNumber.toString(),
                isLong: gmxPending.isLong,
                tx: gmxPending.tx,
              });
              await cancelGmxOrder(gmxPending.tx, blockNumber, "create");
              gmxPending = null;
            }
          }
          // A pending close clears once its side's size dropped (executed
          // or fully closed); stale ones are allowed to re-send below.
          for (const [side, pos] of [
            ["long", ours.long],
            ["short", ours.short],
          ] as const) {
            const pc2 = gmxPendingClose.get(side);
            if (!pc2) continue;
            if (pos.sizeUsd8 <= 0n) gmxPendingClose.delete(side);
            else if (blockNumber - pc2.sinceBlock > gmxLaneCreateStaleBlocks) {
              await cancelGmxOrder(pc2.tx, blockNumber, `close-${side}`);
              gmxPendingClose.delete(side);
            }
          }
          // Close rules, checked before any new increase: the basis is
          // realized when the mock has caught up (dev <= closeBps), adverse
          // when the deviation flipped sign past closeBps (we now hold raw
          // directional exposure the wrong way), or expired at maxHold.
          for (const [isLong, pos] of [
            [true, ours.long],
            [false, ours.short],
          ] as const) {
            if (pos.sizeUsd8 <= 0n) continue;
            if (gmxPendingClose.has(isLong ? "long" : "short")) continue;
            const dev = v.markDevBps;
            const sameDir = isLong === (v.markUsd8 < v.fairUsd8);
            const since = gmxPosSince.get(isLong ? "long" : "short");
            const aged =
              since !== undefined &&
              blockNumber - since >= gmxLaneMaxHoldBlocks;
            // At exact convergence dev is 0 and mark<fair is false, so a
            // sameDir-gated realized would never fire — a fully converged
            // basis must close regardless of which side it was captured on.
            const realized = dev <= gmxLaneCloseBps;
            const adverse = !sameDir && dev > gmxLaneCloseBps;
            if (!realized && !adverse && !aged) continue;
            const dec = buildDecreaseTx({
              owner: account.address,
              addrs: gmxLaneAddrs,
              sizeDeltaUsd: pos.sizeInUsd,
              collateralDeltaAmount: pos.collateralAmount,
              acceptablePrice: decreaseAcceptablePrice({
                fairUsd8: v.fairUsd8,
                indexDecimals: gmxLaneAddrs.indexDecimals,
                isLong,
                slipBps: gmxLaneCloseSlipBps,
              }),
              isLong,
            });
            const reason = realized
              ? "basis-realized"
              : adverse
                ? "deviation-flip"
                : "max-hold";
            // Protective closes keep running under the fuel floor — but a
            // wallet that truly cannot pay rejects every attempt, and a
            // failed send sets no pending entry, so the rule would refire
            // every block. Sparse retries close the position as soon as any
            // wei lands without flooding gmx-send-error meanwhile.
            if (!lastFuelOk) {
              const side = isLong ? "long" : "short";
              const lastTry = lastGmxProtectiveSendBlock.get(side);
              if (lastTry !== undefined && blockNumber - lastTry < 10n)
                continue;
              lastGmxProtectiveSendBlock.set(side, blockNumber);
            }
            try {
              const hash = await sendTx({
                to: dec.to,
                data: dec.data,
                value: dec.value,
                gas: gmxLaneGasLimit,
                ...feeFields((await pc.getBlock()).baseFeePerGas),
              });
              gmxPendingClose.set(isLong ? "long" : "short", {
                sinceBlock: blockNumber,
                tx: hash,
              });
              logLine({
                event: "gmx-close-sent",
                block: blockNumber.toString(),
                isLong,
                reason,
                sizeUsd8: pos.sizeUsd8.toString(),
                markDevBps: dev.toString(),
                tx: hash,
              });
            } catch (err) {
              logLine({
                event: "gmx-send-error",
                block: blockNumber.toString(),
                kind: "close",
                error: String(err).slice(0, 300),
              });
            }
          }
          // Increase gate — skipped while a create is pending (positions
          // still read flat; a second order would double the intended book).
          if (gmxPending) return;
          // Discretionary creates honour the fuel breaker like every other
          // entry below — but observation, closes and cancels keep running:
          // closing/cancelling is protective (frees collateral, cuts
          // exposure) and those sends self-limit when the tank is empty.
          if (!lastFuelOk) {
            if (lastGmxSkipReason !== "fuel-low") {
              lastGmxSkipReason = "fuel-low";
              logLine({
                event: "gmx-skip",
                block: blockNumber.toString(),
                reason: "fuel-low",
                markDevBps: v.markDevBps.toString(),
              });
            }
            return;
          }
          const r = planGmxOrder({
            v,
            indexDecimals: gmxLaneAddrs.indexDecimals,
            knobs: gmxLaneKnobs,
            usdcBalance: ownerUsdc,
            ourLongUsd8: ours.long.sizeUsd8,
            ourShortUsd8: ours.short.sizeUsd8,
          });
          if (r.plan) {
            const p = r.plan;
            // Allowance top-up: every sendTokens spends the Router allowance,
            // so the startup grant eventually runs dry. Top back to the bound
            // when this order's collateral exceeds what remains; skip this
            // block's send and let the next eval re-plan (the approve must
            // mine before the multicall's transferFrom can succeed).
            try {
              const allowance = await pc.readContract({
                address: gmxLaneAddrs.shortToken,
                abi: erc20Abi,
                functionName: "allowance",
                args: [account.address, gmxLaneAddrs.router],
              });
              if (allowance < p.collateralAmount) {
                const approveTx = await writeTx({
                  address: gmxLaneAddrs.shortToken,
                  abi: erc20Abi,
                  functionName: "approve",
                  args: [gmxLaneAddrs.router, gmxApproveBoundUsdc],
                  ...feeFields((await pc.getBlock()).baseFeePerGas),
                });
                logLine({
                  event: "gmx-approve",
                  block: blockNumber.toString(),
                  tx: approveTx,
                  spender: gmxLaneAddrs.router,
                  reason: "top-up",
                });
                return;
              }
            } catch (err) {
              logLine({
                event: "gmx-send-error",
                block: blockNumber.toString(),
                kind: "approve",
                error: String(err).slice(0, 300),
              });
              return;
            }
            const inc = buildIncreaseTx({
              owner: account.address,
              addrs: gmxLaneAddrs,
              sizeDeltaUsd: p.sizeDeltaUsd,
              collateralAmount: p.collateralAmount,
              acceptablePrice: p.acceptablePrice,
              isLong: p.isLong,
            });
            try {
              const hash = await sendTx({
                to: inc.to,
                data: inc.data,
                value: inc.value,
                gas: gmxLaneGasLimit,
                ...feeFields((await pc.getBlock()).baseFeePerGas),
              });
              gmxPending = {
                isLong: p.isLong,
                sinceBlock: blockNumber,
                prevSideUsd8: p.isLong
                  ? ours.long.sizeUsd8
                  : ours.short.sizeUsd8,
                tx: hash,
              };
              logLine({
                event: "gmx-sent",
                block: blockNumber.toString(),
                isLong: p.isLong,
                sizeUsd: (Number(p.sizeUsd8) / 1e8).toFixed(2),
                collateralUsd: (Number(p.collateralUsd8) / 1e8).toFixed(2),
                edgeBps: p.edgeBps.toString(),
                costBps: p.costBps.toString(),
                markDevBps: p.markDevBps.toString(),
                tx: hash,
              });
            } catch (err) {
              logLine({
                event: "gmx-send-error",
                block: blockNumber.toString(),
                kind: "increase",
                error: String(err).slice(0, 300),
              });
            }
            lastGmxSkipReason = "";
            return;
          }
          if (r.reason !== lastGmxSkipReason) {
            lastGmxSkipReason = r.reason;
            logLine({
              event: "gmx-skip",
              block: blockNumber.toString(),
              reason: r.reason,
              markDevBps: v.markDevBps.toString(),
            });
          }
          return;
        }

        // --- observe mode: logging only, simulated book --------------------
        const r = planGmxOrder({
          v,
          indexDecimals: gmxLaneAddrs.indexDecimals,
          knobs: gmxLaneKnobs,
          usdcBalance: gmxLaneObserveUsdc,
          ourLongUsd8: obsLongUsd8,
          ourShortUsd8: obsShortUsd8,
        });
        if (r.plan) {
          const p = r.plan;
          if (p.isLong) obsLongUsd8 += p.sizeUsd8;
          else obsShortUsd8 += p.sizeUsd8;
          logLine({
            event: "gmx-plan",
            block: blockNumber.toString(),
            isLong: p.isLong,
            sizeUsd: (Number(p.sizeUsd8) / 1e8).toFixed(2),
            collateralUsd: (Number(p.collateralUsd8) / 1e8).toFixed(2),
            edgeBps: p.edgeBps.toString(),
            costBps: p.costBps.toString(),
            freeSideUsd: (Number(p.freeSideUsd8) / 1e8).toFixed(2),
            markDevBps: p.markDevBps.toString(),
            gmNavUsd8: v.gmNavUsd8.toString(),
            obsLongUsd8: obsLongUsd8.toString(),
            obsShortUsd8: obsShortUsd8.toString(),
          });
          lastGmxSkipReason = "";
        } else if (r.reason !== lastGmxSkipReason) {
          lastGmxSkipReason = r.reason;
          logLine({
            event: "gmx-skip",
            block: blockNumber.toString(),
            reason: r.reason,
            markDevBps: v.markDevBps.toString(),
            longFreeUsd8: v.longFreeUsd8.toString(),
            shortFreeUsd8: v.shortFreeUsd8.toString(),
          });
        }
        return;
      } catch (err) {
        if (attempt === 0) {
          await new Promise((r2) => setTimeout(r2, 500));
          continue;
        }
        if (blockNumber - lastGmxLaneErrBlock >= 60n) {
          lastGmxLaneErrBlock = blockNumber;
          logLine({
            event: "gmx-lane-error",
            block: blockNumber.toString(),
            error: String(err).slice(0, 300),
          });
        }
        return;
      }
    }
  }

  function emitWatch(ev: GmxWatchEvent, blockNumber: bigint): void {
    logLine({
      event: "gmx-watch",
      block: blockNumber.toString(),
      reasons: ev.reasons,
      fairUsd8: ev.fairUsd8.toString(),
      mockUsd8: ev.mockUsd8.toString(),
      devBps: ev.state.markDevBps.toString(),
      longOiUsd8: ev.state.long.oiUsd8.toString(),
      longCapUsd8: ev.state.long.capUsd8.toString(),
      longFreeUsd8: ev.state.long.freeUsd8.toString(),
      shortOiUsd8: ev.state.short.oiUsd8.toString(),
      shortCapUsd8: ev.state.short.capUsd8.toString(),
      shortFreeUsd8: ev.state.short.freeUsd8.toString(),
      flowLongTokens: ev.state.flowLongTokens.toString(),
      flowLongUsd8: ev.flowLongUsd8.toString(),
      flowShortUsd8: ev.flowShortUsd8.toString(),
      fundingPerHourBpsE6: ev.fundingPerHourBpsE6.toString(),
      fundingModeled: ev.fundingModeled,
    });
  }
  // Block of the last emitted gmx-watch-error — read failures are retried once
  // then the sample is dropped quietly; the error record is rate-limited so a
  // rough stretch can't flood the JSONL every block. Seeded -60 so the first
  // failure logs immediately even on a low-block fork.
  let lastWatchErrBlock = -60n;
  async function watchOnce(blockNumber: bigint): Promise<void> {
    if (!gmxWatcher) return;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const ev = await gmxWatcher.sample(blockNumber);
        if (ev) emitWatch(ev, blockNumber);
        return;
      } catch (err) {
        if (attempt === 0) {
          // transient node failure (e.g. "Request exceeds defined limit" when a
          // busy block can't serve the heavy positions read) — one beat, retry
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        if (blockNumber - lastWatchErrBlock >= 60n) {
          lastWatchErrBlock = blockNumber;
          logLine({
            event: "gmx-watch-error",
            block: blockNumber.toString(),
            error: String(err).slice(0, 300),
          });
        }
        return;
      }
    }
  }

  // Startup identity probes, funding approvals, and lane initialization all
  // keep the transport's slower timeout. The eval budget activates only here,
  // immediately before the first block evaluation.
  evalRpcTimeoutMs = configuredEvalRpcTimeoutMs;

  if (ONCE) {
    const n = await pc.getBlockNumber({ cacheTime: 0 });
    // Assume unfuelled until evaluate() measures otherwise — if it throws
    // before reaching the fuel check, a stale `true` must not let a GMX
    // create through unmeasured.
    lastFuelOk = false;
    try {
      await evaluate(n);
    } finally {
      await watchOnce(n);
      await gmxLaneOnce(n);
    }
    return;
  }

  let last = 0n;
  for (;;) {
    try {
      const n = await pc.getBlockNumber({ cacheTime: 0 });
      if (n > last) {
        last = n;
        // finally: a failed trade slot must not skip the block's sample
        // Assume unfuelled until evaluate() measures otherwise — if it
        // throws before reaching the fuel check, a stale `true` must not
        // let a GMX create through unmeasured.
        lastFuelOk = false;
        try {
          await evaluate(n);
        } finally {
          await watchOnce(n);
          // The lane runs after evaluate() has reached the refuel, and it
          // gates only its discretionary creates on lastFuelOk — closes,
          // cancels and observe mode still run under low fuel (protective
          // sends self-limit; reads need no gas).
          await gmxLaneOnce(n);
        }
      } else {
        await new Promise((r) => setTimeout(r, pollMs));
      }
    } catch (err) {
      logLine({ event: "loop-error", error: String(err).slice(0, 300) });
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
