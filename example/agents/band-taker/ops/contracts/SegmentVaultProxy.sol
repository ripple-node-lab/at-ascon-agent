// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

/// @title SegmentVaultProxy
/// @notice Minimal ERC-1967 proxy. All calls delegate to `implementation()` except `upgradeTo`,
///         which only the immutable admin can call. Upgradeability is the standard operational
///         mechanism for rotating vault logic across segments without migrating depositor state —
///         shares and balances live in this contract's storage, so an upgrade keeps every
///         depositor whole by construction.
///
///         The admin is baked in at deploy time; there is no transferOwnership/renounce surface.
contract SegmentVaultProxy {
    /// @dev ERC-1967 implementation slot: bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1)
    bytes32 internal constant _IMPL_SLOT =
        0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    address public immutable admin;

    event Upgraded(address indexed implementation);

    error OnlyAdmin();
    error InvalidImplementation();
    error DelegateFailed();

    constructor(address implementation_, bytes memory initData) {
        if (implementation_.code.length == 0) revert InvalidImplementation();
        admin = msg.sender;
        _setImpl(implementation_);
        if (initData.length > 0) {
            (bool ok, ) = implementation_.delegatecall(initData);
            if (!ok) revert DelegateFailed();
        }
    }

    /// @notice Point the proxy at a new implementation. Admin-only.
    function upgradeTo(address implementation_) external {
        if (msg.sender != admin) revert OnlyAdmin();
        if (implementation_.code.length == 0) revert InvalidImplementation();
        _setImpl(implementation_);
        emit Upgraded(implementation_);
    }

    function implementation() public view returns (address impl) {
        assembly {
            impl := sload(_IMPL_SLOT)
        }
    }

    function _setImpl(address impl) internal {
        assembly {
            sstore(_IMPL_SLOT, impl)
        }
    }

    fallback() external {
        address impl = implementation();
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), impl, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            if iszero(ok) { revert(0, returndatasize()) }
            return(0, returndatasize())
        }
    }
}
