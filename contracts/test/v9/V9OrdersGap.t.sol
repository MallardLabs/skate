// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {SkateAccount} from "../../src/SkateAccount.sol";
import {SkateAccountV5Base} from "../SkateAccountV5.t.sol";

/// @notice A residual of A:F-15 / B:L-8 that a review found in v9, fixed: collateral the owner adds through the account
/// while an order is live now counts toward `collateralAfter`. (Before the fix:
/// SkateAccount's NatSpec says an order ends when "the position loses collateral any other way (a trim or a
/// liquidation)", but fillChunk compares the position's collateral with `collateralAfter`, which only the order's own
/// chunks set. Collateral the owner adds through the account in between (open with depositCollateral alone) is never
/// added to it, so a trim or a liquidation that takes less than that top-up goes unnoticed and the keeper keeps
/// filling the trimmed position. Fills stay under the order's ceiling and the trim line, so the impact is small.)
contract V9OrdersGapTest is SkateAccountV5Base {
    function _ltv() internal view returns (uint256) {
        return owed() * 1e18 / value(NVDA, pos(NVDA, acct).collateral);
    }

    /// A:F-15 / B:L-8 residual: the owner tops up 2 NVDA in the trim band, a trim then takes ~1.3 NVDA, the price
    /// recovers, and the next fill buys into the trimmed position instead of ending the order.
    function test_AF15_ownerTopUpThenTrimShouldStillEndOrder() public {
        address pl = _listTrims();
        _place();
        _priceAtLtv(0.76e18);

        // The owner adds 2 NVDA through the account to get away from trims; not quite enough.
        SkateAccount.OpenParams memory p;
        p.market = mp();
        p.depositCollateral = 2e18;
        p.deadline = type(uint256).max;
        vm.prank(user);
        account().open(p);
        assertGt(_ltv(), mp().lltv - 0.03e18, "still in the trim band");

        uint256 before = pos(NVDA, acct).collateral;
        _trim(pl, uint256(pos(NVDA, acct).borrowShares) / 100);
        assertLt(pos(NVDA, acct).collateral, before, "the trim took collateral");
        // v9 (review fix): the owner's top-up counts toward collateralAfter, so a trim of less than it still shows.
        assertLt(pos(NVDA, acct).collateral, orderOf(_id()).collateralAfter, "under the order's mark");

        market(NVDA).feed.setAnswer(180e8, vm.getBlockTimestamp());
        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
        uint256 userBefore = usdg().balanceOf(user);
        uint256 bought = _fill();

        // What the NatSpec promises: a trimmed position's order ends and its reserve goes back.
        assertEq(bought, 0, "the keeper filled a position that was trimmed since its last fill");
        assertEq(orderOf(_id()).chunksLeft, 0, "order should have ended");
        assertEq(usdg().balanceOf(user) - userBefore, 30_000e6, "reserve should have come back");
    }
}
