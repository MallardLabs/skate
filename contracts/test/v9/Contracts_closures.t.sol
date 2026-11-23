// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IMorpho} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {SkateAccountMoves} from "../../src/SkateAccountMoves.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {SetClosures} from "../../script/SetClosures.s.sol";

/// @dev Audit 2026-10-24 #18 (A:F-01's residual, Review_t1_guard's Thanksgiving tests): on a weekday the session gate
/// only knows the closures the owner schedules. These hold SetClosures' calendar to the 24/5 session's real gaps
/// through 2027 (NYSE's holidays and 13:00 closes, Robinhood's 24 Hour Market hours), and record what the list sent at
/// the v9 release, the one both testnet factories hold, leaves open.
contract ContractsClosuresTest is Test {
    SkateAccountFactory internal factory;
    SetClosures internal script;

    /// @dev 2026-10-28 00:00 UTC.
    uint256 internal constant NOW = 1_793_145_600;

    function setUp() public {
        factory = new SkateAccountFactory(
            IMorpho(address(1)), address(this), address(this), address(0), 0, 0, IPoolManager(address(0)), address(new SkateAccountMoves(IMorpho(address(1))))
        );
        script = new SetClosures();
        vm.warp(NOW);
    }

    /// @dev When the session stops and when it opens again, in UTC: 20:00 New York time the evening before a holiday
    /// (from the 13:00 close on an early-close day: when the feeds stop then isn't known) to 20:00 the evening the
    /// next trading day starts.
    function _gaps() internal pure returns (uint256[2][14] memory) {
        return [
            [uint256(1_795_654_800), 1_795_741_200], // Thanksgiving 2026: Wed 20:00 EST to Thu 20:00 EST
            [uint256(1_795_802_400), 1_796_000_400], // Fri 27 Nov 2026: the 13:00 EST close to Sun 20:00 EST
            [uint256(1_798_135_200), 1_798_419_600], // Thu 24 Dec 2026: 13:00 EST close, then Christmas, to Sun 27 Dec
            [uint256(1_798_765_200), 1_799_024_400], // New Year's Day 2027 (Fri)
            [uint256(1_800_061_200), 1_800_320_400], // Martin Luther King, Jr. Day (Mon 18 Jan)
            [uint256(1_802_480_400), 1_802_739_600], // Washington's Birthday (Mon 15 Feb)
            [uint256(1_806_019_200), 1_806_278_400], // Good Friday (26 Mar, EDT)
            [uint256(1_811_548_800), 1_811_808_000], // Memorial Day (Mon 31 May)
            [uint256(1_813_276_800), 1_813_536_000], // Juneteenth, observed Fri 18 Jun
            [uint256(1_814_572_800), 1_814_832_000], // Independence Day, observed Mon 5 Jul
            [uint256(1_820_016_000), 1_820_275_200], // Labor Day (Mon 6 Sep)
            [uint256(1_827_104_400), 1_827_190_800], // Thanksgiving 2027
            [uint256(1_827_252_000), 1_827_450_000], // Fri 26 Nov 2027: the 13:00 EST close
            [uint256(1_829_610_000), 1_829_869_200] // Christmas, observed Fri 24 Dec 2027: Thu 20:00 EST to Sun
        ];
    }

    /// @dev The list sent with setClosures at the v9 release (REMEDIATION.md admin call B2), as closures() answers on
    /// 46630 and 84532.
    function _releaseList() internal pure returns (SkateAccountFactory.Closure[] memory list) {
        uint40[2][11] memory l = [
            [uint40(1_795_651_200), 1_795_744_800],
            [uint40(1_798_156_800), 1_798_250_400],
            [uint40(1_798_761_600), 1_798_855_200],
            [uint40(1_800_057_600), 1_800_324_000],
            [uint40(1_802_476_800), 1_802_743_200],
            [uint40(1_806_019_200), 1_806_112_800],
            [uint40(1_811_548_800), 1_811_815_200],
            [uint40(1_813_276_800), 1_813_370_400],
            [uint40(1_814_572_800), 1_814_839_200],
            [uint40(1_820_016_000), 1_820_282_400],
            [uint40(1_827_100_800), 1_827_194_400]
        ];
        list = new SkateAccountFactory.Closure[](l.length);
        for (uint256 i; i < l.length; ++i) {
            list[i] = SkateAccountFactory.Closure(l[i][0], l[i][1]);
        }
    }

    function _closedAt(uint256 t) internal returns (bool) {
        vm.warp(t);
        return factory.sessionClosed();
    }

    // Every hour of every gap, and its last second, is closed to keeper fills; the trading days around them aren't.
    function test_18_calendarCoversEverySessionGap() public {
        factory.setClosures(script.upcoming(script.nyseClosures(), NOW));
        uint256[2][14] memory gaps = _gaps();
        for (uint256 i; i < gaps.length; ++i) {
            for (uint256 t = gaps[i][0]; t < gaps[i][1]; t += 1 hours) {
                assertTrue(_closedAt(t), string.concat("open in gap ", vm.toString(i), " at ", vm.toString(t)));
            }
            assertTrue(_closedAt(gaps[i][1] - 1), string.concat("open at the end of gap ", vm.toString(i)));
        }
        assertFalse(_closedAt(1_795_791_600), "Fri 27 Nov 2026 10:00 EST trades");
        assertFalse(_closedAt(1_798_124_400), "Thu 24 Dec 2026 10:00 EST trades");
        assertFalse(_closedAt(1_800_327_600), "Mon 18 Jan 2027 22:00 EST, after the holiday, trades");
        assertFalse(_closedAt(1_827_241_200), "Fri 26 Nov 2027 10:00 EST trades");
        assertFalse(_closedAt(1_829_574_000), "Thu 23 Dec 2027 10:00 EST trades");
    }

    // The calendar keeps every closure the release sent, unchanged, and adds the rest.
    function test_18_calendarKeepsTheReleaseList() public view {
        SkateAccountFactory.Closure[] memory sent = _releaseList();
        SkateAccountFactory.Closure[] memory list = script.nyseClosures();
        assertEq(list.length, 15);
        for (uint256 i; i < sent.length; ++i) {
            bool found;
            for (uint256 j; j < list.length; ++j) {
                found = found || (list[j].from == sent[i].from && list[j].until == sent[i].until);
            }
            assertTrue(found, string.concat("release closure ", vm.toString(i), " missing"));
        }
    }

    // What the release list leaves open: the six hours after each 13:00 close, until the gate's 19:00 EST, and, on v9,
    // Christmas 2027 (a whole Friday with the feeds frozen, the Thanksgiving case of Review_t1_guard). From v10 the
    // calendar runs out with the list's last closure (Thanksgiving 2027, to Friday 02:00 UTC), so from then fills stop.
    function test_18_releaseListLeavesGaps() public {
        factory.setClosures(_releaseList());
        assertEq(factory.calendarEnd(), 1_827_194_400);
        assertTrue(_closedAt(1_829_660_400), "Fri 24 Dec 2027 10:00 EST: the calendar ran out");
        assertFalse(_closedAt(1_795_802_400), "Fri 27 Nov 2026 13:00 EST");
        assertFalse(_closedAt(1_798_135_200), "Thu 24 Dec 2026 13:00 EST");
        assertTrue(_closedAt(1_827_252_000), "Fri 26 Nov 2027 13:00 EST: the calendar ran out");
    }

    // The script sends only closures that haven't ended, within what the factory holds, and nothing once 2027 is over.
    function test_18_upcomingDropsPastClosures() public view {
        SkateAccountFactory.Closure[] memory list = script.nyseClosures();
        assertLe(script.upcoming(list, NOW).length, factory.MAX_CLOSURES());
        assertEq(script.upcoming(list, 1_795_744_800).length, 14, "Thanksgiving 2026 over");
        assertEq(script.upcoming(list, 1_829_869_200).length, 0, "all over");
        for (uint256 i; i < list.length; ++i) {
            assertLt(list[i].from, list[i].until);
            if (i > 0) assertLe(list[i - 1].from, list[i].from, "in order");
        }
    }
}
