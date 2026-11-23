// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {SkateAccount, ChunkParams} from "../../src/SkateAccount.sol";
import {SkateAccountCore} from "../../src/SkateAccountCore.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {SkateAccountV5Base} from "../SkateAccountV5.t.sol";

/// @notice The 2026-10-29 audit's dossier questions that came back as design, kept as regression tests (they were the
/// PoCs in test/audit-poc/DossierLeads.t.sol, prefix DQ; DQ-7 is test_S02_replacedPoolEndsOldOrders in V11Fixes):
/// third-party gifts during an order, reduce's approval and the reserve, dust buys, and a fill that fails its LTV
/// ceiling after a price drop.
contract V11DossierLeadsTest is SkateAccountV5Base {
    /* DQ-2: third-party collateral and repayments during a live order */

    /// Anyone may supply collateral or repay for the account between fills. The fill still goes through and the order
    /// records the collateral it now sees (held + bought), so the gift neither ends nor bricks the order.
    function test_DQ2_thirdPartyGiftsBetweenFillsKeepTheOrder() public {
        _place();
        uint256 before = pos(NVDA, acct).collateral;

        deal(address(nvda()), attacker, 1e18);
        deal(address(d.usdg), attacker, 1_000e6);
        vm.startPrank(attacker);
        nvda().approve(address(d.morpho), type(uint256).max);
        usdg().approve(address(d.morpho), type(uint256).max);
        d.morpho.supplyCollateral(mp(), 1e18, acct, "");
        d.morpho.repay(mp(), 1_000e6, 0, acct, "");
        vm.stopPrank();
        assertEq(pos(NVDA, acct).collateral, before + 1e18);

        vm.warp(vm.getBlockTimestamp() + 61);
        uint256 bought = _fill();
        assertGt(bought, 0, "fill went through");
        SkateAccountCore.ChunkOrder memory o = orderOf(_id());
        assertEq(o.chunksLeft, 2, "order kept");
        assertEq(uint256(o.collateralAfter), pos(NVDA, acct).collateral, "tracks gift + fill");
    }

    /* DQ-3: reduce's max approval lets Morpho pull reserved deposits, but the proceeds check refuses it */

    /// A reduce whose sale returns less than the repay: Morpho pulls the repay from a balance that holds the order's
    /// reserve (and succeeds), then the account's proceeds check (A:657) reverts the whole action.
    function test_DQ3_shortSaleCannotSpendTheReserve() public {
        _place();
        uint256 reserve = account().reserved(address(d.usdg));
        uint256 debt = owed();
        assertGt(reserve, debt, "the reserve alone could pay the repay");

        SkateAccount.ReduceParams memory p = SkateAccount.ReduceParams({
            market: mp(),
            repayShares: type(uint256).max,
            collateralToSell: quoteIn(NVDA, address(nvda()), debt / 2),
            minLoanOut: 1,
            maxOracleDeviationBps: DEV_BPS,
            withdrawRest: false,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            swap: urSwap(address(nvda()))
        });
        vm.prank(user);
        try account().reduce(p) {
            fail();
        } catch (bytes memory err) {
            assertEq(bytes4(err), SkateAccountCore.TooLittleReceived.selector);
            (uint256 received, uint256 minimum) = abi.decode(_args(err), (uint256, uint256));
            // The proceeds check (repay + fee), not the route's own minimum: Morpho's pull had already succeeded.
            assertGe(minimum, debt, "A:657 fired");
            assertLt(received, debt);
        }
        assertEq(account().reserved(address(d.usdg)), reserve);
        assertEq(usdg().balanceOf(acct), reserve);
    }

    /* DQ-4: a buy's floor is zero only for dust */

    function test_DQ4_buyFloorZeroOnlyForDust() public view {
        // One raw unit in: the fee (rounded up) takes it all and the swap gets nothing to price.
        (uint256 minimum, uint256 fee) = factory.checkBuy(mp(), 1, DEV_BPS, 0, 100, 0);
        assertEq(fee, 1);
        assertEq(minimum, 0);
        // Two raw units (2e-6 USDG): a floor of billions of NVDA wei.
        (minimum,) = factory.checkBuy(mp(), 2, DEV_BPS, 0, 100, 0);
        assertGt(minimum, 0);
    }

    /* DQ-5: a fill that passed checkOrderFits can fail checkLtv; the order stays, and the deposit comes back */

    function test_DQ5_fillFailsLtvAfterPriceDrop_orderStaysAndRefunds() public {
        factory.setKeeper(keeper);
        deal(address(d.usdg), user, 40_000e6);
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _orderOn(NVDA, 40_000e6, 2, 0.68e18);
        _place(first, rest);
        uint256 reserve = account().reserved(address(d.usdg));

        // The price falls 7%; the pool follows the oracle.
        (, int256 answer,,,) = market(NVDA).feed.latestRoundData();
        market(NVDA).feed.setAnswer(answer * 93 / 100, vm.getBlockTimestamp());
        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
        market(NVDA).feed.setAnswer(answer * 93 / 100, vm.getBlockTimestamp());

        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.LtvTooHigh.selector);
        account().fillChunk(_id(), 1, urSwap(address(d.usdg)));
        assertEq(orderOf(_id()).chunksLeft, 3, "order intact");
        assertEq(account().reserved(address(d.usdg)), reserve, "reserve intact");

        // Anyone ends it after the deadline; the owner can cancel any time before.
        uint256 snap = vm.snapshotState();
        uint256 walletBefore = usdg().balanceOf(user);
        vm.prank(user);
        account().cancelOrder(_id());
        assertEq(usdg().balanceOf(user) - walletBefore, reserve, "cancel refunds");
        vm.revertToState(snap);
        vm.warp(uint256(rest.deadline) + 1);
        vm.prank(attacker);
        account().expireOrder(_id());
        assertEq(usdg().balanceOf(user) - walletBefore, reserve, "expiry refunds");
    }

    /* HELPERS */

    function _args(bytes memory err) internal pure returns (bytes memory out) {
        out = new bytes(err.length - 4);
        for (uint256 i; i < out.length; ++i) {
            out[i] = err[i + 4];
        }
    }
}
