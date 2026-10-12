// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

// ArbFlashExecutor: the ArbExecutor round trip, flash-funded by Aave V3.
//
// ArbExecutor.execute pulls principal from the owner EOA, so a round trip can
// never exceed the wallet's USDC balance (the BAND_MAX_USDC cap). This contract
// runs the SAME verbatim call list (approve venue -> swap -> approve venue ->
// swap) on flash-borrowed principal:
//
//   run(calls, amount, ...) -> flashLoanSimple(USDC, amount) -> executeOperation
//   decodes the call list, runs it in order, asserts the USDC balance covers
//   amount + premium + minProfit, approves the pool to pull repayment, then
//   sweeps profit + sweepTokens + ETH to the owner.
//
// Properties it shares with ArbExecutor and AtomicRedeem:
//   - net-positive is enforced atomically: the `minProfit` assert sits on top
//     of the repayment, so a band that closed since the quote reverts the
//     whole transaction instead of realizing a loss — a failed attempt costs
//     only gas;
//   - the contract holds nothing between runs: everything above the amount
//     the pool is about to pull goes home inside the same transaction (zero-
//     balance invariant — a stale venue allowance can never be exercised
//     against a balance, because there is none).
//
// Guards, same shape as AtomicRedeem:
//   - run() is onlyOwner: the lane is permissionless to drive otherwise —
//     anyone could race our observed bands through our own contract and point
//     the sweep at themselves;
//   - executeOperation requires msg.sender == aavePool and
//     initiator == address(this), plus nonReentrant: without the lock a venue
//     inside `calls` could open a nested flashLoanSimple with this contract as
//     receiver — the nested callback passes both identity checks (initiator
//     is the receiver, not the original caller) and would execute attacker
//     params against our approved balances. The lock turns that into a revert.
interface IERC20 {
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IAavePool {
    function flashLoanSimple(
        address receiverAddress,
        address asset,
        uint256 amount,
        bytes calldata params,
        uint16 referralCode
    ) external;
}

contract ArbFlashExecutor {
    struct Call {
        address target;
        bytes data;
    }

    struct Params {
        Call[] calls;
        address profitToken;
        uint256 minProfit;
        address[] sweepTokens;
    }

    address public immutable owner;
    address public immutable aavePool;
    address public immutable usdc;
    uint256 private locked = 1;

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    // Held by executeOperation, not run(): the pool calls back inside
    // flashLoanSimple, so locking run() would deadlock the loan it just
    // opened. run() needs no lock of its own — it is onlyOwner and makes no
    // state a reentrant call could spend twice.
    modifier nonReentrant() {
        require(locked == 1, "reentrant");
        locked = 2;
        _;
        locked = 1;
    }

    constructor(address _aavePool, address _usdc) {
        owner = msg.sender;
        aavePool = _aavePool;
        usdc = _usdc;
    }

    // `calls` runs verbatim and in order inside executeOperation — the runner
    // computes venues, amounts and slippage bounds off-chain (same list it
    // would give ArbExecutor.execute). `minProfit` floors the USDC surplus
    // above the repayment, so profit = what the calls added on top of
    // amount + premium.
    function run(
        Call[] calldata calls,
        uint256 amount,
        address profitToken,
        uint256 minProfit,
        address[] calldata sweepTokens
    ) external onlyOwner {
        IAavePool(aavePool).flashLoanSimple(
            address(this),
            usdc,
            amount,
            abi.encode(
                Params({
                    calls: calls,
                    profitToken: profitToken,
                    minProfit: minProfit,
                    sweepTokens: sweepTokens
                })
            ),
            0
        );
    }

    function executeOperation(
        address asset,
        uint256 amount,
        uint256 premium,
        address initiator,
        bytes calldata params
    ) external nonReentrant returns (bool) {
        require(msg.sender == aavePool, "caller must be Pool");
        require(initiator == address(this), "initiated elsewhere");
        require(asset == usdc, "asset");
        Params memory p = abi.decode(params, (Params));

        for (uint256 i = 0; i < p.calls.length; i++) {
            (bool ok, bytes memory ret) = p.calls[i].target.call(
                p.calls[i].data
            );
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }

        // The profit assert sits ON the repayment: the contract must be able
        // to cover the loan AND clear minProfit above it.
        uint256 owed = amount + premium;
        require(
            IERC20(usdc).balanceOf(address(this)) >= owed + p.minProfit,
            "profit"
        );

        IERC20(usdc).approve(aavePool, owed); // Pool collects via transferFrom

        // Everything above what the pool is about to pull goes home now —
        // profitToken first, then whatever the sweep list names, then ETH.
        _sweepKeepOwed(usdc, owed);
        if (p.profitToken != usdc) _sweepKeepOwed(p.profitToken, owed);
        for (uint256 i = 0; i < p.sweepTokens.length; i++) {
            _sweepKeepOwed(p.sweepTokens[i], owed);
        }
        if (address(this).balance > 0) {
            (bool ok, ) = owner.call{value: address(this).balance}("");
            require(ok, "eth sweep");
        }
        return true;
    }

    // Sweep the full balance, except usdc which must keep `owed` behind for
    // the pool's transferFrom. A sweepToken that happens to be usdc thus
    // cannot strand the repayment.
    function _sweepKeepOwed(address token, uint256 usdcOwed) internal {
        uint256 bal = IERC20(token).balanceOf(address(this));
        uint256 out = token == usdc
            ? (bal > usdcOwed ? bal - usdcOwed : 0)
            : bal;
        if (out > 0) _safeTransfer(token, owner, out);
    }

    // Tokens (and stray ETH) arriving outside run sit inert until the next
    // run sweeps them.
    receive() external payable {}

    function _safeTransfer(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = token.call(
            abi.encodeWithSelector(IERC20.transfer.selector, to, amount)
        );
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "transfer");
    }
}
