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
