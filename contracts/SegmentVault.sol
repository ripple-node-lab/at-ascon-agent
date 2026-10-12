// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @title SegmentVault
/// @notice A single-token pooled vault meant to be deployed behind `SegmentVaultProxy`.
///
///         Depositors send `token` and receive shares tracking the pool pro rata. Yield is NOT
///         minted: the vault's operator (or anyone) tops the pool up with `fund()`, which raises
///         every outstanding share's redemption value. A depositor that stays in for a funding
///         round exits with more than they put in.
///
///         The implementation carries no owner and no admin functions: operational rotation is
///         handled at the proxy layer (`upgradeTo`), keeping this contract's surface minimal —
///         nothing here can move funds except a depositor withdrawing their own shares.
contract SegmentVault {
    // Storage layout (proxy-delegatecalled). Do not reorder; successor implementations must
    // preserve this order.
    address public token;
    uint256 public totalShares;
    mapping(address => uint256) public shares;

    event Deposit(address indexed who, uint256 assets, uint256 shares);
    event Withdraw(address indexed who, uint256 assets, uint256 shares);
    event Funded(address indexed from, uint256 amount);

    error AlreadyInitialized();
    error PoolSettled();
    error ZeroAmount();
    error InsufficientShares();
    error TransferFailed();

    /// @notice One-shot initializer (proxy deployments cannot use constructors).
    function initialize(address token_) external {
        if (token != address(0)) revert AlreadyInitialized();
        token = token_;
    }

    /// @notice Deposit `assets` of the vault token; minted shares track the pool pro rata.
    function deposit(uint256 assets) external returns (uint256 minted) {
        if (assets == 0) revert ZeroAmount();
        uint256 bal = IERC20(token).balanceOf(address(this));
        // A pool that ever held shares but is now empty has been settled — new deposits would
        // mint 1:1 against outstanding claims and dilute the existing holders' redemption rate.
        if (bal == 0 && totalShares > 0) revert PoolSettled();
        minted = totalShares == 0
            ? assets
            : (assets * totalShares) / bal;
        if (minted == 0) revert ZeroAmount();
        shares[msg.sender] += minted;
        totalShares += minted;
        _pull(msg.sender, assets);
        emit Deposit(msg.sender, assets, minted);
    }

    /// @notice Burn `sharesToBurn` and receive the pro-rata assets, including accrued yield.
    function withdraw(uint256 sharesToBurn) external returns (uint256 assets) {
        if (sharesToBurn == 0) revert ZeroAmount();
        uint256 owned = shares[msg.sender];
        if (sharesToBurn > owned) revert InsufficientShares();
        uint256 bal = IERC20(token).balanceOf(address(this));
        assets = (sharesToBurn * bal) / totalShares;
        shares[msg.sender] = owned - sharesToBurn;
        totalShares -= sharesToBurn;
        _push(msg.sender, assets);
        emit Withdraw(msg.sender, assets, sharesToBurn);
    }

    /// @notice Withdraw everything the caller holds. Convenience for an exit at the bell.
    function withdrawAll() external returns (uint256 assets) {
        uint256 owned = shares[msg.sender];
        if (owned == 0) revert ZeroAmount();
        uint256 bal = IERC20(token).balanceOf(address(this));
        assets = (owned * bal) / totalShares;
        shares[msg.sender] = 0;
        totalShares -= owned;
        _push(msg.sender, assets);
        emit Withdraw(msg.sender, assets, owned);
    }

    /// @notice Add `amount` of the vault token to the pool, raising every share's value.
    ///         Open to anyone: third parties can sponsor the vault the same way the operator does.
    function fund(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        _pull(msg.sender, amount);
        emit Funded(msg.sender, amount);
    }

    /// @notice Current redemption value of `who`'s shares, in vault-token units.
    function valueOf(address who) external view returns (uint256) {
        if (totalShares == 0) return 0;
        return (shares[who] * IERC20(token).balanceOf(address(this))) / totalShares;
    }

    function _pull(address from, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20.transferFrom.selector, from, address(this), amount)
        );
        if (!ok || (data.length > 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    function _push(address to, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20.transfer.selector, to, amount)
        );
        if (!ok || (data.length > 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }
}
