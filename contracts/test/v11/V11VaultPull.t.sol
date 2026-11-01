// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";

import {SkateAccount, Swap} from "../../src/SkateAccount.sol";
import {SkateVaultRouter} from "../../src/SkateVaultRouter.sol";
import {SkateMockSparkVault} from "../../src/mocks/SkateMockSparkVault.sol";
import {SkateTestBase} from "../SkateLeverage.t.sol";

/// @notice 2026-10-29 final F-02, Earn (HS-1's vault variant, was the audit PoC
/// test_HS_vaultWholeCloseRevertsOnParkedShares in test/audit-poc/HSSettle.t.sol): a whole close through
/// SkateVaultRouter, prefunded, redeems every share the router holds (redeem(max)), so shares anyone parked there
/// joined the sale, and once Spark's idle USDG covered the close but not the parked shares too the vault refused it.
/// The router now pulls what a caller approved it for: a v11 account approves exactly what it sells (prefund off, the
/// router its spender, which the deploy script allows), so the close redeems that, and the parked shares go back to the
/// account and on to its owner. With no approval the router takes prefunded input as before, so older accounts work
/// unchanged.
contract V11VaultPullTest is SkateTestBase {
    SkateMockSparkVault internal vault;
    SkateVaultRouter internal router;
    uint256 internal sp;
    address internal acct;

    function setUp() public {
        vm.warp(1_790_000_000);
        _deploy();
        Deployment memory dm = d;
        addMarkets(dm, address(this), address(this), addedCollaterals());
        for (uint256 i = d.markets.length; i < dm.markets.length; ++i) {
            d.markets.push(dm.markets[i]);
        }
        sp = d.markets.length - 1;
        vault = SkateMockSparkVault(address(market(sp).token));
        router = dm.vaultRouter;
        assertTrue(dm.vaultRouterPull, "this source's router pulls");
        acct = d.accountFactory.accountOf(user);
        vm.startPrank(user);
        d.usdg.faucet();
        d.usdg.faucet();
        d.usdg.approve(acct, type(uint256).max);
        vm.stopPrank();
    }

    /// @dev The vault leg as the SDK builds it: a v11 account approves the router (pull), an older one prefunds it.
    function _leg(bytes memory data, bool pull) internal view returns (Swap memory) {
        return
            Swap({target: address(router), spender: pull ? address(router) : address(0), prefund: !pull, data: data});
    }

    /// @dev Earn's 5x loop on 2,000 USDG, at the fee in force (none yet here: a market's first fee waits FEE_DELAY).
    function _open(bool pull) internal {
        uint16 fee = d.accountFactory.feeBps(market(sp).id);
        uint256 swapIn = 10_000e6 - (10_000e6 * fee + 9_999) / 10_000;
        SkateAccount.OpenParams memory p = SkateAccount.OpenParams({
            market: market(sp).params,
            depositCollateral: 0,
            depositLoan: 2_000e6,
            borrowAssets: 8_000e6,
            minCollateralOut: vault.previewDeposit(swapIn),
            maxOracleDeviationBps: 10,
            deadline: block.timestamp + DEADLINE,
            maxFeeBps: fee,
            maxLtv: 1e18,
            swap: _leg(abi.encodeCall(SkateVaultRouter.deposit, (IERC4626(address(vault)), acct, swapIn, 1)), pull)
        });
        vm.prank(user);
        d.accountFactory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    /// @dev accountReduceTx's whole vault sale: redeem(max) with a 1-wei minimum.
    function _wholeClose(bool pull) internal view returns (SkateAccount.ReduceParams memory) {
        return SkateAccount.ReduceParams({
            market: market(sp).params,
            repayShares: type(uint256).max,
            collateralToSell: type(uint256).max,
            minLoanOut: 1,
            maxOracleDeviationBps: 10,
            withdrawRest: false,
            deadline: block.timestamp + DEADLINE,
            swap: _leg(
                abi.encodeCall(SkateVaultRouter.redeem, (IERC4626(address(vault)), acct, type(uint256).max, 1)), pull
            )
        });
    }

    /// @dev Someone parks 50 USDG of shares in the router, and Spark's Liquidity Layer deploys the vault's USDG down to
    /// the close plus 20 USDG (the PoC's setting).
    function _parkAndSqueeze() internal returns (uint256 parked) {
        uint256 shares = d.morpho.position(market(sp).id, acct).collateral;
        uint256 assets = vault.convertToAssets(shares);
        parked = _park(50e6);
        vault.setStrictLiquidity(true);
        vault.take(IERC20(address(d.usdg)).balanceOf(address(vault)) - (assets + 20e6));
    }

    /// @dev Someone buys `amount` USDG of the vault's shares and parks them in the router.
    function _park(uint256 amount) internal returns (uint256 parked) {
        deal(address(d.usdg), attacker, amount);
        vm.startPrank(attacker);
        IERC20(address(d.usdg)).approve(address(vault), amount);
        parked = vault.deposit(amount, attacker);
        IERC20(address(vault)).transfer(address(router), parked);
        vm.stopPrank();
    }

    function _assertEmpty() internal view {
        assertEq(IERC20(address(vault)).balanceOf(address(router)), 0, "no shares left in the router");
        assertEq(IERC20(address(d.usdg)).balanceOf(address(router)), 0, "no USDG left in the router");
        assertEq(IERC20(address(vault)).balanceOf(acct), 0, "no shares left in the account");
        assertEq(IERC20(address(d.usdg)).balanceOf(acct), 0, "no USDG left in the account");
        assertEq(IERC20(address(vault)).allowance(acct, address(router)), 0, "approval reset");
    }

    // F-02: shares parked in the router no longer block an Earn whole close. Prefunded (an older account), the close
    // still redeems them too and the vault refuses it; pulled (v11), it redeems what the account sold, and the parked
    // shares go to the owner.
    function test_F02_pullCloseSellsOnlyWhatTheAccountSold() public {
        _open(true);
        uint256 parked = _parkAndSqueeze();

        vm.prank(user);
        vm.expectRevert(bytes("SparkVault/insufficient-liquidity"));
        SkateAccount(acct).reduce(_wholeClose(false));

        uint256 wallet = IERC20(address(vault)).balanceOf(user);
        vm.prank(user);
        SkateAccount(acct).reduce(_wholeClose(true));
        assertEq(d.morpho.position(market(sp).id, acct).borrowShares, 0, "closed");
        assertEq(IERC20(address(vault)).balanceOf(user) - wallet, parked, "the parked shares went on to the owner");
        _assertEmpty();
    }

    // F-02: older accounts prefund the router, which then spends what was paid in, as before: an open and a whole close
    // (redeem(max) of all it holds) land with nothing left behind.
    function test_F02_prefundedLegsUnchanged() public {
        _open(false);
        vm.prank(user);
        SkateAccount(acct).reduce(_wholeClose(false));
        assertEq(d.morpho.position(market(sp).id, acct).borrowShares, 0);
        assertEq(d.morpho.position(market(sp).id, acct).collateral, 0);
        _assertEmpty();
    }

    // F-02: a pulled partial sale redeems exactly the shares named, whatever else sits in the router, and a pulled buy
    // deposits exactly the USDG named: donations go back to the account and on to the owner.
    function test_F02_pullLegsSpendExactlyWhatTheyName() public {
        uint256 parked = _park(30e6);
        deal(address(d.usdg), attacker, 40e6);
        vm.prank(attacker);
        IERC20(address(d.usdg)).transfer(address(router), 40e6);
        uint256 wallet = IERC20(address(d.usdg)).balanceOf(user);
        _open(true);
        // The donated USDG came back with the buy; the open's own leftovers too (none).
        assertEq(IERC20(address(d.usdg)).balanceOf(user) + 2_000e6 - wallet, 40e6, "the donated USDG to the owner");

        uint256 shares = d.morpho.position(market(sp).id, acct).collateral;
        uint256 sell = shares / 4;
        uint256 walletShares = IERC20(address(vault)).balanceOf(user);
        SkateAccount.ReduceParams memory r = _wholeClose(true);
        r.repayShares = d.morpho.position(market(sp).id, acct).borrowShares / 4;
        r.collateralToSell = sell;
        r.minLoanOut = vault.previewRedeem(sell) * 999 / 1_000;
        r.swap = _leg(abi.encodeCall(SkateVaultRouter.redeem, (IERC4626(address(vault)), acct, sell, 1)), true);
        vm.prank(user);
        SkateAccount(acct).reduce(r);
        assertEq(d.morpho.position(market(sp).id, acct).collateral, shares - sell, "sold what was named");
        assertEq(IERC20(address(vault)).balanceOf(user) - walletShares, parked, "the parked shares to the owner");
        _assertEmpty();
    }
}
