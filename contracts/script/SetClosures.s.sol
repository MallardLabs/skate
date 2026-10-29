// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {SkateSystem} from "./SkateSystem.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";

/// @notice Schedules the NYSE holidays and early closes on the deployment's account factory (setClosures), so keeper
/// chunk fills on stock markets stop while the 24/5 session is shut and the stock feeds don't move. setClosures
/// replaces the whole list, so this sends every closure in `nyseClosures` that hasn't ended. Add the next year's dates
/// and run it again before the last one ends.
/// @dev Usage: forge script script/SetClosures.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast --account <keystore>
/// (and the same with --rpc-url https://sepolia.base.org for the Base mirror). Run by anyone but the factory's owner
/// (a timelock on mainnet), it prints the call for the owner instead.
contract SetClosures is Script, SkateSystem {
    function run() external {
        string memory json = vm.readFile(string.concat("deployments/", vm.toString(block.chainid), ".json"));
        SkateAccountFactory f = loadDeployment(json).accountFactory;
        SkateAccountFactory.Closure[] memory list = upcoming(nyseClosures(), block.timestamp);
        require(list.length <= f.MAX_CLOSURES(), "more closures ahead than the factory holds");
        for (uint256 i; i < list.length; ++i) {
            console2.log("closure", list[i].from, list[i].until);
        }
        if (f.owner() != msg.sender) {
            console2.log("Not the owner: send this call from", f.owner());
            console2.logBytes(abi.encodeCall(SkateAccountFactory.setClosures, (list)));
            return;
        }
        vm.startBroadcast();
        f.setClosures(list);
        vm.stopBroadcast();
    }

    /// @notice NYSE's full-day holidays and 13:00 closes from Thanksgiving 2026 through 2027, as nyse.com lists them
    /// (markets/hours-calendars). New Year's Day 2028 is a Saturday and isn't observed.
    function nyseClosures() public pure returns (SkateAccountFactory.Closure[] memory list) {
        list = new SkateAccountFactory.Closure[](15);
        list[0] = holiday(2026, 11, 26); // Thanksgiving
        list[1] = earlyClose(2026, 11, 27);
        list[2] = earlyClose(2026, 12, 24);
        list[3] = holiday(2026, 12, 25); // Christmas
        list[4] = holiday(2027, 1, 1); // New Year's Day
        list[5] = holiday(2027, 1, 18); // Martin Luther King, Jr. Day
        list[6] = holiday(2027, 2, 15); // Washington's Birthday
        list[7] = holiday(2027, 3, 26); // Good Friday
        list[8] = holiday(2027, 5, 31); // Memorial Day
        list[9] = holiday(2027, 6, 18); // Juneteenth, observed
        list[10] = holiday(2027, 7, 5); // Independence Day, observed
        list[11] = holiday(2027, 9, 6); // Labor Day
        list[12] = holiday(2027, 11, 25); // Thanksgiving
        list[13] = earlyClose(2027, 11, 26);
        list[14] = holiday(2027, 12, 24); // Christmas, observed
    }

    /// @notice The closures in `list` that haven't ended at `now_`.
    function upcoming(SkateAccountFactory.Closure[] memory list, uint256 now_)
        public
        pure
        returns (SkateAccountFactory.Closure[] memory out)
    {
        uint256 n;
        for (uint256 i; i < list.length; ++i) {
            if (list[i].until > now_) ++n;
        }
        out = new SkateAccountFactory.Closure[](n);
        n = 0;
        for (uint256 i; i < list.length; ++i) {
            if (list[i].until > now_) out[n++] = list[i];
        }
    }

    /// @dev A full-day holiday. The session shuts at 20:00 New York time the evening before (00:00 UTC in summer, 01:00
    /// in winter) and opens again at 20:00 on the day, so the closure runs from 00:00 UTC to 02:00 UTC the next day. A
    /// Monday's starts with the weekend, Saturday 00:00 UTC: the feeds must have been fresh when a closure begins. A
    /// Friday's can't reach back that way: from Saturday 00:00 UTC the factory counts the weekend alone (its
    /// `_closedSince` checks the weekend first), so over that weekend a stock feed must date from Thursday 22:00 UTC,
    /// and stock opens are refused until Monday's session when the last round came earlier. Fills are off on weekends
    /// anyway; only a later factory version can change the opens.
    function holiday(uint256 y, uint256 m, uint256 d) internal pure returns (SkateAccountFactory.Closure memory) {
        uint256 day = utc(y, m, d);
        // A Monday: no time since Monday 00:00 UTC, counted as the factory does (1 January 1970 was a Thursday).
        uint256 from = (day + 3 days) % 7 days == 0 ? day - 2 days : day;
        return SkateAccountFactory.Closure(uint40(from), uint40(day + 1 days + 2 hours));
    }

    /// @dev A 13:00 close. Late trading, and Robinhood's 24/5 session, run to 17:00 New York time, but when the stock
    /// feeds stop on such a day isn't known, so the closure starts at the earliest they might: the 13:00 close, 18:00
    /// UTC in winter and 17:00 in summer. Early closes fall on 3 July (summer) and in late November and December
    /// (winter). It runs to 02:00 UTC the next day. A fill held back for a few hours costs little; one at a frozen
    /// price doesn't.
    function earlyClose(uint256 y, uint256 m, uint256 d) internal pure returns (SkateAccountFactory.Closure memory) {
        uint256 day = utc(y, m, d);
        uint256 close = m >= 4 && m <= 10 ? 17 hours : 18 hours;
        return SkateAccountFactory.Closure(uint40(day + close), uint40(day + 1 days + 2 hours));
    }

    /// @dev 00:00 UTC on `y`-`m`-`d` (Gregorian, year 1970 on), as a unix time: days from 1 March of year 0, less those
    /// to 1 January 1970.
    function utc(uint256 y, uint256 m, uint256 d) internal pure returns (uint256) {
        if (m <= 2) --y;
        uint256 era = y / 400;
        uint256 yoe = y - era * 400;
        uint256 doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
        uint256 doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        return (era * 146_097 + doe - 719_468) * 1 days;
    }
}
