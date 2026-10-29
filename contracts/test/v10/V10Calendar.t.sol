// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {SkateAccount, ChunkParams} from "../../src/SkateAccount.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {V9PoolGuardBase} from "../v9/V9PoolGuard.t.sol";

/// @notice v10's closure calendar (audit 2026-10-24 review, REMEDIATION.md "for a future version"): keeper fills on
/// session markets stop once the calendar runs out, and a closure counts with the weekend or closure it runs into.
contract V10CalendarTest is V9PoolGuardBase {
    uint256 internal constant THU = 3 days;

    function _closure(uint256 from, uint256 until) internal pure returns (SkateAccountFactory.Closure[] memory list) {
        list = new SkateAccountFactory.Closure[](1);
        list[0] = SkateAccountFactory.Closure({from: uint40(from), until: uint40(until)});
    }

    // A calendar that runs out stops keeper fills on session markets, in session, until the owner sends the next one;
    // the owner's own opens don't depend on it.
    function test_calendarRunOutStopsFills() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _placeProd(3 days);
        uint256 end = vm.getBlockTimestamp() + 1 hours;
        factory.setClosures(_closure(end - 2 hours, end));
        assertEq(factory.calendarEnd(), end);

        vm.warp(end);
        _fresh();
        d.marketMaker.alignAll();
        assertTrue(factory.sessionClosed(), "the calendar ran out");
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.SessionClosed.selector));
        assertEq(uint256(factory.checkOpen(mp())), 300, "opens still pass");

        factory.setClosures(_withCalendar(new SkateAccountFactory.Closure[](0)));
        assertFalse(factory.sessionClosed());
        _fill();
        assertEq(orderOf(_id()).chunksLeft, 2, "fills again");
    }

    // An empty list is a calendar that has run out.
    function test_emptyCalendarStopsFills() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _placeProd(3 days);
        factory.setClosures(new SkateAccountFactory.Closure[](0));
        assertEq(factory.calendarEnd(), 0);
        assertTrue(factory.sessionClosed());
        vm.warp(vm.getBlockTimestamp() + 61);
        d.marketMaker.alignAll();
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.SessionClosed.selector));
    }

    // Only session markets wait for the calendar: setUp's guard has no session and fills with none.
    function test_calendarRunOutLeavesNonSessionMarkets() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        factory.setClosures(new SkateAccountFactory.Closure[](0));
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        rest.deadline = uint40(vm.getBlockTimestamp() + 3 days);
        _place(first, rest);
        assertFalse(factory.guardOf(_id()).session);
        vm.warp(vm.getBlockTimestamp() + 61);
        d.marketMaker.alignAll();
        _fill();
        assertEq(orderOf(_id()).chunksLeft, 2);
    }

    // A Friday holiday (Friday 00:00 to Saturday 02:00 UTC) and the weekend after it are one closed stretch: on the
    // Saturday a stock price from Thursday's regular close (20:00 UTC) still passes, judged from Friday 00:00. v9
    // judged it from Saturday 00:00 and refused it until Monday's session.
    function test_fridayHolidayRunsIntoTheWeekend() public {
        _warpTo(THU + 20 hours);
        _fresh();
        _prodGuard();
        uint256 lastRound = vm.getBlockTimestamp();
        int256 answer = market(NVDA).feed.latestAnswer();
        _warpTo(FRI);
        uint256 fri = vm.getBlockTimestamp();
        factory.setClosures(_withCalendar(_closure(fri, fri + 1 days + 2 hours)));

        _warpTo(SAT + 12 hours);
        d.usdgFeed.setAnswer(1e8, vm.getBlockTimestamp());
        d.marketMaker.alignAll();
        _stampNvda(answer, lastRound);
        assertEq(vm.getBlockTimestamp() - lastRound, 40 hours);
        assertEq(uint256(factory.checkOpen(mp())), 300, "Thursday's close, judged from Friday 00:00");

        // Without the holiday the weekend starts the stretch, and the same price is refused.
        factory.setClosures(_withCalendar(new SkateAccountFactory.Closure[](0)));
        vm.expectRevert(abi.encodeWithSelector(SkateAccountFactory.StalePrice.selector, _nvdaFeed()));
        factory.checkOpen(mp());
        vm.clearMockedCalls();
    }

    // The walk back stops at the first open second: a price that was already stale when the holiday began stays
    // refused over the weekend.
    function test_fridayHolidayDoesntReachADeadFeed() public {
        _warpTo(THU);
        _fresh();
        _prodGuard();
        uint256 lastRound = vm.getBlockTimestamp() - 3 hours; // Wednesday 21:00 UTC: 27h before Friday 00:00
        int256 answer = market(NVDA).feed.latestAnswer();
        _warpTo(FRI);
        uint256 fri = vm.getBlockTimestamp();
        factory.setClosures(_withCalendar(_closure(fri, fri + 1 days + 2 hours)));
        _warpTo(SAT + 12 hours);
        d.usdgFeed.setAnswer(1e8, vm.getBlockTimestamp());
        d.marketMaker.alignAll();
        _stampNvda(answer, lastRound);
        vm.expectRevert(abi.encodeWithSelector(SkateAccountFactory.StalePrice.selector, _nvdaFeed()));
        factory.checkOpen(mp());
        vm.clearMockedCalls();
    }

    // A 13:00 close, the holiday after it and the weekend chain into one stretch (Christmas 2026: Thursday 24 Dec 18:00
    // UTC to Monday 28 Dec 02:00 UTC): on the Sunday the price must have been fresh at Thursday's close.
    function test_earlyCloseHolidayAndWeekendChain() public {
        _warpTo(THU + 16 hours);
        _fresh();
        _prodGuard();
        int256 answer = market(NVDA).feed.latestAnswer();
        _warpTo(THU + 18 hours);
        uint256 close = vm.getBlockTimestamp();
        uint256 fri = close + 6 hours;
        SkateAccountFactory.Closure[] memory list = new SkateAccountFactory.Closure[](2);
        list[0] = SkateAccountFactory.Closure({from: uint40(close), until: uint40(fri + 2 hours)});
        list[1] = SkateAccountFactory.Closure({from: uint40(fri), until: uint40(fri + 1 days + 2 hours)});
        factory.setClosures(_withCalendar(list));

        vm.warp(fri + 2 days + 12 hours); // Sunday 12:00 UTC
        d.usdgFeed.setAnswer(1e8, vm.getBlockTimestamp());
        d.marketMaker.alignAll();
        // Fresh at the close: at most 26h before it.
        _stampNvda(answer, close - 26 hours);
        assertEq(uint256(factory.checkOpen(mp())), 300);
        _stampNvda(answer, close - 26 hours - 1);
        vm.expectRevert(abi.encodeWithSelector(SkateAccountFactory.StalePrice.selector, _nvdaFeed()));
        factory.checkOpen(mp());
        vm.clearMockedCalls();
    }
}
