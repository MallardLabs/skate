// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IMorpho} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {MorphoBalancesLib} from "../../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";

import {SkateAccount} from "../../src/SkateAccount.sol";
import {SkateAccountMoves, MigrateParams} from "../../src/SkateAccountMoves.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {IPreLiquidationFactory} from "../SkateLeverage.t.sol";
import {IPreLiquidate} from "../SkateAccountBase.sol";
import {V12Base} from "./V12Base.sol";

/// @notice Regression tests from the 2026-12-09 review of the v12 moves.
contract V12MovesReviewTest is V12Base {
    using MorphoBalancesLib for IMorpho;

    function _listTrimsOn(uint256 i) internal returns (address pl) {
        pl = IPreLiquidationFactory(plFactory).createPreLiquidation(market(i).id, trimParams(_mp(i)));
        factory.setPreLiquidation(_mp(i), pl);
    }

    /// @dev Anyone may supply collateral for anyone on Morpho: 1 wei of NVDA into the user's account on market `i`.
    function _dust(uint256 i) internal {
        deal(address(nvda()), attacker, 1);
        vm.startPrank(attacker);
        nvda().approve(address(d.morpho), 1);
        d.morpho.supplyCollateral(_mp(i), 1, acct, "");
        vm.stopPrank();
    }

    /* R-01: someone else's dust on `to` must not stand in for a position the owner holds there */

    /// Trims switched off on `from` stay off on `to` though someone put 1 wei of collateral there first.
    function test_R01_dustOnToKeepsTrimsOff() public {
        address pl = _listTrimsOn(GALAXY);
        _openOn(NVDA, 10e18, 20_000);
        vm.prank(user);
        account().setTrims(mp(), false);
        _dust(GALAXY);

        MigrateParams memory p = _params(NVDA, GALAXY);
        p.maxLtv = 0.55e18;
        _move(p);
        assertTrue(account().trimsOff(market(GALAXY).id), "trims off on from stay off on to");
        assertEq(account().trimmer(market(GALAXY).id), address(0));
        assertFalse(d.morpho.isAuthorized(acct, pl));
    }

    /// A move with trims off that lands in `to`'s trim band isn't held to the trim line because of the dust.
    function test_R01_dustOnToDoesntHoldATrimsOffMoveToTheTrimLine() public {
        _listTrimsOn(GALAXY);
        _openOn(NVDA, 10e18, 20_000);
        _priceAtLtv(0.605e18);
        vm.prank(user);
        account().setTrims(mp(), false);
        _dust(GALAXY);

        MigrateParams memory p = _params(NVDA, GALAXY);
        p.maxLtv = 0.61e18;
        _move(p);
        _assertMoved(acct, NVDA, GALAXY, acct, p.maxLtv);
        assertTrue(account().trimsOff(market(GALAXY).id));
    }

    /// The v11 -> v12 hand-over (`migrate`) of a position in the trim band, with trims off on the older account: the
    /// dust used to switch trims on for it, and anyone could then trim it for the trim fee.
    function test_R01_dustOnAHandOverDoesntLetAnyoneTrim() public {
        address pl = _listTrimsOn(NVDA);
        (SkateAccountFactory old, address o) = _olderAccount();
        vm.prank(user);
        SkateAccount(o).setTrims(mp(), false);
        // NVDA falls until the older account sits at 75.5% LTV: past the 74% trim line, short of 77% liquidation.
        uint256 debt = d.morpho.expectedBorrowAssets(mp(), o);
        uint256 answer = debt * 1e38 / (0.755e18 * pos(NVDA, o).collateral);
        market(NVDA).feed.setAnswer(int256(answer), vm.getBlockTimestamp());
        _handOver(old, o);
        _dust(NVDA);

        vm.prank(user);
        SkateAccountMoves(acct).migrate(mp(), o, _empty(), _empty(), 0);
        assertEq(pos(NVDA, o).collateral, 0, "moved");

        // Anyone's 5% trim of the debt, for the trim fee: refused, since the account never let the trim contract in.
        uint256 shares = pos(NVDA, acct).borrowShares / 20;
        address t = makeAddr("trimmer");
        deal(address(d.usdg), t, 1_000_000e6);
        vm.startPrank(t);
        d.usdg.approve(pl, type(uint256).max);
        vm.expectRevert();
        IPreLiquidate(pl).preLiquidate(acct, 0, shares, "");
        vm.stopPrank();
        assertTrue(account().trimsOff(market(NVDA).id), "trims off on the older account stay off");
        assertFalse(d.morpho.isAuthorized(acct, pl));
    }

    /// The rule now: the owner holds a position on `to`, whose trims setting stands, when the account owes there.
    /// Collateral alone, which anyone can add, has no trims to keep: the moved position's choice applies to it.
    function test_R01_collateralOnlyOnToTakesTheMovedChoice() public {
        address pl = _listTrimsOn(GALAXY);
        _depositOn(GALAXY, 1e18);
        assertEq(account().trimmer(market(GALAXY).id), pl);
        _openOn(NVDA, 10e18, 20_000);
        vm.prank(user);
        account().setTrims(mp(), false);

        MigrateParams memory p = _params(NVDA, GALAXY);
        p.maxLtv = 0.55e18;
        _move(p);
        assertTrue(account().trimsOff(market(GALAXY).id));
        assertEq(account().trimmer(market(GALAXY).id), address(0));
        assertFalse(d.morpho.isAuthorized(acct, pl));
    }
}
