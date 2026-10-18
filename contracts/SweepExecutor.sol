// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

// SweepExecutor: always-on multi-venue arbitrage with a successful-noop
// fallback — ArbExecutor's atomicity, minus the revert.
//
// ArbExecutor reverts when the route or its minProfit assert fails: the whole
// attempt rolls back and the sender pays only gas, but the tx lands as a
// receipt-status revert. For a lane that wants to fire near every block —
// the shape the top competitors' dedicated executors run (thousands of sends,
// zero reverts) — every stale quote would burn a revert-streak and surface as
// a failed tx. This contract moves the same route + profit check INSIDE an
// external self-call so try/catch restores atomicity for free:
//
//   execute -> this.attempt(pull + calls + profit assert)
//     success: sweep principal + profit + route tokens home, emit Executed
//     failure (leg revert, venue minOut, missing allowance, below-floor
//       profit — anything): the attempt's state changes roll back with it,
//       the tx still lands as status=success, emit Noop. A noop costs only
//       the gas the failed attempt consumed; the owner's principal never
//       moved because the pull lives inside attempt too.
//
// The call list is generic on purpose, exactly like ArbExecutor: the runner
// computes venues, amounts and slippage bounds off-chain (quoterV2 / get_dy /
// BalancerQueries, plus a pre-send simulate of execute() itself — the ok flag
// below is returned there) and the contract only executes in order. No AMM
// math lives here.
//
// Properties carried over from ArbExecutor:
//   - `minProfit` is enforced atomically on the profit token's balance delta:
//     a window that closed since the quote lands as a noop instead of
//     realizing a loss (same protection, different receipt status).
//   - the contract holds nothing between calls: profitToken plus every token
//     the runner lists in `sweepTokens` (and any ETH) returns to the owner
//     inside the same transaction — on success AND on noop — so a stale
//     allowance can never be exercised against a balance; there is none.
//   - `pullToken`/`pullAmount` is an explicit transferFrom before `before` is
//     measured, so pulled principal never counts as profit. It lives INSIDE
//     attempt, so a noop rolls it back too and never even touches the
//     owner's balance.
//
// The lane is designed to run on its own EOA + its own executor instance —
// nonce and revert domains stay disjoint from the ArbExecutor lanes.

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

contract SweepExecutor {
    struct Call {
        address target;
        bytes data;
    }

    address public immutable owner;
    uint256 private locked = 1;

    // Executed is the profitable-run breadcrumb; Noop the cheap-null one.
    // Receipts cannot carry the return value, so the runner reads the landed
    // outcome from these logs (and its own pre-send simulate for the flag).
    event Executed(address indexed profitToken, uint256 profit);
    event Noop();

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

    // Runs one candidate route. `calls` executes verbatim and in order inside
    // attempt(); any failure there (including the `before + minProfit` floor)
    // is caught here and the call ends as a successful noop — the attempt's
    // state rolled back, so nothing moved but the gas.
    //
    // Returns (ok, profit): ok = the route executed and cleared the floor,
    // profit = the profitToken delta the route added on top of the pull. The
    // pre-send simulateContract reads exactly these values to gate dispatch.
    function execute(
        Call[] calldata calls,
        address pullToken,
        uint256 pullAmount,
        address profitToken,
        uint256 minProfit,
        address[] calldata sweepTokens
    ) external onlyOwner nonReentrant returns (bool ok, uint256 profit) {
        try
            this.attempt(
                pullToken,
                pullAmount,
                calls,
                profitToken,
                minProfit
            )
        returns (uint256 p) {
            ok = true;
            profit = p;
            emit Executed(profitToken, p);
        } catch {
            emit Noop();
        }

        // Whatever sits here goes home in both outcomes: on success the
        // principal + profit + route intermediates; on a noop only stray
        // balances pushed to the contract between runs (the attempt's
        // rollback already returned the pull and undid every leg).
        _sweep(profitToken);
        for (uint256 i = 0; i < sweepTokens.length; i++) {
            _sweep(sweepTokens[i]);
        }
        if (address(this).balance > 0) {
            (bool sent, ) = owner.call{value: address(this).balance}("");
            require(sent, "eth sweep");
        }
    }

    // The atomic unit. External so execute()'s try/catch gets a revert
    // boundary: a revert here rolls back the pull, every leg, and every
    // approval the calls made — the caller's catch then sweeps dust and ends
    // successfully. Self-call only; nothing else may drive it.
    function attempt(
        address pullToken,
        uint256 pullAmount,
        Call[] calldata calls,
        address profitToken,
        uint256 minProfit
    ) external returns (uint256 profit) {
        require(msg.sender == address(this), "self");
        if (pullAmount > 0) {
            _safeTransferFrom(pullToken, owner, address(this), pullAmount);
        }
        // `before` is measured after the pull, so profit = what the calls
        // added on top of the principal (ArbExecutor convention).
        uint256 before = IERC20(profitToken).balanceOf(address(this));
        for (uint256 i = 0; i < calls.length; i++) {
            (bool ok, bytes memory ret) = calls[i].target.call(calls[i].data);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
        uint256 post = IERC20(profitToken).balanceOf(address(this));
        require(post >= before + minProfit, "profit");
        return post - before;
    }

    // Tokens (and stray ETH) arriving outside execute sit inert until the
    // next run sweeps them — zero-balance invariant preserved by the sweep
    // calls above on every invocation.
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
