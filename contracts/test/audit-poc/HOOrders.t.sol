// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Id} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";

import {SkateAccount, Swap, ChunkParams} from "../../src/SkateAccount.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {SkateAccountCore} from "../../src/SkateAccountCore.sol";
import {V9PoolGuardBase} from "../v9/V9PoolGuard.t.sol";

/// @notice Audit 2026-10-29 final, hunt T9 orders (prefix HO): negative checks on v11's chunk-order paths. Each test
/// pins a property the hunt relies on (pool switching, the placement guard, frozen refunds across two orders, the
/// end path's ordering, the closure calendar).
contract HOOrdersTest is V9PoolGuardBase {
    /* helpers (as V11Fixes) */

    function _thinPool() internal returns (PoolKey memory thin) {
        PoolKey memory main = _key();
        thin = PoolKey({
            currency0: main.currency0, currency1: main.currency1, fee: 3000, tickSpacing: 60, hooks: IHooks(address(0))
        });
        (uint160 sqrtP,,,) = StateLibrary.getSlot0(d.uniswap.poolManager, PoolIdLibrary.toId(main));
        d.uniswap.poolManager.initialize(thin, sqrtP);
    }

    function _poolGuard(PoolKey memory key, uint16 premium) internal view returns (SkateAccountFactory.Guard memory g) {
        g = testGuard(mp(), 1e6);
        g.maxPremiumBps = premium;
        g.poolId = PoolId.unwrap(PoolIdLibrary.toId(key));
    }

    function _pushToLimit(PoolKey memory key) internal {
        bool collateralIs0 = Currency.unwrap(key.currency0) == address(nvda());
        PoolSwapTest swapper = new PoolSwapTest(d.uniswap.poolManager);
        vm.prank(attacker);
        swapper.swap(
            key,
            SwapParams({
                zeroForOne: collateralIs0,
                amountSpecified: -1,
                sqrtPriceLimitX96: collateralIs0 ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }

    function _live() internal returns (bool live) {
        uint256 guard = orderOf(_id()).guard;
        vm.prank(keeper, keeper);
        live = factory.checkFill(_id(), keeper, guard);
    }

    /* Q2: pool switching */

    /// A -> B -> A before any fill: the order stays live, the interim guard B is never read (its pool pushed to the
    /// limit doesn't matter), and the fill is held to the placement guard on A (300 bps) even though the guard in
    /// force on A is looser (1000 bps).
    function test_HO_poolABA_staysLiveAndHeldToPlacementGuard() public {
        factory.setGuard(mp(), _poolGuard(_key(), 300), _key());
        _place();
        PoolKey memory thin = _thinPool();
        factory.setGuard(mp(), _poolGuard(thin, 300), thin);
        assertFalse(_live(), "on B the order would end");
        factory.setGuard(mp(), _poolGuard(_key(), 1000), _key());
        assertTrue(_live(), "back on A: live");

        _pushToLimit(thin);
        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
        assertGt(_fill(), 0, "B (interim) is not read");
        assertEq(orderOf(_id()).chunksLeft, 2);

        // A falls between the two premiums: the guard in force alone passes, the placement guard refuses.
        while (_gapBps() <= 400) poolSwap(attacker, NVDA, address(nvda()), 250e18);
        uint256 gap = _gapBps();
        emit log_named_uint("pool gap under the oracle, bps", gap);
        assertGt(gap, 300);
        assertLt(gap, 900);
        factory.checkOpen(mp());
        vm.warp(vm.getBlockTimestamp() + 61);
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.PoolBelowOracle.selector));
        assertEq(orderOf(_id()).chunksLeft, 2, "kept, not ended");
    }

    /// none -> A (test chain: a feed market may list without a pool): the order stays live and its fills are held to
    /// the new pool A.
    function test_HO_noPoolToPool_staysLiveAndChecksNewPool() public {
        assertEq(factory.guardOf(_id()).poolId, bytes32(0));
        _place();
        factory.setGuard(mp(), _poolGuard(_key(), 300), _key());
        assertTrue(_live());
        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
        assertGt(_fill(), 0);
        while (_gapBps() <= 400) poolSwap(attacker, NVDA, address(nvda()), 250e18);
        assertGt(_gapBps(), 300);
        vm.warp(vm.getBlockTimestamp() + 61);
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.PoolBelowOracle.selector));
        assertEq(orderOf(_id()).chunksLeft, 2);
    }

    /// B:M-4 on A -> A: a same-pool guard that drops pauseProbe (and loosens ages and premium) doesn't reach the live
    /// order: once the collateral stops answering oraclePaused(), the placement guard's probe still refuses the fill.
    function test_HO_samePoolProbeFlip_placementProbeHolds() public {
        SkateAccountFactory.Guard memory g = _poolGuard(_key(), 300);
        g.pauseProbe = true;
        factory.setGuard(mp(), g, _key());
        _place();
        vm.mockCallRevert(address(nvda()), abi.encodeWithSignature("oraclePaused()"), "");
        factory.setGuard(mp(), _loosestOnPool(), _key());
        assertFalse(factory.guardOf(_id()).pauseProbe);
        factory.checkOpen(mp());
        assertTrue(_live());
        vm.warp(vm.getBlockTimestamp() + 61);
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.PricePaused.selector));
        assertEq(orderOf(_id()).chunksLeft, 3);
    }

    /* Q1 / Q3: frozen owner, two orders on one loan token */

    /// Two orders (NVDA, MSTR) on USDG. A fill of one never touches the other's reserve. With the owner frozen (USDG
    /// transfer to the owner returns false), the keeper's end of the delisted MSTR order keeps its refund free in the
    /// account (OrderEnded reports 0); the NVDA fill that follows doesn't spend it; with transfers reverting, a cancel
    /// does the same; once unfrozen, a sweep returns all of it.
    function test_HO_frozenOwnerRefundsStayFreeAndSeparate() public {
        factory.setKeeper(keeper);
        deal(address(d.usdg), user, 80_000e6);
        (SkateAccount.OpenParams memory f1, ChunkParams memory r1) = _orderOn(NVDA, 40_000e6, 2, 0.72e18);
        (SkateAccount.OpenParams memory f2, ChunkParams memory r2) = _orderOn(MSTR, 40_000e6, 1, 0.55e18);
        r1.deadline = r2.deadline = uint40(vm.getBlockTimestamp() + 1 days);
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (f1, r1)));
        vm.prank(user);
        account().openChunked(f2, r2);
        Id mstr = market(MSTR).id;
        uint256 rNvda = orderOf(_id()).loanLeft;
        uint256 rMstr = orderOf(mstr).loanLeft;
        assertEq(account().reserved(address(d.usdg)), rNvda + rMstr);
        assertEq(usdg().balanceOf(acct), rNvda + rMstr);

        // A fill of NVDA spends only NVDA's reserve.
        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
        assertGt(_fill(), 0);
        uint256 rNvda2 = orderOf(_id()).loanLeft;
        assertEq(orderOf(mstr).loanLeft, rMstr, "MSTR untouched");
        assertEq(account().reserved(address(d.usdg)), rNvda2 + rMstr);
        assertEq(usdg().balanceOf(acct), rNvda2 + rMstr);

        // Freeze the owner (a token that returns false), delist MSTR: the keeper's next fill there ends it.
        vm.mockCall(address(d.usdg), abi.encodeWithSelector(IERC20.transfer.selector, user), abi.encode(false));
        factory.delist(market(MSTR).params);
        Swap memory mstrRoute = _buyOn(MSTR);
        vm.expectEmit(acct);
        emit SkateAccountCore.OrderEnded(mstr, 3, 0);
        vm.prank(keeper, keeper);
        assertEq(account().fillChunk(mstr, 1, mstrRoute), 0);
        assertEq(orderOf(mstr).chunksLeft, 0);
        assertEq(account().reserved(address(d.usdg)), rNvda2, "only NVDA's reserve left");
        assertEq(usdg().balanceOf(acct), rNvda2 + rMstr, "MSTR's refund held, free");
        assertEq(factory.ordersCount(), 1);

        // The next NVDA fill doesn't spend the held refund (its leftovers' refund is held too).
        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
        assertGt(_fill(), 0);
        uint256 rNvda3 = orderOf(_id()).loanLeft;
        assertEq(account().reserved(address(d.usdg)), rNvda3);
        assertGe(usdg().balanceOf(acct), rNvda3 + rMstr, "held refund intact");

        // A reverting transfer: cancel ends it the same way.
        vm.clearMockedCalls();
        vm.mockCallRevert(address(d.usdg), abi.encodeWithSelector(IERC20.transfer.selector, user), "frozen");
        vm.prank(user);
        account().cancelOrder(_id());
        assertEq(account().reserved(address(d.usdg)), 0);
        assertEq(factory.ordersCount(), 0);
        uint256 held = usdg().balanceOf(acct);
        assertGe(held, rNvda3 + rMstr);

        vm.clearMockedCalls();
        uint256 w = usdg().balanceOf(user);
        vm.prank(user);
        account().sweep(usdg());
        assertEq(usdg().balanceOf(user) - w, held, "all of it back");
        assertEq(usdg().balanceOf(acct), 0);
    }

    /* Q1 / Q3: who can end, and the end path's ordering */

    /// Nobody but the keeper EOA reaches the end path (the owner, a third party, the factory owner, a guardian);
    /// a delisted order's end waits out minInterval (TooSoon), and past its deadline only expireOrder ends it, which
    /// anyone may call.
    function test_HO_endPathOnlyKeeperAndNeverStuck() public {
        _place();
        address guardian = makeAddr("guardian");
        factory.setGuardian(guardian);
        vm.prank(guardian);
        factory.delist(mp());

        address[4] memory others = [user, attacker, address(this), guardian];
        Swap memory s = urSwap(address(d.usdg));
        Id id = _id();
        for (uint256 i; i < others.length; ++i) {
            vm.prank(others[i], others[i]);
            vm.expectRevert(SkateAccountFactory.NotKeeper.selector);
            account().fillChunk(id, 1, s);
        }
        // Through the factory as the owner (createAndCall): msg.sender is the factory.
        bytes memory viaFactory = abi.encodeCall(SkateAccount.fillChunk, (id, 1, s));
        vm.prank(user, user);
        vm.expectRevert();
        factory.createAndCall(viaFactory);

        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountCore.TooSoon.selector);
        account().fillChunk(id, 1, s);

        vm.warp(uint256(orderOf(id).deadline) + 1);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountCore.Expired.selector);
        account().fillChunk(id, 1, s);

        uint256 reserve = account().reserved(address(d.usdg));
        uint256 w = usdg().balanceOf(user);
        vm.prank(attacker);
        account().expireOrder(_id());
        assertEq(usdg().balanceOf(user) - w, reserve);
        assertEq(factory.ordersCount(), 0);
        (Id[] memory ids,) = account().liveOrders();
        assertEq(ids.length, 0);
    }

    /* HO-1: an order whose whole life falls inside one closed stretch */

    /// HO-1: on Christmas Eve 2026 after the 13:00 close (18:30 UTC) a chunk order with the SDK's 72 h lifetime is
    /// taken: the closed stretch (early close, Christmas, the weekend, one stretch) runs to Monday 28 December 02:00
    /// UTC, past the order's deadline, so no keeper fill can land. Its deposit sits three days, then comes back.
    function test_HO1_orderLifetimeInsideClosedStretch() public {
        uint256 dec24 = 1_798_070_400; // Thursday 2026-12-24 00:00 UTC
        vm.warp(dec24 + 18 hours + 30 minutes);
        factory.setClosures(upcoming(nyseClosures(), vm.getBlockTimestamp()));
        _fresh();
        _prodGuard();
        d.marketMaker.alignAll();
        assertTrue(factory.sessionClosed(), "early close");
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        rest.deadline = uint40(vm.getBlockTimestamp() + 3 days);
        _place(first, rest);
        assertEq(orderOf(_id()).chunksLeft, 3, "checkOrder took it");
        uint256 reserve = account().reserved(address(d.usdg));
        assertGt(reserve, 0);
        assertLt(uint256(rest.deadline), dec24 + 4 days + 2 hours, "deadline before the session reopens");

        for (uint256 t = vm.getBlockTimestamp() + 1 hours; t <= rest.deadline; t += 1 hours) {
            vm.warp(t);
            _fresh();
            _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.SessionClosed.selector));
        }
        assertEq(orderOf(_id()).chunksLeft, 3, "no later chunk filled");
        vm.warp(uint256(rest.deadline) + 1);
        uint256 w = usdg().balanceOf(user);
        account().expireOrder(_id());
        assertEq(usdg().balanceOf(user) - w, reserve, "deposit back at expiry");
    }

    /* Q4: closures */

    /// 16 chained 4-day closures reaching back from tomorrow, sent in reverse order: calendarEnd is their latest end
    /// whatever the order, the walk back through 64 days stays cheap, session fills are closed, a non-session market's
    /// order still fills, and once the list runs out session fills stay closed (fail closed).
    function test_HO_chainedUnorderedClosures() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _prodGuard();
        d.marketMaker.alignAll();
        // A NVDA order (session) and an MSTR one (no session).
        factory.setKeeper(keeper);
        deal(address(d.usdg), user, 80_000e6);
        (SkateAccount.OpenParams memory f1, ChunkParams memory r1) = _orderOn(NVDA, 40_000e6, 2, 0.72e18);
        (SkateAccount.OpenParams memory f2, ChunkParams memory r2) = _orderOn(MSTR, 40_000e6, 1, 0.55e18);
        r1.deadline = r2.deadline = uint40(vm.getBlockTimestamp() + 3 days);
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (f1, r1)));
        vm.prank(user);
        account().openChunked(f2, r2);

        uint256 end = vm.getBlockTimestamp() + 1 days;
        SkateAccountFactory.Closure[] memory list = new SkateAccountFactory.Closure[](16);
        for (uint256 i; i < 16; ++i) {
            // Latest first: list[i] covers [end - 4d(i+1), end - 4di), so the last entry ends 60 days before the max.
            uint256 until = end - 4 days * i;
            list[i] = SkateAccountFactory.Closure({from: uint40(until - 4 days), until: uint40(until)});
        }
        factory.setClosures(list);
        assertEq(factory.calendarEnd(), end, "the max, not the last entry's end");

        uint256 g0 = gasleft();
        assertTrue(factory.sessionClosed());
        uint256 used = g0 - gasleft();
        emit log_named_uint("sessionClosed gas, 16 chained closures", used);
        assertLt(used, 300_000);

        vm.warp(vm.getBlockTimestamp() + 61);
        _fresh();
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.SessionClosed.selector));
        d.marketMaker.alignAll();
        Swap memory mstrRoute = _buyOn(MSTR);
        Id mstr = market(MSTR).id;
        vm.prank(keeper, keeper);
        assertGt(account().fillChunk(mstr, 1, mstrRoute), 0, "non-session market unaffected");

        // Past the list's end: closed for session markets (calendarEnd), the next order there refused.
        vm.warp(end + 1 hours);
        _fresh();
        assertTrue(factory.sessionClosed());
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.SessionClosed.selector));
        vm.expectRevert(SkateAccountFactory.SessionClosed.selector);
        factory.checkOrder(mp(), 1_000e6, r1);
    }
}
