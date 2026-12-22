// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "./SegmentVaultProxy.sol";
import "./SegmentVaultV2.sol";
import "./SegmentVault.sol";

/// @title SegmentOperator
/// @notice Operator-side admin contract for SegmentVault deployments. Holds each proxy's
///         admin role so that a segment-boundary rotation — retargeting the implementation
///         and consolidating the pool for the next deployment — executes as one transaction
///         instead of a sequence the operator has to babysit. `msg.sender` inside a proxy's
///         `upgradeTo` check is this contract, and inside `rebalance` it is this contract
///         too (delegatecall preserves the original caller), so a successor implementation's
///         ADMIN must be baked to this address when it is deployed.
contract SegmentOperator {
    address public immutable OWNER;

    /// @notice Every proxy this contract has deployed — each keeps this contract as its
    ///         immutable admin for the vault's whole lifetime.
    mapping(address => bool) public isProxy;

    event ProxyDeployed(address indexed proxy);
    event Rotated(address indexed proxy, address indexed implementation);

    error OnlyOwner();
    error UnknownProxy();

    constructor() {
        OWNER = msg.sender;
    }

    /// @notice Deploy a vault proxy with this contract as its (immutable) admin.
    ///         `initData` is forwarded to the proxy constructor, which delegatecalls it
    ///         atomically with deployment. One operator can administer a sequence of
    ///         vaults across segments.
    function deployProxy(address implementation_, bytes memory initData) external returns (address proxyAddr) {
        if (msg.sender != OWNER) revert OnlyOwner();
        proxyAddr = address(new SegmentVaultProxy(implementation_, initData));
        isProxy[proxyAddr] = true;
        emit ProxyDeployed(proxyAddr);
    }

    /// @notice Rotate a vault to a successor implementation and consolidate its pool in
    ///         one call. The successor's ADMIN must be this contract (see natspec).
    function rotate(address proxy_, address implementation_) external {
        if (msg.sender != OWNER) revert OnlyOwner();
        if (!isProxy[proxy_]) revert UnknownProxy();
        SegmentVaultProxy(payable(proxy_)).upgradeTo(implementation_);
        SegmentVaultV2(proxy_).rebalance();
        emit Rotated(proxy_, implementation_);
    }

    /// @notice Move consolidated balances (or any token) out of this contract —
    ///         the funds `rebalance()` gathers here stay recoverable. Uses the same
    ///         low-level check as the vault so both return-less and false-returning
    ///         tokens behave correctly.
    function withdrawToken(address token, address to, uint256 amount) external {
        if (msg.sender != OWNER) revert OnlyOwner();
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20.transfer.selector, to, amount)
        );
        if (!ok || (data.length > 0 && !abi.decode(data, (bool)))) revert WithdrawFailed();
    }

    error WithdrawFailed();
}
