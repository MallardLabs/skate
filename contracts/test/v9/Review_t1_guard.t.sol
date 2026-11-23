// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Id, MarketParams} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IV4Router} from "@uniswap/v4-periphery/src/interfaces/IV4Router.sol";
import {Actions} from "@uniswap/v4-periphery/src/libraries/Actions.sol";
import {ActionConstants} from "@uniswap/v4-periphery/src/libraries/ActionConstants.sol";

import {SkateAccount, Swap, ChunkParams} from "../../src/SkateAccount.sol";
import {SkateAccountCore} from "../../src/SkateAccountCore.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {SkateBundles} from "../SkateBundles.sol";
import {V9PoolGuardBase, V9SpotPushBatch, IV9FlashLender} from "./V9PoolGuard.t.sol";

/// @dev A keeper that runs its push, fill and unwind from its own constructor: while it is being created it has no
/// code, so checkFiller's `code.length == 0` passes. Its own capital only: a Morpho flash loan calls back a codeless
/// address and reverts.
contract V9ReviewCtorKeeper {
    bool public flashFailed;
    uint256 public bought;

    constructor(V9SpotPushBatch.Plan memory p) {
        try IV9FlashLender(p.lender).flashLoan(p.loanToken, 1e6, "") {}
        catch {
            flashFailed = true;
        }
        _trade(p, p.loanToken, p.push);
        bought = SkateAccount(p.account).fillChunk(p.id, 1, p.fill);
        _trade(p, p.collateral, IERC20(p.collateral).balanceOf(address(this)));
    }

    function _trade(V9SpotPushBatch.Plan memory p, address tokenIn, uint256 amountIn) internal {
        IERC20(tokenIn).transfer(p.router, amountIn);
        (bool ok, bytes memory ret) = p.router.call(
            SkateBundles.swapCalldata(p.pool, tokenIn, SkateBundles.Bounds(0, 0), address(this), block.timestamp)
        );
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}

/// @notice Adversarial review of V9PoolGuard.t.sol (t1-guard): variants of the audits' attacks it doesn't cover.
contract V9ReviewGuardTest is V9PoolGuardBase {
    uint256 internal constant THU = 3 days;

    /// @dev Wednesday 25 November 2026 18:00 UTC; Thanksgiving is Thursday 26 November 2026.
    uint256 internal constant THANKSGIVING_EVE_1800 = 1_795_629_600;
    /// @dev Wednesday 20:00 EST = Thursday 26 November 01:00 UTC: the 24/5 session closes for Thanksgiving.
    uint256 internal constant THANKSGIVING_CLOSE = 1_795_654_800;
    /// @dev Thursday 26 November 2026 20:00 UTC (15:00 EST): the exchange is closed all day.
    uint256 internal constant THANKSGIVING_2000 = 1_795_723_200;

    function _openParams() internal returns (SkateAccount.OpenParams memory p) {
        p = openArgs(5e18, 20_000, urSwap(address(d.usdg)));
        p.deadline = vm.getBlockTimestamp() + DEADLINE;
        p.maxLtv = 0.7e18;
    }

    /// @dev The pool price the factory's check refuses under: oracle / (1 + premium), rounded up.
    function _poolFloor() internal view returns (uint256) {
        return (_oracle() * 10_000 + 10_300 - 1) / 10_300;
    }

    /// @dev The fill's pre-route check (checkBuy) exactly as the account will call it.
    function _preRoute() internal view returns (uint256 minimum) {
        SkateAccountCore.ChunkOrder memory o = orderOf(_id());
        (uint256 loanIn, uint256 borrow) = _next();
        (minimum,) = factory.checkBuy(mp(), loanIn + borrow, o.maxOracleDeviationBps, 1, o.feeBps, o.guard);
    }

    /// @dev B's route reshaped: sell the NVDA parked at the router (the lift), then buy NVDA with ALL the USDG credit
    /// (the unwind's proceeds and the account's input), pay the account `forward` and the keeper the rest. The pool
    /// ends above where the lift left it, so the check after the route passes.
    function _unwindRelift(uint256 forward, address keeper_) internal view returns (Swap memory) {
        PoolKey memory k = _key();
        Currency coll = Currency.wrap(address(nvda()));
        Currency loan = Currency.wrap(address(usdg()));
        bool collIs0 = Currency.unwrap(k.currency0) == address(nvda());
        bytes[] memory params = new bytes[](6);
        params[0] = abi.encode(coll, ActionConstants.CONTRACT_BALANCE, false);
        params[1] = abi.encode(
            IV4Router.ExactInputSingleParams({
                poolKey: k,
                zeroForOne: collIs0,
                amountIn: ActionConstants.OPEN_DELTA,
                amountOutMinimum: 0,
                minHopPriceX36: 0,
                hookData: ""
            })
        );
        params[2] = abi.encode(loan, ActionConstants.CONTRACT_BALANCE, false);
        params[3] = abi.encode(
            IV4Router.ExactInputSingleParams({
                poolKey: k,
                zeroForOne: !collIs0,
                amountIn: ActionConstants.OPEN_DELTA,
                amountOutMinimum: 0,
                minHopPriceX36: 0,
                hookData: ""
            })
        );
        params[4] = abi.encode(coll, acct, forward);
        params[5] = abi.encode(coll, keeper_, ActionConstants.OPEN_DELTA);
        return _ur(
            abi.encodePacked(
                uint8(Actions.SETTLE),
                uint8(Actions.SWAP_EXACT_IN_SINGLE),
                uint8(Actions.SETTLE),
                uint8(Actions.SWAP_EXACT_IN_SINGLE),
                uint8(Actions.TAKE),
                uint8(Actions.TAKE)
            ),
            params
        );
    }

    /* B:M-1: is the PoolBelowOracle in test_BM1 really the check after the route? */

    // B:M-1 / A:F-01 (review): at the lifted state the fill's own pre-route checkBuy passes, so test_BM1's
    // PoolBelowOracle can only come from checkBought. Its `_gapBps() < 300` is not that proof by itself: the refusal
    // line is oracle/1.03, 291 bps under the oracle.
    function test_review_BM1_preRouteCheckPassesSoRevertIsPostRoute() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _placeProd(3 days);
        uint256 got = poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        vm.warp(vm.getBlockTimestamp() + 61);
        _fresh();
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        this.preRoute();

        uint256 lifted = poolSwap(keeper, NVDA, address(usdg()), got);
        assertGe(_pool(), _poolFloor(), "lifted pool clears the factory's line");
        emit log_named_uint("lifted gap bps", _gapBps());
        _preRoute(); // no revert: the check before the route passes
        vm.prank(keeper, keeper);
        nvda().transfer(d.uniswap.universalRouter, lifted);
        (, uint256 accountIn, uint256 fair,) = _bounds();
        Swap memory s = _unwindAndDivert(accountIn, fair, keeper);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        account().fillChunk(_id(), 1, s);
    }

    // B:M-4 / B:M-1 (review): same proof for test_BM4_postRouteCheckKeepsPlacementGuard: with the guard in force
    // loosened to the highest premium on the same pool (v11: a poolless one ends the order), both guards pass before
    // the route, so its PoolBelowOracle is the placement guard after the route.
    function test_review_BM4_placementGuardRefusesAfterRoute() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _placeProd(3 days);
        uint256 got = poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        vm.warp(vm.getBlockTimestamp() + 61);
        _fresh();
        factory.setGuard(mp(), _loosestOnPool(), _key());
        uint256 lifted = poolSwap(keeper, NVDA, address(usdg()), got);
        _preRoute();
        vm.prank(keeper, keeper);
        nvda().transfer(d.uniswap.universalRouter, lifted);
        (, uint256 accountIn, uint256 fair,) = _bounds();
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        account().fillChunk(_id(), 1, _unwindAndDivert(accountIn, fair, keeper));
    }

    function preRoute() external view returns (uint256) {
        return _preRoute();
    }

    // B:M-1 (review, v9 residual): B's route reshaped to buy back with everything it unwound passes the check after
    // the route: the pool ends lifted, the account gets exactly the floor, the keeper keeps the rest and unwinds in a
    // later call. The post-route check only stops an unwind that leaves the pool down; it pushes B's shape back to A's
    // sequential one, which in session only the feed's freshness bounds.
    function test_review_BM1_reliftInsideRoutePassesPostRouteCheck() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _placeProd(3 days);
        uint256 got = poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        vm.warp(vm.getBlockTimestamp() + 61);
        _fresh();
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        this.preRoute();

        uint256 lifted = poolSwap(keeper, NVDA, address(usdg()), got);
        vm.prank(keeper, keeper);
        nvda().transfer(d.uniswap.universalRouter, lifted);
        (,,, uint256 floor) = _bounds();
        vm.prank(keeper, keeper);
        uint256 bought = account().fillChunk(_id(), 1, _unwindRelift(floor, keeper));
        assertEq(bought, floor, "the account gets exactly the floor");
        assertEq(orderOf(_id()).chunksLeft, 2, "filled");
        assertGe(_pool(), _poolFloor(), "the route left the pool lifted");
        // The keeper unwinds afterwards.
        _trade(keeper, address(nvda()), nvda().balanceOf(keeper));
        emit log_named_int("keeper USDG net", int256(usdg().balanceOf(keeper)) - int256(got));
        assertGt(usdg().balanceOf(keeper), got, "keeper ends ahead");
    }

    /* A:F-01: the in-session residual with a frozen feed (a full-day exchange holiday) */

    // A:F-01 / B:M-1 (review; with no closure scheduled, the residual setClosures is for): Thanksgiving 2026. US
    // exchanges are closed all Thursday, so a stock feed that
    // follows the session freezes from Wednesday 20:00 EST (Thursday 01:00 UTC) for about a day, under
    // SESSION_PRICE_AGE, while sessionClosed() is false all day. The on-chain pool moves 8% while the feed sits still.
    // A's sequential push, split fill and unwind then fills at the frozen price: the account pays far over the market,
    // beyond the 4% (premium + tolerance) the guard is meant to hold a fill to. The NatSpec's "a feed that doesn't
    // update for longer than SESSION_PRICE_AGE stops fills anyway" doesn't hold for a one-day holiday (any full-day
    // closure Tuesday to Friday: Thanksgiving, Good Friday, a Friday Christmas or New Year's Day).
    function test_review_AF01_thanksgivingFrozenFeedFills() public {
        vm.warp(THANKSGIVING_EVE_1800);
        assertEq(_weekTime() / 1 days, 2, "Wednesday");
        _fresh();
        d.marketMaker.alignAll();
        _placeProd(3 days);

        // The session's last stock round, Wednesday 20:00 EST.
        vm.warp(THANKSGIVING_CLOSE);
        _fresh();
        // Thursday 15:00 EST: exchange closed, feed frozen 19h, USDG / USD on its heartbeat.
        vm.warp(THANKSGIVING_2000);
        d.usdgFeed.setAnswer(1e8, vm.getBlockTimestamp());
        assertFalse(factory.sessionClosed(), "the contract counts Thanksgiving as in session");
        assertEq(vm.getBlockTimestamp() - market(NVDA).feed.latestTimestamp(), 19 hours);
        uint256 frozen = _oracle();

        // The market moves on-chain: the pool falls ~8% under the frozen price.
        poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        uint256 market_ = _pool();
        assertGt(_gapBps(), 700);
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.PoolBelowOracle.selector));

        (, uint256 accountIn,, uint256 floor) = _bounds();
        deal(address(d.usdg), keeper, PUSH);
        _trade(keeper, address(d.usdg), PUSH);
        vm.prank(keeper, keeper);
        uint256 bought = account().fillChunk(_id(), 1, _split(floor, keeper));
        _trade(keeper, address(nvda()), nvda().balanceOf(keeper));

        assertEq(orderOf(_id()).chunksLeft, 2, "the fill went through");
        assertEq(bought, floor, "the account gets the frozen price's floor");
        // What the account's USDG buys at the market (pool spot before the push).
        uint256 atMarket = accountIn * 1e36 / market_;
        uint256 lossBps = 10_000 - bought * 10_000 / atMarket;
        emit log_named_uint("frozen oracle", frozen);
        emit log_named_uint("market (pool) price", market_);
        emit log_named_uint("account loss vs market, bps", lossBps);
        emit log_named_int("keeper USDG net of its push", int256(usdg().balanceOf(keeper)) - int256(PUSH));
        assertGt(lossBps, 400, "more than premium + tolerance");
        assertGt(usdg().balanceOf(keeper), PUSH, "keeper profits");
    }

    // A:F-01 (review fix): with Thanksgiving scheduled as a closure (setClosures, from the session's last round to
    // Friday 02:00 UTC), the same fill is refused SessionClosed, and the feed only has to have been fresh when the
    // closure began.
    function test_review_AF01_thanksgivingClosureRefusesFill() public {
        vm.warp(THANKSGIVING_EVE_1800);
        _fresh();
        d.marketMaker.alignAll();
        _placeProd(3 days);
        SkateAccountFactory.Closure[] memory list = new SkateAccountFactory.Closure[](1);
        list[0] = SkateAccountFactory.Closure({
            from: uint40(THANKSGIVING_CLOSE), until: uint40(THANKSGIVING_CLOSE + 25 hours)
        });
        factory.setClosures(_withCalendar(list));
        assertFalse(factory.sessionClosed(), "Wednesday evening, before the closure");

        vm.warp(THANKSGIVING_CLOSE);
        _fresh();
        vm.warp(THANKSGIVING_2000);
        d.usdgFeed.setAnswer(1e8, vm.getBlockTimestamp());
        assertTrue(factory.sessionClosed(), "Thanksgiving is closed");
        poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        (,,, uint256 floor) = _bounds();
        deal(address(d.usdg), keeper, PUSH);
        _trade(keeper, address(d.usdg), PUSH);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.SessionClosed.selector);
        account().fillChunk(_id(), 1, _split(floor, keeper));
        assertEq(orderOf(_id()).chunksLeft, 3, "nothing filled");
        // The owner's check takes the price that was fresh at the closure (19h old now).
        assertEq(uint256(factory.checkOpen(mp())), 300);
        // Only the owner schedules closures.
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.setClosures(_withCalendar(list));
    }

    /* A:F-01: the codeless-keeper check and a constructor */

    // A:F-01 (review): checkFiller's `code.length == 0` alone passed for a contract calling from its own constructor,
    // so a CREATE2 keeper could push, fill and unwind in one transaction. v9 also requires the keeper to send its own
    // transaction (tx.origin), which refuses it.
    function test_review_AF01_constructorKeeperRefused() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _placeProd(3 days);
        vm.warp(vm.getBlockTimestamp() + 61);
        _fresh();
        poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        (,,, uint256 floor) = _bounds();
        address profit = makeAddr("profit");
        V9SpotPushBatch.Plan memory p = V9SpotPushBatch.Plan({
            lender: address(d.morpho),
            router: d.uniswap.universalRouter,
            loanToken: address(d.usdg),
            collateral: address(nvda()),
            pool: _key(),
            account: acct,
            id: _id(),
            push: PUSH,
            fill: _split(floor, profit)
        });
        bytes32 salt = keccak256("ctor-keeper");
        address predicted = vm.computeCreate2Address(
            salt, keccak256(abi.encodePacked(type(V9ReviewCtorKeeper).creationCode, abi.encode(p))), address(this)
        );
        assertEq(predicted.code.length, 0);
        factory.setKeeper(predicted);
        deal(address(d.usdg), predicted, PUSH);

        vm.expectRevert(SkateAccountFactory.NotKeeper.selector);
        new V9ReviewCtorKeeper{salt: salt}(p);
        assertEq(orderOf(_id()).chunksLeft, 3, "nothing filled");
        assertEq(nvda().balanceOf(profit), 0);
        // Once it has code it is refused as well.
        vm.expectRevert(SkateAccountFactory.NotKeeper.selector);
        factory.checkFiller(_id(), predicted);
    }

    // A:F-01 (review): the constructor keeper on a Saturday: the session refuses it.
    function test_review_AF01_constructorKeeperRefusedOnSaturday() public {
        _warpTo(FRI + 18 hours);
        _fresh();
        _placeProd(4 days);
        _warpTo(SAT + 12 hours);
        d.usdgFeed.setAnswer(1e8, vm.getBlockTimestamp());
        poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        (,,, uint256 floor) = _bounds();
        V9SpotPushBatch.Plan memory p = V9SpotPushBatch.Plan({
            lender: address(d.morpho),
            router: d.uniswap.universalRouter,
            loanToken: address(d.usdg),
            collateral: address(nvda()),
            pool: _key(),
            account: acct,
            id: _id(),
            push: PUSH,
            fill: _split(floor, makeAddr("profit"))
        });
        bytes32 salt = keccak256("ctor-keeper-sat");
        address predicted = vm.computeCreate2Address(
            salt, keccak256(abi.encodePacked(type(V9ReviewCtorKeeper).creationCode, abi.encode(p))), address(this)
        );
        factory.setKeeper(predicted);
        deal(address(d.usdg), predicted, PUSH);
        vm.expectRevert(SkateAccountFactory.NotKeeper.selector);
        new V9ReviewCtorKeeper{salt: salt}(p);
        assertEq(orderOf(_id()).chunksLeft, 3);
    }

    /* B:L-11: the session cap and the weekend */

    // B:L-11 (review): a stock feed that dies on a Thursday is refused from Friday (26h in session). The closed
    // session used to hand back the guard's 100h, so owner opens took the same dead price again all weekend; v9 now
    // requires the feed to have been fresh when the session closed.
    function test_review_BL11_midweekDeadFeedStaysRefusedOnWeekend() public {
        _warpTo(THU + 12 hours);
        _fresh();
        _prodGuard();
        d.marketMaker.alignAll();
        uint256 died = vm.getBlockTimestamp();
        bytes memory stale = abi.encodeWithSelector(SkateAccountFactory.StalePrice.selector, _nvdaFeed());

        _warpTo(FRI + 16 hours);
        d.usdgFeed.setAnswer(1e8, vm.getBlockTimestamp());
        vm.expectRevert(stale);
        factory.checkOpen(mp());
        SkateAccount.OpenParams memory p = _openParams();
        vm.prank(user);
        vm.expectRevert(stale);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));

        // Saturday 00:00 UTC: the same feed, now 36h dead, is still refused (it was already 36h old at the close).
        _warpTo(SAT);
        d.usdgFeed.setAnswer(1e8, vm.getBlockTimestamp());
        d.marketMaker.alignAll();
        assertEq(vm.getBlockTimestamp() - died, 36 hours);
        vm.expectRevert(stale);
        factory.checkOpen(mp());
        p = _openParams();
        vm.prank(user);
        vm.expectRevert(stale);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));

        // Monday 02:00 UTC: refused again.
        _warpTo(MON + 2 hours);
        d.usdgFeed.setAnswer(1e8, vm.getBlockTimestamp());
        vm.expectRevert(stale);
        factory.checkOpen(mp());
    }

    /* B:M-4: more loosening shapes */

    // B:M-4 (review): loosened twice, and the session switched off on the way: the order still answers to the guard
    // it was placed under (pool, premium and session), not the first loosening. The pool sits between the two
    // guards' premiums (3% and 10%), so the guard in force alone passes and only the placement guard refuses
    // (2026-10-29 final F-19: a 5,000 NVDA dump left a ~15% gap, which the guard in force refused on its own).
    function test_review_BM4_guardLoosenedTwice() public {
        _warpTo(FRI + 18 hours);
        _fresh();
        _placeProd(4 days);
        uint256 placed = factory.guardCount(_id());
        poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        vm.warp(vm.getBlockTimestamp() + 61);
        _fresh();

        SkateAccountFactory.Guard memory g = accountGuard(market(NVDA));
        g.session = false;
        g.maxPremiumBps = 1_000;
        factory.setGuard(mp(), g, _key());
        factory.setGuard(mp(), _loosestOnPool(), _key());
        assertEq(factory.guardCount(_id()), placed + 2);
        assertEq(uint256(orderOf(_id()).guard), placed + 1);
        uint256 gap = _gapBps();
        assertGt(gap, 300, "past the placement guard's premium");
        assertLt(gap, 1_000, "inside the guard in force's");
        factory.checkOpen(mp());

        (, uint256 accountIn,, uint256 floor) = _bounds();
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        account().fillChunk(_id(), 1, _divert(accountIn, floor, keeper));

        _warpTo(SAT + 12 hours);
        _fresh();
        d.marketMaker.alignAll();
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.SessionClosed.selector));
        assertEq(orderOf(_id()).chunksLeft, 3);
    }

    // B:M-4 (review): a pool with a zero premium would be skipped entirely (zero premium means "no check"), so v9
    // refuses that pairing.
    function test_review_BM4_poolWithZeroPremiumRefused() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        SkateAccountFactory.Guard memory g = accountGuard(market(NVDA));
        g.maxPremiumBps = 0;
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(mp(), g, _key());
    }

    /* A:H593 under a pool guard */

    // A:H593 (review): price 0 under the production guard (pool registered) still reverts OracleUnavailable: the pool
    // check's threshold is 0 then, so swapBounds names it. A reverting oracle on a buy under a pool guard reverts
    // OracleUnavailable from the pool check too.
    function test_review_AH593_zeroPriceUnderPoolGuard() public {
        _prodGuard();
        d.marketMaker.alignAll();
        vm.mockCall(mp().oracle, abi.encodeWithSelector(IOracle.price.selector), abi.encode(uint256(0)));
        vm.expectRevert(SkateAccountFactory.OracleUnavailable.selector);
        factory.checkBuy(mp(), 1_000e6, 150, 0, 100, 0);
        vm.clearMockedCalls();

        vm.mockCallRevert(mp().oracle, abi.encodeWithSelector(IOracle.price.selector), "down");
        vm.expectRevert(SkateAccountFactory.OracleUnavailable.selector);
        factory.checkBuy(mp(), 1_000e6, 150, 0, 100, 0);
    }
}
