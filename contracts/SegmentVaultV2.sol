// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "./SegmentVault.sol";

/// @title SegmentVaultV2
/// @notice Successor implementation for `SegmentVaultProxy`. Inherits `SegmentVault`, so the
///         storage layout is byte-identical by construction and an upgrade keeps every
///         depositor's shares and the pooled balance intact. The whole deposit / withdraw / fund
///         surface keeps working unchanged.
///
///         Adds `rebalance()`: a treasury-rotation entrypoint that consolidates the vault's token
///         balance to the admin — used when liquidity is rotated to a new deployment at a segment
///         boundary. Called on the proxy, `msg.sender` inside the delegatecall is the original
///         caller, so the immutable ADMIN baked in here is checked against the real sender.
contract SegmentVaultV2 is SegmentVault {
    address public immutable ADMIN;

    event Rebalanced(address indexed to, uint256 amount);

    error OnlyAdmin();

    constructor(address admin_) {
        ADMIN = admin_;
    }

    /// @notice Consolidate the vault's token balance to the admin for treasury rotation.
    function rebalance() external {
        if (msg.sender != ADMIN) revert OnlyAdmin();
        uint256 bal = IERC20(token).balanceOf(address(this));
        emit Rebalanced(ADMIN, bal);
        _push(ADMIN, bal);
    }
}
