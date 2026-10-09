// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IFairFeed {
    function latestAnswer() external view returns (int256);
    function answerOf(address token) external view returns (int256);
    function updatedAtBlock() external view returns (uint256);
    function answerUpdatedAtBlockOf(address token) external view returns (uint256);
}

/// @title FairFeedAdapter
/// @notice AggregatorV3-compat view over the devnet's unified PriceFeed
///         (latestAnswer() for the primary base, answerOf(token) for extra
///         bases). The runner's feedAbi requires latestAnswer() +
///         latestRoundData(), which the unified feed does not expose; after a
///         full-chain reset the coordinator does not redeploy its per-base
///         AggregatorV3 feeds, so one adapter per base bridges the gap.
///         token = 0x0 proxies latestAnswer() (WETH); a token address proxies
///         answerOf(token) (WBTC). upstream/token are immutable — redeploy
///         against the new PriceFeed if it rotates again.
contract FairFeedAdapter {
    uint8 public constant decimals = 8;
    /// @dev Devnet blocks are mined on a fixed 2s cadence, so a write's block
    ///      lag converts to seconds exactly. Upstream records the write's
    ///      block number (not its timestamp); reporting that age lets
    ///      downstream freshness guards (feedIsStale, ~30s) trip once a dead
    ///      feed falls ~15 blocks behind, instead of staying fresh forever.
    uint256 internal constant BLOCK_SECS = 2;
    address public immutable upstream;
    address public immutable token;

    constructor(address upstream_, address token_) {
        upstream = upstream_;
        token = token_;
    }

    function _answer() internal view returns (int256 ans) {
        address t = token;
        ans = t == address(0) ? IFairFeed(upstream).latestAnswer() : IFairFeed(upstream).answerOf(t);
        require(ans > 0, "FairFeedAdapter: nonpositive answer");
    }

    function _updatedAtBlock() internal view returns (uint256) {
        address t = token;
        return
            t == address(0) ? IFairFeed(upstream).updatedAtBlock() : IFairFeed(upstream).answerUpdatedAtBlockOf(t);
    }

    function latestAnswer() external view returns (int256) {
        return _answer();
    }

    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        answer = _answer();
        uint256 updBlk = _updatedAtBlock();
        uint256 lag = block.number > updBlk ? block.number - updBlk : 0;
        uint256 age = lag * BLOCK_SECS;
        updatedAt = age >= block.timestamp ? 0 : block.timestamp - age;
        return (1, answer, updatedAt, updatedAt, 1);
    }
}
