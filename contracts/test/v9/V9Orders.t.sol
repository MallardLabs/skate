// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IMorpho, MarketParams, Id, Position} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MarketParamsLib} from "../../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";
import {MorphoBalancesLib} from "../../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";

import {SkateAccount, Swap, SignedAuthorization, ChunkParams} from "../../src/SkateAccount.sol";
import {SkateAccountCore} from "../../src/SkateAccountCore.sol";
import {SkateAccountMoves} from "../../src/SkateAccountMoves.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {SkateMockToken} from "../../src/mocks/SkateMockToken.sol";
import {SkateAccountV5Base} from "../SkateAccountV5.t.sol";
import {IPreLiquidate} from "../SkateAccountBase.sol";

/// @dev A Morpho oracle at a fixed price with no Chainlink feeds (as a vault's has none), for markets built only to
/// test rounding.
contract V9FixedOracle {
    uint256 public price;

    constructor(uint256 p) {
        price = p;
    }
}

/// @dev The worst route an order allows: takes the prefunded loan token and pays back exactly `amount` collateral.
contract V9FloorRoute {
    function pay(IERC20 collateral, address to, uint256 amount) external {
        collateral.transfer(to, amount);
    }
}

/// @notice v9 regression tests for the chunk-order audit findings (2026-10-21 audits A and B): the order ends when the
/// position loses collateral (A:F-15, B:L-8), fills and orders stay under the trim line (B:L-5, A:H587), fills check
/// accrued debt (B:I-1, A:H588), boundary orders fill at their worst price (B:I-2), opens name a maximum LTV (B:L-13),
/// a wallet move ends a live order (A:H586), and the fill gas a keeper must budget for (A:NV-06).
contract V9OrdersTest is SkateAccountV5Base {
    using MorphoBalancesLib for IMorpho;
    using MarketParamsLib for MarketParams;

    uint256 internal constant WAD = 1e18;
    uint256 internal constant BPS = 10_000;

    /* HELPERS */

    function _ltvNow() internal view returns (uint256) {
        uint256 v = value(NVDA, pos(NVDA, acct).collateral);
        return v == 0 ? 0 : owed() * WAD / v;
    }

    /// @dev Anyone supplies `amount` NVDA as collateral on the account's behalf (Morpho needs no authorization).
    function _donate(address who, uint256 amount) internal {
        deal(address(nvda()), who, amount);
        vm.startPrank(who);
        nvda().approve(address(d.morpho), amount);
        d.morpho.supplyCollateral(mp(), amount, acct, "");
        vm.stopPrank();
    }

    /// @dev NVDA gaps down to 120 and a liquidator seizes every wei: Morpho writes the rest of the debt off.
    function _wipe() internal {
        market(NVDA).feed.setAnswer(120e8, vm.getBlockTimestamp());
        _liquidate(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, acct).collateral, 0, "wiped");
        assertEq(pos(NVDA, acct).borrowShares, 0, "bad debt written off");
        assertEq(orderOf(_id()).chunksLeft, 3, "the order is still live until the next fill");
    }

    /// @dev The order is gone and its whole reserve went back to the owner.
    function _assertEnded(uint256 userBefore, uint256 refund) internal view {
        assertEq(orderOf(_id()).chunksLeft, 0, "order ended");
        assertEq(account().reserved(address(d.usdg)), 0, "reserve released");
        assertEq(usdg().balanceOf(acct), 0, "nothing left in the account");
        assertEq(usdg().balanceOf(user) - userBefore, refund, "reserve refunded to the owner");
        assertEq(factory.ordersCount(), 0);
    }

    /// @dev The keeper's fill ends the order with nothing bought, emitting OrderEnded(chunksLeft, refund).
    function _fillEnds(uint256 chunksLeft, uint256 refund) internal {
        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
        uint256 userBefore = usdg().balanceOf(user);
        uint256 feesBefore = usdg().balanceOf(treasury);
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(_id(), chunksLeft, refund);
        assertEq(_fill(), 0, "nothing bought");
        _assertEnded(userBefore, refund);
        assertEq(usdg().balanceOf(treasury), feesBefore, "no trade, no fee");
    }

    /// @dev Refresh NVDA's feeds at their current answers (NVDA / USD and USDG / USD), as their updaters would.
    function _refreshFeeds() internal {
        (, int256 a,,,) = market(NVDA).feed.latestRoundData();
        market(NVDA).feed.setAnswer(a, vm.getBlockTimestamp());
        (, int256 u,,,) = d.usdgFeed.latestRoundData();
        d.usdgFeed.setAnswer(u, vm.getBlockTimestamp());
    }

    /* A:F-15 / B:L-8: AN ORDER ENDS WHEN ITS POSITION LOSES COLLATERAL */

    /// A:F-15, B:L-8 (V04 attack, H03, GenPoc gen4, FlashPoc FLASH1): after a bad-debt wipe, anyone's 1-wei donation no
    /// longer keeps the order alive: the next fill ends it and refunds the whole reserve instead of re-levering it.
    function test_AF15_BL8_wipeThenDonationFillEndsAndRefunds() public {
        _place();
        _wipe();
        _donate(attacker, 1);
        assertEq(pos(NVDA, acct).collateral, 1);
        _fillEnds(3, 30_000e6);
        Position memory p = pos(NVDA, acct);
        assertEq(p.collateral, 1, "only the donated wei");
        assertEq(p.borrowShares, 0, "no fresh debt on the wiped account");
    }

    /// A:F-15 (F08): the liquidator itself donates the wei right after wiping the account; the fill still ends the
    /// order, so there's nothing left for the owner to cancel.
    function test_AF15_liquidatorDonatesFillStillEnds() public {
        _place();
        market(NVDA).feed.setAnswer(120e8, vm.getBlockTimestamp());
        address liq = makeAddr("liquidator");
        deal(address(d.usdg), liq, 1_000_000e6);
        deal(address(nvda()), liq, 1);
        uint256 seize = pos(NVDA, acct).collateral;
        vm.startPrank(liq);
        d.usdg.approve(address(d.morpho), type(uint256).max);
        nvda().approve(address(d.morpho), type(uint256).max);
        d.morpho.liquidate(mp(), acct, seize, 0, "");
        d.morpho.supplyCollateral(mp(), 1, acct, "");
        vm.stopPrank();
        assertEq(orderOf(_id()).chunksLeft, 3);

        _fillEnds(3, 30_000e6);
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.NoOrder.selector);
        account().cancelOrder(_id());
    }

    /// B:L-8 (LendDonationKeepsOrder): wipe, donation, then the price recovers and the pool realigns, so a fill would
    /// pass every price check; it still ends the order instead of opening ~20k of fresh debt.
    function test_BL8_wipeDonationThenRecoveryFillStillEnds() public {
        _place();
        _wipe();
        market(NVDA).feed.setAnswer(180e8, vm.getBlockTimestamp());
        _donate(attacker, 1);
        _fillEnds(3, 30_000e6);
        assertEq(owed(), 0, "no fresh borrow");
    }

    /// B:L-8 (FlashVerify FLASH1v): a liquidation that leaves 1 wei of collateral, with no donor at all, ends the order.
    function test_BL8_liquidationLeavingDustEndsOrder() public {
        _place();
        market(NVDA).feed.setAnswer(120e8, vm.getBlockTimestamp());
        _liquidate(pos(NVDA, acct).collateral - 1, 0);
        assertEq(pos(NVDA, acct).collateral, 1);
        _fillEnds(3, 30_000e6);
    }

    /// A:F-15 (V04 calibration): an ordinary liquidation that repays all the debt and leaves residual collateral (no
    /// attacker) ends the order; at v8 the keeper re-levered it.
    function test_AF15_fullDebtLiquidationWithResidualEndsOrder() public {
        _place();
        _priceAtLtv(0.8e18);
        _liquidate(0, pos(NVDA, acct).borrowShares);
        assertGt(pos(NVDA, acct).collateral, 0, "residual collateral");
        assertEq(pos(NVDA, acct).borrowShares, 0);
        _fillEnds(3, 30_000e6);
    }

    /// B:L-8: a plain partial liquidation (collateral and debt both left) ends the order too.
    function test_BL8_partialLiquidationEndsOrder() public {
        _place();
        _priceAtLtv(0.8e18);
        _liquidate(0, pos(NVDA, acct).borrowShares / 4);
        assertGt(pos(NVDA, acct).borrowShares, 0, "debt left");
        _fillEnds(3, 30_000e6);
    }

    /// A:F-15 (needs-you decision, deliberate v9 change): a gentle trim takes collateral, so the next fill ends the order
    /// and refunds the rest, after the first fill too.
    function test_AF15_gentleTrimEndsOrder() public {
        address pl = _listTrims();
        _place();
        assertEq(account().trimmer(_id()), pl, "trims on");
        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
        assertGt(_fill(), 0, "one honest fill");

        _priceAtLtv(0.75e18); // inside the 74-77% trim band
        uint256 before = pos(NVDA, acct).collateral;
        _trim(pl, uint256(pos(NVDA, acct).borrowShares) / 20);
        assertLt(pos(NVDA, acct).collateral, before, "trimmed");
        _fillEnds(2, 20_000e6);
    }

    /// A:F-15 (positive control): the owner adding collateral alone keeps the order filling; the order records the
    /// position's collateral after the first chunk and after each fill.
    function test_AF15_ownerCollateralAddKeepsOrderFilling() public {
        _place();
        assertEq(orderOf(_id()).collateralAfter, pos(NVDA, acct).collateral, "recorded after the first chunk");

        SkateAccount.OpenParams memory p;
        p.market = mp();
        p.depositCollateral = 1e18;
        p.deadline = type(uint256).max;
        vm.prank(user);
        account().open(p);
        assertEq(orderOf(_id()).chunksLeft, 3, "more collateral only makes the order safer");

        for (uint256 k = 3; k > 0; --k) {
            d.marketMaker.alignAll();
            vm.warp(vm.getBlockTimestamp() + 61);
            assertGt(_fill(), 0);
            if (k > 1) assertEq(orderOf(_id()).collateralAfter, pos(NVDA, acct).collateral, "after each fill");
        }
        assertEq(orderOf(_id()).chunksLeft, 0, "filled to the end");
        assertEq(account().reserved(address(d.usdg)), 0);
    }

    /* B:L-5 / A:H587: FILLS AND ORDERS STAY UNDER THE TRIM LINE */

    /// @dev Gap2TrimBand's order: 10k USDG at 3x for the first chunk, then 3 borrow-only chunks of `chunkBorrow`.
    function _gapOrder(uint256 chunkBorrow, uint64 maxLtv)
        internal
        returns (SkateAccount.OpenParams memory first, ChunkParams memory rest)
    {
        factory.setKeeper(keeper);
        deal(address(d.usdg), user, 10_000e6);
        first = SkateAccount.OpenParams({
            market: mp(),
            depositCollateral: 0,
            depositLoan: 10_000e6,
            borrowAssets: 20_000e6,
            minCollateralOut: quote(NVDA, address(d.usdg), 30_000e6) * 995 / 1000,
            maxOracleDeviationBps: DEV_BPS,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            maxFeeBps: 100,
            maxLtv: 1e18,
            swap: _buyOn(NVDA)
        });
        rest = ChunkParams({
            depositLoan: 0,
            borrowAssets: chunkBorrow * 3,
            chunks: 3,
            maxOracleDeviationBps: 100,
            minInterval: 60,
            deadline: uint40(vm.getBlockTimestamp() + 2 days),
            maxLtv: maxLtv
        });
    }

    /// @dev NVDA moves by `bps` (negative: down) and the pool follows.
    function _move(int256 bps) internal {
        (, int256 answer,,,) = market(NVDA).feed.latestRoundData();
        market(NVDA).feed.setAnswer(answer * (10_000 + bps) / 10_000, vm.getBlockTimestamp());
        d.marketMaker.alignAll();
    }

    function _trimsOff() internal {
        address a = factory.createAccount(user);
        vm.prank(user);
        SkateAccount(a).setTrims(mp(), false);
    }

    /// B:L-5, A:H587 (Gap2TrimBand Q1): an order whose ceiling sits inside the trim band (76.9% on a 74% line). After a
    /// 6% drop, the keeper's fill that would have put the position at ~74.9%, where the same key then trims it, reverts.
    function test_BL5_AH587_fillCrossingTrimLineReverts() public {
        address pl = _listTrims();
        uint256 line = mp().lltv - 0.03e18;
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _gapOrder(1_905e6, uint64(mp().lltv - 1e15));
        _place(first, rest); // its worst planned end, ~72%, is under the line
        assertEq(account().trimmer(_id()), pl);
        vm.warp(vm.getBlockTimestamp() + 61);
        assertGt(_fill(), 0, "fill 1");

        _move(-600);
        assertLt(_ltvNow(), line, "the drop alone leaves the position under the trim line");
        Position memory p0 = pos(NVDA, acct);
        vm.warp(vm.getBlockTimestamp() + 61);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.LtvTooHigh.selector);
        account().fillChunk(_id(), 1, urSwap(address(d.usdg)));
        assertEq(pos(NVDA, acct).collateral, p0.collateral, "nothing filled");
        assertEq(pos(NVDA, acct).borrowShares, p0.borrowShares, "nothing borrowed");
        assertEq(orderOf(_id()).chunksLeft, 2);

        // Nothing to trim: the position never entered the band.
        deal(address(d.usdg), keeper, 1_000_000e6);
        vm.startPrank(keeper, keeper);
        d.usdg.approve(pl, type(uint256).max);
        vm.expectRevert();
        IPreLiquidate(pl).preLiquidate(acct, 0, 1e6, "");
        vm.stopPrank();

        // The order's own ceiling would have allowed it: with trims off (no trimmer), the same fill lands in the band.
        vm.prank(user);
        account().setTrims(mp(), false);
        assertGt(_fill(), 0, "fill 2 with trims off");
        uint256 landed = _ltvNow();
        console2.log("fill 2 with trims off lands at LTV", landed);
        assertGt(landed, line, "past the old trim line");
        assertLe(landed, rest.maxLtv, "under the order's own ceiling");
    }

    /// B:L-5, A:H587: an order whose worst fill lands past the trim line (~75% on 74%), under its own 76.9% ceiling, is
    /// refused at placement while trims are on; with trims off its own ceiling applies and it fills.
    function test_BL5_AH587_orderPastTrimLineRefusedAtPlacement() public {
        _listTrims();
        uint256 line = mp().lltv - 0.03e18;
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _gapOrder(3_200e6, uint64(mp().lltv - 1e15));
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.LtvTooHigh.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        assertEq(factory.ordersCount(), 0);

        // Trims off: no trimmer, so the order's own maxLtv is the only ceiling.
        _trimsOff();
        _place(first, rest);
        assertEq(account().trimmer(_id()), address(0));
        for (uint256 k; k < 3; ++k) {
            d.marketMaker.alignAll();
            vm.warp(vm.getBlockTimestamp() + 61);
            assertGt(_fill(), 0);
        }
        uint256 landed = _ltvNow();
        console2.log("trims off: the order fills to LTV", landed);
        assertGt(landed, line, "filled past where trims would start");
        assertLe(landed, rest.maxLtv);
    }

    /// B:L-5 (positive control, Gap2 sdkCeilingRefusesSameFill): with trims off, the order's own ceiling (73.5%) still
    /// stops the same fill after the 6% drop.
    function test_BL5_trimsOffOwnMaxLtvStillBinds() public {
        _listTrims();
        _trimsOff();
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) =
            _gapOrder(1_905e6, uint64(mp().lltv - 0.035e18));
        _place(first, rest);
        vm.warp(vm.getBlockTimestamp() + 61);
        assertGt(_fill(), 0);
        _move(-600);
        vm.warp(vm.getBlockTimestamp() + 61);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.LtvTooHigh.selector);
        account().fillChunk(_id(), 1, urSwap(address(d.usdg)));
    }

    /// B:L-5: an order placed with trims off, which the owner then switches on: the fills are held to the new trim line
    /// from then on (the last fill, ~75%, reverts).
    function test_BL5_trimsSwitchedOnAfterPlacementCapFills() public {
        address pl = _listTrims();
        _trimsOff();
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _gapOrder(3_200e6, uint64(mp().lltv - 1e15));
        _place(first, rest);
        vm.prank(user);
        account().setTrims(mp(), true);
        assertEq(account().trimmer(_id()), pl);
        for (uint256 k; k < 2; ++k) {
            d.marketMaker.alignAll();
            vm.warp(vm.getBlockTimestamp() + 61);
            assertGt(_fill(), 0);
        }
        assertLt(_ltvNow(), mp().lltv - 0.03e18);
        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.LtvTooHigh.selector);
        account().fillChunk(_id(), 1, urSwap(address(d.usdg)));
    }

    /* B:I-1 / A:H588: A DEPOSIT-ONLY FILL CHECKS ITS CEILING AGAINST ACCRUED DEBT */

    /// B:I-1, A:H588: a 90%-utilized market left idle for 5 days, then a deposit-only fill of 1 USDG. On the debt as of
    /// the last accrual the position is under the order's ceiling (the v8 check passed); with 5 days of interest it is
    /// over, by more than the fill adds, and checkLtv (which accrues first) refuses the fill.
    function test_BI1_AH588_depositOnlyFillChecksAccruedDebt() public {
        _busyMarket();
        factory.setKeeper(keeper);
        deal(address(d.usdg), user, 40_000e6);
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _orderOn(NVDA, 40_000e6, 2, 0.76e18);
        // Later chunks: 1 USDG each, deposit only (no borrow, so nothing in the fill accrues interest).
        rest.depositLoan = 3e6;
        rest.borrowAssets = 0;
        rest.deadline = uint40(vm.getBlockTimestamp() + 6 days);
        deal(address(d.usdg), user, first.depositLoan + rest.depositLoan);

        // The tightest ceiling checkOrderFits accepts: the position's LTV after the first chunk, rounded up.
        uint256 snap = vm.snapshotState();
        _place(first, rest);
        (uint256 d0, uint256 v0) = factory.health(mp(), acct);
        vm.revertToState(snap);
        rest.maxLtv = uint64((d0 * WAD + v0 - 1) / v0);
        _place(first, rest);

        vm.warp(vm.getBlockTimestamp() + 5 days);
        _refreshFeeds();
        d.marketMaker.alignAll();
        (uint256 stale,) = factory.health(mp(), acct);
        uint256 accrued = d.morpho.expectedBorrowAssets(mp(), acct);
        uint256 v = value(NVDA, pos(NVDA, acct).collateral);
        console2.log("debt as of the last accrual", stale);
        console2.log("debt with 5 days of interest", accrued);
        assertEq(stale, d0, "nothing accrued the market since placement");
        assertLe(stale * WAD, v * rest.maxLtv, "on stale debt the position is under the ceiling, before the fill");
        assertGt(accrued * WAD, (v + 1e6) * rest.maxLtv, "on accrued debt it's over, even with the fill's 1 USDG");

        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.LtvTooHigh.selector);
        account().fillChunk(_id(), 1, urSwap(address(d.usdg)));

        // Control: the owner tops up 1 NVDA; the same fill then passes, on accrued debt.
        SkateAccount.OpenParams memory p;
        p.market = mp();
        p.depositCollateral = 1e18;
        p.deadline = type(uint256).max;
        vm.prank(user);
        account().open(p);
        assertGt(_fill(), 0);
        assertEq(uint256(d.morpho.market(_id()).lastUpdate), vm.getBlockTimestamp(), "the fill accrued interest");
    }

    /* B:I-2: AN ORDER checkOrderFits ACCEPTS CAN FILL EVERY CHUNK AT ITS WORST PRICE */

    /// @dev A market built for the rounding cases: `decimals`-decimal collateral at a fixed oracle price, no interest
    /// (irm zero), USDG lent by someone else, listed at `fee` with a 1 USDG minimum chunk and no price checks beyond the
    /// oracle, and a route that pays exactly the floor.
    MarketParams internal rm;
    V9FloorRoute internal route;

    function _rig(uint8 decimals, uint256 price, uint256 lltv, uint16 fee) internal {
        SkateMockToken c = new SkateMockToken("Rounding collateral", "RND", decimals, 0, address(this));
        V9FixedOracle o = new V9FixedOracle(price);
        if (!d.morpho.isIrmEnabled(address(0))) d.morpho.enableIrm(address(0));
        if (!d.morpho.isLltvEnabled(lltv)) d.morpho.enableLltv(lltv);
        rm = MarketParams({
            loanToken: address(d.usdg), collateralToken: address(c), oracle: address(o), irm: address(0), lltv: lltv
        });
        d.morpho.createMarket(rm);
        address lender = makeAddr("lender");
        deal(address(d.usdg), lender, 100_000_000e6);
        vm.startPrank(lender);
        d.usdg.approve(address(d.morpho), type(uint256).max);
        d.morpho.supply(rm, 100_000_000e6, 0, lender, "");
        vm.stopPrank();

        SkateAccountFactory.Guard memory g;
        g.minChunk = 1e6;
        PoolKey memory none;
        factory.setGuard(rm, g, none);
        factory.setMarket(rm, true, fee);
        factory.setKeeper(keeper);
        route = new V9FloorRoute();
        factory.setRouter(address(route), true);
        deal(address(c), address(route), type(uint128).max);
        vm.prank(user);
        c.approve(acct, type(uint256).max);
    }

    function _floorSwap(uint256 amount) internal view returns (Swap memory) {
        return Swap({
            target: address(route),
            spender: address(0),
            prefund: true,
            data: abi.encodeCall(V9FloorRoute.pay, (IERC20(rm.collateralToken), acct, amount))
        });
    }

    /// @dev The oracle floor on `gross` loan token put in, less a fee of `bps` (rounded up, v9; down, v8).
    function _floor(uint256 gross, uint256 bps, uint16 t, bool v8) internal view returns (uint256 floor) {
        uint256 fee = v8 ? gross * bps / BPS : (gross * bps + BPS - 1) / BPS;
        (, floor) = factory.swapBounds(rm, gross - fee, false, t, 0);
    }

    /// @dev Whether the account's position on the rig, as it stands, would pass checkOrderFits at `ltv`.
    function _fits(ChunkParams memory rest, uint64 ltv) internal returns (bool ok) {
        uint64 was = rest.maxLtv;
        rest.maxLtv = ltv;
        vm.prank(acct);
        try factory.checkOrderFits(rm, rest, address(0)) returns (uint256) {
            ok = true;
        } catch {}
        rest.maxLtv = was;
    }

    struct Boundary {
        uint64 line9; // the least ceiling v9's checkOrderFits accepts
        uint256 line8; // the least ceiling v8's checkOrderFits (19098a5) would have accepted
        uint256 d0;
        uint256 c8; // collateral after the first chunk had it paid v8's rounded-down fee
    }

    /// @dev Place an order on the rig at the least ceiling checkOrderFits accepts, then fill every chunk at exactly
    /// the worst price it allows. Returns whether the same order at v8's least ceiling, filled with v8's math, would
    /// have tripped its own LtvTooHigh on some fill.
    function _boundaryRun(uint256 c0, uint256 firstBorrow, uint16 t, uint256 dep, uint256 borrow, uint16 n)
        internal
        returns (Boundary memory b, bool tripped8)
    {
        uint256 bps = factory.feeBps(rm.id());
        deal(rm.collateralToken, user, c0);
        deal(address(d.usdg), user, dep);
        uint256 floor1 = _floor(firstBorrow, bps, t, false);
        SkateAccount.OpenParams memory first = SkateAccount.OpenParams({
            market: rm,
            depositCollateral: c0,
            depositLoan: 0,
            borrowAssets: firstBorrow,
            minCollateralOut: floor1,
            maxOracleDeviationBps: t,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            maxFeeBps: 100,
            maxLtv: 1e18,
            swap: _floorSwap(floor1)
        });
        ChunkParams memory rest = ChunkParams({
            depositLoan: dep,
            borrowAssets: borrow,
            chunks: n,
            maxOracleDeviationBps: t,
            minInterval: 30,
            deadline: uint40(vm.getBlockTimestamp() + 1 days),
            maxLtv: uint64(rm.lltv - 1)
        });

        // Find the least ceiling in a snapshot with the first chunk in (the first chunk doesn't depend on it).
        uint256 snap = vm.snapshotState();
        _place(first, rest);
        {
            uint64 lo;
            uint64 hi = uint64(rm.lltv - 1);
            while (hi - lo > 1) {
                uint64 mid = lo + (hi - lo) / 2;
                if (_fits(rest, mid)) hi = mid;
                else lo = mid;
            }
            b.line9 = hi;
        }
        uint256 price = IOracle(rm.oracle).price();
        (b.d0,) = factory.health(rm, acct);
        b.c8 = c0 + _floor(firstBorrow, bps, t, true);
        {
            // v8 (19098a5 SkateAccountFactory.sol:382-390): fee rounded down, no slack.
            uint256 v8 = b.c8 * price / 1e36;
            uint256 bought8 = (dep + borrow - (dep + borrow) * bps / BPS) * (BPS - t) / BPS;
            uint256 start = (b.d0 * WAD + v8 - 1) / v8;
            uint256 end = ((b.d0 + borrow) * WAD + v8 + bought8 - 1) / (v8 + bought8);
            b.line8 = start > end ? start : end;
        }
        if (b.line8 < b.line9) assertFalse(_fits(rest, uint64(b.line8)), "v9 refuses an order at v8's least ceiling");
        vm.revertToState(snap);

        rest.maxLtv = b.line9;
        _place(first, rest);
        tripped8 = _fillAllAtFloor(b, t, price);
        assertEq(orderOf(rm.id()).chunksLeft, 0, "every chunk filled");
        assertEq(account().reserved(address(d.usdg)), 0);
    }

    /// @dev Fill every chunk at the floor (each must pass on v9), mirroring v8's fills alongside.
    function _fillAllAtFloor(Boundary memory b, uint16 t, uint256 price) internal returns (bool tripped8) {
        Id id = rm.id();
        uint256 coll8 = b.c8;
        uint256 debt8 = b.d0;
        uint256 bps = factory.feeBps(id);
        for (uint256 k = 1; orderOf(id).chunksLeft != 0; ++k) {
            vm.warp(vm.getBlockTimestamp() + 30);
            SkateAccountCore.ChunkOrder memory o = orderOf(id);
            uint256 left = o.chunksLeft;
            uint256 gross = (left == 1 ? o.loanLeft : o.loanLeft / left) + (left == 1 ? o.borrowLeft : o.borrowLeft / left);
            uint256 borrowed = left == 1 ? o.borrowLeft : o.borrowLeft / left;
            uint256 floor = _floor(gross, bps, t, false);
            vm.prank(keeper, keeper);
            uint256 bought = account().fillChunk(id, 1, _floorSwap(floor));
            assertEq(bought, floor, "filled at the worst price the order allows");
            (uint256 debt, uint256 val) = factory.health(rm, acct);
            assertLe(debt * WAD, val * b.line9, "every fill under the ceiling");
            // v8's fill of the same chunk.
            coll8 += _floor(gross, bps, t, true);
            debt8 += borrowed;
            if (!tripped8 && debt8 * WAD > (coll8 * price / 1e36) * b.line8) {
                tripped8 = true;
                console2.log("v8 would have tripped LtvTooHigh at fill", k);
            }
        }
    }

    /// B:I-2 (MATH chunkfits, cbBTC): 8-decimal collateral at $100k (one unit is 1,000 raw USDG), a 6-chunk order at
    /// the least ceiling checkOrderFits accepts, 48 bps fee, 1.97% tolerance, every chunk at the worst price: all fill.
    /// At v8's least ceiling the same order trips its own check.
    function test_BI2_cbBTC8dBoundaryOrderFillsAtWorstPrice() public {
        _rig(8, 1e39, 0.86e18, 48);
        (Boundary memory b, bool tripped8) = _boundaryRun(1e8, 57_275e6, 197, 976, 301_118_963_964, 6);
        console2.log("v9 least ceiling", b.line9);
        console2.log("v8 least ceiling", b.line8);
        assertLt(b.line8, b.line9, "v8 accepted a lower ceiling");
        assertTrue(tripped8, "an order v8 accepted would trip at a fill");
    }

    /// B:I-2 (MATH chunkfits, spUSDG): 6-decimal collateral at $1.05, the boundary case from the harness (14 chunks, 31 bps
    /// fee, 1.89% tolerance, a deposit-heavy order on a ~5-unit position): every chunk fills at its worst price. At v8's
    /// least ceiling the same order trips its own check.
    function test_BI2_spUSDG6dBoundaryOrderFillsAtWorstPrice() public {
        _rig(6, 1.05e36, 0.915e18, 31);
        (Boundary memory b, bool tripped8) = _boundaryRun(2_450_000, 2_497_856, 189, 4_141_319, 10_013_840, 14);
        console2.log("v9 least ceiling", b.line9);
        console2.log("v8 least ceiling", b.line8);
        assertLt(b.line8, b.line9, "v8 accepted a lower ceiling");
        assertTrue(tripped8, "an order v8 accepted would trip at a fill");
    }

    /// B:I-2: random boundary orders on 8- and 6-decimal collateral, each at the least ceiling v9 accepts, filled at the
    /// worst price: every chunk passes.
    /// forge-config: default.fuzz.runs = 48
    function testFuzz_BI2_boundaryOrdersFillAtWorstPrice(
        bool sixDecimals,
        uint16 fee,
        uint16 t,
        uint8 n,
        uint256 c0,
        uint256 firstBorrow,
        uint256 dep,
        uint256 borrow
    ) public {
        fee = uint16(bound(fee, 0, 100));
        t = uint16(bound(t, 10, 500));
        n = uint8(bound(n, 1, 8));
        uint256 price = sixDecimals ? 1.05e36 : 1e39;
        uint256 lltv = sixDecimals ? 0.915e18 : 0.86e18;
        _rig(sixDecimals ? 6 : 8, price, lltv, fee);
        c0 = bound(c0, sixDecimals ? 2e6 : 1e6, sixDecimals ? 1e12 : 1e9);
        uint256 v = c0 * price / 1e36;
        firstBorrow = bound(firstBorrow, 1e6, v / 2 > 1e6 ? v / 2 : 1e6);
        dep = bound(dep, 0, 2 * v);
        // Keep the end under ~78% LTV at the worst price, well under either LLTV.
        uint256 cap = (v * 78 / 100 + dep * 70 / 100);
        cap = cap > firstBorrow ? (cap - firstBorrow) * 100 / 30 : 0;
        borrow = bound(borrow, 0, cap);
        vm.assume((dep >= n || borrow >= n) && (dep + borrow) / n >= 1e6);
        _boundaryRun(c0, firstBorrow, t, dep, borrow, n);
    }

    /* B:L-13: AN OPEN NAMES THE HIGHEST LTV IT MAY LEAVE */

    /// @dev A 1,000 USDG open on NVDA, borrowing `borrow` on top, at most `maxLtv`.
    function _open2x(uint256 borrow, uint64 maxLtv) internal returns (bytes memory) {
        SkateAccount.OpenParams memory p = SkateAccount.OpenParams({
            market: mp(),
            depositCollateral: 0,
            depositLoan: 1_000e6,
            borrowAssets: borrow,
            minCollateralOut: quote(NVDA, address(d.usdg), afterFee(1_000e6 + borrow)) * 995 / 1000,
            maxOracleDeviationBps: DEV_BPS,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            maxFeeBps: 100,
            maxLtv: maxLtv,
            swap: urSwap(address(d.usdg))
        });
        return abi.encodeCall(SkateAccount.open, (p));
    }

    /// B:L-13 (GAP5 rpc-borrow): the app planned a 2x open on a read that showed 11.5 phantom NVDA in the account, so it
    /// borrows 3,084.25 USDG instead of 1,007. Morpho and the swap floor accept it (it lands at ~75.6% LTV); the
    /// ceiling the SDK derives from the chosen leverage alone, 1 - 1/(2 x 1.02), refuses it. The honest open passes.
    function test_BL13_phantomReadBorrowRefusedByMaxLtv() public {
        uint64 ceiling = uint64(WAD - WAD * WAD / 2.04e18);
        deal(address(d.usdg), user, 1_000e6);

        // No ceiling (v8 had none): the inflated open lands within 2 points of the 77% LLTV.
        uint256 snap = vm.snapshotState();
        bytes memory inflated = _open2x(3_084.25e6, 1e18);
        vm.prank(user);
        factory.createAndCall(inflated);
        uint256 ltv = _ltvNow();
        console2.log("inflated open, no ceiling: LTV", ltv);
        assertGt(ltv, 0.75e18);
        assertLt(ltv, mp().lltv);
        vm.revertToState(snap);

        inflated = _open2x(3_084.25e6, ceiling);
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.LtvTooHigh.selector);
        factory.createAndCall(inflated);

        bytes memory honest = _open2x(1_007e6, ceiling);
        vm.prank(user);
        factory.createAndCall(honest);
        assertLe(_ltvNow(), ceiling);
        assertGt(_ltvNow(), 0.49e18);
    }

    /// B:L-13: a buy that would leave the position above its maxLtv reverts, even one that lowers the LTV; adding
    /// collateral alone ignores maxLtv.
    function test_BL13_buyAboveMaxLtvRevertsCollateralAddIgnoresIt() public {
        openFirst(10e18, 30_000); // ~67%
        deal(address(d.usdg), user, 100e6);
        // 100 USDG of NVDA bought with no borrow: it lowers the LTV a little, still above a 60% ceiling.
        SkateAccount.OpenParams memory p = SkateAccount.OpenParams({
            market: mp(),
            depositCollateral: 0,
            depositLoan: 100e6,
            borrowAssets: 0,
            minCollateralOut: 1,
            maxOracleDeviationBps: DEV_BPS,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            maxFeeBps: 100,
            maxLtv: 0.6e18,
            swap: urSwap(address(d.usdg))
        });
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.LtvTooHigh.selector);
        account().open(p);
        p.maxLtv = 0.7e18;
        vm.prank(user);
        account().open(p);

        SkateAccount.OpenParams memory add;
        add.market = mp();
        add.depositCollateral = 1e18;
        add.deadline = type(uint256).max;
        add.maxLtv = 0;
        uint256 c0 = pos(NVDA, acct).collateral;
        vm.prank(user);
        account().open(add);
        assertEq(pos(NVDA, acct).collateral, c0 + 1e18);
    }

    /* A:H586: MOVING A WALLET POSITION IN ENDS A LIVE ORDER */

    /// A:H586 (V3ChunksEscrowVerify): the owner migrates a 3x wallet position into the market where the account has a
    /// live chunk order: the order ends and its reserve goes back, so the keeper can't keep levering the merged position.
    function test_AH586_walletMigrateEndsLiveOrder() public {
        (, uint256 pk) = makeAddrAndKey("user");
        openPosition(NVDA, 10e18, 30_000);
        assertGt(pos(NVDA, user).collateral, 0);
        _place();
        uint256 userBefore = usdg().balanceOf(user);
        uint256 n = d.morpho.nonce(user);
        SignedAuthorization memory allow = _signed(pk, user, acct, true, n);
        SignedAuthorization memory revoke = _signed(pk, user, acct, false, n + 1);

        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(_id(), 3, 30_000e6);
        vm.prank(user);
        SkateAccountMoves(acct).migrate(mp(), user, allow, revoke, 100);
        assertEq(pos(NVDA, user).collateral, 0, "wallet emptied");
        _assertEnded(userBefore, 30_000e6);

        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountCore.NoOrder.selector);
        account().fillChunk(_id(), 1, urSwap(address(d.usdg)));
    }

    /* A:NV-06: WHAT A FILL COSTS THE KEEPER */

    /// A:NV-06 (no contract change; documentation): gas of a keeper fill, each call run as its own transaction (cold
    /// storage, intrinsic gas included), for keeper ETH sizing. Logged; the bounds only catch a large regression.
    /// forge-config: default.isolate = true
    function test_ANV06_fillGasForKeeperSizing() public {
        _place();
        uint256 total;
        uint256 most;
        for (uint256 k; k < 3; ++k) {
            d.marketMaker.alignAll();
            vm.warp(vm.getBlockTimestamp() + 61);
            Swap memory s = urSwap(address(d.usdg));
            vm.prank(keeper, keeper);
            account().fillChunk(_id(), 1, s);
            Vm.Gas memory g = vm.lastFrameGas();
            total += g.gasTotalUsed;
            if (g.gasTotalUsed > most) most = g.gasTotalUsed;
            console2.log("fill gas", g.gasTotalUsed);
        }
        console2.log("average fill gas", total / 3);
        console2.log("most", most);
        assertGt(total / 3, 150_000);
        assertLt(most, 700_000);
    }
}
