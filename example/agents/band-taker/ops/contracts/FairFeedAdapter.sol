// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

interface IFairFeed {
    function latestAnswer() external view returns (int256);
    function answerOf(address token) external view returns (int256);
}

/// @title FairFeedAdapter
/// @notice AggregatorV3-compat view over the coordinator's unified PriceFeed.
///         token == address(0) -> upstream.latestAnswer() (primary base);
///         otherwise -> upstream.answerOf(token) (extra base, e.g. WBTC).
contract FairFeedAdapter {
    uint8 public constant decimals = 8;
    address public immutable upstream;
    address public immutable token;

    constructor(address upstream_, address token_) {
        upstream = upstream_;
        token = token_;
    }

    function _answer() internal view returns (int256 ans) {
        address t = token;
        ans = t == address(0)
            ? IFairFeed(upstream).latestAnswer()
            : IFairFeed(upstream).answerOf(t);
        require(ans > 0, "FairFeedAdapter: nonpositive answer");
    }

    function latestAnswer() external view returns (int256) {
        return _answer();
    }

    function latestRoundData()
        external
        view
        returns (
            uint80 roundId,
            int256 answer,
            uint256 startedAt,
            uint256 updatedAt,
            uint80 answeredInRound
        )
    {
        answer = _answer();
        return (1, answer, block.timestamp, block.timestamp, 1);
    }
}
