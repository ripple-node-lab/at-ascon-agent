// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "./GenericExecutor.sol";
import "./MockERC20.sol";

// Minimal cheatcode surface — forge-std is not vendored in this repo.
interface Vm {
    function prank(address) external;
    function expectRevert() external;
    function expectRevert(bytes calldata) external;
}

// A trivial venue: sells tokenOut at a fixed out-per-in rate, pulling tokenIn
// from the caller via transferFrom — the same pull pattern real venues use.
contract FakePool {
    IERC20 public immutable tokenIn;
    IERC20 public immutable tokenOut;
    uint256 public immutable rate; // out = amountIn * rate / 1e18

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

// A USDT-style token: approve() reverts when the current allowance is nonzero
// and the new value is nonzero — the zero-first requirement the leg reset
// exists to satisfy.
contract ZeroFirstToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        require(
            amount == 0 || allowance[msg.sender][spender] == 0,
            "zero-first"
        );
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

// A venue that accepts ETH and returns it plus a bonus paid in tokenOut.
contract EthVenue {
    IERC20 public immutable tokenOut;

    constructor(address _out) {
        tokenOut = IERC20(_out);
    }

    function deposit() external payable {
        tokenOut.transfer(msg.sender, msg.value * 2);
    }

    receive() external payable {}
}

contract GenericExecutorTest {
    Vm constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    receive() external payable {}

    function assertEq(uint256 a, uint256 b) internal pure {
        assert(a == b);
    }

    GenericExecutor exec;
    MockERC20 usdc;
    MockERC20 weth;
    FakePool poolA; // USDC -> WETH at 3000 USDC/WETH
    FakePool poolB; // WETH -> USDC at 3100 USDC/WETH
    address attacker = address(0xBEEF);
    uint256 usdcIn;
    uint256 wethOut;
    uint256 usdcBack;

    function setUp() public {
        usdc = new MockERC20("USD Coin", "USDC", 6);
        weth = new MockERC20("Wrapped Ether", "WETH", 18);
        uint256 scale = 1e18;
        poolA = new FakePool(address(usdc), address(weth), (scale * 1e18) / 3000e6);
        poolB = new FakePool(address(weth), address(usdc), (3100e6 * 1e18) / 1e18);
        address[] memory venues = new address[](2);
        venues[0] = address(poolA);
        venues[1] = address(poolB);
        exec = new GenericExecutor(venues);
        weth.mint(address(poolA), 1_000e18);
        usdc.mint(address(poolB), 4_000_000e6);
        usdc.mint(address(this), 100_000e6);
        usdc.approve(address(exec), type(uint256).max);
        usdcIn = 30_000e6;
        wethOut = (usdcIn * poolA.rate()) / 1e18;
        usdcBack = (wethOut * poolB.rate()) / 1e18;
    }

    function _leg(
        address to,
        uint256 value,
        address tokenIn,
        uint256 amountIn,
        address tokenOut,
        uint256 minOut,
        bytes memory data
    ) internal pure returns (GenericExecutor.Leg memory) {
        return GenericExecutor.Leg({
            to: to,
            value: value,
            tokenIn: tokenIn,
            amountIn: amountIn,
            tokenOut: tokenOut,
            minOut: minOut,
            data: data
        });
    }

    function _route() internal view returns (GenericExecutor.Leg[] memory legs) {
        legs = new GenericExecutor.Leg[](2);
        legs[0] = _leg(
            address(poolA), 0, address(usdc), usdcIn, address(weth), wethOut,
            abi.encodeWithSelector(FakePool.swap.selector, usdcIn, 0)
        );
        legs[1] = _leg(
            address(poolB), 0, address(weth), wethOut, address(usdc), usdcBack,
            abi.encodeWithSelector(FakePool.swap.selector, wethOut, 0)
        );
    }

    function _wethSweep() internal view returns (address[] memory tokens) {
        tokens = new address[](1);
        tokens[0] = address(weth);
    }

    function _usdcWethSweep() internal view returns (address[] memory tokens) {
        tokens = new address[](2);
        tokens[0] = address(usdc);
        tokens[1] = address(weth);
    }

    function testOnlyOwnerGatesRunSetVenueSweep() public {
        vm.prank(attacker);
        vm.expectRevert(bytes("not owner"));
        exec.run(new GenericExecutor.Leg[](0), address(0), 0, address(usdc), 0, new address[](0), address(0));
        vm.prank(attacker);
        vm.expectRevert(bytes("not owner"));
        exec.setVenue(address(poolA), false);
        vm.prank(attacker);
        vm.expectRevert(bytes("not owner"));
        exec.sweep(address(usdc));
    }

    function testProfitableRouteSweepsToProfitTo() public {
        uint256 ownerBefore = usdc.balanceOf(address(this));
        exec.run(_route(), address(usdc), usdcIn, address(usdc), 1, _wethSweep(), address(0));
        assertEq(usdc.balanceOf(address(this)), ownerBefore - usdcIn + usdcBack);
        assertEq(usdc.balanceOf(address(exec)), 0);
        assertEq(weth.balanceOf(address(exec)), 0);
    }

    function testProfitToOverride() public {
        address dest = address(0xCAFE);
        exec.run(_route(), address(usdc), usdcIn, address(usdc), 1, _wethSweep(), dest);
        assertEq(usdc.balanceOf(dest), usdcBack);
        assertEq(weth.balanceOf(dest), 0);
    }

    function testNonWhitelistedLegReverts() public {
        FakePool rogue = new FakePool(address(usdc), address(weth), 1e18);
        GenericExecutor.Leg[] memory legs = _route();
        legs[0].to = address(rogue);
        vm.expectRevert(bytes("venue"));
        exec.run(legs, address(usdc), usdcIn, address(usdc), 0, _wethSweep(), address(0));
    }

    function testSetVenueRemoveRevertsLeg() public {
        exec.setVenue(address(poolB), false);
        vm.expectRevert(bytes("venue"));
        exec.run(_route(), address(usdc), usdcIn, address(usdc), 0, _wethSweep(), address(0));
    }

    function testLegMinOutReverts() public {
        GenericExecutor.Leg[] memory legs = _route();
        legs[1].minOut = usdcBack + 1; // venue pays usdcBack, one wei short
        vm.expectRevert(bytes("leg minOut"));
        exec.run(legs, address(usdc), usdcIn, address(usdc), 0, _wethSweep(), address(0));
    }

    function testProfitFloorReverts() public {
        vm.expectRevert(bytes("profit"));
        exec.run(_route(), address(usdc), usdcIn, address(usdc), usdcBack + 1, _wethSweep(), address(0));
    }

    function testAllowanceClearedOnUnderspend() public {
        // Approve 30k but the swap only pulls 20k: the leftover 10k allowance
        // must be reset to zero so a later route on a zero-first token works.
        uint256 spend = 20_000e6;
        GenericExecutor.Leg[] memory legs = new GenericExecutor.Leg[](1);
        legs[0] = _leg(
            address(poolA), 0, address(usdc), usdcIn, address(weth), 0,
            abi.encodeWithSelector(FakePool.swap.selector, spend, 0)
        );
        // profitToken=weth so the check doesn't demand the USDC principal back
        // (the buy output alone satisfies it); sweepTokens carries USDC home.
        exec.run(legs, address(usdc), spend, address(weth), 0, _usdcWethSweep(), address(0));
        assertEq(usdc.allowance(address(exec), address(poolA)), 0);
    }

    function testZeroFirstTokenSecondRouteSucceeds() public {
        // USDT-style token: a stale nonzero allowance would revert the second
        // route's approve outright. Two under-spending runs back to back prove
        // the post-leg reset keeps the path usable.
        ZeroFirstToken usdt = new ZeroFirstToken();
        FakePool pool = new FakePool(address(usdt), address(weth), 1e18);
        weth.mint(address(pool), 1_000e18);
        usdt.mint(address(this), 100e18);
        usdt.approve(address(exec), 100e18);
        exec.setVenue(address(pool), true);
        for (uint256 i = 0; i < 2; i++) {
            GenericExecutor.Leg[] memory legs = new GenericExecutor.Leg[](1);
            legs[0] = _leg(
                address(pool), 0, address(usdt), 50e18, address(0), 0,
                abi.encodeWithSelector(FakePool.swap.selector, 10e18, 0)
            );
            exec.run(legs, address(usdt), 20e18, address(weth), 0, _wethSweep(), address(0));
            assertEq(usdt.allowance(address(exec), address(pool)), 0);
        }
    }

    function testEthFundedRoute() public {
        // run is payable: ETH sent with the call funds a leg's `value`, and the
        // remainder comes home in the same tx.
        EthVenue venue = new EthVenue(address(weth));
        weth.mint(address(venue), 10 ether);
        exec.setVenue(address(venue), true);
        GenericExecutor.Leg[] memory legs = new GenericExecutor.Leg[](1);
        legs[0] = _leg(
            address(venue), 0.5 ether, address(0), 0, address(weth), 1 ether,
            abi.encodeWithSelector(EthVenue.deposit.selector)
        );
        uint256 ethBefore = address(this).balance;
        exec.run{value: 1 ether}(legs, address(0), 0, address(usdc), 0, _wethSweep(), address(0));
        assertEq(address(exec).balance, 0);
        assertEq(address(this).balance, ethBefore - 0.5 ether);
        assertEq(weth.balanceOf(address(this)), 1 ether);
    }

    function testInnerRevertBubbles() public {
        GenericExecutor.Leg[] memory legs = _route();
        legs[0].data = abi.encodeWithSelector(FakePool.swap.selector, usdcIn, type(uint256).max);
        vm.expectRevert(bytes("minOut"));
        exec.run(legs, address(usdc), usdcIn, address(usdc), 0, _wethSweep(), address(0));
    }

    function testSweepRescuesStrayTokens() public {
        usdc.transfer(address(exec), 123e6);
        weth.mint(address(exec), 5e18);
        (bool ok, ) = address(exec).call{value: 1 ether}("");
        require(ok, "eth send");
        uint256 usdcBefore = usdc.balanceOf(address(this));
        uint256 ethBefore = address(this).balance;
        exec.sweep(address(usdc));
        assertEq(usdc.balanceOf(address(this)), usdcBefore + 123e6);
        assertEq(address(this).balance, ethBefore + 1 ether);
        assertEq(address(exec).balance, 0);
    }

    function testConstructorSeedsWhitelist() public {
        assert(exec.isVenue(address(poolA)));
        assert(exec.isVenue(address(poolB)));
        assert(!exec.isVenue(address(0xDEAD)));
    }
}
