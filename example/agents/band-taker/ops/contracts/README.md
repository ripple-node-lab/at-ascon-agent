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
- Live set (run 2026-10-08T11-35-00-987Z): upstream
  `0x8067d30ff522ed87d01e75ab75b275a7e9128728`, WETH adapter
  `0x97b2ca1459e2e92466c6cf76b1ac880465478b66`, WBTC adapter
  `0x7d6bb674ec1367a465a11a60e787964d0a2fcb37` (v2 — supersedes the
  block.timestamp-freshness pair `0x651b341e…`/`0x7f767d56…` deployed
  during initial recovery). Recovery order and probing notes are in
  `ops/segment-env.md`.
