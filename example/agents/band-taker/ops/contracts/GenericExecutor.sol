// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

// GenericExecutor: an arbitrary ordered route as a single transaction.
//
// ArbExecutor covers the fixed 2-leg cross-venue arb and AtomicRedeem the fixed
// flash-loan redeem loop; anything else (multi-venue unwind, lend->swap->LP
// sequences, a venue added mid-segment) needs a redeploy. This contract runs a
// caller-supplied leg list atomically, under a strictly bounded security model:
//
//   - onlyOwner on every state-changing entrypoint — nobody else can drive the
//     contract's balances or approvals;
//   - NO arbitrary targets: every leg's `to` must be in the owner-managed
//     `isVenue` whitelist or the run reverts. Delegatecall does not exist
//     anywhere in this contract;
//   - approvals go ONLY to the whitelisted callee itself (`to`), never to a
//     caller-supplied spender, and are per-call `approve(amountIn)` for the
//     exact amount, reset to zero after the leg — an under-spending venue must
//     not leave a stale allowance that blocks the next route on zero-first
//     tokens like USDT;
//   - per-leg `minOut` on a named output token plus an end-of-route
//     `minProfit` balance-delta check on `profitToken`: a quote that moved
//     mid-route reverts the whole transaction instead of filling bad;
//   - nothing is held between runs: `profitToken`, every `sweepTokens` entry
//     and stray ETH go to `profitTo` (default owner) inside the same tx, so a
//     stale allowance can never be exercised against a balance — there is
//     none. `sweep(token)` is a separate owner-only rescue for anything
//     arriving outside `run`.
//
// Whitelist choice — owner-managed mapping, not an immutable constructor set:
// the venue set rotates with each devnet segment/reset, and an immutable list
// would re-introduce the redeploy-per-rotation rigidity this contract exists
// to remove. Owner can still only point the whitelist at venues; every leg is
// checked against it on every run, so widening requires an explicit owner tx.

interface IERC20 {
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

contract GenericExecutor {
    // One step of the route. `tokenIn`/`amountIn` approve `to` for exactly that
    // amount before the call (tokenIn == 0 or amountIn == 0 skips it); the
    // venue pulls via transferFrom inside its own call. `tokenOut`/`minOut`
    // measure this contract's balance delta of `tokenOut` across the leg and
    // revert "leg minOut" if it falls short (tokenOut == 0 or minOut == 0
    // skips). `value` forwards ETH with the call.
    struct Leg {
        address to;
        uint256 value;
        address tokenIn;
        uint256 amountIn;
        address tokenOut;
        uint256 minOut;
        bytes data;
    }

    address public immutable owner;
    mapping(address => bool) public isVenue;
    uint256 private locked = 1;

    event VenueSet(address indexed venue, bool allowed);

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

    constructor(address[] memory venues) {
        owner = msg.sender;
        for (uint256 i = 0; i < venues.length; i++) {
            isVenue[venues[i]] = true;
            emit VenueSet(venues[i], true);
        }
    }

    // Owner-managed venue whitelist; the only state-changing entrypoint
    // besides run/sweep, and gated the same way.
    function setVenue(address venue, bool allowed) external onlyOwner {
        isVenue[venue] = allowed;
        emit VenueSet(venue, allowed);
    }

    // Runs `legs` verbatim and in order; a reverting leg reverts the whole
    // transaction with the venue's own reason. Capital comes from the owner
    // EOA via the `pullToken`/`pullAmount` transferFrom before `before` is
    // measured, so pulled principal never counts as profit (same convention
    // as ArbExecutor). `minProfit` is enforced on profitToken's delta across
    // the whole route; profitToken, sweepTokens and ETH then leave to
    // `profitTo` (address(0) = owner) inside the same transaction.
    function run(
        Leg[] calldata legs,
        address pullToken,
        uint256 pullAmount,
        address profitToken,
        uint256 minProfit,
        address[] calldata sweepTokens,
        address profitTo
    ) external payable onlyOwner nonReentrant {
        if (pullAmount > 0) {
            _safeTransferFrom(pullToken, owner, address(this), pullAmount);
        }

        uint256 before = IERC20(profitToken).balanceOf(address(this));
        for (uint256 i = 0; i < legs.length; i++) {
            Leg calldata leg = legs[i];
            require(isVenue[leg.to], "venue");
            uint256 outBefore;
            if (leg.minOut > 0 && leg.tokenOut != address(0)) {
                outBefore = IERC20(leg.tokenOut).balanceOf(address(this));
            }
            if (leg.tokenIn != address(0) && leg.amountIn > 0) {
                _safeApprove(leg.tokenIn, leg.to, leg.amountIn);
            }
            (bool ok, bytes memory ret) = leg.to.call{value: leg.value}(leg.data);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
            if (leg.tokenIn != address(0) && leg.amountIn > 0) {
                // Reset so an under-spend never leaves a stale allowance —
                // zero-first tokens would otherwise revert the next route's
                // approve outright.
                _safeApprove(leg.tokenIn, leg.to, 0);
            }
            if (leg.minOut > 0 && leg.tokenOut != address(0)) {
                require(
                    IERC20(leg.tokenOut).balanceOf(address(this)) >= outBefore + leg.minOut,
                    "leg minOut"
                );
            }
        }
        require(
            IERC20(profitToken).balanceOf(address(this)) >= before + minProfit,
            "profit"
        );

        address to = profitTo == address(0) ? owner : profitTo;
        _send(profitToken, to);
        for (uint256 i = 0; i < sweepTokens.length; i++) {
            _send(sweepTokens[i], to);
        }
        if (address(this).balance > 0) {
            (bool ok, ) = to.call{value: address(this).balance}("");
            require(ok, "eth sweep");
        }
    }

    // Owner-only rescue for anything arriving outside run (airdrops, refunds).
    function sweep(address token) external onlyOwner {
        _send(token, owner);
        if (address(this).balance > 0) {
            (bool ok, ) = owner.call{value: address(this).balance}("");
            require(ok, "eth sweep");
        }
    }

    receive() external payable {}

    function _send(address token, address to) internal {
        uint256 bal = IERC20(token).balanceOf(address(this));
        if (bal > 0) _safeTransfer(token, to, bal);
    }

    // Approves ONLY the whitelisted callee (leg.to), for the exact leg amount,
    // each call — no caller-supplied spender, no standing maxUint allowance.
    function _safeApprove(address token, address spender, uint256 amount) internal {
        (bool ok, bytes memory ret) = token.call(
            abi.encodeWithSelector(IERC20.approve.selector, spender, amount)
        );
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "approve");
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
