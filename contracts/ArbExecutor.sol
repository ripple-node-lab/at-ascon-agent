// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

// ArbExecutor: cross-venue arbitrage as a single transaction.
//
// The sequential alternative (swap USDC->base on venue A, swap base->USDC on venue B) takes two
// agent transactions across as many blocks; between them the band can close and the second leg is
// left holding base inventory at whatever the market does next. This contract runs the whole round
// trip inside one call:
//
//   transferFrom(owner, USDC) -> approve venue A -> swap USDC->base -> approve venue B ->
//   swap base->USDC -> assert profit -> sweep everything back to owner.
//
// The call list itself is generic on purpose: the runner computes venues, amounts and slippage
// bounds off-chain (quoterV2 / get_dy / BalancerQueries) and the contract only executes them in
// order. No AMM math lives here.
//
// Properties a multi-tx loop cannot have:
//   - `minProfit` is enforced atomically on the profit token's balance delta, so a window that
//     closed since the quote reverts the whole transaction instead of realizing a loss — a failed
//     attempt costs only gas.
//   - the contract holds nothing between calls: profitToken plus every token the runner lists in
//     `sweepTokens` (and any ETH) is returned to the owner inside the same transaction, so the
//     end-of-run valuation rule (assets a scorer cannot see are worth 0) is satisfied by
//     construction and a stale allowance can never be exercised against a balance — there is none.
//
// Capital comes from the owner EOA: `pullToken`/`pullAmount` is an explicit transferFrom the
// contract makes before measuring the balance, so the pulled principal never counts as profit.
// The owner approves the executor once; putting the pull inside `calls` instead would mix the
// principal into the profit delta and would have to be netted out of `minProfit` by hand.

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

contract ArbExecutor {
    struct Call {
        address target;
        bytes data;
    }

    address public immutable owner;
    uint256 private locked = 1;

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    modifier nonReentrant() {
        require(locked == 1, "reentrant");
        locked = 2;
        _;
        locked = 1;
    }

    constructor() {
        owner = msg.sender;
    }

    // `calls` runs verbatim and in order; a reverting leg reverts the whole transaction with the
    // venue's own reason. `before` is measured after the pull, so profit = what the calls added on
    // top of the principal. `profitToken` is always swept; `sweepTokens` names any other token the
    // path can leave behind (the intermediate base asset).
    function execute(
        Call[] calldata calls,
        address pullToken,
        uint256 pullAmount,
        address profitToken,
        uint256 minProfit,
        address[] calldata sweepTokens
    ) external onlyOwner nonReentrant {
        if (pullAmount > 0) {
            _safeTransferFrom(pullToken, owner, address(this), pullAmount);
        }

        uint256 before = IERC20(profitToken).balanceOf(address(this));
        for (uint256 i = 0; i < calls.length; i++) {
            (bool ok, bytes memory ret) = calls[i].target.call(calls[i].data);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
        require(
            IERC20(profitToken).balanceOf(address(this)) >= before + minProfit,
            "profit"
        );

        _sweep(profitToken);
        for (uint256 i = 0; i < sweepTokens.length; i++) {
            _sweep(sweepTokens[i]);
        }
        if (address(this).balance > 0) {
            (bool ok, ) = owner.call{value: address(this).balance}("");
            require(ok, "eth sweep");
        }
    }

    // Tokens (and stray ETH) arriving outside execute sit inert until the next run sweeps them.
    receive() external payable {}

    function _sweep(address token) internal {
        uint256 bal = IERC20(token).balanceOf(address(this));
        if (bal > 0) _safeTransfer(token, owner, bal);
    }

    function _safeTransfer(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = token.call(
            abi.encodeWithSelector(IERC20.transfer.selector, to, amount)
        );
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "transfer");
    }

    function _safeTransferFrom(
        address token,
        address from,
        address to,
        uint256 amount
    ) internal {
        (bool ok, bytes memory ret) = token.call(
            abi.encodeWithSelector(
                IERC20.transferFrom.selector,
                from,
                to,
                amount
            )
        );
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "transferFrom");
    }
}
