// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {SkateMockFeed} from "../src/mocks/SkateMockFeed.sol";
import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";

/// @dev Testnet mocks (2026-10-21 audits): the feed can't move back in time or keep a past owner as updater, and a
/// mock stock token can report an issuer pause like the real ones.
contract SkateMocksTest is Test {
    SkateMockFeed internal feed;
    SkateMockToken internal token;
    address internal keeper = makeAddr("keeper");

    function setUp() public {
        vm.warp(1_790_000_000);
        feed = new SkateMockFeed(8, "NVDA / USD", 180e8, address(this));
        feed.setUpdater(keeper, true);
        token = new SkateMockToken("NVDA", "NVDA", 18, 1e18, address(this));
    }

    /// @dev A:H635: a delayed keeper run can't land an answer older than the one in force.
    function test_H635_feedRefusesAnOlderAnswer() public {
        vm.warp(block.timestamp + 600);
        vm.prank(keeper, keeper);
        feed.setAnswer(181e8, block.timestamp);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateMockFeed.OlderAnswer.selector);
        feed.setAnswer(179e8, block.timestamp - 300);
        (, int256 answer,, uint256 updatedAt,) = feed.latestRoundData();
        assertEq(answer, 181e8);
        assertEq(updatedAt, block.timestamp);
        // The same publish time (a re-stamp) is fine.
        vm.prank(keeper, keeper);
        feed.setAnswer(182e8, block.timestamp);
    }

    /// @dev A:H605: handing the feed over takes the old owner's updater role away and gives it to the new owner.
    function test_H605_setOwnerMovesTheUpdaterRole() public {
        address next = makeAddr("next");
        feed.setOwner(next);
        assertFalse(feed.isUpdater(address(this)));
        assertTrue(feed.isUpdater(next));
        vm.expectRevert(SkateMockFeed.NotUpdater.selector);
        feed.setAnswer(1, block.timestamp);
    }

    /// @dev B:L-48: a mock stock token reports an issuer pause only its owner can set.
    function test_L48_mockTokenReportsAPause() public {
        assertFalse(token.oraclePaused());
        token.setOraclePaused(true);
        assertTrue(token.oraclePaused());
        vm.prank(keeper, keeper);
        vm.expectRevert();
        token.setOraclePaused(false);
    }
}
