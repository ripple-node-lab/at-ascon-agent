// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "./ArbFlashExecutor.sol";
import "./MockERC20.sol";

// Minimal cheatcode surface — forge-std is not vendored in this repo.
interface Vm {
    function prank(address) external;
    function expectRevert() external;
    function expectRevert(bytes calldata) external;
}

// A trivial venue: sells tokenOut at a fixed out-per-in rate, pulling tokenIn
// from the caller — the same pull pattern real venues use, so the executor's
// approve-then-call path is exercised identically.
contract FakePool {
    IERC20 public immutable tokenIn;
    IERC20 public immutable tokenOut;
    // tokenOut per tokenIn, scaled by 1e18: out = amountIn * rate / 1e18.
    uint256 public immutable rate;

    constructor(address _in, address _out, uint256 _rate) {
        tokenIn = IERC20(_in);
        tokenOut = IERC20(_out);
        rate = _rate;
    }

    function swap(uint256 amountIn, uint256 minOut) external returns (uint256) {
        uint256 out = (amountIn * rate) / 1e18;
        require(out >= minOut, "minOut");
        tokenIn.transferFrom(msg.sender, address(this), amountIn);
        tokenOut.transfer(msg.sender, out);
        return out;
    }
}

// Aave V3 Pool flash-loan surface: lends `amount`, invokes executeOperation
// with premium = amount * premiumBps / 1e4, then pulls amount + premium via
// transferFrom — the same collect-after-callback shape the real pool has.
contract MockAavePool {
    IERC20 public immutable usdc;
    uint256 public immutable premiumBps;

    constructor(address _usdc, uint256 _premiumBps) {
        usdc = IERC20(_usdc);
        premiumBps = _premiumBps;
    }

    function flashLoanSimple(
        address receiverAddress,
        address asset,
        uint256 amount,
        bytes calldata params,
        uint16
    ) external {
        uint256 premium = (amount * premiumBps) / 10_000;
        usdc.transfer(receiverAddress, amount);
        // initiator = the receiver, matching how the pool reports it for a
        // contract-initiated loan.
        ArbFlashExecutor(payable(receiverAddress)).executeOperation(
            asset,
            amount,
            premium,
            receiverAddress,
            params
        );
        usdc.transferFrom(receiverAddress, address(this), amount + premium);
    }
}

// A venue that answers a swap by calling executeOperation directly — the
// reentrancy probe: the guard must refuse because msg.sender is not the pool.
contract ReenterPool {
    ArbFlashExecutor public immutable target;

    constructor(address _target) {
        target = ArbFlashExecutor(payable(_target));
    }

    function swap() external {
        target.executeOperation(address(0), 0, 0, address(this), "");
    }
}

contract ArbFlashExecutorTest {
    Vm constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    receive() external payable {}

    function assertEq(uint256 a, uint256 b) internal pure {
        assert(a == b);
    }

    ArbFlashExecutor exec;
    MockAavePool pool;
    MockERC20 usdc;
    MockERC20 weth;
    FakePool poolA; // USDC -> WETH at 3000 USDC/WETH
    FakePool poolB; // WETH -> USDC at 3100 USDC/WETH
    address attacker = address(0xBEEF);
    uint256 amount; // flash principal
    uint256 wethOut;
    uint256 usdcBack;
    uint256 premium;

    function setUp() public {
        usdc = new MockERC20("USD Coin", "USDC", 6);
        weth = new MockERC20("Wrapped Ether", "WETH", 18);
        // 5bps premium, same order of magnitude as Aave's real 5-9bps.
        pool = new MockAavePool(address(usdc), 5);
        exec = new ArbFlashExecutor(address(pool), address(usdc));
        uint256 scale = 1e18;
        poolA = new FakePool(address(usdc), address(weth), (scale * 1e18) / 3000e6);
        poolB = new FakePool(address(weth), address(usdc), (3100e6 * 1e18) / 1e18);
        weth.mint(address(poolA), 1_000e18);
        usdc.mint(address(poolB), 4_000_000e6);
        usdc.mint(address(pool), 10_000_000e6);
        amount = 50_000e6;
        wethOut = (amount * poolA.rate()) / 1e18;
        usdcBack = (wethOut * poolB.rate()) / 1e18;
        premium = (amount * 5) / 10_000;
    }

    function _approveAndSwap(
        MockERC20 token,
        FakePool venue,
        uint256 amountIn
    ) internal pure returns (ArbFlashExecutor.Call[] memory calls) {
        calls = new ArbFlashExecutor.Call[](2);
        calls[0] = ArbFlashExecutor.Call({
            target: address(token),
            data: abi.encodeWithSelector(
                MockERC20.approve.selector,
                address(venue),
                amountIn
            )
        });
        calls[1] = ArbFlashExecutor.Call({
            target: address(venue),
            data: abi.encodeWithSelector(FakePool.swap.selector, amountIn, 0)
        });
    }

    function _profitableCalls()
        internal
        view
        returns (ArbFlashExecutor.Call[] memory calls)
    {
        calls = new ArbFlashExecutor.Call[](4);
        ArbFlashExecutor.Call[] memory legA = _approveAndSwap(usdc, poolA, amount);
        ArbFlashExecutor.Call[] memory legB = _approveAndSwap(weth, poolB, wethOut);
        calls[0] = legA[0];
        calls[1] = legA[1];
        calls[2] = legB[0];
        calls[3] = legB[1];
    }

    function _wethSweep() internal view returns (address[] memory s) {
        s = new address[](1);
        s[0] = address(weth);
    }

    function testOnlyOwnerCanRun() public {
        vm.prank(attacker);
        vm.expectRevert(bytes("not owner"));
        exec.run(
            _profitableCalls(),
            amount,
            address(usdc),
            0,
            _wethSweep()
        );
    }

    function testFlashRoundTripRepaysAndSweepsProfit() public {
        uint256 ownerBefore = usdc.balanceOf(address(this));
        uint256 poolBefore = usdc.balanceOf(address(pool));
        exec.run(
            _profitableCalls(),
            amount,
            address(usdc),
            0,
            _wethSweep()
        );
        // Pool got principal + premium back; owner got the surplus.
        assertEq(usdc.balanceOf(address(pool)), poolBefore + premium);
        assertEq(
            usdc.balanceOf(address(this)),
            ownerBefore + usdcBack - amount - premium
        );
        assert(usdc.balanceOf(address(this)) > ownerBefore);
        // Zero-balance invariant: nothing left behind.
        assertEq(usdc.balanceOf(address(exec)), 0);
        assertEq(weth.balanceOf(address(exec)), 0);
    }

    function testProfitBelowMinProfitPlusPremiumReverts() public {
        // Round trip nets usdcBack - amount - premium ≈ 1633 USDC; a 2000
        // minProfit floor must revert the whole thing.
        vm.expectRevert(bytes("profit"));
        exec.run(
            _profitableCalls(),
            amount,
            address(usdc),
            2_000e6,
            _wethSweep()
        );
    }

    function testCannotCoverPremiumReverts() public {
        // Sell at 2995 USDC/WETH: the trip clears principal but not principal
        // + premium — the assert reverts, the pool keeps nothing.
        FakePool cheapPool = new FakePool(
            address(weth),
            address(usdc),
            (2995e6 * 1e18) / 1e18
        );
        usdc.mint(address(cheapPool), 4_000_000e6);
        ArbFlashExecutor.Call[] memory calls = new ArbFlashExecutor.Call[](4);
        ArbFlashExecutor.Call[] memory legA = _approveAndSwap(usdc, poolA, amount);
        ArbFlashExecutor.Call[] memory legB = _approveAndSwap(weth, cheapPool, wethOut);
        calls[0] = legA[0];
        calls[1] = legA[1];
        calls[2] = legB[0];
        calls[3] = legB[1];
        vm.expectRevert(bytes("profit"));
        exec.run(calls, amount, address(usdc), 0, _wethSweep());
    }

    function testExecuteOperationOnlyFromPool() public {
        // Direct call from anyone but the pool is refused before the initiator check.
        vm.expectRevert(bytes("caller must be Pool"));
        exec.executeOperation(
            address(usdc),
            amount,
            premium,
            address(exec),
            ""
        );
    }

    function testExecuteOperationInitiatorMustBeSelf() public {
        // Called through the pool's callback shape but with a foreign
        // initiator — the decode happens after the guard, so an empty params
        // payload reaches the guard and reverts on it.
        vm.prank(address(pool));
        vm.expectRevert(bytes("initiated elsewhere"));
        exec.executeOperation(
            address(usdc),
            amount,
            premium,
            attacker,
            ""
        );
    }

    function testExecuteOperationWrongAssetReverts() public {
        // A callback for a non-USDC asset is refused even with a self
        // initiator — the contract borrows USDC only.
        vm.prank(address(pool));
        vm.expectRevert(bytes("asset"));
        exec.executeOperation(
            address(weth),
            amount,
            premium,
            address(exec),
            ""
        );
    }

    function testSweepsForeignTokenToOwner() public {
        // A third token minted to the executor mid-run rides the sweep list
        // home — anything left behind would be stranded otherwise.
        MockERC20 dai = new MockERC20("Dai", "DAI", 18);
        ArbFlashExecutor.Call[] memory calls = new ArbFlashExecutor.Call[](5);
        ArbFlashExecutor.Call[] memory legs = _profitableCalls();
        calls[0] = legs[0];
        calls[1] = legs[1];
        calls[2] = legs[2];
        calls[3] = legs[3];
        calls[4] = ArbFlashExecutor.Call({
            target: address(dai),
            data: abi.encodeWithSelector(
                MockERC20.mint.selector,
                address(exec),
                500e18
            )
        });
        address[] memory sweep = new address[](2);
        sweep[0] = address(weth);
        sweep[1] = address(dai);
        exec.run(calls, amount, address(usdc), 0, sweep);
        assertEq(dai.balanceOf(address(this)), 500e18);
        assertEq(dai.balanceOf(address(exec)), 0);
    }

    function testSweepsEthToOwner() public {
        // Stray ETH (selfdestruct residue, WETH unwound elsewhere) must leave
        // with the same run — the zero-balance invariant covers ETH too.
        (bool sent, ) = address(exec).call{value: 1 ether}("");
        assert(sent);
        uint256 ownerEthBefore = address(this).balance;
        exec.run(
            _profitableCalls(),
            amount,
            address(usdc),
            0,
            _wethSweep()
        );
        assertEq(address(exec).balance, 0);
        assertEq(address(this).balance, ownerEthBefore + 1 ether);
    }

    function testInnerCallRevertBubbles() public {
        // A venue revert must surface its own reason (ret is bubbled), not a
        // generic wrapper — operators triage by revert string.
        ArbFlashExecutor.Call[] memory calls = new ArbFlashExecutor.Call[](1);
        calls[0] = ArbFlashExecutor.Call({
            target: address(poolA),
            data: abi.encodeWithSelector(
                FakePool.swap.selector,
                1e6,
                type(uint256).max
            )
        });
        vm.expectRevert(bytes("minOut"));
        exec.run(calls, amount, address(usdc), 0, _wethSweep());
    }

    function testReentrantVenueCallBlocked() public {
        // A venue calling executeOperation itself hits the nonReentrant lock
        // first (set by the in-flight operation) — nested execution is dead
        // regardless of caller.
        ReenterPool trap = new ReenterPool(address(exec));
        ArbFlashExecutor.Call[] memory calls = new ArbFlashExecutor.Call[](1);
        calls[0] = ArbFlashExecutor.Call({
            target: address(trap),
            data: abi.encodeWithSelector(ReenterPool.swap.selector)
        });
        vm.expectRevert(bytes("reentrant"));
        exec.run(calls, amount, address(usdc), 0, _wethSweep());
    }

    function testSecondRunKeepsWorking() public {
        // The nonReentrant lock lives on the callback, not run(): a second
        // flash trip must work — the lock resets after each operation.
        uint256 ownerBefore = usdc.balanceOf(address(this));
        for (uint256 i = 0; i < 2; i++) {
            exec.run(
                _profitableCalls(),
                amount,
                address(usdc),
                0,
                _wethSweep()
            );
        }
        assertEq(usdc.balanceOf(address(exec)), 0);
        assertEq(
            usdc.balanceOf(address(this)),
            ownerBefore + 2 * (usdcBack - amount - premium)
        );
    }

    function testZeroAmountRunReverts() public {
        // Borrowing zero yields owed == premium == 0 and no profit — the
        // profit gate would pass trivially, but the swap legs on a zero
        // principal still run their call list; verify the shape stays safe:
        // pool pulls nothing, owner sweeps nothing borrowed.
        vm.expectRevert();
        // Calls sized for `amount` cannot execute against a 0 loan.
        exec.run(
            _profitableCalls(),
            0,
            address(usdc),
            0,
            _wethSweep()
        );
    }
}
