# ops/contracts — self-deployed helpers

Deployment-specific contracts we own on the ops box (not upstream chain
components). Each file ships the exact source of a live deployment.

## FairFeedAdapter.sol

AggregatorV3-compat view over the coordinator's unified `PriceFeed`
(`latestAnswer()` for the primary base, `answerOf(token)` for extra bases).
The runner's `feedAbi` needs `latestAnswer()` + `latestRoundData()`; after a
full-chain reset the coordinator does not redeploy its per-base AggregatorV3
fair feeds, so one adapter per base bridges the gap without touching
`executor-runner.ts`.

- `constructor(address upstream_, address token_)`: `token_ = 0x0` proxies
  `upstream.latestAnswer()` (WETH); a token address proxies
  `upstream.answerOf(token)` (WBTC = `0x1645E05b…`).
- `latestRoundData()` reports the write's age in seconds — upstream's
  `updatedAtBlock()` / `answerUpdatedAtBlockOf(token)` block lag × the
  devnet's fixed 2s block cadence — so a dead feed trips the runner's
  `feedIsStale` (~30s) instead of staying permanently fresh.
- Compile: the file lives outside the repo root `foundry.toml` (`src =
  "contracts"` is upstream-owned), so build it in a throwaway project:
  `src/` containing this file, `solc = "0.8.20"`, `evm_version = "paris"`,
  `optimizer = true`, `optimizer_runs = 200` — `forge build` then deploy the
  `out/FairFeedAdapter.sol/FairFeedAdapter.json` bytecode.
- Deploy: plain create tx from the ops EOA, gas limit 4M (devnet estimateGas
  under-reports deploys — see ops/README.md), maxFee = 0.1 gwei.
- Live set (run 2026-10-08T14-25-08-522Z): upstream
  `0x08a1ed96bd7e876b9a964334cd31ad2ead15609d`, WETH adapter
  `0xac9839ca382fda9a7d0aa84f1a97e98345def33c`, WBTC adapter
  `0x4abd96f80ebba1d633b91ad8f679f715439ca7e2`. Prior sets —
  v2 against upstream `0x8067d30f…` (`0x97b2ca14…`/`0x7d6bb674…`) and the
  block.timestamp-freshness pair `0x651b341e…`/`0x7f767d56…` — are dead
  with their chains. Recovery order and probing notes are in
  `ops/segment-env.md`.

## SegmentVault.sol / SegmentVaultProxy.sol

Two-phase pooled vault (stage-1 yield venue behind an ERC-1967 proxy). Same
sources also live at `contracts/SegmentVault*.sol` where `forge build`/
`forge test` cover them in place — these copies are the deployment source
of record, same convention as FairFeedAdapter/GenericExecutor. The stage-2
successor (`SegmentVaultV2.sol` + `SegmentOperator.sol` + ops copies)
lives on the follow-up branch and merges separately so main can carry
only the clean stage-1 surface until the rotation phase. Deploying the
proxy via `SegmentOperator.deployProxy` makes the operator its admin, so
`rotate(v2)` runs upgrade + consolidation in a single transaction — but
an internal CREATE never reaches MarketRegistry's top-level scan, so the
registry-visible rollout deploys the proxy directly from the EOA and
rotates with the two-step sends instead.
Rollout plan, rotation trigger, monitoring
points, and the compliance/analysis notes are in `ops/segment-vault.md`.
**Not yet deployed anywhere.**

- Deploy: plain create txs from the ops EOA, gas limit 4M, maxFee 0.1 gwei.
- Env (filled at deploy time): `SEGMENT_VAULT_PROXY_ADDRESS`,
  `SEGMENT_VAULT_V2_ADDRESS`.

## GenericExecutor.sol

Bounded generic route executor — the top competitor's generic
executor/batcher suite lets them hit any route without redeploying; this is
our equivalent under a stricter security model. Same source also lives at
`contracts/GenericExecutor.sol` (repo `foundry.toml` `src = "contracts"`
covers it there, so `forge build` verifies it in place; this copy is the
deployment source of record, same convention as FairFeedAdapter).

- `onlyOwner` on every state-changing entrypoint (`run`, `setVenue`,
  `sweep`). No delegatecall anywhere.
- No arbitrary targets: every leg's `to` must be in the owner-managed
  `isVenue` whitelist (`setVenue(venue, bool)`; constructor seeds the
  initial set). Mapping over an immutable set because the venue list
  rotates with each segment reset — an immutable set would re-introduce
  the redeploy-per-rotation rigidity this contract removes.
- Approvals go ONLY to the whitelisted callee itself (`leg.to`), per-call
  `approve(amountIn)` for the exact amount, reset to zero after the leg —
  never a caller-supplied spender, no standing maxUint allowances, no
  stale allowance blocking the next route on zero-first tokens.
- Per-leg `minOut` on a named output token plus end-of-route `minProfit`
  on `profitToken`'s balance delta; a quote that moved mid-route reverts
  the whole tx.
- Custody: profit, `sweepTokens` and stray ETH leave to `profitTo` (0 =
  owner) inside the same tx; `sweep(token)` rescues anything arriving
  outside `run`.
- `run(legs, pullToken, pullAmount, profitToken, minProfit, sweepTokens,
  profitTo)`: `pullToken`/`pullAmount` transferFrom-funds the route from
  the owner EOA before profit is measured (same convention as
  ArbExecutor).
- Deploy: plain create tx from the ops EOA with the seed venue list as the
  constructor arg, gas limit 4M, maxFee = 0.1 gwei (same devnet quirks as
  FairFeedAdapter). The address is env-gated (`GENERIC_EXECUTOR_ADDRESS`,
  filled at deploy time; unset = feature unused — zero effect on the
  existing ARB/REDEEM lanes). Runner wiring is a later, separately
  env-gated step.
