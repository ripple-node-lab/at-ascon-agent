// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "./SweepExecutor.sol";
import "./MockERC20.sol";

// Minimal cheatcode surface — forge-std is not vendored in this repo.
interface Vm {
    function prank(address) external;
    function expectRevert() external;
    function expectRevert(bytes calldata) external;
}

// Same trivial venue as ArbExecutor.t.sol: sells tokenOut at a fixed
// out-per-in rate, pulling tokenIn from the caller. The executor path —
// approve then call — is exercised identically to real venues.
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

// A hostile "venue" that tries to call execute() mid-route. The outer call is
// blocked by onlyOwner (the venue is not the owner), so attempt()'s frame
// reverts and execute() records a noop — the tx still lands successfully.
contract RogueVenue {
    SweepExecutor exec;

    constructor(SweepExecutor _exec) {
        exec = _exec;
    }

    function pwn() external {
        exec.execute(
            new SweepExecutor.Call[](0),
            address(0),
            0,
            address(0),
            0,
            new address[](0)
        );
    }
}

contract SweepExecutorTest {
    Vm constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    receive() external payable {}

    function assertEq(uint256 a, uint256 b) internal pure {
        assert(a == b);
    }

    SweepExecutor exec;
    MockERC20 usdc;
    MockERC20 weth;
    FakePool poolA; // USDC -> WETH at 3000 USDC/WETH
    FakePool poolB; // WETH -> USDC at 3100 USDC/WETH
    address attacker = address(0xBEEF);
    uint256 usdcIn;
    uint256 wethOut;
    uint256 usdcBack;

    function setUp() public {
        exec = new SweepExecutor();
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
    ) internal pure returns (SweepExecutor.Call[] memory calls) {
        calls = new SweepExecutor.Call[](2);
        calls[0] = SweepExecutor.Call({
            target: address(token),
            data: abi.encodeWithSelector(
                MockERC20.approve.selector,
                address(pool),
                amountIn
            )
        });
        calls[1] = SweepExecutor.Call({
            target: address(pool),
            data: abi.encodeWithSelector(FakePool.swap.selector, amountIn, 0)
        });
    }

    function _profitableCalls()
        internal
        view
        returns (SweepExecutor.Call[] memory calls)
    {
        calls = new SweepExecutor.Call[](4);
        SweepExecutor.Call[] memory legA = _approveAndSwap(usdc, poolA, usdcIn);
        SweepExecutor.Call[] memory legB = _approveAndSwap(weth, poolB, wethOut);
        calls[0] = legA[0];
        calls[1] = legA[1];
        calls[2] = legB[0];
        calls[3] = legB[1];
    }

    function _wethSweep() internal view returns (address[] memory tokens) {
        tokens = new address[](1);
        tokens[0] = address(weth);
    }

    // ---- (d) owner gating ----------------------------------------------------

    function testOnlyOwnerCanExecute() public {
        vm.prank(attacker);
        vm.expectRevert(bytes("not owner"));
        exec.execute(
            new SweepExecutor.Call[](0),
            address(usdc),
            0,
            address(usdc),
            0,
            new address[](0)
        );
    }

    function testAttemptIsSelfCallOnly() public {
        vm.prank(attacker);
        vm.expectRevert(bytes("self"));
        exec.attempt(
            address(usdc),
            0,
            new SweepExecutor.Call[](0),
            address(usdc),
            0
        );
    }

    // ---- (a) profitable path executes the atomic swap ------------------------

    function testProfitableRoundTripSweeps() public {
        uint256 ownerBefore = usdc.balanceOf(address(this));
        (bool ok, uint256 profit) = exec.execute(
            _profitableCalls(),
            address(usdc),
            usdcIn,
            address(usdc),
            1,
            _wethSweep()
        );
        assert(ok);
        assertEq(profit, usdcBack - usdcIn);
        // 30k USDC -> ~10 WETH -> ~31k USDC: +~1000 net of the pulled principal.
        assertEq(usdc.balanceOf(address(this)), ownerBefore - usdcIn + usdcBack);
        assert(usdc.balanceOf(address(this)) > ownerBefore);
        assertEq(usdc.balanceOf(address(exec)), 0);
        assertEq(weth.balanceOf(address(exec)), 0);
    }

    // ---- (b) below-threshold call = cheap successful noop, never a revert ----

    function testBelowMinProfitIsSuccessfulNoop() public {
        uint256 ownerBefore = usdc.balanceOf(address(this));
        // Profitable (~1000 USDC) but under a 2000 USDC floor -> noop.
        // ArbExecutor reverts here; SweepExecutor returns (false, 0) and the
        // call lands as status success.
        (bool ok, uint256 profit) = exec.execute(
            _profitableCalls(),
            address(usdc),
            usdcIn,
            address(usdc),
            2_000e6,
            _wethSweep()
        );
        assert(!ok);
        assertEq(profit, 0);
        // The pull lived inside attempt -> rolled back with it: the owner's
        // balance never moved and the contract holds nothing.
        assertEq(usdc.balanceOf(address(this)), ownerBefore);
        assertEq(usdc.balanceOf(address(exec)), 0);
        assertEq(weth.balanceOf(address(exec)), 0);
    }

    function testUnprofitableRouteIsSuccessfulNoop() public {
        // WETH -> USDC at only 2900 USDC/WETH: the round trip loses 1000 USDC.
        // The loss is never realized — the attempt rolls back and execute()
        // still returns, so the caller's receipt reads success.
        FakePool cheapPool = new FakePool(address(weth), address(usdc), (2900e6 * 1e18) / 1e18);
        usdc.mint(address(cheapPool), 4_000_000e6);
        SweepExecutor.Call[] memory calls = new SweepExecutor.Call[](4);
        SweepExecutor.Call[] memory legA = _approveAndSwap(usdc, poolA, usdcIn);
        SweepExecutor.Call[] memory legB = _approveAndSwap(weth, cheapPool, wethOut);
        calls[0] = legA[0];
        calls[1] = legA[1];
        calls[2] = legB[0];
        calls[3] = legB[1];
        uint256 ownerBefore = usdc.balanceOf(address(this));
        (bool ok, ) = exec.execute(
            calls,
            address(usdc),
            usdcIn,
            address(usdc),
            1,
            _wethSweep()
        );
        assert(!ok);
        assertEq(usdc.balanceOf(address(this)), ownerBefore);
        assertEq(usdc.balanceOf(address(exec)), 0);
        assertEq(weth.balanceOf(address(exec)), 0);
    }

    // ---- (c) adverse quote / mid-route failure = noop, not a revert ----------

    function testRevertingLegIsSuccessfulNoop() public {
        // The sell venue refuses the quoted floor mid-route (stale quote): the
        // venue's own "minOut" surfaces only inside attempt — execute() catches
        // it and lands as a noop instead of bubbling a revert.
        SweepExecutor.Call[] memory calls = new SweepExecutor.Call[](4);
        SweepExecutor.Call[] memory legA = _approveAndSwap(usdc, poolA, usdcIn);
        calls[0] = legA[0];
        calls[1] = legA[1];
        calls[2] = SweepExecutor.Call({
            target: address(weth),
            data: abi.encodeWithSelector(
                MockERC20.approve.selector,
                address(poolB),
                1
            )
        });
        calls[3] = SweepExecutor.Call({
            target: address(poolB),
            // minOut impossible -> "minOut" stays inside attempt.
            data: abi.encodeWithSelector(FakePool.swap.selector, 1e18, type(uint256).max)
        });
        uint256 ownerBefore = usdc.balanceOf(address(this));
        (bool ok, ) = exec.execute(
            calls,
            address(usdc),
            usdcIn,
            address(usdc),
            0,
            _wethSweep()
        );
        assert(!ok);
        assertEq(usdc.balanceOf(address(this)), ownerBefore);
        assertEq(usdc.balanceOf(address(exec)), 0);
        assertEq(weth.balanceOf(address(exec)), 0);
    }

    function testMissingAllowanceIsSuccessfulNoop() public {
        // No USDC grant to the executor: the pull inside attempt fails and is
        // rolled back — still a success receipt for the caller.
        MockERC20 other = new MockERC20("Other", "OTH", 18);
        other.mint(address(this), 100e18);
        uint256 ownerBefore = other.balanceOf(address(this));
        (bool ok, ) = exec.execute(
            new SweepExecutor.Call[](0),
            address(other),
            1e18,
            address(usdc),
            0,
            new address[](0)
        );
        assert(!ok);
        assertEq(other.balanceOf(address(this)), ownerBefore);
    }

    // ---- zero-balance invariants on both outcomes ----------------------------

    function testResidualBaseSweptToOwner() public {
        // Sell leg converts only half the bought WETH at double the price; the
        // rest must come home via sweepTokens.
        FakePool richPool = new FakePool(address(weth), address(usdc), (6200e6 * 1e18) / 1e18);
        usdc.mint(address(richPool), 4_000_000e6);
        SweepExecutor.Call[] memory calls = new SweepExecutor.Call[](4);
        SweepExecutor.Call[] memory legA = _approveAndSwap(usdc, poolA, usdcIn);
        SweepExecutor.Call[] memory legB = _approveAndSwap(weth, richPool, wethOut / 2);
        calls[0] = legA[0];
        calls[1] = legA[1];
        calls[2] = legB[0];
        calls[3] = legB[1];
        (bool ok, ) = exec.execute(
            calls,
            address(usdc),
            usdcIn,
            address(usdc),
            1,
            _wethSweep()
        );
        assert(ok);
        assertEq(weth.balanceOf(address(exec)), 0);
        assertEq(usdc.balanceOf(address(exec)), 0);
        assertEq(weth.balanceOf(address(this)), wethOut - wethOut / 2);
    }

    function testNoPullNoCallsIsNoop() public {
        (bool ok, ) = exec.execute(
            new SweepExecutor.Call[](0),
            address(0),
            0,
            address(usdc),
            0,
            new address[](0)
        );
        // An empty route at a zero floor clears trivially — it "executed".
        assert(ok);
    }

    function testStrayDustSweptOnNoop() public {
        // Dust pushed to the executor between runs leaves on the noop's sweep
        // too — the zero-balance invariant holds regardless of outcome.
        usdc.transfer(address(exec), 123e6);
        weth.mint(address(exec), 5e18);
        (bool ok, ) = exec.execute(
            _profitableCalls(),
            address(usdc),
            usdcIn,
            address(usdc),
            2_000e6, // under the floor -> noop
            _wethSweep()
        );
        assert(!ok);
        assertEq(usdc.balanceOf(address(exec)), 0);
        assertEq(weth.balanceOf(address(exec)), 0);
        assertEq(weth.balanceOf(address(this)), 5e18);
    }

    function testReentrantVenueEndsAsNoop() public {
        // The rogue venue's nested execute() hits onlyOwner inside attempt;
        // the outer call catches it and still lands successfully.
        RogueVenue rogue = new RogueVenue(exec);
        SweepExecutor.Call[] memory calls = new SweepExecutor.Call[](1);
        calls[0] = SweepExecutor.Call({
            target: address(rogue),
            data: abi.encodeWithSelector(RogueVenue.pwn.selector)
        });
        (bool ok, ) = exec.execute(
            calls,
            address(usdc),
            usdcIn,
            address(usdc),
            0,
            new address[](0)
        );
        assert(!ok);
    }

    function testEthSweptToOwner() public {
        // Stray ETH arriving outside a run is swept home by the next one.
        (bool sent, ) = address(exec).call{value: 1 ether}("");
        require(sent, "eth send");
        uint256 ownerBefore = address(this).balance;
        exec.execute(
            new SweepExecutor.Call[](0),
            address(0),
            0,
            address(usdc),
            0,
            new address[](0)
        );
        assertEq(address(exec).balance, 0);
        assertEq(address(this).balance, ownerBefore + 1 ether);
    }
}
