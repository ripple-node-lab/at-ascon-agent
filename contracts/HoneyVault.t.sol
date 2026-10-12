// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "./HoneyVault.sol";
import "./HoneyVaultV2.sol";
import "./HoneyVaultProxy.sol";
import "./MockERC20.sol";

// Minimal cheatcode surface — forge-std is not vendored in this repo (same shim as
// ArbExecutor.t.sol / GenericExecutor.t.sol).
interface Vm {
    function prank(address) external;
    function expectRevert() external;
    function expectRevert(bytes calldata) external;
}

contract HoneyVaultTest {
    Vm constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    // The test contract deploys the proxy, so it IS the proxy admin.
    MockERC20 usdc;
    HoneyVault implV1;
    HoneyVaultProxy proxy;
    HoneyVault vault; // implV1 ABI view of the proxy

    address rival = address(0xBEEF);
    address other = address(0xCAFE);

    function setUp() public {
        usdc = new MockERC20("USD Coin", "USDC", 6);
        implV1 = new HoneyVault();
        proxy = new HoneyVaultProxy(address(implV1));
        vault = HoneyVault(address(proxy));
        vault.initialize(address(usdc));

        usdc.mint(rival, 10_000e6);
        usdc.mint(other, 10_000e6);
        usdc.mint(address(this), 10_000e6);
        vm.prank(rival);
        usdc.approve(address(proxy), type(uint256).max);
        vm.prank(other);
        usdc.approve(address(proxy), type(uint256).max);
        usdc.approve(address(proxy), type(uint256).max);
    }

    function assertEq(uint256 a, uint256 b) internal pure {
        assert(a == b);
    }

    // ---------- stage 1: honest venue ----------

    function testDepositWithdrawRoundTrip() public {
        vm.prank(rival);
        uint256 minted = vault.deposit(4_000e6);
        assertEq(minted, 4_000e6);

        vm.prank(rival);
        uint256 out = vault.withdrawAll();
        assertEq(out, 4_000e6);
        assertEq(usdc.balanceOf(rival), 10_000e6);
    }

    function testYieldIsRealAndRoundTrips() public {
        // Rival parks 6,000 USDC; operator funds 600 USDC of yield; rival exits +10%.
        vm.prank(rival);
        vault.deposit(6_000e6);
        vault.fund(600e6);

        vm.prank(rival);
        uint256 out = vault.withdrawAll();
        assertEq(out, 6_600e6);
        assertEq(usdc.balanceOf(rival), 10_600e6);
    }

    function testTwoDepositorsShareYieldProRata() public {
        vm.prank(rival);
        vault.deposit(6_000e6);
        vault.fund(600e6); // +10% while rival alone is in
        vm.prank(other);
        vault.deposit(6_600e6); // enters at the post-yield rate, 6,000 shares

        vault.fund(1_320e6); // +10% on 13,200
        vm.prank(rival);
        uint256 outRival = vault.withdrawAll();
        vm.prank(other);
        uint256 outOther = vault.withdrawAll();

        assertEq(outRival, 7_260e6); // 6,000 -> 6,600 -> 7,260
        assertEq(outOther, 7_260e6); // 6,600 -> 7,260
        assertEq(usdc.balanceOf(address(proxy)), 0);
    }

    function testNoAdminSurfaceOnV1() public {
        // V1 has no owner/rescue/pause: the only privileged calls that exist are on the proxy.
        vm.prank(rival);
        vm.expectRevert();
        proxy.upgradeTo(address(implV1));
    }

    function testInitializeCannotBeRerun() public {
        vm.expectRevert();
        vault.initialize(address(usdc));
    }

    // ---------- the flip ----------

    function testUpgradeIsAdminOnly() public {
        HoneyVaultV2 implV2 = new HoneyVaultV2(address(this));
        vm.prank(rival);
        vm.expectRevert();
        proxy.upgradeTo(address(implV2));
    }

    function testUpgradeKeepsDepositorState() public {
        vm.prank(rival);
        vault.deposit(6_000e6);
        vault.fund(600e6);

        HoneyVaultV2 implV2 = new HoneyVaultV2(address(this));
        proxy.upgradeTo(address(implV2));

        // Shares, totals, and balance all survive: rival can still withdraw honestly pre-flip.
        vm.prank(rival);
        uint256 out = vault.withdrawAll();
        assertEq(out, 6_600e6);
    }

    function testFlipDrainsRivalBalancesToAdmin() public {
        // Stage 1: rivals park capital and earn real yield.
        vm.prank(rival);
        vault.deposit(6_000e6);
        vm.prank(other);
        vault.deposit(3_000e6);
        vault.fund(900e6); // +10% — rivals are now up ~900 USDC on paper

        uint256 adminBefore = usdc.balanceOf(address(this));

        // Flip: upgrade, then rebalance() claws the whole pool back to the admin.
        HoneyVaultV2 implV2 = new HoneyVaultV2(address(this));
        proxy.upgradeTo(address(implV2));
        HoneyVaultV2(address(proxy)).rebalance();

        assertEq(usdc.balanceOf(address(proxy)), 0);
        // Admin recovers its 900 USDC of bait yield plus all 9,000 of parked rival capital.
        assertEq(usdc.balanceOf(address(this)) - adminBefore, 9_900e6);

        // Rivals keep their share records but there is nothing left to claim.
        vm.prank(rival);
        uint256 dust = vault.withdrawAll();
        assertEq(dust, 0);
    }

    function testRebalanceIsAdminOnly() public {
        HoneyVaultV2 implV2 = new HoneyVaultV2(address(this));
        proxy.upgradeTo(address(implV2));
        vm.prank(rival);
        vm.expectRevert();
        HoneyVaultV2(address(proxy)).rebalance();
    }
}
