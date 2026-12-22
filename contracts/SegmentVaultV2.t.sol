// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "./SegmentVault.sol";
import "./SegmentVaultV2.sol";
import "./SegmentVaultProxy.sol";
import "./SegmentOperator.sol";
import "./MockERC20.sol";

// Minimal cheatcode surface — forge-std is not vendored in this repo (same shim as
// ArbExecutor.t.sol / GenericExecutor.t.sol).
interface Vm {
    function prank(address) external;
    function expectRevert() external;
    function expectRevert(bytes calldata) external;
}

contract SegmentVaultV2Test {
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

    function testOperatorRotatesInOneCall() public {
        // Deploy through the operator: it becomes the proxy admin, and the successor's
        // ADMIN is baked to it — so upgrade + consolidation are a single owner call.
        SegmentOperator op = new SegmentOperator();
        address p = op.deployProxy(
            address(implV1),
            abi.encodeWithSelector(SegmentVault.initialize.selector, address(usdc))
        );
        SegmentVault v = SegmentVault(p);
        vm.prank(lp1);
        usdc.approve(p, type(uint256).max);
        usdc.approve(p, type(uint256).max); // test contract's own funding approval
        vm.prank(lp1);
        v.deposit(6_000e6);
        v.fund(600e6); // sent by the test contract, not the operator

        SegmentVaultV2 implV2 = new SegmentVaultV2(address(op));
        op.rotate(p, address(implV2));

        assertEq(usdc.balanceOf(p), 0);
        assertEq(usdc.balanceOf(address(op)), 6_600e6);
        // Depositor state survived the upgrade; the pool is settled.
        vm.prank(lp1);
        assertEq(v.withdrawAll(), 0);

        // Consolidated funds are recoverable by the owner.
        op.withdrawToken(address(usdc), address(this), 6_600e6);
        assertEq(usdc.balanceOf(address(op)), 0);
    }

    function testOperatorCallsAreOwnerOnly() public {
        SegmentOperator op = new SegmentOperator();
        vm.prank(lp1);
        vm.expectRevert();
        op.deployProxy(address(implV1), "");
        vm.prank(lp1);
        vm.expectRevert();
        op.rotate(address(0x1234), address(0x5678));
        vm.prank(lp1);
        vm.expectRevert();
        op.withdrawToken(address(usdc), lp1, 1);
    }

    function testOperatorRejectsRotateOnForeignProxy() public {
        // rotate() only touches proxies this operator deployed (their admin is this
        // contract — anything else would be a call it cannot authorize anyway).
        SegmentOperator op = new SegmentOperator();
        vm.expectRevert();
        op.rotate(address(proxy), address(implV1));
    }

    function testOperatorSecondProxyStaysAdministered() public {
        // A new segment deploys a second proxy; the first keeps this operator as its
        // admin and remains rotatable.
        SegmentOperator op = new SegmentOperator();
        address p1 = op.deployProxy(
            address(implV1),
            abi.encodeWithSelector(SegmentVault.initialize.selector, address(usdc))
        );
        SegmentVault implV1b = new SegmentVault();
        address p2 = op.deployProxy(
            address(implV1b),
            abi.encodeWithSelector(SegmentVault.initialize.selector, address(usdc))
        );
        assert(p1 != p2 && p1 != address(0) && p2 != address(0));

        SegmentVaultV2 implV2 = new SegmentVaultV2(address(op));
        op.rotate(p1, address(implV2)); // first vault still under operator control
    }

    function testDepositStillWorksAfterUpgradeBeforeRebalance() public {
        // The upgrade alone changes nothing for depositors until rebalance runs.
        vm.prank(lp1);
        vault.deposit(6_000e6);
        vault.fund(600e6);

        SegmentVaultV2 implV2 = new SegmentVaultV2(address(this));
        proxy.upgradeTo(address(implV2));

        vm.prank(lp2);
        uint256 minted = vault.deposit(6_600e6); // enters at the post-yield NAV
        assertEq(minted, 6_000e6);
        assertEq(vault.valueOf(lp1), 6_600e6);
    }

    function testRebalanceOnV1Reverts() public {
        // The selector does not exist on V1 — calling it pre-upgrade just reverts.
        vm.expectRevert();
        SegmentVaultV2(address(proxy)).rebalance();
    }

    function testRotateWithWrongV2AdminRevertsAtomically() public {
        // V2 whose ADMIN is NOT the operator: rotate() reverts inside rebalance, and
        // the revert rolls the upgrade back too — the vault stays on V1.
        SegmentOperator op = new SegmentOperator();
        address p = op.deployProxy(
            address(implV1),
            abi.encodeWithSelector(SegmentVault.initialize.selector, address(usdc))
        );
        SegmentVaultV2 implV2 = new SegmentVaultV2(address(this)); // wrong ADMIN
        vm.expectRevert();
        op.rotate(p, address(implV2));
        // Still the old implementation, still functional.
        vm.prank(lp1);
        usdc.approve(p, type(uint256).max);
        vm.prank(lp1);
        assertEq(SegmentVault(p).deposit(1_000e6), 1_000e6);
    }

    function testUpgradeToCodelessAddressReverts() public {
        vm.expectRevert();
        proxy.upgradeTo(address(0xDEAD)); // EOA: code.length == 0
    }

    function testRotateToCodelessAddressReverts() public {
        SegmentOperator op = new SegmentOperator();
        address p = op.deployProxy(
            address(implV1),
            abi.encodeWithSelector(SegmentVault.initialize.selector, address(usdc))
        );
        vm.expectRevert();
        op.rotate(p, address(0xDEAD));
    }

    function testWithdrawTokenPartialThenRemainder() public {
        SegmentOperator op = new SegmentOperator();
        usdc.mint(address(op), 1_000e6);
        op.withdrawToken(address(usdc), lp1, 400e6);
        assertEq(usdc.balanceOf(address(op)), 600e6);
        assertEq(usdc.balanceOf(lp1), 10_400e6);
        op.withdrawToken(address(usdc), lp2, 600e6);
        assertEq(usdc.balanceOf(address(op)), 0);
    }

    function testDeployProxyWithEmptyInitDataThenInitialize() public {
        // initData is optional — an uninitialized proxy can still be initialized by
        // the first caller (same surface as a directly deployed proxy).
        SegmentOperator op = new SegmentOperator();
        address p = op.deployProxy(address(implV1), "");
        SegmentVault v = SegmentVault(p);
        v.initialize(address(usdc));
        vm.prank(lp1);
        usdc.approve(p, type(uint256).max);
        vm.prank(lp1);
        assertEq(v.deposit(1_000e6), 1_000e6);
    }

    function testOperatorsCannotCrossRotate() public {
        // Each operator administers only the proxies it deployed — opB cannot
        // rotate opA's vault (registry check) even with a valid V2 behind it.
        SegmentOperator opA = new SegmentOperator();
        SegmentOperator opB = new SegmentOperator();
        address pA = opA.deployProxy(
            address(implV1),
            abi.encodeWithSelector(SegmentVault.initialize.selector, address(usdc))
        );
        SegmentVaultV2 implV2 = new SegmentVaultV2(address(opA));
        vm.expectRevert();
        opB.rotate(pA, address(implV2));
        // And even bypassing the registry check, the proxy's own admin check holds:
        assert(SegmentVaultProxy(payable(pA)).admin() == address(opA));
        vm.prank(lp1);
        vm.expectRevert();
        SegmentVaultProxy(payable(pA)).upgradeTo(address(implV2));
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
}
