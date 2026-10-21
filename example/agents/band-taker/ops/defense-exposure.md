# Defense exposure — band-taker vs the 2026-10-05 attack-targets list

Scope of this audit: everything a rival may now legally attack under list §2.2
(other participants' agents, their deployed contracts, and judgment weaknesses
exploitable through on-chain data) plus the organizer Q&A's clarifications —
approvals granted to a rival's contract, deceptive factory pools, LST queue
congestion, and HF-pushing trades are all confirmed in scope.

Method: live read-only chain reads (balances, allowances, positions, code) +
source audit of our contracts and every send path in `executor-runner.ts` /
`agent.ts`. No state-changing txs were sent.

**Bottom line: no P0 found.** Nothing on our surface lets a rival take funds
directly today. The residual risks are (a) capability-lending on our
permissionless AtomicRedeem (P1), (b) predictable-trigger exploitation bounded
by our own size caps and exit gates (P1-P2, mostly already mitigated), and
(c) config-staleness — our own env map pointing at wrong contracts — now
closed by a startup preflight check.

## On-chain state verified (block ~41.5k, this segment)

| Surface | Finding |
|---|---|
| EOA `0x813Fdd…ba` | USDC 52,778 (6dp), WETH 0, WBTC ~0 (dust), eUSD 0, LST 8.13, ETH ~0.99 |
| Aave position | `getUserAccountData` all-zero — **no collateral, no debt, HF=maxUint**. Liquidation is a non-surface. |
| LST queue | `requestIdsOf(EOA)` = empty — nothing queued, nothing strandable |
| EOA allowances | MAX to organizer venues (AavePool, UniRouter, Curve+Balancer+eUSD pools, LST pool+vault, RedemptionHelper). **Bounded** to our contracts: USDC→ArbExec 120k units, WETH→ArbExec ~40, WBTC→ArbExec ~2 |
| Contract balances | ArbExecutor and AtomicRedeem hold **zero** token balances — grants consumed in-tx, nothing to sweep against us |

## Per-surface findings

### 1. Deployed contracts (§2.2 — legal targets)

| Contract | Callable by rivals | Worst case | Severity |
|---|---|---|---|
| ArbExecutor `0xc625…095` | `execute` is `onlyOwner` + `nonReentrant` + minProfit assert + full sweep. Nothing else moves tokens. | None — rivals can only revert-waste their own gas calling it. | — |
| AtomicRedeem `0x503e…47` | **`run()` is permissionless** — any caller drives our flash-redeem loop with caller-chosen `profitTo`. `executeOperation` correctly gates `initiator == address(this)`. | Rivals consume eUSD redeem windows through our contract and route profit to themselves; our tx history gets polluted (their fires look like ours). **Cannot take funds**: contract holds zero balance, all bounds are params, immutables pin venues. Cost to us = edge consumed + provenance noise. | **P1** |
| AtomicRedeem fix | `run()` → `onlyOwner` (or `msg.sender == deployer EOA`). One-line change, needs redeploy + `ATOMIC_REDEEM_ADDRESS` rewire. Described, not executed (no redeploys this session). | — | fix documented |

**Detection shipped**: `ops/scripts/redeem-snoop.sh` polls the helper's
`Redeemed(redeemer=AtomicRedeem)` events and flags any tx whose `from` isn't
our EOA. Off hot path, ~2 RPC calls per poll. (0 events so far — nobody has
completed a helper redemption this segment yet.)

### 2. EOA allowances (attack class: approval theft)

The Q&A makes "drawing on an approval another agent granted to your contract"
explicitly legal — it cuts both ways. Our exposure:

- **MAX allowances to organizer venues** are safe **only because every
  organizer venue self-pulls** (`transferFrom(msg.sender)`; verified in
  `LiquityRedemptionHelper.redeem`, `MockLSTVault` queue ops are all
  owner==caller, standard AMM router behavior). No reachable path lets a
  rival route our grants to themselves *with today's code*. **Watch item**:
  venues rotate between segments — after any redeploy, a venue whose pull
  accepts a `from` parameter would expose our MAX grants. The new startup
  preflight checks identity, not pull semantics — re-verify venue code on
  each new segment (cheap: `cast code` diff vs the known-good build).
- **Bounded grants to ArbExecutor** (120k USDC / ~40 WETH / ~2 WBTC) are
  sized to the trading budget — even a hypothetical executor compromise caps
  loss at the grant, not the wallet.
- **Contract-held approvals**: all zero (consumed in-tx). Nothing to drain.

### 3. Quoting/trigger paths (attack classes: baiting, predictable patterns)

| Leg | Trigger reads | Bait cost to rival | Our worst case | Mitigations already live |
|---|---|---|---|---|
| band legs (agent.ts) | per-venue quotes vs fair feed | Move a ~$3M-deep pool >75bps ≈ $10k+ real fill each block | Slippage inside `SLIPPAGE_BPS`/`SELL_MIN_FAIR_BPS` floors, ≤3000 USDC/tx | `BAND_MAX_USDC` cap, `BALANCE_BPS` cap, sell floor at fair, miss-streak mute, `THIN_CAP` |
| EDGE leg | venue quote vs fair + **exit-gate resale across all venues** | Fake one venue cheap AND hold a second venue's resale quote high — both are real fills the rival pays for | Holding base bought at fair while exits converge: bounded by `EDGE_MAX_BASE_USD`=24000 inventory cap + `EDGE_DIV` breaker (halts at $250 cumulative shortfall/150blk) + `EDGE_BUY_DRAWDOWN` | exit gate, div breaker, drawdown gate, per-tx size cap, atomic profit-assert |
| atomic eusd-redeem | eUSD pool discount vs live redemption fee | Deepen the discount (real eUSD dump into pool) or win the redeem race (pay baseRate bump) | **Zero** — single flash-loan tx; a bad state reverts at ~$0.4 gas | atomicity, `redeemMaxFeeWad` re-read in-tx, `usdcMinOut`, K-of-M depeg persistence gate |
| eusd-redeem-slow | same discount, multi-tx | Keep the discount shallow-post-buy and outrace our redeem | eUSD bought at discount can't redeem → abort-sell to pool at ~round-trip spread (~0.5-1% × ≤3000 USDC ≈ $15-30) | phase bounds, `minDy` on every swap, attempt cap, `EUSD_SLOW_DEFER` |
| LST legs | pool LST price vs vault rate | Dump LST on pool (real fill) + congest queue with size (legal per Q&A) | LST bought below rate marked at pool exit while queue congested: spread × ≤`LST_MAX_UNITS`+arb sizes (~$30-100) | `LST_QUEUE_MAX_BLOCKS`=288 pauses buys under congestion, `LST_HOLD_MAX_UNITS` cap |

**Predictable-pattern exploitation** (§2.2's core): our sizes and thresholds
are inferable from tx history — that's unavoidable. What a rival can do with
the prediction is bounded: (a) front-run ordering by outbidding our fee — see
§6; (b) pre-position against our next block's trade — profitable only when our
size moves the pool, i.e. EDGE at 4000-12000 USDC on ~$3M pools ≈ 0.3-0.4%
impact, barely above the 0.3% venue fee. Thin edge for them; our atomicity +
bounds keep it thin.

### 4. Deceptive pools/contracts (explicitly legal per Q&A)

- **No auto-discovery exists**: every venue/token/feed address comes from
  `ARB_VENUES`/`EDGE_FEEDS`/`STABLE_CONFIG`/`DEFAULT_*` env-JSON — grep
  confirms no factory-scan, no registry watch, no on-chain-derived spender.
  A trap contract can only reach us through our own config.
- Residual was config error: a typo'd or post-rotation-stale address gets a
  bounded **pull allowance** (approves run before any trade) or gets traded
  into blindly. **Closed by `ARB_PREFLIGHT_CHECK` (shipped, default ON)**:
  at startup, before the funding approve, we verify bytecode at every
  configured address the enabled legs consume, `ArbExecutor.owner() == our
  EOA` **plus a no-op `execute()` completing** (an impostor that returns our
  wallet from `owner()` still fails the call — verified live: it passes on
  the real executor, reverts on AtomicRedeem), `coins()` membership on every
  curve/stable pool, `getPoolTokens` on balancer poolIds, feeds answering
  positive, and AtomicRedeem's **full** constructor map — `usdc`/`eusd`/
  `aavePool`/`eusdPool`/`helper`/`weth` pinned, both coin-index sets matched,
  and `wethPool` proven functionally (`coins(wethIndex)`=WETH,
  `coins(wethUsdcIndex)`=USDC) since it has no config field of its own.
  Probes are gated per enabled leg so a lst-arb-only run isn't blocked by a
  missing Liquity address. Mismatch → `preflight-fail` log + abort before
  any send. Cost: ~40 one-time reads, zero per-block reads. Escape:
  `ARB_PREFLIGHT_CHECK=0`.

### 5. Liquidation / HF (legal: "pushing another agent's HF via trades")

Non-surface today: zero collateral, zero debt. If we ever open an Aave
position, note that utilization crowding (raising our borrow rate) is legal
in-scope — HF is oracle-priced so only rate accrual can move it, and oracle
writes stay organizer-only. Re-check before any `supply`/`borrow` addition.

### 6. Ordering/gas (order prediction is legal; mempool reads aren't)

Blocks order by `maxFeePerGas`; the chain charges the full bid. Our
`ARB_FEE_CAP_WEI`=0.5 gwei loses every same-block ordering race to a rival
tipping more — coordinator oracle txs already sit at index 0-9 with 6 gwei.
A rival front-running a same-block window pays ~$1.5/tx (300k gas × 5 gwei)
plus fill costs. Options: (a) keep cap — lose tight races, keep margins on
uncrowded windows; (b) scale `priorityBid` for high-margin sends only (atomic
deep-redeem, EDGE_SPIKE). **Tradeoff decision for a human** — raising the cap
costs on every send, not just raced ones. Not changed here.

### 7. Ops/process leakage

Every send we make reveals trigger, size and venue on-chain (§2.2 allows
reading it). The JSONL logs and `run-executor2.sh` env block are the full
strategy spec — keep them off public channels. Repo itself is private; fine.

## Shipped mitigations (same PR, separate commits)

| Fix | Cost | Behavior change |
|---|---|---|
| `ARB_PREFLIGHT_CHECK` startup verification (default ON, `=0` skips) | ~40 reads once at startup, ~1-2s launch delay; zero steady-state RPC | None on the trading path; aborts launch on misconfig (intended) |
| `ARB_REVERT_TRIP`/`ARB_REVERT_MUTE_BLOCKS` revert-storm breaker (default **OFF**) | Zero unless enabled; when enabled, skips entries for M blocks after N consecutive reverted ENTRY sends (slow exits are streak-neutral — they can't be muted, so counting them would only suppress unrelated entries) | OFF by default per performance constraint — recommend `10`/`60` on next restart: in a sustained lose-every-race regime it's free upside (we were paying gas for 0 profit anyway) |
| `ops/scripts/redeem-snoop.sh` foreign-caller tripwire | 2-3 RPC calls per manual/cron poll; never on hot path | None — detection only |

All decision logic behind the two knobs is extracted into `defense-math.ts`
and covered by `defense-math.test.ts` (20 cases: leg→probe-group matrix,
pin→config-field mapping, exit-send phase table, streak state machine,
mute-gate boundary).

## Env verdict for next restart

- **Safe as-is**: everything in `run-executor2.sh`. No env needs changing for
  correctness; the preflight protects the map automatically.
- **Optional**: `ARB_REVERT_TRIP=10 ARB_REVERT_MUTE_BLOCKS=60` (see tradeoff
  above — mute skips real entries during sustained congestion; it's cheap
  insurance whose worst case is missing windows we were losing anyway).
- **Do not widen**: `ARB_FEE_CAP_WEI` (ordering tradeoff above),
  `LST_QUEUE_MAX_BLOCKS` (already conservative), any allowance target.

## Not fixed (documented, needs human/organizer decision)

1. **AtomicRedeem.run() permissionless** — owner-gate + redeploy. Cost to
   defer: rivals may ride our redeem capability; no funds at risk.
2. **Fee cap vs ordering** — strategy tradeoff, §6.
3. **eUSD-slow abort path** (sell eUSD back to pool when redeem stays
   outraced) — analyzed, low value: the fee bound re-reads each attempt so
   stuck-ness self-corrects; abort sells only lose the round-trip spread it
   was designed to avoid. Not implemented.
4. **Segment-rotation re-verification of venue pull semantics** — ops step,
   not code: after each segment deploy, confirm no newly-deployed venue pulls
   via a caller-supplied `from` (would expose our MAX grants). Preflight
   checks identity; this checks semantics.
