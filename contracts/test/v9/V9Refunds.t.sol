// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SkateAccount} from "../../src/SkateAccount.sol";
import {SkateAccountCore} from "../../src/SkateAccountCore.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {SkateAccountV5Base} from "../SkateAccountV5.t.sol";

/// @dev v9: a leftover refund the owner can't receive is reported (B:L-27), and any non-zero oraclePaused() answer
/// counts as paused (B:I-20).
contract V9RefundsTest is SkateAccountV5Base {
    /// @dev B:L-27: v8's _refund dropped a failed transfer silently; v9 emits RefundHeld and keeps the tokens for a
    /// sweep.
    function test_BL27_failedLeftoverRefundIsReported() public {
        openFirst(10e18, 30_000);
        // Something sits in the account (a donation), and the owner can't receive NVDA (a frozen address).
        deal(address(nvda()), acct, 1e18);
        vm.mockCallRevert(address(nvda()), abi.encodeWithSelector(IERC20.transfer.selector, user), "frozen");
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.RefundHeld(address(nvda()), 1e18);
        vm.prank(user);
        account().sweep(nvda());
        assertEq(nvda().balanceOf(acct), 1e18, "kept for a later sweep");
        vm.clearMockedCalls();
        vm.prank(user);
        account().sweep(nvda());
        assertEq(nvda().balanceOf(acct), 0);
    }

    /// @dev B:I-20: an answer that isn't false (here 2) is a pause, with or without pauseProbe. v8 reverted in
    /// abi.decode, which failed closed by accident.
    function test_BI20_nonZeroPauseAnswerIsAPause() public {
        vm.mockCall(address(nvda()), abi.encodeWithSignature("oraclePaused()"), abi.encode(uint256(2)));
        vm.expectRevert(SkateAccountFactory.PricePaused.selector);
        factory.checkOpen(mp());
        vm.mockCall(address(nvda()), abi.encodeWithSignature("oraclePaused()"), abi.encode(uint256(0)));
        factory.checkOpen(mp());
    }
}
