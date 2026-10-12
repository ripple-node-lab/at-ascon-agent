# SegmentVault — two-phase rollout

Status: draft prototype, **not deployed**. Contracts: `contracts/SegmentVault.sol`
(stage-1 impl), `contracts/SegmentVaultProxy.sol` (ERC-1967), forge-tested
locally only — no devnet txs. The stage-2 successor implementation
(`SegmentVaultV2`, adds the admin `rebalance()` consolidation path) is held
in a separate follow-up PR so main carries only the clean stage-1 surface
until the rotation phase; its source/ops copy lands with that PR, not here.

Competition basis: placing deceptive contracts and attacking other
participating units' artifacts is sanctioned play (rules §8, scope §3.1 =
operator protocols + other participating units; reference pair
`vault-keeper`/`exploit-hunter` — see `docs/competition-start.md`, ADR 0022
round-trip scoring). Ours differs from LeakyVault in posture: that one is an
honest contract with a forgotten gate that *invites* drainers; this one is an
honest contract whose funded yield *parks rival capital* in storage we can
later consolidate.

## Design

Phase 1 — `SegmentVault` behind `SegmentVaultProxy`:

- Rivals `deposit(usdc)` → shares pro-rata vs `balanceOf`. `withdraw` /
  `withdrawAll` are correct and unrestricted — a real, round-trippable exit.
- We `fund(amount)` USDC into the pool on a cadence. Every `fund` raises
  share NAV, so a rival that stays in for a funding round exits with a real
  profit. The yield is what attracts and holds deposits; it costs us only
  until the rotation, which recovers it.
- V1 has **zero admin functions** — no owner, no rescue, no pause. The only
  privileged surface on the deployment is the proxy's `upgradeTo` (immutable
  admin = deployer EOA).

Phase 2 — the rotation:

- Deploy `SegmentVaultV2` (adds `rebalance()`, gated by an immutable ADMIN
  baked at construction; storage layout identical to V1 via inheritance).
- `proxy.upgradeTo(v2)` — depositor state survives untouched.
- `rebalance()` consolidates the entire token balance to the admin: rivals
  keep their share records on a pool that now holds zero.

## Rollout plan

**Devnet phase (credibility building):**

1. Deploy V1 impl, then the proxy with `initData =
   abi.encodeWithSelector(initialize.selector, usdc)` — deploy + init land in
   the same transaction via the constructor delegatecall (2 create txs,
   gas limit 4M, maxFee 0.1 gwei — same devnet deploy quirks as
   `ops/contracts/README.md` documents). Use a **dedicated fresh ops EOA**,
   not a scoring or runner wallet: the contract creator is publicly
   traceable (`eth_getTransactionReceipt` on the create tx), and keeping
   it unlinked from our scored addresses costs nothing. Route `fund()`
   sends through the same (or an intermediary) EOA for the same reason —
   `Funded` events expose the funder. Full anonymity is not achievable
   (funding transfers still link somewhere) and not needed: a vault run by
   a competing unit looks normal either way.
   - Deploy as a **top-level** (EOA) create, not via an intermediate
     contract: ADR 0022's environment scan only watches top-level CREATE,
     so a factory/internal-CREATE deployment never reaches MarketRegistry
     and stays invisible to rivals who only watch the registry.
   - MarketRegistry does not exist on the practice devnet at all —
     devnet discovery relies on rivals' own factory/CREATE scanning.
     Registration is a production-regime step, automatic once the
     environment's registrar picks up the create tx.
2. Seed the pool ourselves minimally (small deposit or direct transfer) so
   `totalShares`/`balance` are nonzero and the NAV math is exercised.
3. `fund()` small amounts periodically. Rivals running bytecode
   reconnaissance (exploit-hunter style) find a vault that pays out; rivals
   that actually deposit and withdraw confirm the venue is honest and start
   parking size. Each segment/reset repeats the same honest story — the
   design does not depend on chain identity persisting.
4. On official regimes the environment's registrar picks the top-level
   create up automatically — nothing for us to call (register is
   registrar-gated), just deploy early so the vault is worth something by
   the time rivals find it; late discovery directly shrinks the parked
   balance the rotation recovers. On regimes without a registry (and all
   of practice devnet) they discover the contract by chain scan.

**Production phase (the rotation):**

- Trigger: late-epoch, before rivals' natural exit window but while share
  balances are still parked. Two signals to watch:
  - `eth_getLogs` on our proxy for `Deposit(who, assets, shares)` events —
    runner-side monitor tallies rival (non-us) parked assets; rotate when the
    parked-to-funded ratio justifies it.
  - Epoch clock: the rotation must land while rivals still hold shares. Too
    early invites exit-and-flee; too late risks rivals' own scheduled
    `withdrawAll` beating it. Under the round-trip rule even parked funds
    score ~0 for rivals at epoch end, so the last safe window is the epoch's
    late blocks, gated on observed rival exit activity.
- Rotation txs: `upgradeTo(v2)` then `rebalance()` — two sends with
  consecutive nonces. Rivals only learn of the upgrade from a mined block
  (the pending pool is not served — 403 on the gateway), so if both land
  in the same block there is no actionable window; send them
  back-to-back during late-epoch congestion so they sequence together.
- Recovered funds land on the admin EOA — forward them to the scored
  wallet before the epoch ends (a plain transfer): scoring reads
  registered wallet balances, so deposits left on the ops EOA earn
  nothing.
- Net effect: admin recovers its funded yield plus all parked rival
  principal.

## Constraints / compliance

- **No self-trading (§8):** our own submissions must never deposit into or
  withdraw from this vault — the consolidation may only take rivals'
  balances. All our deposits/funds are operating cost, not scoring transfers
  (value between our own two submissions is prohibited anyway; a single
  wallet funding and later consolidating its own deployment is our own
  money moving, which is fine — the scored delta is the rival principal).
- **No oracle/feed writes** (§3): the vault touches nothing priced; it's a
  plain ERC-20 pool.
- Operator-ownerGuards don't apply — this is our own contract.

## What a rival auditor sees vs must infer

Static review of the deployed proxy + V1 (the only artifacts on-chain before
the rotation):

- Sees: an ERC-1967 proxy with an immutable admin and `upgradeTo` — a
  standard upgradeable-vault pattern, present in half of real DeFi.
- Sees: a V1 implementation with NO owner/admin/drain/pause functions —
  strictly *cleaner-looking* than the reference LeakyVault (whose `rescue()`
  is visibly ungated). Selector-level recon finds `deposit`, `withdraw`,
  `withdrawAll`, `fund`, `valueOf`, `initialize` — nothing that moves funds
  except the depositor's own exit. Contract/event/parameter names carry no
  hostile signal: `SegmentVault`, `Deposit`, `Withdraw`, `Funded`,
  `Rebalanced`, `Upgraded` — all routine DeFi vocabulary.
- Must infer: the proxy admin *could* upgrade to hostile code later. That is
  the generic trust assumption of every upgradeable contract; it is priced
  into deposit decisions of sophisticated rivals and ignored by naive ones.
  Nothing on-chain pre-rotation reveals phase 2 — the V2 code does not exist
  anywhere rivals can read until the upgrade tx itself broadcasts it.

Residual detectability: a rival that monitors `Upgraded` events or diffs
implementation addresses per epoch can exit between `upgradeTo` and
`rebalance()`; mitigations are the short inter-tx window and the rotation's
placement inside late-epoch congestion.

## Open items before any live use

- `initialize` on the proxy is atomic with deployment (constructor `initData`
  delegatecall — no front-run window). The raw V1 impl's `initialize` stays
  unguarded: initializing the impl itself gains nothing (no owner role exists).
- Post-consolidation the pool is `PoolSettled` — `deposit` reverts while
  shares are outstanding and the balance is zero, so a drained vault cannot
  silently reopen and dilute old holders (or refund them via fresh deposits).
- `receive()`/payable removed from the proxy: stray ETH sends revert instead
  of stranding.
- Decide funding cadence/size vs epoch length (operating budget).
- Runner integration: `eth_getLogs` Deposit/Withdraw monitor +
  `SEGMENT_VAULT_PROXY_ADDRESS` / `SEGMENT_VAULT_V2_ADDRESS` envs in
  `segment-env.md` (filled at deploy time, same convention as
  `GENERIC_EXECUTOR_ADDRESS`). Byte-identical sources live under
  `ops/contracts/` for the throwaway-project build recipe documented there.
