// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IMorpho, MarketParams, Id, Market, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MarketParamsLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";
import {SharesMathLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/SharesMathLib.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";

import {SkateAccount, Swap, SignedAuthorization, ChunkParams} from "../src/SkateAccount.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";
import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";
import {SkateMockFeed} from "../src/mocks/SkateMockFeed.sol";
import {IMorphoOracle} from "../src/mocks/SkateMarketMaker.sol";
import {SkateBundles} from "./SkateBundles.sol";
import {SkateAccountV5Base} from "./SkateAccountV5.t.sol";

/// @dev A keeper route that buys on UniversalRouter to itself, forwards `forward` collateral to the account (enough to
/// pass the premium check) and keeps the rest.
contract DivertRoute {
    function swap(
        address router,
        PoolKey calldata pool,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        address to,
        uint256 forward
    ) external {
        IERC20(tokenIn).transferFrom(msg.sender, router, amountIn);
        (bool ok, bytes memory ret) = router.call(
            SkateBundles.swapCalldata(pool, tokenIn, SkateBundles.Bounds(0, 0), address(this), block.timestamp)
        );
        if (!ok) {
            assembly { revert(add(ret, 32), mload(ret)) }
        }
        IERC20(tokenOut).transfer(to, forward);
    }
}

/// @dev v6 regression tests: the fixes in audits/skate-2026-10-18/REMEDIATION-PLAN.md, section 1.
contract SkateAccountV6Test is SkateAccountV5Base {
    using MorphoBalancesLib for IMorpho;
    using MarketParamsLib for MarketParams;
    using SharesMathLib for uint256;

    /* HELPERS */

    function _poolId(uint256 i) internal view returns (bytes32) {
        return PoolId.unwrap(PoolIdLibrary.toId(market(i).poolKey));
    }

    /// @dev NVDA's guard: a 3% max premium, read against its Uniswap pool.
    function _poolGuard() internal {
        SkateAccountFactory.Guard memory g;
        g.maxPremiumBps = 300;
        g.poolId = _poolId(NVDA);
        factory.setGuard(mp(), g);
    }

    /// @dev A second v6 factory that takes positions from this one.
    function _successor() internal returns (SkateAccountFactory next, address b) {
        next = new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 0, d.uniswap.poolManager);
        next.setMarket(mp(), true, FEE_BPS);
        next.setPredecessor(address(factory), true);
        factory.setSuccessor(address(next));
        b = next.createAccount(user);
    }

    function _divert(DivertRoute r, uint256 amountIn, uint256 forward) internal view returns (Swap memory) {
        return Swap({
            target: address(r),
            spender: address(r),
            prefund: false,
            data: abi.encodeCall(
                DivertRoute.swap,
                (
                    d.uniswap.universalRouter,
                    market(NVDA).poolKey,
                    address(d.usdg),
                    address(nvda()),
                    amountIn,
                    acct,
                    forward
                )
            )
        });
    }

    /// @dev A chunk order with a collateral-only first chunk and 300 USDG reserved for 3 more.
    function _collateralOnly(MarketParams memory m)
        internal
        view
        returns (SkateAccount.OpenParams memory first, ChunkParams memory rest)
    {
        first.market = m;
        first.depositCollateral = 1e18;
        first.deadline = vm.getBlockTimestamp() + DEADLINE;
        rest = ChunkParams({
            depositLoan: 300e6,
            borrowAssets: 0,
            chunks: 3,
            maxOracleDeviationBps: 100,
            minInterval: 60,
            deadline: uint40(vm.getBlockTimestamp() + 1 hours),
            maxLtv: 0.5e18
        });
    }

    /// @dev `who` places a collateral-only chunk order on NVDA from a fresh account.
    function _orderFrom(address who) internal returns (address a) {
        a = factory.accountOf(who);
        deal(address(d.usdg), who, 300e6);
        vm.startPrank(who);
        market(NVDA).token.faucet();
        market(NVDA).token.approve(a, type(uint256).max);
        d.usdg.approve(a, type(uint256).max);
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _collateralOnly(mp());
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        vm.stopPrank();
    }

    /* ORACLE-1: a buy is refused while the market's pool trades far under the oracle, whatever the route */

    function test_ORACLE1_poolFarBelowOracleBlocksBuys() public {
        _poolGuard();
        _place();
        // The pool falls ~8% under the oracle (a stale-high price).
        poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        uint256 pool = factory.poolPrice(mp(), _poolId(NVDA));
        assertLt(pool * 10_300, IOracle(mp().oracle).price() * 10_000, "pool more than 3% under");

        // The owner's honest open.
        SkateAccount.OpenParams memory p = openArgs(5e18, 30_000, urSwap(address(d.usdg)));
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        account().open(p);

        // The keeper's honest fill into that pool.
        vm.warp(vm.getBlockTimestamp() + 61);
        vm.prank(keeper);
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        account().fillChunk(_id(), 1, urSwap(address(d.usdg)));

        // A keeper route that would forward just under the premium and keep the surplus.
        DivertRoute route = new DivertRoute();
        factory.setRouter(address(route), true);
        factory.setSpender(address(route), true);
        (uint256 loanIn, uint256 borrow) = _next();
        uint256 amountIn = loanIn + borrow;
        (uint256 fair,) = factory.swapBounds(mp(), amountIn, false, 100, 1);
        uint256 forward = fair * 10_200 / 10_000;
        vm.prank(keeper);
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        account().fillChunk(_id(), 1, _divert(route, amountIn, forward));

        // Back near the oracle, the fill and the open go through.
        d.marketMaker.align(market(NVDA).poolIndex);
        assertApproxEqRel(factory.poolPrice(mp(), _poolId(NVDA)), IOracle(mp().oracle).price(), 0.01e18);
        _fill();
        assertEq(orderOf(_id()).chunksLeft, 2);
        p = openArgs(5e18, 30_000, urSwap(address(d.usdg)));
        vm.prank(user);
        account().open(p);
    }

    function test_ORACLE1_withoutPoolIdTheDivertingRouteFills() public {
        // Control: the same premium with no pool registered (v5's check). The diverting route passes, since the
        // account only sees what reaches it.
        SkateAccountFactory.Guard memory g;
        g.maxPremiumBps = 300;
        factory.setGuard(mp(), g);
        _place();
        poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        vm.warp(vm.getBlockTimestamp() + 61);
        DivertRoute route = new DivertRoute();
        factory.setRouter(address(route), true);
        factory.setSpender(address(route), true);
        (uint256 loanIn, uint256 borrow) = _next();
        uint256 amountIn = loanIn + borrow;
        (uint256 fair,) = factory.swapBounds(mp(), amountIn, false, 100, 1);
        uint256 forward = fair * 10_200 / 10_000;
        vm.prank(keeper);
        uint256 bought = account().fillChunk(_id(), 1, _divert(route, amountIn, forward));
        assertEq(bought, forward);
        assertGt(nvda().balanceOf(address(route)), fair * 3 / 100, "route kept the surplus");

        // Registering the pool closes it.
        g.poolId = _poolId(NVDA);
        factory.setGuard(mp(), g);
        vm.warp(vm.getBlockTimestamp() + 61);
        (loanIn, borrow) = _next();
        (fair,) = factory.swapBounds(mp(), loanIn + borrow, false, 100, 1);
        vm.prank(keeper);
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        account().fillChunk(_id(), 1, _divert(route, loanIn + borrow, fair * 10_200 / 10_000));
    }

    /// @dev A collateral at an address that sorts before USDG (every default market sorts after it), with its own
    /// feed, oracle and pool at 180 USDG.
    function _lowCollateral() internal returns (MarketParams memory m, SkateMockFeed feed, uint256 index) {
        address low = address(0x1234);
        assertTrue(low < address(d.usdg));
        deployCodeTo(
            "SkateMockToken.sol:SkateMockToken", abi.encode("Low", "LOW", uint8(18), 50e18, address(this)), low
        );
        SkateMockToken(low).setMinter(address(d.marketMaker), true);
        feed = new SkateMockFeed(8, "LOW / USD", 180e8, address(this));
        address oracle = d.oracleFactory
            .createMorphoChainlinkOracleV2(
                address(0), 1, address(feed), address(0), 18, address(0), 1, address(d.usdgFeed), address(0), 6, "LOW"
            );
        index = d.marketMaker.createPool(low, address(d.usdg), 500, 10, IMorphoOracle(oracle));
        d.marketMaker.addLiquidity(index, 1_000_000e6);
        m = MarketParams({loanToken: address(d.usdg), collateralToken: low, oracle: oracle, irm: d.irm, lltv: 0.77e18});
    }

    function test_ORACLE1_poolPriceMatchesOracleBothSortOrders() public {
        // Every default market's collateral sorts after USDG (collateral is token1).
        for (uint256 i; i < d.markets.length; ++i) {
            MarketParams memory m = market(i).params;
            assertTrue(m.collateralToken > m.loanToken, market(i).token.symbol());
            d.marketMaker.align(market(i).poolIndex);
            assertApproxEqRel(
                factory.poolPrice(m, _poolId(i)), IOracle(m.oracle).price(), 0.01e18, market(i).token.symbol()
            );
        }
        // One that sorts before it (collateral is token0), at its start price and after the oracle moves.
        (MarketParams memory lo, SkateMockFeed feed, uint256 index) = _lowCollateral();
        bytes32 id = PoolId.unwrap(PoolIdLibrary.toId(d.marketMaker.pool(index).key));
        assertEq(
            uint256(uint160(lo.collateralToken)),
            uint256(uint160(Currency.unwrap(d.marketMaker.pool(index).key.currency0)))
        );
        assertApproxEqRel(factory.poolPrice(lo, id), IOracle(lo.oracle).price(), 0.01e18);
        feed.setAnswer(150e8, vm.getBlockTimestamp());
        d.marketMaker.align(index);
        assertApproxEqRel(factory.poolPrice(lo, id), IOracle(lo.oracle).price(), 0.01e18);
        assertApproxEqRel(factory.poolPrice(lo, id), 150e6 * 1e36 / 1e18, 0.01e18);
        // An uninitialized pool reads zero (no check).
        assertEq(factory.poolPrice(mp(), keccak256("no pool")), 0);
    }

    /* GEN-1: moving to a successor carries the source's fee, the gap since authorizeSuccessor included */

    function test_GEN1_noHeadroom_feeCarriedToTheSuccessor() public {
        openFirst(10e18, 40_000); // ~75% LTV, over the 73.15% fee headroom
        vm.warp(vm.getBlockTimestamp() + 180 days);
        (, address b) = _successor();
        vm.prank(user);
        account().authorizeSuccessor(b);
        uint256 pending = account().pendingFee(_id());
        assertGt(pending, 0, "no headroom: stays pending");

        vm.warp(vm.getBlockTimestamp() + 7 days);
        uint256 gap = _feeDue();
        assertGt(gap, 0);
        uint256 t0 = usdg().balanceOf(treasury);
        vm.prank(user);
        SkateAccount(b).migrate(mp(), acct, _empty(), _empty());
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertEq(SkateAccount(b).pendingFee(_id()), pending + gap, "carried");
        assertEq(usdg().balanceOf(treasury), t0, "still no headroom to borrow it");

        // Closing the new account pays all of it.
        uint256 debt = d.morpho.expectedBorrowAssets(mp(), b);
        uint256 pull = (debt + pending + gap) * 10_005 / 10_000;
        deal(address(d.usdg), user, pull);
        vm.startPrank(user);
        d.usdg.approve(b, pull);
        SkateAccount(b)
            .repay(
                SkateAccount.RepayParams({
                    market: mp(), pull: pull, repayShares: type(uint256).max, withdrawCollateral: type(uint256).max
                })
            );
        vm.stopPrank();
        assertEq(usdg().balanceOf(treasury) - t0, pending + gap, "nothing lost");
        assertEq(SkateAccount(b).pendingFee(_id()), 0);
    }

    function test_GEN1_headroom_gapBorrowedInTheMove() public {
        _busyMarket();
        openFirst(10e18, 30_000);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        (, address b) = _successor();
        vm.prank(user);
        account().authorizeSuccessor(b);
        assertEq(account().pendingFee(_id()), 0, "collected at authorize");
        uint256 t0 = usdg().balanceOf(treasury);

        vm.warp(vm.getBlockTimestamp() + 7 days);
        uint256 gap = _feeDue();
        assertGt(gap, 0);
        vm.prank(user);
        SkateAccount(b).migrate(mp(), acct, _empty(), _empty());
        assertEq(usdg().balanceOf(treasury) - t0, gap, "gap fee borrowed to the treasury");
        assertEq(SkateAccount(b).pendingFee(_id()), 0);
    }

    /// @dev Fails on v6 as written: the source keeps the carried pendingFee, and a later fee borrow there collects it a
    /// second time.
    function test_GEN1_carriedFeeNotChargedAgainOnTheSource() public {
        openFirst(10e18, 40_000);
        vm.warp(vm.getBlockTimestamp() + 180 days);
        (, address b) = _successor();
        vm.prank(user);
        account().authorizeSuccessor(b);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.prank(user);
        SkateAccount(b).migrate(mp(), acct, _empty(), _empty());
        uint256 carried = SkateAccount(b).pendingFee(_id());
        assertGt(carried, 0);
        // The move checkpoints the now-empty source, which waives the copy it handed over.
        assertEq(account().pendingFee(_id()), 0);

        // Before anyone checkpoints the empty source, someone supplies 1 wei of collateral for it on Morpho, so its
        // next action doesn't see the position gone.
        address eve = makeAddr("eve");
        vm.startPrank(eve);
        market(NVDA).token.faucet();
        market(NVDA).token.approve(address(d.morpho), 1);
        d.morpho.supplyCollateral(mp(), 1, acct, "");
        vm.stopPrank();

        // The owner later opens on the old account: its fee borrow must not collect the carried fee a second time.
        uint256 t0 = usdg().balanceOf(treasury);
        SkateAccount.OpenParams memory p = openArgs(5e18, 20_000, urSwap(address(d.usdg)));
        vm.prank(user);
        account().open(p);
        assertEq(usdg().balanceOf(treasury), t0, "carried fee charged again on the source");
    }

    /* SIG-1: the app's signed pair works whatever the wallet authorized before */

    function test_SIG1_preAuthorizedWalletMovesWithThePair() public {
        (address w, uint256 pk) = _legacyWallet();
        Position memory before = pos(NVDA, w);
        address a = factory.accountOf(w);
        uint256 n = d.morpho.nonce(w);
        // The wallet authorized its account itself (no signature, so the nonce stays at n).
        vm.prank(w);
        d.morpho.setAuthorization(a, true);
        assertEq(d.morpho.nonce(w), n);

        SignedAuthorization memory allow = _signed(pk, w, a, true, n);
        SignedAuthorization memory revoke = _signed(pk, w, a, false, n + 1);
        vm.prank(w);
        factory.createAndCall(abi.encodeCall(SkateAccount.migrate, (mp(), w, allow, revoke)));
        assertEq(pos(NVDA, w).collateral, 0);
        assertEq(pos(NVDA, w).borrowShares, 0);
        assertEq(pos(NVDA, a).collateral, before.collateral);
        assertFalse(d.morpho.isAuthorized(w, a), "ends unauthorized");
        assertEq(d.morpho.nonce(w), n + 2);
    }

    function test_SIG1_frontRunAllowStillMoves() public {
        (address w, uint256 pk) = _legacyWallet();
        address a = factory.accountOf(w);
        uint256 n = d.morpho.nonce(w);
        SignedAuthorization memory allow = _signed(pk, w, a, true, n);
        SignedAuthorization memory revoke = _signed(pk, w, a, false, n + 1);
        vm.prank(attacker);
        d.morpho.setAuthorizationWithSig(allow.authorization, allow.signature);

        vm.prank(w);
        factory.createAndCall(abi.encodeCall(SkateAccount.migrate, (mp(), w, allow, revoke)));
        assertEq(pos(NVDA, w).collateral, 0);
        assertFalse(d.morpho.isAuthorized(w, a));
        assertEq(d.morpho.nonce(w), n + 2);
    }

    /* MATH-1: health() rounds the debt exactly as Morpho does */

    function test_MATH1_healthDebtIsMorphosToAssetsUp() public {
        (address w,) = _legacyWallet();
        // The first borrow on the market: an exact division, where v5 read 1 atom high.
        Market memory m = d.morpho.market(_id());
        Position memory p = pos(NVDA, w);
        assertEq(m.totalBorrowShares, p.borrowShares, "only borrower");
        uint256 exact = uint256(p.borrowShares).toAssetsUp(m.totalBorrowAssets, m.totalBorrowShares);
        (uint256 debt,) = factory.health(mp(), w);
        assertEq(debt, exact);
        assertEq(debt, d.morpho.expectedBorrowAssets(mp(), w));
        assertEq(uint256(p.borrowShares) * (m.totalBorrowAssets + 1) / (m.totalBorrowShares + 1e6) + 1, exact + 1);

        // A busier market (an inexact division) still matches.
        _busyMarket();
        vm.warp(vm.getBlockTimestamp() + 3 days);
        d.morpho.accrueInterest(mp());
        (debt,) = factory.health(mp(), w);
        assertEq(debt, d.morpho.expectedBorrowAssets(mp(), w));
    }

    function test_MATH1_migrateAtExactlyMaxBorrow() public {
        (address w,) = _legacyWallet();
        Market memory m = d.morpho.market(_id());
        Position memory p = pos(NVDA, w);
        uint256 exact = uint256(p.borrowShares).toAssetsUp(m.totalBorrowAssets, m.totalBorrowShares);
        // An oracle price that puts the wallet exactly at max borrow.
        uint256 v = (exact * 1e18 + mp().lltv - 1) / mp().lltv;
        uint256 price = (v * 1e36 + p.collateral - 1) / p.collateral;
        vm.mockCall(mp().oracle, abi.encodeWithSelector(IOracle.price.selector), abi.encode(price));
        assertEq(uint256(p.collateral) * price / 1e36 * mp().lltv / 1e18, exact, "at max borrow");

        address a = factory.accountOf(w);
        vm.prank(w);
        d.morpho.setAuthorization(a, true);
        vm.prank(w);
        factory.createAndCall(abi.encodeCall(SkateAccount.migrate, (mp(), w, _empty(), _empty())));
        assertEq(pos(NVDA, w).borrowShares, 0);
        assertEq(d.morpho.expectedBorrowAssets(mp(), a), exact);
    }

    /* MATH-2: the held position is public */

    function test_MATH2_heldReturnsTheSnapshot() public {
        _busyMarket();
        openFirst(10e18, 30_000);
        Position memory p = pos(NVDA, acct);
        (uint128 shares, uint128 collateral) = account().held(_id());
        assertEq(shares, p.borrowShares);
        assertEq(collateral, p.collateral);

        // Repaid straight on Morpho: the snapshot stays as the account left it.
        vm.warp(vm.getBlockTimestamp() + 30 days);
        deal(address(d.usdg), user, 1_000_000e6);
        vm.startPrank(user);
        d.usdg.approve(address(d.morpho), type(uint256).max);
        d.morpho.repay(mp(), 0, p.borrowShares / 2, acct, "");
        vm.stopPrank();
        (shares, collateral) = account().held(_id());
        assertEq(shares, p.borrowShares);
        assertGt(shares, pos(NVDA, acct).borrowShares);

        // The next action records the position as it now stands.
        poke();
        p = pos(NVDA, acct);
        (shares, collateral) = account().held(_id());
        assertEq(shares, p.borrowShares);
        assertEq(collateral, p.collateral);
    }

    /* ERC20-1 / frozen order: an order ends even when its refund can't be delivered */

    function test_ERC20_1_cancelEndsOrderWhenRefundReverts() public {
        _place();
        assertEq(factory.ordersCount(), 1);
        // The loan token refuses transfers to the owner (a freeze).
        vm.mockCallRevert(address(d.usdg), abi.encodeCall(IERC20.transfer, (user, 30_000e6)), bytes("frozen"));
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccount.OrderEnded(_id(), 3, 30_000e6);
        vm.prank(user);
        account().cancelOrder(_id());
        assertEq(orderOf(_id()).chunksLeft, 0);
        assertEq(account().reserved(address(d.usdg)), 0);
        assertEq(factory.ordersCount(), 0);
        assertEq(usdg().balanceOf(acct), 30_000e6, "kept, unreserved");

        // Collateral still comes out (the leftover refund fails quietly too).
        uint256 bal = nvda().balanceOf(user);
        vm.prank(user);
        account().repay(SkateAccount.RepayParams({market: mp(), pull: 0, repayShares: 0, withdrawCollateral: 1e18}));
        assertEq(nvda().balanceOf(user) - bal, 1e18);

        // Once transfers work again, the owner sweeps it.
        vm.clearMockedCalls();
        uint256 u0 = usdg().balanceOf(user);
        vm.prank(user);
        account().sweep(usdg());
        assertEq(usdg().balanceOf(user) - u0, 30_000e6);
    }

    function test_ERC20_1_expireEndsOrderWhenRefundReverts() public {
        _place();
        vm.mockCallRevert(address(d.usdg), abi.encodeCall(IERC20.transfer, (user, 30_000e6)), bytes("frozen"));
        vm.warp(vm.getBlockTimestamp() + 1 hours + 1);
        vm.prank(attacker);
        account().expireOrder(_id());
        assertEq(orderOf(_id()).chunksLeft, 0);
        assertEq(account().reserved(address(d.usdg)), 0);
        assertEq(factory.ordersCount(), 0);
        assertEq(factory.accountsWithOrdersPage(0, 10).length, 0);
    }

    function test_ERC20_1_wipedBalanceDoesNotLockTheAccount() public {
        _place();
        // The issuer wipes the account's USDG, the order's reserve included.
        deal(address(d.usdg), acct, 0);
        vm.prank(user);
        account().cancelOrder(_id());
        assertEq(orderOf(_id()).chunksLeft, 0);
        assertEq(account().reserved(address(d.usdg)), 0);
        assertEq(factory.ordersCount(), 0);

        uint256 bal = nvda().balanceOf(user);
        vm.prank(user);
        account().repay(SkateAccount.RepayParams({market: mp(), pull: 0, repayShares: 0, withdrawCollateral: 1e18}));
        assertEq(nvda().balanceOf(user) - bal, 1e18);
    }

    function test_SK09_reduceStillCantSpendTheReserve() public {
        _place();
        // A non-closing reduce that repays all ~20k of debt from ~900 USDG of sales: the rest would come from the
        // reserve.
        SkateAccount.ReduceParams memory p = SkateAccount.ReduceParams({
            market: mp(),
            repayShares: type(uint256).max,
            collateralToSell: 5e18,
            minLoanOut: 0,
            maxOracleDeviationBps: DEV_BPS,
            withdrawRest: false,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            swap: urSwap(address(nvda()))
        });
        vm.prank(user);
        vm.expectRevert(SkateAccount.ReservedSpent.selector);
        account().reduce(p);
        assertEq(usdg().balanceOf(acct), 30_000e6);
        assertEq(account().reserved(address(d.usdg)), 30_000e6);
    }

    /* DOS-1: orders only on listed markets; the keeper pages through accounts with orders */

    function test_DOS1_orderOnUnlistedMarketRefused() public {
        deal(address(d.usdg), user, 300e6);
        // A fresh Morpho market nobody listed (permissionless with an enabled IRM and LLTV).
        MarketParams memory fresh = MarketParams({
            loanToken: address(d.usdg), collateralToken: address(nvda()), oracle: mp().oracle, irm: d.irm, lltv: 0.86e18
        });
        d.morpho.createMarket(fresh);
        assertFalse(factory.isListed(fresh.id()));
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _collateralOnly(fresh);
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.BadOrder.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));

        // A delisted market too.
        factory.setMarket(mp(), false, FEE_BPS);
        (first, rest) = _collateralOnly(mp());
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.BadOrder.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));

        // Listed, the same order is placed.
        factory.setMarket(mp(), true, FEE_BPS);
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        assertEq(orderOf(_id()).chunksLeft, 3);
        assertEq(factory.ordersCount(), 1);
    }

    function test_DOS1_accountsWithOrdersPaged() public {
        address[] memory a = new address[](4);
        for (uint256 i; i < 4; ++i) {
            a[i] = _orderFrom(address(uint160(0x2000 + i)));
        }
        assertEq(factory.ordersCount(), 4);

        address[] memory page = factory.accountsWithOrdersPage(0, 2);
        assertEq(page.length, 2);
        assertEq(page[0], a[0]);
        assertEq(page[1], a[1]);
        page = factory.accountsWithOrdersPage(2, 5);
        assertEq(page.length, 2);
        assertEq(page[0], a[2]);
        assertEq(page[1], a[3]);
        assertEq(factory.accountsWithOrdersPage(4, 1).length, 0);
        assertEq(factory.accountsWithOrdersPage(100, 1).length, 0);
        assertEq(factory.accountsWithOrdersPage(1, 0).length, 0);

        // One cancels: the last account takes its place.
        vm.prank(address(uint160(0x2001)));
        SkateAccount(a[1]).cancelOrder(_id());
        assertEq(factory.ordersCount(), 3);
        page = factory.accountsWithOrdersPage(0, 10);
        assertEq(page.length, 3);
        assertEq(page[0], a[0]);
        assertEq(page[1], a[3]);
        assertEq(page[2], a[2]);
    }

    /* LEND-2: the fee borrow check is strict */

    function test_LEND2_feeNotBorrowedExactlyAtTheHeadroom() public {
        openFirst(10e18, 40_000);
        vm.warp(vm.getBlockTimestamp() + 180 days);
        poke();
        uint256 fee = account().pendingFee(_id());
        assertGt(fee, 0, "pending: over the headroom");

        // Same block, so nothing more accrues. Put the position exactly on the line: (debt + fee) / (value * LLTV) =
        // 95%, i.e. debt + fee = 1463k and value = 2000k at NVDA's 77% LLTV.
        uint256 k = (owed() + fee) / 1463 + 1;
        bytes memory call = abi.encodeCall(SkateAccountFactory.health, (mp(), acct));
        vm.mockCall(address(factory), call, abi.encode(1463 * k - fee, 2000 * k));
        assertEq((1463 * k) * 10_000 * 1e18, 2000 * k * mp().lltv * 9_500);
        poke();
        assertEq(account().pendingFee(_id()), fee, "at the line: not borrowed");

        // An atom under it, the fee is borrowed.
        uint256 t0 = usdg().balanceOf(treasury);
        vm.mockCall(address(factory), call, abi.encode(1463 * k - fee - 1, 2000 * k));
        poke();
        assertEq(account().pendingFee(_id()), 0);
        assertEq(usdg().balanceOf(treasury) - t0, fee);
    }
}
