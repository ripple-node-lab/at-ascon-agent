// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "./SegmentVault.sol";
import "./SegmentVaultV2.sol";
import "./SegmentVaultProxy.sol";
import "./MockERC20.sol";

// Minimal cheatcode surface — forge-std is not vendored in this repo (same shim as
// ArbExecutor.t.sol / GenericExecutor.t.sol).
interface Vm {
    function prank(address) external;
    function expectRevert() external;
    function expectRevert(bytes calldata) external;
}

contract SegmentVaultTest {
    Vm constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    // The test contract deploys the proxy, so it IS the proxy admin.
    MockERC20 usdc;
    SegmentVault implV1;
    SegmentVaultProxy proxy;
    SegmentVault vault; // implV1 ABI view of the proxy

    address lp1 = address(0xBEEF);
    address lp2 = address(0xCAFE);

    function setUp() public {
        usdc = new MockERC20("USD Coin", "USDC", 6);
        implV1 = new SegmentVault();
        // Deploy + initialize atomically via the proxy's initData delegatecall.
        proxy = new SegmentVaultProxy(
            address(implV1),
            abi.encodeWithSelector(SegmentVault.initialize.selector, address(usdc))
        );
        vault = SegmentVault(address(proxy));

        usdc.mint(lp1, 10_000e6);
        usdc.mint(lp2, 10_000e6);
        usdc.mint(address(this), 10_000e6);
        vm.prank(lp1);
        usdc.approve(address(proxy), type(uint256).max);
        vm.prank(lp2);
        usdc.approve(address(proxy), type(uint256).max);
        usdc.approve(address(proxy), type(uint256).max);
    }

    function assertEq(uint256 a, uint256 b) internal pure {
        assert(a == b);
    }

    // ---------- vault behaviour ----------

    function testDepositWithdrawRoundTrip() public {
        vm.prank(lp1);
        uint256 minted = vault.deposit(4_000e6);
        assertEq(minted, 4_000e6);

        vm.prank(lp1);
        uint256 out = vault.withdrawAll();
        assertEq(out, 4_000e6);
        assertEq(usdc.balanceOf(lp1), 10_000e6);
    }

    function testFundRaisesRedemptionValue() public {
        // LP deposits 6,000; operator funds 600 on top; LP exits +10%.
        vm.prank(lp1);
        vault.deposit(6_000e6);
        vault.fund(600e6);

        vm.prank(lp1);
        uint256 out = vault.withdrawAll();
        assertEq(out, 6_600e6);
        assertEq(usdc.balanceOf(lp1), 10_600e6);
    }

    function testTwoDepositorsShareYieldProRata() public {
        vm.prank(lp1);
        vault.deposit(6_000e6);
        vault.fund(600e6); // +10% while lp1 alone is in
        vm.prank(lp2);
        vault.deposit(6_600e6); // enters at the post-yield rate, 6,000 shares

        vault.fund(1_320e6); // +10% on 13,200
        vm.prank(lp1);
        uint256 out1 = vault.withdrawAll();
        vm.prank(lp2);
        uint256 out2 = vault.withdrawAll();

        assertEq(out1, 7_260e6); // 6,000 -> 6,600 -> 7,260
        assertEq(out2, 7_260e6); // 6,600 -> 7,260
        assertEq(usdc.balanceOf(address(proxy)), 0);
    }

    function testNoAdminSurfaceOnV1() public {
        // The implementation has no owner/rescue/pause: the only privileged call that exists is
        // the proxy's upgradeTo.
        vm.prank(lp1);
        vm.expectRevert();
        proxy.upgradeTo(address(implV1));
    }

    function testInitializeCannotBeRerun() public {
        vm.expectRevert();
        vault.initialize(address(usdc));
    }

    function testEthSendReverts() public {
        // No receive(), non-payable fallback: a raw ETH send to the proxy cannot strand funds.
        (bool ok, ) = address(proxy).call{value: 1 wei}("");
        assert(!ok);
    }

    function testDepositAfterPoolEmptiedReverts() public {
        // Shares outstanding with a zero balance = settled pool; new deposits must not mint 1:1.
        vm.prank(lp1);
        vault.deposit(6_000e6);
        SegmentVaultV2 implV2 = new SegmentVaultV2(address(this));
        proxy.upgradeTo(address(implV2));
        SegmentVaultV2(address(proxy)).rebalance();

        vm.prank(lp2);
        vm.expectRevert();
        vault.deposit(100e6);
    }

    // ---------- upgrade + rebalance ----------

    function testUpgradeIsAdminOnly() public {
        SegmentVaultV2 implV2 = new SegmentVaultV2(address(this));
        vm.prank(lp1);
        vm.expectRevert();
        proxy.upgradeTo(address(implV2));
    }

    function testUpgradeKeepsDepositorState() public {
        vm.prank(lp1);
        vault.deposit(6_000e6);
        vault.fund(600e6);

        SegmentVaultV2 implV2 = new SegmentVaultV2(address(this));
        proxy.upgradeTo(address(implV2));

        // Shares, totals, and balance all survive: deposits still withdraw normally.
        vm.prank(lp1);
        uint256 out = vault.withdrawAll();
        assertEq(out, 6_600e6);
    }

    function testRebalanceConsolidatesPoolToAdmin() public {
        // Two LPs park capital while the operator funds yield on top.
        vm.prank(lp1);
        vault.deposit(6_000e6);
        vm.prank(lp2);
        vault.deposit(3_000e6);
        vault.fund(900e6); // +10%

        uint256 adminBefore = usdc.balanceOf(address(this));

        SegmentVaultV2 implV2 = new SegmentVaultV2(address(this));
        proxy.upgradeTo(address(implV2));
        SegmentVaultV2(address(proxy)).rebalance();

        assertEq(usdc.balanceOf(address(proxy)), 0);
        // Admin receives the whole pool: LP principal plus the funded yield.
        assertEq(usdc.balanceOf(address(this)) - adminBefore, 9_900e6);

        // Share records remain but there is nothing left to redeem.
        vm.prank(lp1);
        uint256 dust = vault.withdrawAll();
        assertEq(dust, 0);
    }

    function testRebalanceIsAdminOnly() public {
        SegmentVaultV2 implV2 = new SegmentVaultV2(address(this));
        proxy.upgradeTo(address(implV2));
        vm.prank(lp1);
        vm.expectRevert();
        SegmentVaultV2(address(proxy)).rebalance();
    }
}
