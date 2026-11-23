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
import {SkateAccountCore} from "../src/SkateAccountCore.sol";
import {SkateAccountMoves} from "../src/SkateAccountMoves.sol";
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
        SkateAccountFactory.Guard memory g = testGuard(mp(), 0);
        g.maxPremiumBps = 300;
        g.minChunk = 1e6;
        g.poolId = _poolId(NVDA);
        factory.setGuard(mp(), g, market(NVDA).poolKey);
    }

    /// @dev A second v6 factory that takes positions from this one.
    function _successor() internal returns (SkateAccountFactory next, address b) {
        next = new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 0, 0, d.uniswap.poolManager, movesModule(d.morpho));
        next.setGuard(mp(), testGuard(mp(), 1e6), market(NVDA).poolKey);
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
    /// @dev Mostly collateral: the first chunk deposits 1 NVDA and buys the market minimum (1 USDG, v8 refuses a
    /// first chunk that buys less) for `to`; the rest buys with a reserved deposit, no borrow.
    function _collateralOnly(MarketParams memory m, address to)
        internal
        view
        returns (SkateAccount.OpenParams memory first, ChunkParams memory rest)
    {
        first.market = m;
        first.depositCollateral = 1e18;
        first.depositLoan = 1e6;
        first.maxOracleDeviationBps = DEV_BPS;
        first.maxFeeBps = 100;
        first.deadline = vm.getBlockTimestamp() + DEADLINE;
        first.swap = Swap({
            target: d.uniswap.universalRouter,
            spender: address(0),
            prefund: true,
            data: SkateBundles.swapCalldata(
                market(NVDA).poolKey, address(d.usdg), SkateBundles.Bounds(0, 0), to, vm.getBlockTimestamp()
            )
        });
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
        deal(address(d.usdg), who, 301e6);
        vm.startPrank(who);
        market(NVDA).token.faucet();
        market(NVDA).token.approve(a, type(uint256).max);
        d.usdg.approve(a, type(uint256).max);
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _collateralOnly(mp(), a);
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
        vm.prank(keeper, keeper);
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
        vm.prank(keeper, keeper);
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
        SkateAccountFactory.Guard memory g = testGuard(mp(), 0);
        g.maxPremiumBps = 300;
        g.minChunk = 1e6;
        factory.setGuard(mp(), g, market(NVDA).poolKey);
        _place();
        poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        vm.warp(vm.getBlockTimestamp() + 61);
        DivertRoute route = new DivertRoute();
        factory.setRouter(address(route), true);
        factory.setSpender(address(route), true);
        (uint256 loanIn, uint256 borrow) = _next();
        uint256 amountIn = afterFee(loanIn + borrow);
        (uint256 fair,) = factory.swapBounds(mp(), amountIn, false, 100, 1);
        uint256 forward = fair * 10_200 / 10_000;
        vm.prank(keeper, keeper);
        uint256 bought = account().fillChunk(_id(), 1, _divert(route, amountIn, forward));
        assertEq(bought, forward);
        assertGt(nvda().balanceOf(address(route)), fair * 3 / 100, "route kept the surplus");

        // Registering the pool closes it.
        g.poolId = _poolId(NVDA);
        factory.setGuard(mp(), g, market(NVDA).poolKey);
        vm.warp(vm.getBlockTimestamp() + 61);
        (loanIn, borrow) = _next();
        amountIn = afterFee(loanIn + borrow);
        (fair,) = factory.swapBounds(mp(), amountIn, false, 100, 1);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        account().fillChunk(_id(), 1, _divert(route, amountIn, fair * 10_200 / 10_000));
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
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 100)));
        assertEq(pos(NVDA, w).collateral, 0);
        assertEq(pos(NVDA, w).borrowShares, 0);
        assertEq(pos(NVDA, a).collateral, afterFee(before.collateral));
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
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 100)));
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
        (address w, uint256 pk) = _legacyWallet();
        Market memory m = d.morpho.market(_id());
        Position memory p = pos(NVDA, w);
        uint256 exact = uint256(p.borrowShares).toAssetsUp(m.totalBorrowAssets, m.totalBorrowShares);
        address a = factory.accountOf(w);
        // A wallet move must end revoked (v8), so it carries both signatures; a reverted move leaves the nonce as is.
        uint256 n = d.morpho.nonce(w);
        SignedAuthorization memory allow = _signed(pk, w, a, true, n);
        SignedAuthorization memory revoke = _signed(pk, w, a, false, n + 1);

        // Exactly at max borrow, the move's fee (in collateral) would leave the position unhealthy: it fails closed.
        uint256 price = _maxBorrowPrice(exact, p.collateral);
        vm.mockCall(mp().oracle, abi.encodeWithSelector(IOracle.price.selector), abi.encode(price));
        assertEq(uint256(p.collateral) * price / 1e36 * mp().lltv / 1e18, exact, "at max borrow");
        vm.prank(w);
        vm.expectRevert(bytes("insufficient collateral"));
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 100)));

        // One fee's worth below it, the move lands exactly at max borrow, so the debt borrowed back must be exactly
        // Morpho's: one atom more and it would revert too.
        uint256 left = afterFee(p.collateral);
        price = _maxBorrowPrice(exact, left);
        vm.mockCall(mp().oracle, abi.encodeWithSelector(IOracle.price.selector), abi.encode(price));
        assertEq(left * price / 1e36 * mp().lltv / 1e18, exact, "at max borrow after the fee");
        vm.prank(w);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 100)));
        assertEq(pos(NVDA, w).borrowShares, 0);
        assertEq(pos(NVDA, a).collateral, left);
        assertEq(d.morpho.expectedBorrowAssets(mp(), a), exact);
    }

    /// @dev An oracle price at which `collateral` backs exactly `debt` at NVDA's LLTV.
    function _maxBorrowPrice(uint256 debt, uint256 collateral) internal view returns (uint256) {
        uint256 v = (debt * 1e18 + mp().lltv - 1) / mp().lltv;
        return (v * 1e36 + collateral - 1) / collateral;
    }

    /* ERC20-1 / frozen order: an order ends even when its refund can't be delivered */

    function test_ERC20_1_cancelEndsOrderWhenRefundReverts() public {
        _place();
        assertEq(factory.ordersCount(), 1);
        // The loan token refuses transfers to the owner (a freeze).
        vm.mockCallRevert(address(d.usdg), abi.encodeCall(IERC20.transfer, (user, 30_000e6)), bytes("frozen"));
        // v9 (B:L-27): the event reports what was refunded, none here; the deposit stays free in the account.
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(_id(), 3, 0);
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
        assertEq(nvda().balanceOf(user) - bal, afterFee(1e18));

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
        assertEq(nvda().balanceOf(user) - bal, afterFee(1e18));
    }

    function test_SK09_reduceStillCantSpendTheReserve() public {
        _place();
        // A non-closing reduce that repays all ~20k of debt from ~900 USDG of sales: the rest would come from the
        // reserve. The sale's proceeds don't cover the repayment, so it reverts.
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
        vm.expectPartialRevert(SkateAccountCore.TooLittleReceived.selector);
        account().reduce(p);
        assertEq(usdg().balanceOf(acct), 30_000e6);
        assertEq(account().reserved(address(d.usdg)), 30_000e6);
    }

    /* DOS-1: orders only on listed markets; the keeper pages through accounts with orders */

    function test_DOS1_orderOnUnlistedMarketRefused() public {
        deal(address(d.usdg), user, 301e6);
        // A fresh Morpho market nobody listed (permissionless with an enabled IRM and LLTV).
        MarketParams memory fresh = MarketParams({
            loanToken: address(d.usdg), collateralToken: address(nvda()), oracle: mp().oracle, irm: d.irm, lltv: 0.86e18
        });
        d.morpho.createMarket(fresh);
        assertFalse(factory.isListed(fresh.id()));
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _collateralOnly(fresh, acct);
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.BadOrder.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));

        // A delisted market too.
        factory.setMarket(mp(), false, FEE_BPS);
        (first, rest) = _collateralOnly(mp(), acct);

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
}
