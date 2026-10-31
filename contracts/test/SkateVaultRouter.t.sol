// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

import {SkateVaultRouter} from "../src/SkateVaultRouter.sol";
import {SkateMockSparkVault} from "../src/mocks/SkateMockSparkVault.sol";
import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";

/// @dev A vault whose deposit and redeem misbehave in one chosen way, to show the router catches it.
contract BadVault is ERC20 {
    enum Mode {
        Honest,
        FewerShares, // reports the full shares but mints half
        PullsLess, // takes half the assets it is approved for
        BurnsLess, // burns half the shares it is asked to redeem
        PaysLess, // reports the full assets but pays half
        Reenters, // calls back into the router mid-call
        KeepsApproval // pulls nothing through transferFrom and leaves the approval standing
    }

    address public immutable asset;
    Mode public mode;
    SkateVaultRouter internal router;

    constructor(address asset_) ERC20("Bad vault", "BAD") {
        asset = asset_;
    }

    function set(Mode m, SkateVaultRouter r) external {
        mode = m;
        router = r;
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function deposit(uint256 assets, address receiver) external returns (uint256) {
        if (mode == Mode.Reenters) router.deposit(IERC4626(address(this)), receiver, 1, 1);
        uint256 pulled = mode == Mode.PullsLess ? assets / 2 : assets;
        if (mode != Mode.KeepsApproval) IERC20(asset).transferFrom(msg.sender, address(this), pulled);
        _mint(receiver, mode == Mode.FewerShares ? assets / 2 : assets);
        return assets;
    }

    function redeem(uint256 shares, address receiver, address owner) external returns (uint256) {
        if (mode == Mode.Reenters) router.redeem(IERC4626(address(this)), receiver, 1, 1);
        _burn(owner, mode == Mode.BurnsLess ? shares / 2 : shares);
        IERC20(asset).transfer(receiver, mode == Mode.PaysLess ? shares / 2 : shares);
        return shares;
    }
}

/// @notice SkateVaultRouter against the testnet Spark vault mock and against vaults that misbehave.
contract SkateVaultRouterTest is Test {
    SkateMockToken internal usdg;
    SkateMockSparkVault internal vault;
    SkateVaultRouter internal router;
    BadVault internal bad;
    address internal acct = makeAddr("account");
    address internal donor = makeAddr("donor");

    /// @dev Spark's spUSDG rate on Robinhood Chain (3.80% a year).
    uint256 internal constant VSR = 1_000_000_001_182_641_576_793_209_935;
    uint256 internal constant RAY = 1e27;

    function setUp() public {
        vm.warp(1_790_000_000);
        usdg = new SkateMockToken("Global Dollar", "USDG", 6, 10_000e6, address(this));
        vault = new SkateMockSparkVault(address(usdg), "Spark Savings USDG", "spUSDG", VSR, 10_000e6, address(this));
        usdg.setMinter(address(vault), true);
        router = new SkateVaultRouter();
        bad = new BadVault(address(usdg));
        usdg.mint(address(bad), 1_000_000e6);
        // A year of yield, so chi isn't 1 and rounding shows.
        vm.warp(block.timestamp + 365 days);
    }

    /// @dev What a skate9 account does: pay the router, then call it for that amount, in one transaction.
    function _deposit(IERC4626 v, uint256 assets, uint256 minShares) internal returns (uint256 shares) {
        usdg.mint(acct, assets);
        vm.startPrank(acct);
        usdg.transfer(address(router), assets);
        shares = router.deposit(v, acct, assets, minShares);
        vm.stopPrank();
    }

    function _redeem(IERC4626 v, uint256 shares, uint256 minAssets) internal returns (uint256 assets) {
        vm.startPrank(acct);
        IERC20(address(v)).transfer(address(router), shares);
        assets = router.redeem(v, acct, shares, minAssets);
        vm.stopPrank();
    }

    function _empty() internal view {
        assertEq(usdg.balanceOf(address(router)), 0, "router keeps no USDG");
        assertEq(vault.balanceOf(address(router)), 0, "router keeps no shares");
        assertEq(usdg.allowance(address(router), address(vault)), 0, "approval reset");
    }

    /* THE WHOLE BALANCE (v8, DOS-4): type(uint256).max spends all that was paid in */

    function test_redeem_maxTakesWhatArrived() public {
        uint256 shares = _deposit(IERC4626(address(vault)), 1_000e6, 1);
        // A full close signed for all the shares, after a trim took some: the account pays in what's left.
        uint256 paid = shares * 95 / 100;
        uint256 expected = vault.previewRedeem(paid);
        vm.startPrank(acct);
        vault.transfer(address(router), paid);
        vm.expectEmit(address(router));
        emit SkateVaultRouter.Redeemed(address(vault), acct, paid, expected);
        uint256 assets = router.redeem(IERC4626(address(vault)), acct, type(uint256).max, expected);
        vm.stopPrank();
        assertEq(assets, expected);
        _empty();
    }

    /// @dev A:H604: a deposit refuses the whole balance, so a donation sitting here can't join someone's buy (and trip
    /// its premium check); only a redeem (a full close) takes what arrived.
    function test_H604_depositRefusesTheWholeBalance() public {
        usdg.mint(address(router), 500e6);
        vm.expectRevert(SkateVaultRouter.WholeBalanceOnRedeemOnly.selector);
        router.deposit(IERC4626(address(vault)), acct, type(uint256).max, 1);
    }

    function test_max_withNothingPaidInReverts() public {
        vm.expectRevert(SkateVaultRouter.NothingToDo.selector);
        router.redeem(IERC4626(address(vault)), acct, type(uint256).max, 1);
    }

    /* SPARK MOCK */

    function test_deposit_givesTheVaultsShares() public {
        uint256 expected = vault.previewDeposit(1_000e6);
        usdg.mint(address(router), 1_000e6);
        vm.expectEmit(address(router));
        emit SkateVaultRouter.Deposited(address(vault), acct, 1_000e6, expected);
        uint256 shares = router.deposit(IERC4626(address(vault)), acct, 1_000e6, expected);
        assertEq(shares, expected);
        assertEq(vault.balanceOf(acct), expected);
        // A year at 3.80%: a share is worth ~1.038 USDG, so 1,000 USDG buys ~963.4 shares.
        assertApproxEqRel(shares, 963.391e6, 1e14);
        _empty();
    }

    function test_redeem_givesTheVaultsAssets() public {
        uint256 shares = _deposit(IERC4626(address(vault)), 1_000e6, 1);
        vm.warp(block.timestamp + 30 days);
        uint256 expected = vault.previewRedeem(shares);
        vm.prank(acct);
        vault.transfer(address(router), shares);
        vm.expectEmit(address(router));
        emit SkateVaultRouter.Redeemed(address(vault), acct, shares, expected);
        uint256 assets = router.redeem(IERC4626(address(vault)), acct, shares, expected);
        assertEq(assets, expected);
        assertEq(usdg.balanceOf(acct), expected);
        // A month of 3.80% on 1,000 USDG.
        assertApproxEqRel(assets, 1_003.0701e6, 1e14);
        _empty();
    }

    function testFuzz_roundTrip_neverGainsAndRoundsDown(uint256 assets, uint32 wait) public {
        assets = bound(assets, 1, 1e15);
        uint256 shares = vault.previewDeposit(assets);
        vm.assume(shares > 0);
        assertEq(_deposit(IERC4626(address(vault)), assets, shares), assets * RAY / vault.nowChi());
        // Straight back: never more than went in.
        assertLe(vault.previewRedeem(shares), assets);
        vm.warp(block.timestamp + wait);
        uint256 expected = shares * vault.nowChi() / RAY;
        assertEq(_redeem(IERC4626(address(vault)), shares, expected), expected);
        _empty();
    }

    /* EXACT AMOUNTS */

    function test_donationCantChangeWhatADepositBuys() public {
        // Someone sends the router USDG before the account's call: the deposit still spends exactly what the account
        // paid, and the extra goes back to the caller (the account, which refunds its owner).
        usdg.mint(donor, 500e6);
        vm.prank(donor);
        usdg.transfer(address(router), 500e6);
        uint256 expected = vault.previewDeposit(1_000e6);
        uint256 shares = _deposit(IERC4626(address(vault)), 1_000e6, expected);
        assertEq(shares, expected);
        assertEq(usdg.balanceOf(acct), 500e6, "the donation went to the caller");
        _empty();
    }

    function test_donationCantChangeWhatARedeemSells() public {
        uint256 shares = _deposit(IERC4626(address(vault)), 1_000e6, 1);
        uint256 extra = _deposit(IERC4626(address(vault)), 300e6, 1);
        vm.prank(acct);
        vault.transfer(donor, extra);
        vm.prank(donor);
        vault.transfer(address(router), extra);
        uint256 expected = vault.previewRedeem(shares);
        assertEq(_redeem(IERC4626(address(vault)), shares, expected), expected);
        assertEq(vault.balanceOf(acct), extra, "the donated shares went back to the caller");
        _empty();
    }

    function test_refusesMoreThanWasPaid() public {
        usdg.mint(address(router), 999e6);
        vm.expectRevert(abi.encodeWithSelector(SkateVaultRouter.NotPaid.selector, 999e6, 1_000e6));
        router.deposit(IERC4626(address(vault)), acct, 1_000e6, 1);
        deal(address(usdg), address(router), 0);

        uint256 shares = _deposit(IERC4626(address(vault)), 1_000e6, 1);
        vm.prank(acct);
        vault.transfer(address(router), shares);
        vm.expectRevert(abi.encodeWithSelector(SkateVaultRouter.NotPaid.selector, shares, shares + 1));
        router.redeem(IERC4626(address(vault)), acct, shares + 1, 1);
    }

    /* PULL (2026-10-29 final F-02): a caller that approved the router pays by approval */

    function test_pull_depositTakesExactlyTheAmount() public {
        usdg.mint(acct, 1_500e6);
        usdg.mint(donor, 500e6);
        vm.prank(donor);
        usdg.transfer(address(router), 500e6);
        uint256 expected = vault.previewDeposit(1_000e6);
        vm.startPrank(acct);
        usdg.approve(address(router), 1_200e6);
        uint256 shares = router.deposit(IERC4626(address(vault)), acct, 1_000e6, expected);
        vm.stopPrank();
        assertEq(shares, expected);
        // 1,000 pulled of the 1,200 approved; the 500 parked here went to the caller.
        assertEq(usdg.balanceOf(acct), 1_000e6, "paid 1,000, got the 500 donation");
        assertEq(usdg.allowance(acct, address(router)), 200e6, "only what it spent");
        _empty();
    }

    function test_pull_redeemMaxIsTheApprovalNotWhatsParked() public {
        uint256 shares = _deposit(IERC4626(address(vault)), 1_000e6, 1);
        uint256 extra = _deposit(IERC4626(address(vault)), 300e6, 1);
        vm.prank(acct);
        vault.transfer(donor, extra);
        vm.prank(donor);
        vault.transfer(address(router), extra);
        // A full close after a trim: the account approves what it has left to sell.
        uint256 sold = shares * 95 / 100;
        uint256 expected = vault.previewRedeem(sold);
        vm.startPrank(acct);
        vault.approve(address(router), sold);
        vm.expectEmit(address(router));
        emit SkateVaultRouter.Redeemed(address(vault), acct, sold, expected);
        uint256 assets = router.redeem(IERC4626(address(vault)), acct, type(uint256).max, expected);
        vm.stopPrank();
        assertEq(assets, expected, "redeemed what was approved");
        assertEq(vault.balanceOf(acct), shares - sold + extra, "the parked shares went to the caller");
        assertEq(vault.allowance(acct, address(router)), 0);
        _empty();
    }

    function test_pull_shortApprovalReverts() public {
        usdg.mint(acct, 1_000e6);
        vm.startPrank(acct);
        usdg.approve(address(router), 999e6);
        vm.expectRevert();
        router.deposit(IERC4626(address(vault)), acct, 1_000e6, 1);
        vm.stopPrank();
    }

    function test_pull_onlyFromTheCaller() public {
        // The account's approval is the account's: anyone else calling pulls from itself (nothing approved: the
        // prefunded path, with nothing paid in).
        usdg.mint(acct, 1_000e6);
        vm.prank(acct);
        usdg.approve(address(router), 1_000e6);
        vm.prank(donor);
        vm.expectRevert(SkateVaultRouter.NothingToDo.selector);
        router.redeem(IERC4626(address(vault)), donor, type(uint256).max, 1);
        vm.prank(donor);
        vm.expectRevert(abi.encodeWithSelector(SkateVaultRouter.NotPaid.selector, 0, 1_000e6));
        router.deposit(IERC4626(address(vault)), donor, 1_000e6, 1);
        assertEq(usdg.allowance(acct, address(router)), 1_000e6, "untouched");
        assertEq(usdg.balanceOf(acct), 1_000e6);
    }

    /* MINIMUMS AND BAD CALLS */

    function test_deposit_refusesBelowItsMinimum() public {
        uint256 expected = vault.previewDeposit(1_000e6);
        usdg.mint(address(router), 1_000e6);
        vm.expectRevert(abi.encodeWithSelector(SkateVaultRouter.TooLittleReceived.selector, expected, expected + 1));
        router.deposit(IERC4626(address(vault)), acct, 1_000e6, expected + 1);
    }

    function test_redeem_refusesBelowItsMinimum() public {
        uint256 shares = _deposit(IERC4626(address(vault)), 1_000e6, 1);
        uint256 expected = vault.previewRedeem(shares);
        vm.prank(acct);
        vault.transfer(address(router), shares);
        vm.expectRevert(abi.encodeWithSelector(SkateVaultRouter.TooLittleReceived.selector, expected, expected + 1));
        router.redeem(IERC4626(address(vault)), acct, shares, expected + 1);
    }

    function test_dustThatRoundsToNoShares_reverts() public {
        // 1 unit buys 0 shares once a share is worth more than a unit.
        assertEq(vault.previewDeposit(1), 0);
        usdg.mint(address(router), 1);
        vm.expectRevert(abi.encodeWithSelector(SkateVaultRouter.TooLittleReceived.selector, 0, 1));
        router.deposit(IERC4626(address(vault)), acct, 1, 1);
    }

    function test_refusesNoMinimumNoReceiverAndNothing() public {
        usdg.mint(address(router), 1_000e6);
        vm.expectRevert(SkateVaultRouter.NoMinimum.selector);
        router.deposit(IERC4626(address(vault)), acct, 1_000e6, 0);
        vm.expectRevert(SkateVaultRouter.InvalidReceiver.selector);
        router.deposit(IERC4626(address(vault)), address(0), 1_000e6, 1);
        vm.expectRevert(SkateVaultRouter.InvalidReceiver.selector);
        router.deposit(IERC4626(address(vault)), address(router), 1_000e6, 1);
        vm.expectRevert(SkateVaultRouter.NothingToDo.selector);
        router.deposit(IERC4626(address(vault)), acct, 0, 1);
        vm.expectRevert(SkateVaultRouter.NothingToDo.selector);
        router.redeem(IERC4626(address(vault)), acct, 0, 1);
        vm.expectRevert(SkateVaultRouter.NoMinimum.selector);
        router.redeem(IERC4626(address(vault)), acct, 1, 0);
    }

    function test_holdsNothingAfterAnyCall() public {
        uint256 shares = _deposit(IERC4626(address(vault)), 5_000e6, 1);
        _empty();
        _redeem(IERC4626(address(vault)), shares / 3, 1);
        _empty();
        _redeem(IERC4626(address(vault)), vault.balanceOf(acct), 1);
        _empty();
        assertEq(vault.balanceOf(acct), 0);
    }

    function test_redeem_sparkShortOfLiquidity_reverts() public {
        uint256 shares = _deposit(IERC4626(address(vault)), 1_000e6, 1);
        vault.setStrictLiquidity(true);
        vault.take(900e6);
        vm.prank(acct);
        vault.transfer(address(router), shares);
        vm.expectRevert(bytes("SparkVault/insufficient-liquidity"));
        router.redeem(IERC4626(address(vault)), acct, shares, 1);
    }

    /* MISBEHAVING VAULTS */

    function test_badVault_fewerSharesThanReported() public {
        bad.set(BadVault.Mode.FewerShares, router);
        usdg.mint(address(router), 1_000e6);
        vm.expectRevert(abi.encodeWithSelector(SkateVaultRouter.TooLittleReceived.selector, 500e6, 1_000e6));
        router.deposit(IERC4626(address(bad)), acct, 1_000e6, 1_000e6);
    }

    function test_badVault_takesLessThanApproved() public {
        bad.set(BadVault.Mode.PullsLess, router);
        usdg.mint(address(router), 1_000e6);
        vm.expectRevert(abi.encodeWithSelector(SkateVaultRouter.LeftoverBalance.selector, address(usdg), 500e6));
        router.deposit(IERC4626(address(bad)), acct, 1_000e6, 1);
    }

    function test_badVault_takesNothing() public {
        bad.set(BadVault.Mode.KeepsApproval, router);
        usdg.mint(address(router), 1_000e6);
        vm.expectRevert(abi.encodeWithSelector(SkateVaultRouter.LeftoverBalance.selector, address(usdg), 1_000e6));
        router.deposit(IERC4626(address(bad)), acct, 1_000e6, 1);
    }

    function test_badVault_burnsLessThanAsked() public {
        _badShares(1_000e6);
        bad.set(BadVault.Mode.BurnsLess, router);
        vm.expectRevert(abi.encodeWithSelector(SkateVaultRouter.LeftoverBalance.selector, address(bad), 500e6));
        router.redeem(IERC4626(address(bad)), acct, 1_000e6, 1);
    }

    function test_badVault_paysLessThanReported() public {
        _badShares(1_000e6);
        bad.set(BadVault.Mode.PaysLess, router);
        vm.expectRevert(abi.encodeWithSelector(SkateVaultRouter.TooLittleReceived.selector, 500e6, 1_000e6));
        router.redeem(IERC4626(address(bad)), acct, 1_000e6, 1_000e6);
    }

    function test_badVault_cannotReenter() public {
        bad.set(BadVault.Mode.Reenters, router);
        usdg.mint(address(router), 1_000e6);
        vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        router.deposit(IERC4626(address(bad)), acct, 1_000e6, 1);

        deal(address(usdg), address(router), 0);
        _badShares(1_000e6);
        bad.set(BadVault.Mode.Reenters, router);
        vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        router.redeem(IERC4626(address(bad)), acct, 1_000e6, 1);
    }

    function test_badVault_honestPathWorks() public {
        bad.set(BadVault.Mode.Honest, router);
        usdg.mint(address(router), 1_000e6);
        assertEq(router.deposit(IERC4626(address(bad)), acct, 1_000e6, 1_000e6), 1_000e6);
        assertEq(usdg.allowance(address(router), address(bad)), 0);
    }

    /// @dev Put `shares` of the bad vault in the router, as an account selling them would.
    function _badShares(uint256 shares) internal {
        bad.set(BadVault.Mode.Honest, router);
        usdg.mint(address(router), shares);
        router.deposit(IERC4626(address(bad)), address(this), shares, 1);
        bad.transfer(address(router), shares);
    }
}
