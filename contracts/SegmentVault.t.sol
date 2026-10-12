// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "./SegmentVault.sol";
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

    function testEmptyPoolWithNoSharesReopens() public {
        // PoolSettled only guards the empty-pool-with-outstanding-shares case; a pool that
        // returned to zero balance via ordinary full withdrawal must mint 1:1 again.
        vm.prank(lp1);
        vault.deposit(4_000e6);
        vm.prank(lp1);
        vault.withdrawAll();
        vm.prank(lp2);
        uint256 minted = vault.deposit(500e6);
        assertEq(minted, 500e6);
        assertEq(vault.valueOf(lp2), 500e6);
    }

    function testZeroAmountDepositReverts() public {
        vm.prank(lp1);
        vm.expectRevert();
        vault.deposit(0);
    }

    function testZeroSharesWithdrawReverts() public {
        vm.prank(lp1);
        vault.deposit(1_000e6);
        vm.prank(lp1);
        vm.expectRevert();
        vault.withdraw(0);
        // A caller with no shares cannot withdrawAll either.
        vm.prank(lp2);
        vm.expectRevert();
        vault.withdrawAll();
    }

    function testWithdrawMoreThanSharesReverts() public {
        vm.prank(lp1);
        vault.deposit(1_000e6);
        vm.prank(lp1);
        vm.expectRevert();
        vault.withdraw(1_001e6);
    }

    function testWithdrawAllTwiceRevertsSecond() public {
        vm.prank(lp1);
        vault.deposit(1_000e6);
        vm.prank(lp1);
        vault.withdrawAll();
        vm.prank(lp1);
        vm.expectRevert();
        vault.withdrawAll();
    }

    function testDepositWithoutApprovalReverts() public {
        address stranger = address(0xD00D);
        usdc.mint(stranger, 1_000e6); // balance but no allowance for the vault
        vm.prank(stranger);
        vm.expectRevert();
        vault.deposit(100e6);
    }

    function testFundWithoutApprovalReverts() public {
        address sponsor = address(0xF00D);
        usdc.mint(sponsor, 1_000e6);
        vm.prank(sponsor);
        vm.expectRevert();
        vault.fund(100e6);
    }

    function testZeroAmountFundReverts() public {
        vm.expectRevert();
        vault.fund(0);
    }

    function testPartialWithdrawKeepsProRataValue() public {
        // Burn half the shares after a funding round: the withdrawn half and the
        // remaining half are each worth principal + half the yield.
        vm.prank(lp1);
        vault.deposit(6_000e6);
        vault.fund(600e6); // NAV 6,600 on 6,000 shares
        vm.prank(lp1);
        uint256 out = vault.withdraw(3_000e6);
        assertEq(out, 3_300e6);
        assertEq(vault.valueOf(lp1), 3_300e6);
        assertEq(usdc.balanceOf(lp1), 7_300e6);
    }

    function testMultipleDepositsAccumulateShares() public {
        // Two deposits at the same NAV mint the same shares and exit together.
        vm.prank(lp1);
        uint256 m1 = vault.deposit(1_000e6);
        vm.prank(lp1);
        uint256 m2 = vault.deposit(1_000e6);
        assertEq(m1, m2);
        assertEq(vault.valueOf(lp1), 2_000e6);
        vm.prank(lp1);
        assertEq(vault.withdrawAll(), 2_000e6);
    }

    function testDepositDustAfterYieldMintsNothing() public {
        // Once NAV >> 1, a deposit smaller than one share's price mints zero
        // shares and must revert rather than taking funds for nothing.
        vm.prank(lp1);
        vault.deposit(1_000e6);
        usdc.mint(address(this), 1_000_000e6);
        vault.fund(1_000_000e6); // 1 share now costs >1,000 units
        vm.prank(lp2);
        vm.expectRevert();
        vault.deposit(1); // minted = 0 -> ZeroAmount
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
}
