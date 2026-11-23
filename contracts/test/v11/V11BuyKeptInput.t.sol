// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";

import {SkateAccount, Swap, ChunkParams} from "../../src/SkateAccount.sol";
import {SkateAccountCore} from "../../src/SkateAccountCore.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {SkateBundles} from "../SkateBundles.sol";
import {V9PoolGuardBase} from "../v9/V9PoolGuard.t.sol";

/// @notice 2026-10-29 final F-22 (D-01): a buy's route settles exactly what its planner sized, at the planner's fee,
/// and sweeps the rest back to the account. After a fee cut between planning and landing the account sends more than
/// that, and v11 as audited sized the oracle floor and the premium ceiling on what it sent: the floor counted loan
/// token the route handed back, so a tightly toleranced buy reverted TooLittleReceived, and the ceiling was looser by
/// the cut. A buy is now held to what its route kept (sent less what came back), but never less than the least it may
/// have been planned to swap (the loan token less the fee at the buy's cap), so a donation swept back with it can't
/// shrink the input and trip the premium check. The floor supplied up front is sized on that least too.
contract V11BuyKeptInputTest is V9PoolGuardBase {
    /* HELPERS */

    /// @dev skate9's fee of `bps` on `amount`, rounded up as the account rounds it.
    function _feeOf(uint256 amount, uint256 bps) internal pure returns (uint256) {
        return (amount * bps + 9_999) / 10_000;
    }

    /// @dev A 3x open on 10 NVDA with no minimum of its own (only the oracle floor stands behind it), planned at the
    /// fee in force and routed as the SDK routes it: exactly what the plan swaps, the rest swept back.
    function _planned(uint16 tolerance) internal returns (SkateAccount.OpenParams memory p, uint256 routeIn) {
        uint16 fee = factory.feeBps(_id());
        p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        p.minCollateralOut = 1;
        p.maxOracleDeviationBps = tolerance;
        p.maxFeeBps = fee;
        routeIn = p.borrowAssets - _feeOf(p.borrowAssets, fee);
        p.swap = urBuy(routeIn);
    }

    function _open(SkateAccount.OpenParams memory p) internal {
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    /// @dev Whether an open with `p` reverts, and with which selector (state kept as it was).
    function _openReverts(SkateAccount.OpenParams memory p) internal returns (bool reverted, bytes4 sel) {
        vm.prank(user);
        bytes memory open = abi.encodeCall(SkateAccount.open, (p));
        (bool ok, bytes memory ret) = address(factory).call(abi.encodeCall(SkateAccountFactory.createAndCall, (open)));
        reverted = !ok;
        if (reverted && ret.length >= 4) sel = bytes4(ret);
    }

    /// @dev A guard with a `premium` ceiling and no pool (test chains), so only the post-route premium check reads
    /// the buy.
    function _premiumOnly(uint16 premium) internal {
        SkateAccountFactory.Guard memory g = testGuard(mp(), 1e6);
        g.maxPremiumBps = premium;
        PoolKey memory none;
        factory.setGuard(mp(), g, none);
    }

    /* THE FLOOR */

    // F-22: an open planned at a 1% fee, a cut to zero landing first, and a 0.5% tolerance. The account sends the
    // whole borrow, the route swaps the planned 99% and sweeps the rest back. The floor is on the 99% (as is the one
    // supplied up front), so the open lands and the cut comes back to the owner. Before: the floor was on the 100%
    // sent, 1% over what the route could buy, and the open reverted TooLittleReceived.
    function test_F22_openAfterAFeeCutLands() public {
        factory.setMarket(mp(), true, 100);
        d.marketMaker.alignAll();
        (SkateAccount.OpenParams memory p, uint256 routeIn) = _planned(50);
        factory.setMarket(mp(), true, 0);

        uint256 wallet = usdg().balanceOf(user);
        _open(p);
        uint256 bought = pos(NVDA, acct).collateral - p.depositCollateral;
        (uint256 fair, uint256 floor) = factory.swapBounds(mp(), routeIn, false, 50, 1);
        assertGe(bought, floor, "held to the floor on what the route swapped");
        assertApproxEqRel(bought, fair, 0.003e18, "the pool is at the oracle: the route bought what 99% buys");
        assertEq(usdg().balanceOf(user) - wallet, p.borrowAssets - routeIn, "the cut comes back to the owner");
        assertEq(usdg().balanceOf(d.uniswap.universalRouter), 0, "nothing left in the router");
        assertEq(usdg().balanceOf(acct), 0, "nothing left in the account");
    }

    // F-22: a keeper fill planned at the order's 1% fee, a cut to zero landing before it, and the order's 0.5%
    // tolerance. The fill lands, held to the floor on what its route swapped; the cut goes back to the owner. Before:
    // TooLittleReceived on every fill until the keeper replanned at the new fee.
    function test_F22_fillAfterAFeeCutLands() public {
        factory.setMarket(mp(), true, 100);
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        first.maxFeeBps = 100;
        // Its minimum was sized on all it puts in; the oracle floor on what's left after the 1% stands instead.
        first.minCollateralOut = 1;
        rest.maxOracleDeviationBps = 50;
        _place(first, rest);
        assertEq(orderOf(_id()).feeBps, 100);
        vm.warp(vm.getBlockTimestamp() + 61);
        d.marketMaker.alignAll();
        (uint256 loanIn, uint256 borrow) = _next();
        // The keeper's snapshot: the fee in force, 1%.
        uint256 planned = fillIn(loanIn + borrow, orderOf(_id()).feeBps);
        Swap memory s = urBuy(planned);
        factory.setMarket(mp(), true, 0);

        uint256 held = pos(NVDA, acct).collateral;
        uint256 wallet = usdg().balanceOf(user);
        vm.prank(keeper, keeper);
        uint256 bought = account().fillChunk(_id(), 1, s);
        (, uint256 floor) = factory.swapBounds(mp(), planned, false, 50, 1);
        assertGe(bought, floor, "held to the floor on what the route swapped");
        assertEq(pos(NVDA, acct).collateral, held + bought);
        assertEq(usdg().balanceOf(user) - wallet, loanIn + borrow - planned, "the cut comes back to the owner");
        assertEq(orderOf(_id()).chunksLeft, 2, "the order goes on");
        assertEq(usdg().balanceOf(d.uniswap.universalRouter), 0);
    }

    // F-22: a keeper route can't shrink its fill's floor by handing loan token back: what it kept never counts as less
    // than the least the fill may be planned to swap (here all it was sent, the fee in force being the order's).
    function test_F22_fillCantHandBackToLowerItsFloor() public {
        _place();
        vm.warp(vm.getBlockTimestamp() + 61);
        (uint256 loanIn, uint256 borrow) = _next();
        uint256 sent = fillIn(loanIn + borrow, orderOf(_id()).feeBps);
        // Swaps half, sweeps the other half back to the account.
        Swap memory s = urBuy(sent / 2);
        (, uint256 floor) = factory.swapBounds(mp(), sent, false, orderOf(_id()).maxOracleDeviationBps, 1);
        vm.prank(keeper, keeper);
        (bool ok, bytes memory ret) = acct.call(abi.encodeCall(SkateAccount.fillChunk, (_id(), 1, s)));
        assertFalse(ok);
        assertEq(bytes4(ret), SkateAccountCore.TooLittleReceived.selector);
        (, uint256 minimum) = abi.decode(_args(ret), (uint256, uint256));
        assertEq(minimum, floor, "the floor on all it was sent");
    }

    /* THE PREMIUM */

    // F-22: the premium ceiling is on what the route swapped too. The pool trades ~1.5% under the oracle (the oracle is
    // behind the market), past a 1% premium: refused. A 1% fee cut landing before the open used to loosen the ceiling
    // by the cut (it was on the 100% sent while the route swapped 99%), and the open went through.
    function test_F22_premiumOnWhatTheRouteSwapped() public {
        _premiumOnly(100);
        factory.setMarket(mp(), true, 100);
        poolSwap(attacker, NVDA, address(nvda()), 420e18);
        uint256 gap = _gapBps();
        assertGt(gap, 125);
        assertLt(gap, 190);

        // No cut: refused.
        (SkateAccount.OpenParams memory p,) = _planned(150);
        (bool reverted, bytes4 sel) = _openReverts(p);
        assertTrue(reverted, "no cut: the oracle is behind");
        assertEq(sel, SkateAccountFactory.PriceBehind.selector);

        // The same open with a cut to zero landing first: still refused.
        factory.setMarket(mp(), true, 0);
        (reverted, sel) = _openReverts(p);
        assertTrue(reverted, "a fee cut doesn't loosen the premium");
        assertEq(sel, SkateAccountFactory.PriceBehind.selector);
    }

    // F-22: loan token parked in UniversalRouter comes back to the account with the buy's own sweep, but doesn't count
    // as handed back: the input never counts as less than the least the buy may have been planned to swap, so the
    // donation can't trip the premium check (the S-01 property), and it goes on to the owner.
    function test_F22_routerDonationCantShrinkTheInput() public {
        _premiumOnly(100);
        d.marketMaker.alignAll();
        (SkateAccount.OpenParams memory p, uint256 routeIn) = _planned(150);
        uint256 donation = routeIn / 10;
        deal(address(d.usdg), attacker, donation);
        vm.prank(attacker);
        usdg().transfer(d.uniswap.universalRouter, donation);

        uint256 wallet = usdg().balanceOf(user);
        _open(p);
        assertEq(usdg().balanceOf(user) - wallet, donation, "the donation goes to the owner");
        assertEq(usdg().balanceOf(d.uniswap.universalRouter), 0);
        assertEq(usdg().balanceOf(acct), 0);
    }

    /// @dev A revert's arguments, without its selector.
    function _args(bytes memory ret) internal pure returns (bytes memory args) {
        args = new bytes(ret.length - 4);
        for (uint256 i; i < args.length; ++i) {
            args[i] = ret[i + 4];
        }
    }
}
