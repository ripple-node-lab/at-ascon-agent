// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "./SegmentVaultProxy.sol";
import "./SegmentVaultV2.sol";

/// @title SegmentOperator
/// @notice Operator-side admin contract for the SegmentVault deployment. Holds the proxy's
///         admin role so that a segment-boundary rotation — retargeting the implementation and
///         consolidating the pool for the next deployment — executes as one transaction
///         instead of a sequence the operator has to babysit. `msg.sender` inside the proxy's
///         `upgradeTo` check is this contract, and inside `rebalance` it is this contract too
///         (delegatecall preserves the original caller), so V2's ADMIN must be baked to this
///         address when the successor implementation is deployed.
contract SegmentOperator {
    address public immutable OWNER;
    SegmentVaultProxy public proxy;

    event ProxyDeployed(address indexed proxy);
    event Rotated(address indexed implementation);

    error OnlyOwner();
    error NoProxy();

    constructor() {
        OWNER = msg.sender;
    }

    /// @notice Deploy the vault proxy with this contract as its (immutable) admin.
    ///         `initData` is forwarded to the proxy constructor, which delegatecalls it
    ///         atomically with deployment.
    function deployProxy(address implementation_, bytes memory initData) external returns (address) {
        if (msg.sender != OWNER) revert OnlyOwner();
        proxy = new SegmentVaultProxy(implementation_, initData);
        emit ProxyDeployed(address(proxy));
        return address(proxy);
    }

    /// @notice Rotate to a successor implementation and consolidate the pool in one call.
    ///         The successor's ADMIN must be this contract (see contract natspec).
    function rotate(address implementation_) external {
        if (msg.sender != OWNER) revert OnlyOwner();
        if (address(proxy) == address(0)) revert NoProxy();
        proxy.upgradeTo(implementation_);
        SegmentVaultV2(address(proxy)).rebalance();
        emit Rotated(implementation_);
    }
}
