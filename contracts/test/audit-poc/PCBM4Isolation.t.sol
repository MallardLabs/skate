// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {SkateAccount, Swap, ChunkParams} from "../../src/SkateAccount.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {V9PoolGuardBase} from "../v9/V9PoolGuard.t.sol";

/// @notice PC (prior-contracts re-check, 2026-10-29 final): do the six B:M-4 tests changed in 52c5cb1 still isolate
/// the placement guard, now that they loosen to `_loosestOnPool()` (same pool, 10% premium) instead of a pool-less
/// guard? A PoolBelowOracle only proves the placement guard bit when the guard in force alone would pass.
contract PCBM4IsolationTest is V9PoolGuardBase {
    /// @dev The guard in force alone, as an owner's buy reads it (order 0): passes or reverts.
    function _inForceAlonePasses() internal view returns (bool ok) {
        try factory.checkOpen(mp()) {
            ok = true;
        } catch {
            ok = false;
        }
    }

    // test_review_BM4_guardLoosenedTwice's first assertion: 5,000e18 dumped (~15% gap), guard in force
    // _loosestOnPool (10% premium on the same pool). If the guard in force alone already refuses, that test's
    // PoolBelowOracle no longer shows the placement guard is read.
    function test_PC_guardLoosenedTwice_inForceGuardAloneRefuses() public {
        _warpTo(FRI + 18 hours);
        _fresh();
        _placeProd(4 days);
        poolSwap(attacker, NVDA, address(nvda()), 5_000e18);
        vm.warp(vm.getBlockTimestamp() + 61);
        _fresh();
        SkateAccountFactory.Guard memory g = accountGuard(market(NVDA));
        g.session = false;
        g.maxPremiumBps = 1_000;
        factory.setGuard(mp(), g, _key());
        factory.setGuard(mp(), _loosestOnPool(), _key());
        emit log_named_uint("gap bps after 5,000e18 dump", _gapBps());
        // The guard in force alone (no placement guard involved) refuses.
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        factory.checkOpen(mp());
        assertFalse(_inForceAlonePasses(), "guard in force alone refuses: the test's revert doesn't isolate placement");
    }

    // test_BM4_postRouteCheckKeepsPlacementGuard / test_review_BM4_placementGuardRefusesAfterRoute: 2,500e18 dumped.
    // Pre-route: does the guard in force alone pass (so the honest fill's PoolBelowOracle is the placement guard)?
    // Post-route: rebuild the route's end state outside the account and read both guards' post-route checks.
    function test_PC_postRoute_placementGuardIsolated() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _placeProd(3 days);
        uint256 got = poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        vm.warp(vm.getBlockTimestamp() + 61);
        _fresh();
        factory.setGuard(mp(), _loosestOnPool(), _key());
        emit log_named_uint("gap bps after 2,500e18 dump", _gapBps());
        assertTrue(_inForceAlonePasses(), "pre-route: guard in force alone passes");
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.PoolBelowOracle.selector));

        // The route's end state: the lift is unwound, then the account's input buys NVDA.
        uint256 lifted = poolSwap(keeper, NVDA, address(usdg()), got);
        emit log_named_uint("gap bps lifted", _gapBps());
        (, uint256 accountIn, uint256 fair,) = _bounds();
        poolSwap(keeper, NVDA, address(nvda()), lifted);
        poolSwap(keeper, NVDA, address(usdg()), accountIn);
        emit log_named_uint("gap bps at route end", _gapBps());
        uint256 order = orderOf(_id()).guard;
        // Guard in force alone after the route: passes (out == fair clears any premium).
        factory.checkBought(mp(), fair, fair, 0);
        // With the placement guard too: PoolBelowOracle, so the tests' post-route revert is the placement guard's.
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        factory.checkBought(mp(), fair, fair, order);
    }

    // test_BM4_sessionKeptWhenGuardLoosened: the guard in force has no session, so SessionClosed can only be the
    // placement guard's (control: the in-force guard alone passes on Saturday with an aligned pool).
    function test_PC_sessionKept_isolated() public {
        _warpTo(FRI + 18 hours);
        _fresh();
        _placeProd(4 days);
        _warpTo(SAT + 12 hours);
        _fresh();
        d.marketMaker.alignAll();
        factory.setGuard(mp(), _loosestOnPool(), _key());
        assertTrue(_inForceAlonePasses(), "guard in force alone passes");
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.SessionClosed.selector));
    }

    // The B:M-4 property the changed tests no longer pin directly: a same-pool loosening (premium 3% -> 10%) under a
    // live order, at a gap between the two (here ~8%), and a rogue keeper's diverting fill. Placement guard refuses.
    function test_PC_samePoolLoosening_rogueKeeperRefused() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _placeProd(3 days);
        poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        vm.warp(vm.getBlockTimestamp() + 61);
        _fresh();
        (, uint256 accountIn,, uint256 floor) = _bounds();
        address rogue = makeAddr("rogue");
        factory.setKeeper(rogue);
        factory.setGuard(mp(), _loosestOnPool(), _key());
        assertTrue(_inForceAlonePasses(), "guard in force alone passes");
        Swap memory s = _divert(accountIn, floor, rogue);
        vm.prank(rogue, rogue);
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        account().fillChunk(_id(), 1, s);
        assertEq(orderOf(_id()).chunksLeft, 3, "order still live: a same-pool loosening doesn't end it");
    }
}
