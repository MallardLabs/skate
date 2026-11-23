// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {MarketParams} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";

import {SkateAccount, Swap, ChunkParams, PreLiquidationParams} from "../../src/SkateAccount.sol";
import {SkateAccountCore} from "../../src/SkateAccountCore.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {V9PoolGuardBase} from "../v9/V9PoolGuard.t.sol";

/// @dev A trim contract that starts trimming under TRIM_LINE_MARGIN (only on a market with an LLTV under 3.5%).
contract V11LowTrim {
    function preLiquidationParams() external pure returns (PreLiquidationParams memory p) {
        p.preLltv = 0.004e18;
    }
}

/// @dev An oracle with no feeds, like a vault's.
contract V11VaultOracle {
    function price() external pure returns (uint256) {
        return 1e36;
    }
}

/// @notice Contracts v11: the 2026-10-29 review's contract findings (S-02, S-10, S-11, S-12, S-14, S-15).
contract V11FixesTest is V9PoolGuardBase {
    /* S-02: a chunk order and a replaced pool */

    /// @dev An empty pool of NVDA / USDG beside the deep one, at its price.
    function _thinPool() internal returns (PoolKey memory thin) {
        PoolKey memory main = _key();
        thin = PoolKey({
            currency0: main.currency0, currency1: main.currency1, fee: 3000, tickSpacing: 60, hooks: IHooks(address(0))
        });
        (uint160 sqrtP,,,) = StateLibrary.getSlot0(d.uniswap.poolManager, PoolIdLibrary.toId(main));
        d.uniswap.poolManager.initialize(thin, sqrtP);
    }

    function _poolGuard(PoolKey memory key) internal view returns (SkateAccountFactory.Guard memory g) {
        g = testGuard(mp(), 1e6);
        g.maxPremiumBps = 300;
        g.poolId = PoolId.unwrap(PoolIdLibrary.toId(key));
    }

    /// @dev Swap 1 wei through `key` to its lowest collateral price: free on an empty pool.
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
        assertEq(nvda().balanceOf(attacker) + usdg().balanceOf(attacker), 0, "cost nothing");
    }

    // S-02 (was the audit PoC test_DQ7_replacedEmptyPoolBlocksOldOrdersForFree): the owner moves the market's guard to
    // another pool and the old one is left empty, where anyone can push its price for free. The order placed under the
    // old pool ends at its next fill with its deposit back, instead of reverting PoolBelowOracle until it expires.
    function test_S02_replacedPoolEndsOldOrders() public {
        PoolKey memory thin = _thinPool();
        factory.setGuard(mp(), _poolGuard(thin), thin);
        _place();
        uint256 reserve = account().reserved(address(d.usdg));
        assertGt(reserve, 0);
        uint256 wallet = usdg().balanceOf(user);

        factory.setGuard(mp(), _poolGuard(_key()), _key());
        _pushToLimit(thin);
        vm.warp(vm.getBlockTimestamp() + 61);
        (uint256 loanIn, uint256 borrow) = _next();
        Swap memory s = urBuy(fillIn(loanIn + borrow, orderOf(_id()).feeBps));
        vm.expectEmit(acct);
        emit SkateAccountCore.OrderEnded(_id(), 3, reserve);
        vm.prank(keeper, keeper);
        assertEq(account().fillChunk(_id(), 1, s), 0, "ended, nothing bought");
        assertEq(orderOf(_id()).chunksLeft, 0);
        assertEq(account().reserved(address(d.usdg)), 0);
        assertEq(usdg().balanceOf(user) - wallet, reserve, "deposit back");

        // A new order is placed under the pool in force and fills.
        d.marketMaker.alignAll();
        _place();
        vm.warp(vm.getBlockTimestamp() + 61);
        assertGt(_fill(), 0);
        assertEq(orderOf(_id()).chunksLeft, 2);
    }

    // S-02: reading only the new pool would let a new guard escape the pool an order was placed under (B:M-4): an empty
    // pool named at the oracle price passes. The order ends instead, and buys nothing while its own pool is far under.
    function test_S02_newPoolCantEscapeThePlacementPool() public {
        factory.setGuard(mp(), _poolGuard(_key()), _key());
        _place();
        // An empty pool at the oracle's price, for later.
        PoolKey memory thin = _thinPool();
        poolSwap(attacker, NVDA, address(nvda()), 5_000e18);
        assertGt(_gapBps(), 300);
        vm.warp(vm.getBlockTimestamp() + 61);
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.PoolBelowOracle.selector));

        factory.setGuard(mp(), _poolGuard(thin), thin);
        factory.checkOpen(mp());
        uint256 held = pos(NVDA, acct).collateral;
        assertEq(_fill(), 0, "ended");
        assertEq(pos(NVDA, acct).collateral, held, "bought nothing");
        assertEq(orderOf(_id()).chunksLeft, 0);
    }

    // S-02 (independent review N-1): a guard that drops the pool ends orders placed under it too, or an emptied old pool
    // could still block them for free. Test chains allow a feed market without a pool.
    function test_S02_droppedPoolEndsOldOrders() public {
        PoolKey memory thin = _thinPool();
        factory.setGuard(mp(), _poolGuard(thin), thin);
        _place();
        uint256 reserve = account().reserved(address(d.usdg));
        uint256 wallet = usdg().balanceOf(user);

        SkateAccountFactory.Guard memory g = _poolGuard(thin);
        g.poolId = bytes32(0);
        PoolKey memory none;
        factory.setGuard(mp(), g, none);
        _pushToLimit(thin);
        vm.warp(vm.getBlockTimestamp() + 61);
        (uint256 loanIn, uint256 borrow) = _next();
        Swap memory s = urBuy(fillIn(loanIn + borrow, orderOf(_id()).feeBps));
        vm.prank(keeper, keeper);
        assertEq(account().fillChunk(_id(), 1, s), 0, "ended, nothing bought");
        assertEq(orderOf(_id()).chunksLeft, 0);
        assertEq(usdg().balanceOf(user) - wallet, reserve, "deposit back");
    }

    // S-02: a new guard on the same pool keeps live orders (only a pool change ends them).
    function test_S02_samePoolKeepsOrders() public {
        factory.setGuard(mp(), _poolGuard(_key()), _key());
        _place();
        SkateAccountFactory.Guard memory g = _poolGuard(_key());
        g.maxPremiumBps = 500;
        factory.setGuard(mp(), g, _key());
        vm.warp(vm.getBlockTimestamp() + 61);
        assertGt(_fill(), 0);
        assertEq(orderOf(_id()).chunksLeft, 2);
    }

    // 2026-10-29 final F-18 (DQ-1): an order placed while the guard names no pool stays live when a guard adds one (it
    // had no pool to escape, and the new pool only adds a check), and its fills are held to that pool: refused while it
    // trades past the premium under the oracle, filled once it's back.
    function test_F18_noPoolOrderStaysLiveAndIsHeldToANewPool() public {
        assertEq(factory.guardOf(_id()).poolId, bytes32(0), "placed with no pool");
        _place();
        uint256 placed = orderOf(_id()).guard;
        factory.setGuard(mp(), _poolGuard(_key()), _key());
        vm.prank(keeper, keeper);
        assertTrue(factory.checkFill(_id(), keeper, placed), "still live");

        poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        assertGt(_gapBps(), 300);
        vm.warp(vm.getBlockTimestamp() + 61);
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.PoolBelowOracle.selector));
        assertEq(orderOf(_id()).chunksLeft, 3, "not ended");

        d.marketMaker.alignAll();
        assertGt(_fill(), 0);
        assertEq(orderOf(_id()).chunksLeft, 2);
    }

    /* S-10: the delay floor off test chains */

    function _factoryWith(uint256 successorDelay, uint256 feeDelay) internal returns (SkateAccountFactory) {
        return new SkateAccountFactory(
            d.morpho, address(this), treasury, address(0), successorDelay, feeDelay, d.uniswap.poolManager, movesImpl
        );
    }

    // S-10: the 7-day floor on the fee and successor delays holds on every chain but the known test chains, not only
    // on Robinhood Chain mainnet: a Base mainnet factory (8453) can't be built with no delay.
    function test_S10_delayFloorOffTestChains() public {
        uint256[3] memory production = [uint256(8453), 1, 4663];
        for (uint256 i; i < production.length; ++i) {
            vm.chainId(production[i]);
            vm.expectRevert(SkateAccountFactory.BadDelay.selector);
            _factoryWith(0, 0);
            vm.expectRevert(SkateAccountFactory.BadDelay.selector);
            _factoryWith(7 days, 1 hours);
            vm.expectRevert(SkateAccountFactory.BadDelay.selector);
            _factoryWith(1 hours, 7 days);
            assertEq(_factoryWith(7 days, 7 days).FEE_DELAY(), 7 days);
        }
        uint256[4] memory testChains = [uint256(31_337), 46_630, 84_532, 11_155_111];
        for (uint256 i; i < testChains.length; ++i) {
            vm.chainId(testChains[i]);
            assertEq(_factoryWith(0, 0).FEE_DELAY(), 0);
        }
    }

    /* S-11: closures the factory takes */

    function _closure(uint256 from, uint256 until) internal pure returns (SkateAccountFactory.Closure[] memory list) {
        list = new SkateAccountFactory.Closure[](1);
        list[0] = SkateAccountFactory.Closure({from: uint40(from), until: uint40(until)});
    }

    // S-11 (a): a closure from 0 made the session walk underflow, and every session market's opens revert.
    function test_S11_closureFromZeroRefused() public {
        _prodGuard();
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setClosures(_closure(0, vm.getBlockTimestamp() + 1 days));
        assertFalse(factory.sessionClosed());
    }

    // S-11: one entry is at most MAX_CLOSURE_LENGTH long; a longer stop is several entries, which the walk chains.
    function test_S11_closureLengthCapped() public {
        uint256 t = vm.getBlockTimestamp();
        uint256 max = factory.MAX_CLOSURE_LENGTH();
        assertEq(max, 4 days);
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setClosures(_withCalendar(_closure(t, t + max + 1)));
        factory.setClosures(_withCalendar(_closure(t, t + max)));
    }

    // S-11 (b): a closure far ahead (a year typo) would keep the calendar from running out for decades; the calendar
    // may reach at most MAX_CALENDAR_AHEAD from now.
    function test_S11_calendarEndCapped() public {
        uint256 cap = vm.getBlockTimestamp() + factory.MAX_CALENDAR_AHEAD();
        assertEq(factory.MAX_CALENDAR_AHEAD(), 730 days);
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setClosures(_closure(4_102_444_800, 4_102_444_801));
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setClosures(_closure(cap, cap + 1));
        factory.setClosures(_closure(cap - 1, cap));
        assertEq(factory.calendarEnd(), cap);
    }

    // S-11: the NYSE calendar the scripts send fits (its longest entry is a Monday holiday, Saturday 00:00 UTC to
    // Tuesday 02:00 UTC).
    function test_S11_nyseCalendarFits() public {
        vm.warp(1_793_145_600); // 2026-10-28 00:00 UTC
        SkateAccountFactory.Closure[] memory list = upcoming(nyseClosures(), vm.getBlockTimestamp());
        uint256 longest;
        for (uint256 i; i < list.length; ++i) {
            uint256 len = list[i].until - list[i].from;
            if (len > longest) longest = len;
        }
        assertEq(longest, 3 days + 2 hours);
        factory.setClosures(list);
        assertEq(factory.calendarEnd(), list[list.length - 1].until);
    }

    /* S-12: chunk orders past the calendar */

    // S-12: once the calendar has run out (or with none), keeper fills on a session market can't land, so a chunk order
    // there is refused rather than left with only its first chunk filled; the owner's own open still works.
    function test_S12_orderRefusedOnSessionMarketPastCalendar() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _prodGuard();
        uint256 end = vm.getBlockTimestamp() + 1 hours;
        factory.setClosures(_closure(end - 2 hours, end));
        vm.warp(end);
        _fresh();
        d.marketMaker.alignAll();

        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        first.deadline = vm.getBlockTimestamp() + DEADLINE;
        rest.deadline = uint40(vm.getBlockTimestamp() + 3 days);
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.SessionClosed.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));

        // An empty calendar too.
        factory.setClosures(new SkateAccountFactory.Closure[](0));
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.SessionClosed.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));

        // The next calendar lets it through.
        factory.setClosures(_withCalendar(new SkateAccountFactory.Closure[](0)));
        _place(first, rest);
        assertEq(orderOf(_id()).chunksLeft, 3);
    }

    /* S-14: listing edges */

    // S-14: a market whose loan token is its collateral can't be listed (every balance check would count both sides).
    function test_S14_sameTokenMarketRefused() public {
        MarketParams memory m = mp();
        m.collateralToken = m.loanToken;
        factory.setGuard(m, testGuard(m, 1e6), _key());
        vm.expectRevert(SkateAccountFactory.BadMarket.selector);
        factory.setMarket(m, true, FEE_BPS);
        factory.setMarket(m, false, FEE_BPS);
    }

    // S-14: a trim contract starting under TRIM_LINE_MARGIN (a market under 3.5% LLTV) made the trim line underflow;
    // the line is zero instead, so no buy with debt passes.
    function test_S14_lowTrimLineDoesntUnderflow() public {
        address trim = address(new V11LowTrim());
        factory.checkLtv(mp(), 0.5e18, trim);
        openFirst(1e18, 20_000);
        vm.prank(acct);
        vm.expectRevert(SkateAccountFactory.LtvTooHigh.selector);
        factory.checkLtv(mp(), 0.5e18, trim);
    }

    // S-14: off the test chains a market priced by feeds needs a pool in its guard (the deploy script's rule, now on
    // chain); one with no feeds (a vault's) doesn't.
    function test_S14_feedMarketNeedsPoolOffTestChains() public {
        SkateAccountFactory.Guard memory noPool = testGuard(mp(), 1e6);
        SkateAccountFactory.Guard memory withPool = _poolGuard(_key());
        PoolKey memory key = _key();
        vm.chainId(8453);
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(mp(), noPool, key);
        factory.setGuard(mp(), withPool, key);

        MarketParams memory vault = mp();
        vault.oracle = address(new V11VaultOracle());
        SkateAccountFactory.Guard memory g;
        g.minChunk = 1e6;
        factory.setGuard(vault, g, _key());

        vm.chainId(46_630);
        factory.setGuard(mp(), noPool, key);
    }

    /* S-15: trims and Morpho's authorization bit */

    // S-15: syncTrims checks Morpho's own bit before setting it (as authorizeSuccessor does), so a bit already set, or
    // already cleared, doesn't revert ALREADY_SET.
    function test_S15_syncTrimsFollowsMorphosBit() public {
        factory.createAccount(user);
        address pl = _listTrims();
        vm.prank(acct);
        d.morpho.setAuthorization(pl, true);
        account().syncTrims(mp());
        assertEq(account().trimmer(_id()), pl);
        assertTrue(d.morpho.isAuthorized(acct, pl));

        vm.prank(acct);
        d.morpho.setAuthorization(pl, false);
        factory.setPreLiquidation(mp(), address(0));
        account().syncTrims(mp());
        assertEq(account().trimmer(_id()), address(0));
        assertFalse(d.morpho.isAuthorized(acct, pl));
    }
}
