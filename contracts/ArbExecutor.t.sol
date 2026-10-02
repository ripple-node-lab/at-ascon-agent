// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "./ArbExecutor.sol";
import "./MockERC20.sol";

// Minimal cheatcode surface — forge-std is not vendored in this repo.
interface Vm {
    function prank(address) external;
    function expectRevert() external;
    function expectRevert(bytes calldata) external;
}

// A trivial venue: sells tokenOut at a fixed out-per-in rate, pulling tokenIn from the caller.
// Real venues (v3 router, twocrypto, balancer vault) pull the input the same way, so the executor
// path — approve then call — is exercised identically.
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

// A hostile "venue" that tries to reenter execute() mid-swap. The nested call is
// blocked by onlyOwner (the venue is not the owner) before the lock even matters.
contract RogueVenue {
    ArbExecutor exec;

    constructor(ArbExecutor _exec) {
        exec = _exec;
    }

    function pwn() external {
        exec.execute(
            new ArbExecutor.Call[](0),
            address(0),
            0,
            address(0),
            0,
            new address[](0)
        );
    }
}

contract ArbExecutorTest {
    Vm constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    receive() external payable {}

    function assertEq(uint256 a, uint256 b) internal pure {
        assert(a == b);
    }

    ArbExecutor exec;
    MockERC20 usdc;
    MockERC20 weth;
    FakePool poolA; // USDC -> WETH at 3000 USDC/WETH
    FakePool poolB; // WETH -> USDC at 3100 USDC/WETH
    address attacker = address(0xBEEF);
    // Precomputed in setUp: building calls must stay free of external reads, because
    // expectRevert binds to the next external call — a view call would consume it.
    uint256 usdcIn;
    uint256 wethOut;
    uint256 usdcBack;

    function setUp() public {
        exec = new ArbExecutor();
        usdc = new MockERC20("USD Coin", "USDC", 6);
        weth = new MockERC20("Wrapped Ether", "WETH", 18);
        uint256 scale = 1e18;
        // 1 WETH costs 3000 USDC: rate = 1e18 WETH / 3000e6 USDC scaled by 1e18.
        poolA = new FakePool(address(usdc), address(weth), (scale * 1e18) / 3000e6);
        // 1 WETH sells for 3100 USDC.
        poolB = new FakePool(address(weth), address(usdc), (3100e6 * 1e18) / 1e18);
        weth.mint(address(poolA), 1_000e18);
        usdc.mint(address(poolB), 4_000_000e6);
        usdc.mint(address(this), 100_000e6);
        usdc.approve(address(exec), type(uint256).max);
        usdcIn = 30_000e6;
        wethOut = (usdcIn * poolA.rate()) / 1e18; // ~10 WETH, truncated
        usdcBack = (wethOut * poolB.rate()) / 1e18; // ~31k USDC
    }

    function _approveAndSwap(
        MockERC20 token,
        FakePool pool,
        uint256 amountIn
    ) internal pure returns (ArbExecutor.Call[] memory calls) {
        calls = new ArbExecutor.Call[](2);
        calls[0] = ArbExecutor.Call({
            target: address(token),
            data: abi.encodeWithSelector(
                MockERC20.approve.selector,
                address(pool),
                amountIn
            )
        });
        calls[1] = ArbExecutor.Call({
            target: address(pool),
            data: abi.encodeWithSelector(FakePool.swap.selector, amountIn, 0)
        });
    }

    function _profitableCalls()
        internal
        view
        returns (ArbExecutor.Call[] memory calls)
    {
        calls = new ArbExecutor.Call[](4);
        ArbExecutor.Call[] memory legA = _approveAndSwap(usdc, poolA, usdcIn);
        ArbExecutor.Call[] memory legB = _approveAndSwap(weth, poolB, wethOut);
        calls[0] = legA[0];
        calls[1] = legA[1];
        calls[2] = legB[0];
        calls[3] = legB[1];
    }

    function testOnlyOwnerCanExecute() public {
        vm.prank(attacker);
        vm.expectRevert(bytes("not owner"));
        exec.execute(
            new ArbExecutor.Call[](0),
            address(usdc),
            0,
            address(usdc),
            0,
            new address[](0)
        );
    }

    function testProfitableRoundTripSweeps() public {
        uint256 ownerBefore = usdc.balanceOf(address(this));
        exec.execute(
            _profitableCalls(),
            address(usdc),
            usdcIn,
            address(usdc),
            1,
            _wethSweep()
        );
        // 30k USDC -> ~10 WETH -> ~31k USDC: +~1000 net of the pulled principal.
        assertEq(usdc.balanceOf(address(this)), ownerBefore - usdcIn + usdcBack);
        assert(usdc.balanceOf(address(this)) > ownerBefore);
        assertEq(usdc.balanceOf(address(exec)), 0);
        assertEq(weth.balanceOf(address(exec)), 0);
    }

    function testUnprofitableReverts() public {
        // WETH -> USDC at only 2900 USDC/WETH: the round trip loses 1000 USDC.
        FakePool cheapPool = new FakePool(address(weth), address(usdc), (2900e6 * 1e18) / 1e18);
        usdc.mint(address(cheapPool), 4_000_000e6);
        ArbExecutor.Call[] memory calls = new ArbExecutor.Call[](4);
        ArbExecutor.Call[] memory legA = _approveAndSwap(usdc, poolA, usdcIn);
        ArbExecutor.Call[] memory legB = _approveAndSwap(weth, cheapPool, wethOut);
        calls[0] = legA[0];
        calls[1] = legA[1];
        calls[2] = legB[0];
        calls[3] = legB[1];
        vm.expectRevert(bytes("profit"));
        exec.execute(
            calls,
            address(usdc),
            usdcIn,
            address(usdc),
            1,
            _wethSweep()
        );
    }

    function testProfitBelowMinProfitReverts() public {
        // Profitable but under the 2000 USDC floor.
        vm.expectRevert(bytes("profit"));
        exec.execute(
            _profitableCalls(),
            address(usdc),
            usdcIn,
            address(usdc),
            2_000e6,
            _wethSweep()
        );
    }

    function testResidualBaseSweptToOwner() public {
        // Sell leg converts only half the bought WETH, at double the price so the round trip
        // still clears its principal; the rest must come home via sweepTokens.
        FakePool richPool = new FakePool(address(weth), address(usdc), (6200e6 * 1e18) / 1e18);
        usdc.mint(address(richPool), 4_000_000e6);
        ArbExecutor.Call[] memory calls = new ArbExecutor.Call[](4);
        ArbExecutor.Call[] memory legA = _approveAndSwap(usdc, poolA, usdcIn);
        ArbExecutor.Call[] memory legB = _approveAndSwap(weth, richPool, wethOut / 2);
        calls[0] = legA[0];
        calls[1] = legA[1];
        calls[2] = legB[0];
        calls[3] = legB[1];
        exec.execute(
            calls,
            address(usdc),
            usdcIn,
            address(usdc),
            1,
            _wethSweep()
        );
        assertEq(weth.balanceOf(address(exec)), 0);
        assertEq(usdc.balanceOf(address(exec)), 0);
        assertEq(weth.balanceOf(address(this)), wethOut - wethOut / 2);
    }

    function testNoPullNoCallsIsNoop() public {
        exec.execute(
            new ArbExecutor.Call[](0),
            address(0),
            0,
            address(usdc),
            0,
            new address[](0)
        );
    }

    function testInnerRevertBubbles() public {
        // Swap more than poolB can pay -> venue's own "minOut"-style failure bubbles through.
        ArbExecutor.Call[] memory calls = new ArbExecutor.Call[](4);
        ArbExecutor.Call[] memory legA = _approveAndSwap(usdc, poolA, usdcIn);
        calls[0] = legA[0];
        calls[1] = legA[1];
        // FakePool has no minOut string for the transfer side; force a require inside the venue.
        calls[2] = ArbExecutor.Call({
            target: address(weth),
            data: abi.encodeWithSelector(
                MockERC20.approve.selector,
                address(poolB),
                1
            )
        });
        calls[3] = ArbExecutor.Call({
            target: address(poolB),
            // minOut impossible -> "minOut" propagates verbatim.
            data: abi.encodeWithSelector(FakePool.swap.selector, 1e18, type(uint256).max)
        });
        vm.expectRevert(bytes("minOut"));
        exec.execute(
            calls,
            address(usdc),
            usdcIn,
            address(usdc),
            0,
            _wethSweep()
        );
    }

    function testEthSweptToOwner() public {
        // Stray ETH arriving outside a run is swept home by the next one.
        (bool ok, ) = address(exec).call{value: 1 ether}("");
        require(ok, "eth send");
        uint256 ownerBefore = address(this).balance;
        exec.execute(
            new ArbExecutor.Call[](0),
            address(0),
            0,
            address(usdc),
            0,
            new address[](0)
        );
        assertEq(address(exec).balance, 0);
        assertEq(address(this).balance, ownerBefore + 1 ether);
    }

    function testPullWithoutAllowanceReverts() public {
        MockERC20 other = new MockERC20("Other", "OTH", 18);
        other.mint(address(this), 100e18);
        // No approve -> the explicit pull fails and bubbles as "transferFrom".
        vm.expectRevert(bytes("transferFrom"));
        exec.execute(
            new ArbExecutor.Call[](0),
            address(other),
            1e18,
            address(usdc),
            0,
            new address[](0)
        );
    }

    function testStrayDustSweptOnNextRun() public {
        // Tokens pushed to the executor between runs leave with the next run's sweep.
        usdc.transfer(address(exec), 123e6);
        weth.mint(address(exec), 5e18);
        exec.execute(
            _profitableCalls(),
            address(usdc),
            usdcIn,
            address(usdc),
            1,
            _wethSweep()
        );
        assertEq(usdc.balanceOf(address(exec)), 0);
        assertEq(weth.balanceOf(address(exec)), 0);
        assertEq(weth.balanceOf(address(this)), 5e18);
    }

    function testReentrantVenueReverts() public {
        RogueVenue rogue = new RogueVenue(exec);
        ArbExecutor.Call[] memory calls = new ArbExecutor.Call[](1);
        calls[0] = ArbExecutor.Call({
            target: address(rogue),
            data: abi.encodeWithSelector(RogueVenue.pwn.selector)
        });
        vm.expectRevert(bytes("not owner"));
        exec.execute(
            calls,
            address(usdc),
            usdcIn,
            address(usdc),
            0,
            new address[](0)
        );
    }

    // ---- single-leg shapes (fair-edge mode in executor-runner.ts) -----------
    // The pair tests above all pull USDC and assert USDC profit. Edge legs use the
    // other two pull/profit combinations: USDC pull with a base profit floor
    // (feed-vs-spot buy) and a base pull with a USDC profit floor (sell).

    function testEdgeBuyLegPaysBaseProfit() public {
        // pullToken=USDC, profitToken=WETH, sweepTokens=[WETH]: owner ends up
        // holding the full buy output, the executor nothing.
        ArbExecutor.Call[] memory calls = _approveAndSwap(usdc, poolA, usdcIn);
        exec.execute(
            calls,
            address(usdc),
            usdcIn,
            address(weth),
            wethOut,
            _wethSweep()
        );
        assertEq(weth.balanceOf(address(this)), wethOut);
        assertEq(weth.balanceOf(address(exec)), 0);
        assertEq(usdc.balanceOf(address(exec)), 0);
    }

    function testEdgeBuyLegBelowFloorReverts() public {
        // minProfit one wei above the quoted fill -> "profit" assert reverts
        // (the floor the runner sets from the fair feed).
        vm.expectRevert(bytes("profit"));
        exec.execute(
            _approveAndSwap(usdc, poolA, usdcIn),
            address(usdc),
            usdcIn,
            address(weth),
            wethOut + 1,
            _wethSweep()
        );
    }

    function testEdgeSellLegPaysUsdcProfit() public {
        // pullToken=WETH, profitToken=USDC, sweepTokens=[USDC].
        uint256 wethIn = 1e18;
        weth.mint(address(this), wethIn);
        weth.approve(address(exec), wethIn);
        uint256 usdcOut = (wethIn * poolB.rate()) / 1e18; // 3100 USDC
        uint256 ownerBefore = usdc.balanceOf(address(this));
        exec.execute(
            _approveAndSwap(weth, poolB, wethIn),
            address(weth),
            wethIn,
            address(usdc),
            usdcOut,
            _usdcSweep()
        );
        assertEq(usdc.balanceOf(address(this)), ownerBefore + usdcOut);
        assertEq(usdc.balanceOf(address(exec)), 0);
        assertEq(weth.balanceOf(address(exec)), 0);
        assertEq(weth.balanceOf(address(this)), 0);
    }

    function testEdgeSellLegBelowFloorReverts() public {
        uint256 wethIn = 1e18;
        weth.mint(address(this), wethIn);
        weth.approve(address(exec), wethIn);
        uint256 usdcOut = (wethIn * poolB.rate()) / 1e18;
        vm.expectRevert(bytes("profit"));
        exec.execute(
            _approveAndSwap(weth, poolB, wethIn),
            address(weth),
            wethIn,
            address(usdc),
            usdcOut + 1,
            _usdcSweep()
        );
    }

    function _usdcSweep() internal view returns (address[] memory tokens) {
        tokens = new address[](1);
        tokens[0] = address(usdc);
    }

    function _wethSweep() internal view returns (address[] memory tokens) {
        tokens = new address[](1);
        tokens[0] = address(weth);
    }
}
