// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";

import {SkateAccount, Swap, ChunkParams} from "../../src/SkateAccount.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {V9PoolGuardBase} from "../v9/V9PoolGuard.t.sol";

/// @notice 2026-10-29 final N-11, round 3: why the keeper plans a v11 fill on the order's own fee, not the fee in force.
/// A v11 buy is held to what its route kept, but never less than `least`, the loan token put in less the fee at the
/// order's cap (F-22). After a fee cut, a fill planned on the fee in force swaps all the account sends; loan token
/// anyone parks in UniversalRouter then comes back with the route's sweep, `kept` clamps to `least`, and the premium
/// ceiling tightens by the fee delta: a fill near the edge reverts PriceBehind, and the parker sweeps the tokens back.
/// Planned on the order's fee, the route swaps exactly `least`, so a donation moves neither the floor nor the ceiling;
/// the fee delta and the donation come back to the owner.
contract V11FillAtCapTest is V9PoolGuardBase {
    /* HELPERS */

    /// @dev What the keeper plans a v11 fill to swap (packages/sdk chunks.ts fillFeeBps): `amount` less the fee at the
    /// order's own cap, rounded up as the account rounds it.
    function _atCap(uint256 amount, uint16 orderFee) internal pure returns (uint256) {
        uint256 bps = orderFee > 100 ? 100 : orderFee;
        return amount - (amount * bps + 9_999) / 10_000;
    }

    function _park(uint256 amount) internal {
        deal(address(d.usdg), attacker, amount);
        vm.prank(attacker);
        usdg().transfer(d.uniswap.universalRouter, amount);
    }

    /// @dev The keeper's fill of the next chunk through a route that swaps exactly `planned`.
    function _tryFill(uint256 planned) internal returns (bool ok, bytes memory ret) {
        vm.prank(keeper, keeper);
        (ok, ret) = acct.call(abi.encodeCall(SkateAccount.fillChunk, (_id(), 1, urBuy(planned))));
    }

    /// @dev Whether a fill swapping `planned`, with the pool dumped by `dump` NVDA and `parked` USDG in the router,
    /// lands, and the collateral it bought (state kept as it was).
    function _landsAt(uint256 dump, uint256 planned, uint256 parked) internal returns (bool ok, uint256 bought) {
        uint256 snap = vm.snapshotState();
        d.marketMaker.alignAll();
        if (dump > 0) poolSwap(attacker, NVDA, address(nvda()), dump);
        if (parked > 0) _park(parked);
        bytes memory ret;
        (ok, ret) = _tryFill(planned);
        if (ok) bought = abi.decode(ret, (uint256));
        vm.revertToState(snap);
    }

    /// @dev The largest dump (to 1e15 NVDA) at which a fill swapping `planned` still lands, with nothing parked.
    function _edge(uint256 planned, uint256 hi) internal returns (uint256 lo) {
        (bool okLo,) = _landsAt(0, planned, 0);
        assertTrue(okLo, "lands with the pool at the oracle");
        (bool okHi,) = _landsAt(hi, planned, 0);
        assertFalse(okHi, "refused past the premium");
        for (uint256 i; i < 64 && hi - lo > 1e15; ++i) {
            uint256 mid = (lo + hi) / 2;
            (bool ok,) = _landsAt(mid, planned, 0);
            if (ok) lo = mid;
            else hi = mid;
        }
    }

    /// @dev A revert's arguments, without its selector.
    function _args(bytes memory ret) internal pure returns (bytes memory args) {
        args = new bytes(ret.length - 4);
        for (uint256 i; i < args.length; ++i) {
            args[i] = ret[i + 4];
        }
    }

    /// @dev At the edge of the max premium for a fill planned on the order's fee, with `parked` USDG in the router:
    /// that fill lands, buys what it buys with nothing parked, and the fee delta and the donation go to the owner;
    /// the same chunk planned on the fee in force reverts PriceBehind and leaves the donation in the router.
    function _checkAtEdge(uint256 hi, uint256 parked) internal {
        (uint256 loanIn, uint256 borrow) = _next();
        uint256 spent = loanIn + borrow;
        uint256 atCap = _atCap(spent, orderOf(_id()).feeBps);
        uint256 inForce = fillIn(spent, orderOf(_id()).feeBps);
        assertGt(inForce, atCap, "the cut leaves a fee delta");

        uint256 dump = _edge(atCap, hi);
        (, uint256 clean) = _landsAt(dump, atCap, 0);
        (bool ok, uint256 withDonation) = _landsAt(dump, atCap, parked);
        assertTrue(ok, "planned on the order's fee: lands with loan token parked in the router");
        assertEq(withDonation, clean, "the donation moves nothing");

        d.marketMaker.alignAll();
        poolSwap(attacker, NVDA, address(nvda()), dump);
        _park(parked);

        // Planned on the fee in force: the route swaps all it's sent, the donation clamps `kept` to `least`, and the
        // ceiling is short by the fee delta.
        uint256 snap = vm.snapshotState();
        bytes memory ret;
        (ok, ret) = _tryFill(inForce);
        assertFalse(ok, "planned on the fee in force: refused");
        assertEq(bytes4(ret), SkateAccountFactory.PriceBehind.selector);
        (, uint256 oracleValue) = abi.decode(_args(ret), (uint256, uint256));
        (uint256 fairOnLeast,) = factory.swapBounds(mp(), atCap, false, orderOf(_id()).maxOracleDeviationBps, 1);
        // fair x least / sent, rounded down.
        assertApproxEqAbs(oracleValue, fairOnLeast, 1, "held to the least, though it swapped more");
        assertEq(usdg().balanceOf(d.uniswap.universalRouter), parked, "the donation stays in the router");
        vm.revertToState(snap);

        uint256 wallet = usdg().balanceOf(user);
        uint256 held = pos(NVDA, acct).collateral;
        uint256 left = orderOf(_id()).chunksLeft;
        (ok, ret) = _tryFill(atCap);
        assertTrue(ok);
        assertEq(pos(NVDA, acct).collateral - held, clean);
        assertEq(usdg().balanceOf(user) - wallet, spent - atCap + parked, "the fee delta and the donation go to the owner");
        assertEq(usdg().balanceOf(d.uniswap.universalRouter), 0, "nothing left in the router");
        assertEq(usdg().balanceOf(acct), orderOf(_id()).loanLeft, "only the order's own deposit left in the account");
        assertEq(orderOf(_id()).chunksLeft, left - 1, "the order goes on");
    }

    /* TESTS */

    // The widest delta: an order capped at 1%, a cut to zero, a 1% premium-only guard (no pool), 1% parked.
    function test_N11_fillAtCapLandsAfterACut() public {
        SkateAccountFactory.Guard memory g = testGuard(mp(), 1e6);
        g.maxPremiumBps = 100;
        PoolKey memory none;
        factory.setGuard(mp(), g, none);
        factory.setMarket(mp(), true, 100);
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        first.maxFeeBps = 100;
        first.minCollateralOut = 1;
        rest.maxOracleDeviationBps = 50;
        _place(first, rest);
        assertEq(orderOf(_id()).feeBps, 100);
        vm.warp(vm.getBlockTimestamp() + 61);
        factory.setMarket(mp(), true, 0);

        (uint256 loanIn, uint256 borrow) = _next();
        _checkAtEdge(2_000e18, (loanIn + borrow) / 100 + 1);
    }

    // Production values: NVDA's 10 bps fee cut to zero, the production guard (3% premium, the pool, the session), a
    // 4k USDG order, the 10 bps delta parked.
    function test_N11_fillAtCapLandsAfterACut_production() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        factory.setMarket(mp(), true, 10);
        _prodGuard();
        factory.setKeeper(keeper);
        deal(address(d.usdg), user, 4_000e6);
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _orderOn(NVDA, 4_000e6, 2, 0.72e18);
        rest.deadline = uint40(vm.getBlockTimestamp() + 3 days);
        _place(first, rest);
        assertEq(orderOf(_id()).feeBps, 10);
        vm.warp(vm.getBlockTimestamp() + 61);
        _fresh();
        factory.setMarket(mp(), true, 0);

        (uint256 loanIn, uint256 borrow) = _next();
        _checkAtEdge(20_000e18, (loanIn + borrow) / 1_000 + 1);
    }
}
