// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {SkateMockSparkVault} from "../src/mocks/SkateMockSparkVault.sol";
import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";

/// @notice The testnet spUSDG: Spark's savings-rate accrual and rounding, paid out in full.
contract SkateMockSparkVaultTest is Test {
    SkateMockToken internal usdg;
    SkateMockSparkVault internal vault;
    address internal user = makeAddr("user");
    address internal keeper = makeAddr("keeper");

    uint256 internal constant RAY = 1e27;
    /// @dev Robinhood Chain mainnet spUSDG `vsr` on 2026-10-19: 3.80% a year.
    uint256 internal constant VSR = 1_000_000_001_182_641_576_793_209_935;

    function setUp() public {
        vm.warp(1_790_000_000);
        usdg = new SkateMockToken("Global Dollar", "USDG", 6, 10_000e6, address(this));
        vault = new SkateMockSparkVault(address(usdg), "Spark Savings USDG", "spUSDG", VSR, 10_000e6, address(this));
        usdg.setMinter(address(vault), true);
        usdg.mint(user, 1_000_000e6);
        vm.prank(user);
        usdg.approve(address(vault), type(uint256).max);
    }

    function test_mirrorsSparkVaultV2() public view {
        assertEq(vault.asset(), address(usdg));
        assertEq(vault.decimals(), 6);
        assertEq(vault.symbol(), "spUSDG");
        assertEq(vault.chi(), RAY);
        assertEq(vault.vsr(), VSR);
        assertEq(vault.minVsr(), RAY);
        // Spark's cap on Robinhood: 6% a year.
        assertEq(vault.maxVsr(), 1_000_000_001_847_694_957_439_350_562);
    }

    function test_growsAtTheSavingsRate() public {
        vm.warp(block.timestamp + 365 days);
        assertApproxEqRel(vault.nowChi(), 1.038e27, 1e9, "3.80% a year");
        assertEq(vault.convertToAssets(1e6), vault.nowChi() / 1e21);
        // drip stores it: nothing changes on read.
        uint256 c = vault.nowChi();
        assertEq(vault.drip(), c);
        assertEq(vault.chi(), c);
        assertEq(vault.rho(), block.timestamp);
        assertEq(vault.nowChi(), c);
    }

    function test_depositAndRedeem_roundDown_mintAndWithdraw_roundUp() public {
        vm.warp(block.timestamp + 100 days);
        uint256 chi = vault.nowChi();
        vm.startPrank(user);
        uint256 shares = vault.deposit(1_000e6, user);
        assertEq(shares, 1_000e6 * RAY / chi);
        uint256 paid = vault.mint(1_000e6, user);
        assertEq(paid, (1_000e6 * chi - 1) / RAY + 1);
        uint256 burned = vault.withdraw(500e6, user, user);
        assertEq(burned, (500e6 * RAY - 1) / chi + 1);
        uint256 got = vault.redeem(500e6, user, user);
        assertEq(got, 500e6 * chi / RAY);
        vm.stopPrank();

        assertEq(vault.previewDeposit(1_000e6), 1_000e6 * RAY / chi);
        assertEq(vault.previewMint(1_000e6), paid);
        assertEq(vault.previewWithdraw(500e6), burned);
        assertEq(vault.previewRedeem(500e6), got);
    }

    function test_paysTheYieldInFull() public {
        vm.prank(user);
        uint256 shares = vault.deposit(100_000e6, user);
        vm.warp(block.timestamp + 365 days);
        assertEq(vault.maxRedeem(user), shares);
        assertEq(vault.maxWithdraw(user), vault.convertToAssets(shares));
        uint256 before = usdg.balanceOf(user);
        vm.prank(user);
        uint256 out = vault.redeem(shares, user, user);
        // The vault held 100k; it mints the ~3.8k of yield it is short.
        assertApproxEqRel(out, 103_800e6, 1e12);
        assertEq(usdg.balanceOf(user) - before, out);
        assertEq(usdg.balanceOf(address(vault)), 0);
        assertEq(vault.totalSupply(), 0);
    }

    function test_redeemForAnother_needsAllowance() public {
        vm.prank(user);
        uint256 shares = vault.deposit(1_000e6, user);
        vm.expectRevert();
        vault.redeem(shares, address(this), user);
        vm.prank(user);
        vault.approve(address(this), shares);
        vault.redeem(shares, address(this), user);
        assertEq(vault.balanceOf(user), 0);
    }

    function test_setVsr_bySetterWithinBounds_keepsWhatAccrued() public {
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateMockSparkVault.NotSetter.selector);
        vault.setVsr(RAY);
        vault.setSetter(keeper, true);

        vm.warp(block.timestamp + 365 days);
        uint256 accrued = vault.nowChi();
        uint256 cap = vault.maxVsr();
        vm.startPrank(keeper, keeper);
        vm.expectRevert(SkateMockSparkVault.VsrOutOfBounds.selector);
        vault.setVsr(RAY - 1);
        vm.expectRevert(SkateMockSparkVault.VsrOutOfBounds.selector);
        vault.setVsr(cap + 1);
        vault.setVsr(RAY);
        vm.stopPrank();
        assertEq(vault.chi(), accrued);
        vm.warp(block.timestamp + 30 days);
        assertEq(vault.nowChi(), accrued, "0% from here");
    }

    function test_faucet_givesSharesBackedByUsdg() public {
        vm.warp(block.timestamp + 365 days);
        vm.prank(user);
        uint256 shares = vault.faucet();
        assertEq(vault.balanceOf(user), shares);
        assertApproxEqAbs(vault.convertToAssets(shares), 10_000e6, 1);
        assertEq(usdg.balanceOf(address(vault)), 10_000e6);
    }

    function test_refusesBadReceiver() public {
        vm.startPrank(user);
        vm.expectRevert(SkateMockSparkVault.InvalidReceiver.selector);
        vault.deposit(1e6, address(0));
        vm.expectRevert(SkateMockSparkVault.InvalidReceiver.selector);
        vault.deposit(1e6, address(vault));
        vm.stopPrank();
    }

    function test_strictLiquidity_paysOnlyWhatIsIdle_asSparkDoes() public {
        vm.prank(user);
        uint256 shares = vault.deposit(100_000e6, user);
        vm.warp(block.timestamp + 365 days);

        vm.expectRevert();
        vm.prank(user);
        vault.take(1);
        vault.setStrictLiquidity(true);
        // Spark's Liquidity Layer has deployed all but 10k of it.
        vault.take(90_000e6);
        assertEq(usdg.balanceOf(address(vault)), 10_000e6);

        assertEq(vault.maxWithdraw(user), 10_000e6);
        assertEq(vault.maxRedeem(user), 10_000e6 * RAY / vault.nowChi());
        vm.expectRevert(bytes("SparkVault/insufficient-liquidity"));
        vault.previewRedeem(shares);
        vm.expectRevert(bytes("SparkVault/insufficient-liquidity"));
        vault.previewWithdraw(10_000e6 + 1);
        vm.startPrank(user);
        vm.expectRevert(bytes("SparkVault/insufficient-liquidity"));
        vault.redeem(shares, user, user);
        vm.expectRevert(bytes("SparkVault/insufficient-liquidity"));
        vault.withdraw(10_000e6 + 1, user, user);
        // What is idle still pays out, and nothing is minted to cover the rest.
        vault.withdraw(10_000e6, user, user);
        vm.stopPrank();
        assertEq(usdg.balanceOf(address(vault)), 0);

        // Off again: the shortfall is minted, as on the rest of testnet.
        vault.setStrictLiquidity(false);
        uint256 rest = vault.balanceOf(user);
        vm.prank(user);
        assertGt(vault.redeem(rest, user, user), 90_000e6);
    }
}
