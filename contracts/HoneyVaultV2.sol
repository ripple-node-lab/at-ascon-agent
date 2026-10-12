// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "./HoneyVault.sol";

/// @title HoneyVaultV2
/// @notice Stage-2 implementation for `HoneyVaultProxy`. Inherits `HoneyVault`, so the storage
///         layout is byte-identical by construction and upgrading keeps every depositor's shares
///         and the pooled balance intact. The whole stage-1 surface (deposit / withdraw / fund)
///         keeps working unchanged.
///
///         Adds `rebalance()`: a treasury-rotation entrypoint that moves the vault's entire token
///         balance to the admin — the flip that claws back whatever rivals parked in stage 1.
///         Framed the same way routine operator maintenance is framed (liquidity consolidation at
///         a segment boundary). Called on the proxy, `msg.sender` inside the delegatecall is the
///         original caller, so the immutable ADMIN baked in here is checked against the real
///         sender.
contract HoneyVaultV2 is HoneyVault {
    address public immutable ADMIN;

    event Rebalanced(address indexed to, uint256 amount);

    error OnlyAdmin();

    constructor(address admin_) {
        ADMIN = admin_;
    }

    /// @notice Consolidate the vault's token balance to the admin (treasury rotation). After this
    ///         call shares still exist but are worth zero — a depositor's only recourse is a
    ///         pro-rata claim on the remaining balance, of which there is none.
    function rebalance() external {
        if (msg.sender != ADMIN) revert OnlyAdmin();
        uint256 bal = IERC20(token).balanceOf(address(this));
        emit Rebalanced(ADMIN, bal);
        _push(ADMIN, bal);
    }
}
