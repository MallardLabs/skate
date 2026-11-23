// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MarketParams, Id, Position} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";

import {SkateAccount, Swap, ChunkParams} from "../../src/SkateAccount.sol";
import {SkateAccountCore} from "../../src/SkateAccountCore.sol";
import {SkateAccountMoves} from "../../src/SkateAccountMoves.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {SkateAccountV5Base} from "../SkateAccountV5.t.sol";
import {IPreLiquidate} from "../SkateAccountBase.sol";
import {SkateBundles} from "../SkateBundles.sol";

/// @dev A route that keeps the prefunded loan token and pays back exactly `amount` collateral: any price the order's
/// tolerance allows, which a keeper can reach with any allowlisted router by moving the pool around its own fill.
contract V9RevPayRoute {
    function pay(IERC20 collateral, address to, uint256 amount) external {
        collateral.transfer(to, amount);
    }
}

/// @dev Helpers for the review of test/v9/V9Orders.t.sol (A:F-15, B:L-8, B:L-5, A:H587, B:L-13, A:H586): variants
/// the regression tests don't cover. Tests named test_REV_GAP_* assert the behavior the v9 NatSpec promises and FAIL
/// on the v9 source in this copy (each one is a v9 gap); the rest pass. Two contracts (via-IR can't fit one).
abstract contract V9ReviewT3Base is SkateAccountV5Base {
    uint256 internal constant WAD = 1e18;

    /* HELPERS */

    function _ltvNow() internal view returns (uint256) {
        uint256 v = value(NVDA, pos(NVDA, acct).collateral);
        return v == 0 ? 0 : owed() * WAD / v;
    }

    function _line() internal view returns (uint256) {
        return mp().lltv - 0.03e18;
    }

    /// @dev Anyone supplies `amount` NVDA as collateral on the account's behalf (Morpho needs no authorization).
    function _donate(address who, uint256 amount) internal {
        deal(address(nvda()), who, amount);
        vm.startPrank(who);
        nvda().approve(address(d.morpho), amount);
        d.morpho.supplyCollateral(mp(), amount, acct, "");
        vm.stopPrank();
    }

    /// @dev The owner adds `amount` NVDA through the account (an open with no buy).
    function _ownerAdds(uint256 amount) internal {
        deal(address(nvda()), user, amount);
        SkateAccount.OpenParams memory p;
        p.market = mp();
        p.depositCollateral = amount;
        p.deadline = type(uint256).max;
        vm.prank(user);
        account().open(p);
    }

    /// @dev Gap2TrimBand's order: 10k USDG at 3x for the first chunk, then 3 borrow-only chunks of `chunkBorrow`.
    function _gapOrder(uint256 chunkBorrow, uint64 maxLtv)
        internal
        returns (SkateAccount.OpenParams memory first, ChunkParams memory rest)
    {
        factory.setKeeper(keeper);
        deal(address(d.usdg), user, 10_000e6);
        first = SkateAccount.OpenParams({
            market: mp(),
            depositCollateral: 0,
            depositLoan: 10_000e6,
            borrowAssets: 20_000e6,
            minCollateralOut: quote(NVDA, address(d.usdg), 30_000e6) * 995 / 1000,
            maxOracleDeviationBps: DEV_BPS,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            maxFeeBps: 100,
            maxLtv: 1e18,
            swap: _buyOn(NVDA)
        });
        rest = ChunkParams({
            depositLoan: 0,
            borrowAssets: chunkBorrow * 3,
            chunks: 3,
            maxOracleDeviationBps: 100,
            minInterval: 60,
            deadline: uint40(vm.getBlockTimestamp() + 2 days),
            maxLtv: maxLtv
        });
    }

    function _tryFill(Swap memory s) internal returns (bool ok, bytes4 err) {
        vm.prank(keeper, keeper);
        try account().fillChunk(_id(), 1, s) returns (uint256 bought) {
            ok = bought > 0;
        } catch (bytes memory e) {
            if (e.length >= 4) err = bytes4(e);
        }
    }

    function _nextFill() internal {
        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
    }

    function _trimAs(address who, address pl, uint256 shares) internal returns (uint256 seized, uint256 repaid) {
        deal(address(d.usdg), who, 1_000_000e6);
        vm.startPrank(who);
        d.usdg.approve(pl, type(uint256).max);
        (seized, repaid) = IPreLiquidate(pl).preLiquidate(acct, 0, shares, "");
        vm.stopPrank();
    }

    /// @dev After a fill that put the position past the trim line: a stranger authorizes the trimmer skate9 lists, and
    /// the keeper's key trims a slice. Logs the trimmer's gain at the oracle price.
    function _syncAndTrim(address pl) internal {
        vm.prank(makeAddr("stranger"));
        account().syncTrims(mp());
        assertEq(account().trimmer(_id()), pl, "anyone authorized the listed trimmer");
        uint256 before = pos(NVDA, acct).collateral;
        (uint256 seized, uint256 repaid) = _trimAs(keeper, pl, uint256(pos(NVDA, acct).borrowShares) / 25);
        assertLt(pos(NVDA, acct).collateral, before, "trimmed");
        console2.log("trim repaid (USDG)", repaid / 1e6);
        console2.log("trimmer's gain at the oracle (USDG cents)", (value(NVDA, seized) - repaid) / 1e4);
    }

    function _pay(V9RevPayRoute route, uint256 amount) internal view returns (Swap memory) {
        return Swap({
            target: address(route),
            spender: address(0),
            prefund: true,
            data: abi.encodeCall(V9RevPayRoute.pay, (nvda(), acct, amount))
        });
    }
}

/// @notice B:L-5 / A:H587: the trim line a fill is held to.
contract V9ReviewT3TrimLineTest is V9ReviewT3Base {

    /// B:L-5, A:H587 (GAP, fails on v9): an order placed before skate9 lists trims on its market (its line is then its
    /// own 76.9% ceiling). skate9 lists gentle trims at 74%; nobody has synced this account yet. The keeper's third fill
    /// should be held to the 74% line, but fillChunk reads the account's stored `trimmer[id]` (still zero), so it lands
    /// at ~75%; then anyone's syncTrims authorizes the trimmer and the keeper's key trims the fill's result: the
    /// Gap2TrimBand attack, with the sync after the fill instead of before it.
    function test_REV_GAP_BL5_trimsListedAfterPlacementFillBeforeSync() public {
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _gapOrder(3_200e6, uint64(mp().lltv - 1e15));
        _place(first, rest);
        assertEq(account().trimmer(_id()), address(0), "no trims when placed");
        address pl = _listTrims();
        assertEq(factory.trimmerFor(mp()), pl, "skate9 lists them now");
        assertEq(account().trimmer(_id()), address(0), "the account hasn't synced");

        for (uint256 k; k < 2; ++k) {
            _nextFill();
            assertGt(_fill(), 0);
        }
        assertLt(_ltvNow(), _line(), "fills 1 and 2 stay under 74%");

        _nextFill();
        (bool filled, bytes4 err) = _tryFill(urSwap(address(d.usdg)));
        if (filled) {
            console2.log("fill 3 landed at LTV (WAD)", _ltvNow());
            assertGt(_ltvNow(), _line(), "past the listed trim line");
            _syncAndTrim(pl);
        }
        assertFalse(filled, "GAP: the fill crossed the trim line skate9 lists, then anyone synced and it was trimmed");
        assertEq(err, SkateAccountFactory.LtvTooHigh.selector);
    }

    /// B:L-5, A:H587 (GAP, fails on v9): the realistic retune. The market's trimmer starts at 76% (1 point early) when
    /// the order is placed; skate9 moves it to 74% (3 points, the most MAX_TRIM_EARLY allows, so the retune PoC's 7-point
    /// version no longer applies but this one does). The keeper fills before anyone syncs: fillChunk holds it to the
    /// old 76% line, it lands at ~75%, and after anyone's syncTrims the new trimmer trims it.
    function test_REV_GAP_BL5_trimLineRetunedAfterPlacementFillBeforeSync() public {
        address pl76 = _trimmer(mp().lltv - 0.01e18);
        factory.setPreLiquidation(mp(), pl76);
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _gapOrder(3_200e6, uint64(mp().lltv - 1e15));
        _place(first, rest);
        assertEq(account().trimmer(_id()), pl76, "placed under a 76% trim line");

        address pl74 = _trimmer(_line());
        factory.setPreLiquidation(mp(), pl74);
        assertEq(factory.trimmerFor(mp()), pl74, "retuned to 74%");

        for (uint256 k; k < 2; ++k) {
            _nextFill();
            assertGt(_fill(), 0);
        }
        assertLt(_ltvNow(), _line());

        _nextFill();
        (bool filled, bytes4 err) = _tryFill(urSwap(address(d.usdg)));
        if (filled) {
            console2.log("fill 3 landed at LTV (WAD)", _ltvNow());
            assertGt(_ltvNow(), _line(), "past the new trim line");
            _syncAndTrim(pl74);
        }
        assertFalse(filled, "GAP: the fill was held to the old 76% line; after anyone's sync the 74% trimmer trims it");
        assertEq(err, SkateAccountFactory.LtvTooHigh.selector);
    }

    /// B:L-5 (control for the two gaps above, passes): the same listing after placement, but a stranger syncs first:
    /// the third fill then reverts LtvTooHigh at the 74% line. The only difference is who goes first.
    function test_REV_BL5_trimsListedAfterPlacementSyncedFirstRefused() public {
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _gapOrder(3_200e6, uint64(mp().lltv - 1e15));
        _place(first, rest);
        address pl = _listTrims();
        vm.prank(makeAddr("stranger"));
        account().syncTrims(mp());
        assertEq(account().trimmer(_id()), pl);
        for (uint256 k; k < 2; ++k) {
            _nextFill();
            assertGt(_fill(), 0);
        }
        _nextFill();
        (bool filled, bytes4 err) = _tryFill(urSwap(address(d.usdg)));
        assertFalse(filled);
        assertEq(err, SkateAccountFactory.LtvTooHigh.selector);
    }

    /// B:L-5 residual (review), fixed in v9 by TRIM_LINE_MARGIN; before it, the cap had no margin. Trims on and
    /// synced, an order whose worst end sits under the 74% line, then a ~4.8% drop that leaves the position at ~72.3%.
    /// Every fill price inside the order's 1% tolerance is fair game for the keeper, so it pays the least collateral
    /// that still passes checkLtv: the position lands within a raw unit of value of the line. An hour of interest
    /// later it is trimmable, the keeper's key trims it, and the trim ends the order.
    function test_REV_BL5_fillCantLandOnTheTrimLine() public {
        address pl = _listTrims();
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _gapOrder(1_905e6, uint64(mp().lltv - 1e15));
        _place(first, rest);
        assertEq(account().trimmer(_id()), pl);
        _nextFill();
        assertGt(_fill(), 0, "fill 1");

        V9RevPayRoute route = new V9RevPayRoute();
        factory.setRouter(address(route), true);
        deal(address(nvda()), address(route), 1_000e18);

        // Set the price so that a fill at the oracle lands just under the line, and one at the order's floor just over.
        uint256 gross;
        {
            (uint256 loanIn, uint256 borrow) = _next();
            gross = loanIn + borrow;
            uint256 a = gross - (gross * FEE_BPS + 9_999) / 10_000;
            uint256 targetValue = (owed() + borrow) * WAD / _line() - a * 995 / 1000;
            market(NVDA).feed.setAnswer(int256(targetValue * 1e20 / pos(NVDA, acct).collateral), vm.getBlockTimestamp());
        }
        vm.warp(vm.getBlockTimestamp() + 61);
        uint256 before = _ltvNow();
        console2.log("LTV before fill 2 (WAD)", before);
        assertLt(before, _line(), "not trimmable before the fill");

        uint256 net = gross - (gross * FEE_BPS + 9_999) / 10_000;
        (uint256 fair, uint256 floor) = factory.swapBounds(mp(), net, false, 100, 0);
        uint256 snap = vm.snapshotState();
        (bool okFair,) = _tryFill(_pay(route, fair));
        vm.revertToState(snap);
        (bool okFloor, bytes4 errFloor) = _tryFill(_pay(route, floor));
        vm.revertToState(snap);
        // v9 (review fix): fills stay TRIM_LINE_MARGIN under the line, so a fill the keeper prices to land just under it
        // is refused even at the oracle price, and nothing is left trimmable an hour later.
        assertFalse(okFair, "within the margin of the line, refused even at the oracle price");
        assertFalse(okFloor, "and at the floor");
        assertEq(errFloor, SkateAccountFactory.LtvTooHigh.selector);
        assertLt(_ltvNow(), _line(), "the position stays under the line");
    }

}

/// @notice A:F-15 / B:L-8 (when a loss of collateral ends the order), A:H586 and B:L-13.
contract V9ReviewT3EndRuleTest is V9ReviewT3Base {

    /// A:F-15, B:L-8 (passes): the `held < collateralAfter` boundary. After a partial liquidation, a donor who returns
    /// one wei less than was seized can't keep the order; returning every wei seized (the liquidator's whole take,
    /// with the debt it repaid already gone) does. So keeping a liquidated order alive costs a third party more than
    /// the liquidation earned.
    function test_REV_AF15_onlyReturningEveryWeiSeizedKeepsTheOrder() public {
        _place();
        uint256 ca = orderOf(_id()).collateralAfter;
        assertEq(ca, pos(NVDA, acct).collateral);
        _priceAtLtv(0.8e18);
        _liquidate(0, pos(NVDA, acct).borrowShares / 4);
        uint256 seized = ca - pos(NVDA, acct).collateral;
        assertGt(seized, 0);

        uint256 snap = vm.snapshotState();
        _donate(attacker, seized - 1);
        _nextFill();
        uint256 userBefore = usdg().balanceOf(user);
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(_id(), 3, 30_000e6);
        assertEq(_fill(), 0, "one wei short: the order ends");
        assertEq(usdg().balanceOf(user) - userBefore, 30_000e6);
        vm.revertToState(snap);

        _donate(attacker, seized);
        assertEq(pos(NVDA, acct).collateral, ca, "held == collateralAfter");
        _nextFill();
        assertGt(_fill(), 0, "every wei returned: the order goes on");
        assertEq(orderOf(_id()).chunksLeft, 2);
    }

    /// A:F-15, B:L-8 (GAP, fails on v9; the other ordering of V9OrdersGap's top-up-then-trim): a liquidation takes
    /// collateral, then the owner adds back what was seized through the account. The position did lose collateral to a
    /// liquidation since the last fill, which the NatSpec says ends the order, but `collateralAfter` never counts the
    /// owner's top-up, so `held >= collateralAfter` and the keeper re-levers the liquidated position. The fix proposed
    /// for V9OrdersGap (raise collateralAfter by a collateral-only open's deposit while an order is live) ends both.
    function test_REV_GAP_AF15_liquidationThenOwnerTopUpKeepsFilling() public {
        _place();
        uint256 ca = orderOf(_id()).collateralAfter;
        _priceAtLtv(0.8e18);
        _liquidate(0, pos(NVDA, acct).borrowShares / 4);
        uint256 seized = ca - pos(NVDA, acct).collateral;
        _ownerAdds(seized);
        assertEq(pos(NVDA, acct).collateral, ca);

        market(NVDA).feed.setAnswer(180e8, vm.getBlockTimestamp());
        _nextFill();
        uint256 bought = _fill();
        console2.log("bought after the liquidation (NVDA wei)", bought);
        assertEq(bought, 0, "GAP: the keeper re-levered a position liquidated since its last fill");
    }

    /// A:F-15 x the session (passes): an order placed in session on a session market. On Saturday a fill reverts
    /// SessionClosed, but once the position has been liquidated the keeper's call ends the order and refunds the reserve
    /// anyway: the end check runs before the price guard, so a liquidated order doesn't wait for Monday.
    function test_REV_AF15_liquidatedOrderEndsWhileSessionClosed() public {
        SkateAccountFactory.Guard memory g = testGuard(mp(), 1e6);
        g.session = true;
        factory.setGuard(mp(), g, market(NVDA).poolKey);
        assertFalse(factory.sessionClosed(), "placed in session");
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        rest.deadline = uint40(vm.getBlockTimestamp() + 6 days);
        _place(first, rest);

        uint256 t = (vm.getBlockTimestamp() + 3 days) % 7 days;
        vm.warp(vm.getBlockTimestamp() + 5 days - t + 1 hours); // Saturday 01:00 UTC
        assertTrue(factory.sessionClosed());
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.SessionClosed.selector);
        account().fillChunk(_id(), 1, urSwap(address(d.usdg)));

        _priceAtLtv(0.8e18);
        _liquidate(0, pos(NVDA, acct).borrowShares / 4);
        uint256 userBefore = usdg().balanceOf(user);
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(_id(), 3, 30_000e6);
        vm.prank(keeper, keeper);
        assertEq(account().fillChunk(_id(), 1, urSwap(address(d.usdg))), 0);
        assertEq(usdg().balanceOf(user) - userBefore, 30_000e6);
        assertEq(account().reserved(address(d.usdg)), 0);
    }

    /* A:H586: A MOVE FROM AN OLDER skate9 ACCOUNT ENDS A LIVE ORDER TOO */

    /// A:H586 (passes): V9Orders covers the wallet move; this is the other source, the owner's account on an older
    /// factory (the successor path). The new account has a live order on the market; the move ends it and refunds it.
    function test_REV_AH586_predecessorMoveEndsLiveOrder() public {
        openFirst(10e18, 30_000);
        (SkateAccountFactory next, address b) = _nextVersion();
        next.setPredecessor(address(factory), true);
        next.setRouter(d.uniswap.universalRouter, true);
        next.setKeeper(keeper);
        factory.setSuccessor(address(next));
        vm.prank(user);
        account().authorizeSuccessor(b);

        // A chunk order on the new account, on the same market.
        deal(address(d.usdg), user, 40_000e6);
        vm.prank(user);
        d.usdg.approve(b, type(uint256).max);
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _orderOn(NVDA, 40_000e6, 2, 0.72e18);
        first.swap = Swap({
            target: d.uniswap.universalRouter,
            spender: address(0),
            prefund: true,
            data: SkateBundles.swapCalldata(
                market(NVDA).poolKey, address(d.usdg), SkateBundles.Bounds(0, 0), b, vm.getBlockTimestamp()
            )
        });
        vm.prank(user);
        next.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        assertEq(SkateAccount(b).reserved(address(d.usdg)), 30_000e6, "live order on the new account");

        uint256 userBefore = usdg().balanceOf(user);
        vm.expectEmit(true, false, false, true, b);
        emit SkateAccountCore.OrderEnded(_id(), 3, 30_000e6);
        vm.prank(user);
        SkateAccountMoves(b).migrate(mp(), acct, _empty(), _empty(), 100);
        assertEq(pos(NVDA, acct).collateral, 0, "moved");
        assertEq(SkateAccount(b).reserved(address(d.usdg)), 0);
        assertEq(usdg().balanceOf(user) - userBefore, 30_000e6, "reserve refunded");
        (Id[] memory ids,) = SkateAccount(b).liveOrders();
        assertEq(ids.length, 0);
        assertEq(next.ordersCount(), 0);
    }

    /* B:L-13: THE FIRST CHUNK OF A CHUNK ORDER NAMES ITS CEILING TOO */

    /// B:L-13 (passes): openChunked's first chunk is an open: a first.maxLtv below where it lands reverts LtvTooHigh
    /// even though the order's own ceiling (rest.maxLtv 72%) would accept it; a first.maxLtv above it goes through.
    function test_REV_BL13_firstChunkHonorsItsMaxLtv() public {
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        first.maxLtv = 0.6e18; // the first chunk lands at ~66.7%
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.LtvTooHigh.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        assertEq(factory.ordersCount(), 0);

        first.maxLtv = 0.7e18;
        _place(first, rest);
        assertEq(orderOf(_id()).chunksLeft, 3);
        assertLe(_ltvNow(), 0.7e18);
    }
}
