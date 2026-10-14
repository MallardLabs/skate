// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";

import {Call} from "../lib/bundler3/src/interfaces/IBundler3.sol";
import {IMorpho, MarketParams, Id, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IV4Quoter} from "@uniswap/v4-periphery/src/interfaces/IV4Quoter.sol";
import {IV4Router} from "@uniswap/v4-periphery/src/interfaces/IV4Router.sol";
import {IUniversalRouter} from "../lib/universal-router/contracts/interfaces/IUniversalRouter.sol";

import {SkateSystem, IPreLiquidationFactory} from "../script/SkateSystem.sol";
import {SkateBundles} from "./SkateBundles.sol";
import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";

/// @dev Shared setup and helpers; SkateForkTest reuses them against Robinhood Chain's own Uniswap deployment.
abstract contract SkateTestBase is Test, SkateSystem {
    using MorphoBalancesLib for IMorpho;

    Deployment internal d;
    address internal user = makeAddr("user");
    address internal attacker = makeAddr("attacker");

    // Index of NVDA in defaultCollaterals.
    uint256 internal constant NVDA = 1;
    uint256 internal constant DEADLINE = 10 minutes;

    function _deploy() internal {
        // Memory structs with dynamic arrays can't be assigned to storage directly, so copy field by field.
        Deployment memory dm = deploySkate(address(this), defaultCollaterals(120_000e8, 180e8, 400e8));
        d.morpho = dm.morpho;
        d.irm = dm.irm;
        d.bundler3 = dm.bundler3;
        d.generalAdapter1 = dm.generalAdapter1;
        d.wNative = dm.wNative;
        d.oracleFactory = dm.oracleFactory;
        d.uniswap = dm.uniswap;
        d.marketMaker = dm.marketMaker;
        d.usdg = dm.usdg;
        d.usdgFeed = dm.usdgFeed;
        d.accountFactory = dm.accountFactory;
        delete d.markets;
        for (uint256 i; i < dm.markets.length; ++i) d.markets.push(dm.markets[i]);

        vm.startPrank(user);
        market(NVDA).token.faucet(); // 50 NVDA
        market(NVDA).token.approve(address(d.generalAdapter1), type(uint256).max);
        d.morpho.setAuthorization(address(d.generalAdapter1), true);
        vm.stopPrank();
    }

    /* HELPERS */

    function market(uint256 i) internal view returns (MarketDeployment storage) {
        return d.markets[i];
    }

    function ctx(uint256 i, address who) internal view returns (SkateBundles.Ctx memory) {
        return SkateBundles.Ctx({
            adapter: address(d.generalAdapter1),
            router: d.uniswap.universalRouter,
            pool: market(i).poolKey,
            market: market(i).params,
            user: who,
            deadline: block.timestamp + DEADLINE
        });
    }

    function pos(uint256 i, address who) internal view returns (Position memory) {
        return d.morpho.position(market(i).id, who);
    }

    function _single(uint256 i, address tokenIn, uint256 amount) internal view returns (IV4Quoter.QuoteExactSingleParams memory) {
        PoolKey memory k = market(i).poolKey;
        return IV4Quoter.QuoteExactSingleParams({
            poolKey: k, zeroForOne: Currency.unwrap(k.currency0) == tokenIn, exactAmount: uint128(amount), hookData: ""
        });
    }

    /// @dev V4Quoter: output for an exact input.
    function quote(uint256 i, address tokenIn, uint256 amountIn) internal returns (uint256 out) {
        (out,) = IV4Quoter(d.uniswap.v4Quoter).quoteExactInputSingle(_single(i, tokenIn, amountIn));
    }

    /// @dev V4Quoter: input needed for an exact output.
    function quoteIn(uint256 i, address tokenIn, uint256 amountOut) internal returns (uint256 amountIn) {
        (amountIn,) = IV4Quoter(d.uniswap.v4Quoter).quoteExactOutputSingle(_single(i, tokenIn, amountOut));
    }

    /// @dev Mirrors the SDK: buy equity*(L-1) collateral, borrowing the quoted USDG plus a 0.5% slippage buffer.
    function openParams(uint256 i, uint256 equity, uint256 leverageBps)
        internal
        returns (uint256 borrowAssets, SkateBundles.Bounds memory b)
    {
        b.minOut = equity * (leverageBps - 10_000) / 10_000;
        borrowAssets = quoteIn(i, address(d.usdg), b.minOut) * 10_050 / 10_000;
    }

    function openPosition(uint256 i, uint256 equity, uint256 leverageBps) internal {
        (uint256 borrowAssets, SkateBundles.Bounds memory b) = openParams(i, equity, leverageBps);
        Call[] memory bundle = SkateBundles.open(ctx(i, user), equity, borrowAssets, b);
        vm.prank(user);
        d.bundler3.multicall(bundle);
    }

    /// @dev A plain pool trade (e.g. an attacker's): pay the router, then sell its balance. Returns the output.
    function poolSwap(address who, uint256 i, address tokenIn, uint256 amountIn) internal returns (uint256 out) {
        PoolKey memory k = market(i).poolKey;
        address tokenOut = Currency.unwrap(k.currency0) == tokenIn ? Currency.unwrap(k.currency1) : Currency.unwrap(k.currency0);
        deal(tokenIn, who, amountIn);
        uint256 before = SkateMockToken(tokenOut).balanceOf(who);
        vm.startPrank(who);
        SkateMockToken(tokenIn).transfer(d.uniswap.universalRouter, amountIn);
        (bool ok, bytes memory ret) = d.uniswap.universalRouter.call(
            SkateBundles.swapCalldata(k, tokenIn, SkateBundles.Bounds(0, 0), who, block.timestamp)
        );
        vm.stopPrank();
        if (!ok) assembly { revert(add(ret, 32), mload(ret)) }
        out = SkateMockToken(tokenOut).balanceOf(who) - before;
    }

    /// @dev USDG value of `collateral` at the Morpho oracle.
    function value(uint256 i, uint256 collateral) internal view returns (uint256) {
        return collateral * IOracle(market(i).oracle).price() / 1e36;
    }
}

contract SkateLeverageTest is SkateTestBase {
    using MorphoBalancesLib for IMorpho;

    function setUp() public {
        vm.warp(1_790_000_000);
        _deploy();
    }

    /* SETUP */

    function test_oraclePriceScaling() public view {
        // 1 NVDA (18 dec) = 180 USDG (6 dec): price = 180 * 1e36 * 1e6 / 1e18.
        assertEq(IOracle(market(NVDA).oracle).price(), 180 * 1e36 * 1e6 / 1e18);
    }

    function test_poolsStartAtOraclePrice() public view {
        for (uint256 i; i < d.markets.length; ++i) {
            assertLe(d.marketMaker.deviationBps(market(i).poolIndex), 1, "pool initialized at the oracle price");
        }
    }

    /* LOOPS */

    function test_open3x_singleTransaction() public {
        uint256 equity = 10e18;
        (uint256 borrowAssets, SkateBundles.Bounds memory b) = openParams(NVDA, equity, 30_000);
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, user), equity, borrowAssets, b);

        vm.prank(user);
        d.bundler3.multicall(bundle);

        Position memory p = pos(NVDA, user);
        // The swap surplus from the 0.5% buffer is re-supplied, so collateral lands just above 3x equity.
        assertGt(p.collateral, 30e18, "collateral >= 3x equity");
        assertLt(p.collateral, 30.2e18);
        assertApproxEqAbs(d.morpho.expectedBorrowAssets(market(NVDA).params, user), borrowAssets, 1);

        // Wallet keeps the untouched 40 NVDA; nothing is left in the adapter, bundler or router.
        assertEq(market(NVDA).token.balanceOf(user), 40e18);
        assertEq(market(NVDA).token.balanceOf(address(d.generalAdapter1)), 0);
        assertEq(d.usdg.balanceOf(address(d.generalAdapter1)), 0);
        assertEq(d.usdg.balanceOf(address(d.bundler3)), 0);
        assertEq(d.usdg.balanceOf(d.uniswap.universalRouter), 0);
        assertEq(market(NVDA).token.balanceOf(d.uniswap.universalRouter), 0);

        // Effective LTV ~ 2/3, under the 77% LLTV.
        uint256 debtValue = d.morpho.expectedBorrowAssets(market(NVDA).params, user);
        assertApproxEqRel(debtValue * 1e18 / value(NVDA, p.collateral), 0.667e18, 0.01e18);
    }

    function test_openBeyondLltv_reverts() public {
        // Max leverage at 77% LLTV is 1/(1-0.77) = 4.35x. 5x must fail Morpho's health check on borrow.
        (uint256 borrowAssets, SkateBundles.Bounds memory b) = openParams(NVDA, 10e18, 50_000);
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, user), 10e18, borrowAssets, b);
        vm.prank(user);
        vm.expectRevert(bytes("insufficient collateral"));
        d.bundler3.multicall(bundle);
    }

    function test_increaseLeverage_withoutNewEquity() public {
        openPosition(NVDA, 10e18, 20_000); // 2x: 20 collateral, ~3600 debt
        (uint256 borrowAssets, SkateBundles.Bounds memory b) = openParams(NVDA, 10e18, 30_000); // another 1x of equity
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, user), 0, borrowAssets, b);
        vm.prank(user);
        d.bundler3.multicall(bundle);
        assertGt(pos(NVDA, user).collateral, 40e18);
    }

    function test_closeToCollateral_afterInterest() public {
        openPosition(NVDA, 10e18, 30_000);
        uint256 walletBefore = market(NVDA).token.balanceOf(user);
        vm.warp(vm.getBlockTimestamp() + 30 days);

        MarketParams memory mp = market(NVDA).params;
        uint256 debt = d.morpho.expectedBorrowAssets(mp, user);
        uint256 sell = quoteIn(NVDA, address(market(NVDA).token), debt * 10_020 / 10_000);
        Call[] memory bundle = SkateBundles.deleverage(
            ctx(NVDA, user), pos(NVDA, user).borrowShares, sell, SkateBundles.Bounds(debt, 0), true
        );

        vm.prank(user);
        d.bundler3.multicall(bundle);

        Position memory p = pos(NVDA, user);
        assertEq(p.borrowShares, 0, "debt cleared");
        assertEq(p.collateral, 0, "collateral withdrawn");
        assertGt(market(NVDA).token.balanceOf(user) - walletBefore, 0, "remaining collateral returned");
        // ~0.2% buffer of USDG comes back too.
        assertGt(d.usdg.balanceOf(user), 0);
        assertEq(d.usdg.balanceOf(address(d.generalAdapter1)), 0);
    }

    function test_closeToUsdg_sellsEverything() public {
        openPosition(NVDA, 10e18, 30_000);
        MarketParams memory mp = market(NVDA).params;
        uint256 debt = d.morpho.expectedBorrowAssets(mp, user);

        Call[] memory bundle = SkateBundles.deleverage(
            ctx(NVDA, user), pos(NVDA, user).borrowShares, type(uint256).max, SkateBundles.Bounds(debt, 0), false
        );
        vm.prank(user);
        d.bundler3.multicall(bundle);

        assertEq(pos(NVDA, user).collateral, 0);
        assertEq(pos(NVDA, user).borrowShares, 0);
        // 30 NVDA * 180 = 5400 USDG gross, minus ~3618 debt, two 0.05% fees and a little price impact ≈ 1780.
        assertApproxEqRel(d.usdg.balanceOf(user), 1780e6, 0.01e18);
    }

    function test_partialDeleverage_3xTo2x() public {
        openPosition(NVDA, 10e18, 30_000);
        Position memory before = pos(NVDA, user);
        uint256 halfShares = before.borrowShares / 2;
        uint256 halfDebt = d.morpho.expectedBorrowAssets(market(NVDA).params, user) / 2;
        uint256 sell = quoteIn(NVDA, address(market(NVDA).token), halfDebt * 10_020 / 10_000);

        Call[] memory bundle =
            SkateBundles.deleverage(ctx(NVDA, user), halfShares, sell, SkateBundles.Bounds(halfDebt, 0), false);
        vm.prank(user);
        d.bundler3.multicall(bundle);

        Position memory after_ = pos(NVDA, user);
        assertEq(after_.borrowShares, before.borrowShares - halfShares);
        assertEq(after_.collateral, before.collateral - sell);
    }

    function test_attackerCannotBorrowAgainstUser() public {
        openPosition(NVDA, 10e18, 20_000);
        // The adapter always borrows on behalf of the bundle's initiator, so the attacker can only touch their own
        // (empty) position.
        Call[] memory bundle = new Call[](1);
        bundle[0] = SkateBundles.call(
            address(d.generalAdapter1),
            abi.encodeWithSignature(
                "morphoBorrow((address,address,address,address,uint256),uint256,uint256,uint256,address)",
                market(NVDA).params,
                100e6,
                0,
                0,
                attacker
            )
        );
        vm.startPrank(attacker);
        d.morpho.setAuthorization(address(d.generalAdapter1), true);
        vm.expectRevert(bytes("insufficient collateral"));
        d.bundler3.multicall(bundle);
        vm.stopPrank();
    }

    /* MARKET MAKER */

    function test_marketMaker_followsOracle() public {
        // NVDA jumps 5%: the pool lags until the market maker (the testnet's arbitrageur) aligns it.
        market(NVDA).feed.setAnswer(189e8, block.timestamp);
        uint256 idx = market(NVDA).poolIndex;
        assertApproxEqAbs(d.marketMaker.deviationBps(idx), 476, 2, "pool still at the old price (1 - 180/189)");
        assertEq(d.marketMaker.misaligned().length, 1);

        d.marketMaker.alignAll();
        assertLe(d.marketMaker.deviationBps(idx), 1);
        assertEq(d.marketMaker.misaligned().length, 0);
        // A 1 NVDA trade now fills near $189 less the 0.05% fee.
        assertApproxEqRel(quote(NVDA, address(market(NVDA).token), 1e18), 189e6, 0.001e18);
    }

    function test_marketMaker_alignsAfterUserTrades() public {
        openPosition(NVDA, 40e18, 40_000); // ~$21.6k of buying moves the pool a little
        uint256 idx = market(NVDA).poolIndex;
        assertGt(d.marketMaker.deviationBps(idx), 0);
        d.marketMaker.align(idx);
        assertLe(d.marketMaker.deviationBps(idx), 1);
    }

    function test_marketMaker_onlyOwnerAddsPools() public {
        vm.prank(attacker);
        vm.expectRevert();
        d.marketMaker.addLiquidity(0, 1e6);
    }

    /* MEV PROTECTION */

    /// @dev An attacker who sees the open coming buys NVDA first. The user's swap no longer clears its minimum
    /// (the oracle-sized collateral target), so the whole bundle reverts and the attacker is left holding the bag.
    function test_sandwich_frontRunPastSlippage_reverts() public {
        (uint256 borrowAssets, SkateBundles.Bounds memory b) = openParams(NVDA, 10e18, 30_000);
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, user), 10e18, borrowAssets, b);

        poolSwap(attacker, NVDA, address(d.usdg), 200_000e6); // pushes NVDA ~4% up
        uint256 fillAfterFrontRun = quote(NVDA, address(d.usdg), borrowAssets);

        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(IV4Router.V4TooLittleReceived.selector, b.minOut, fillAfterFrontRun));
        d.bundler3.multicall(bundle);
    }

    /// @dev A front-run sized to stay just inside the user's slippage: the user's bundle still lands, but what the
    /// attacker can extract is capped by the slippage buffer.
    function test_sandwich_withinSlippage_lossIsBounded() public {
        uint256 equity = 10e18;
        (uint256 borrowAssets, SkateBundles.Bounds memory b) = openParams(NVDA, equity, 30_000);
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, user), equity, borrowAssets, b);

        // Front-run: buy ~$10k of NVDA (moves the price ~0.2%, inside the 0.5% buffer).
        uint256 nvdaBought = poolSwap(attacker, NVDA, address(d.usdg), 10_000e6);
        vm.prank(user);
        d.bundler3.multicall(bundle);
        // Back-run: sell it back.
        uint256 usdgBack = poolSwap(attacker, NVDA, address(market(NVDA).token), nvdaBought);

        // The user still got at least the oracle-sized minimum on top of their equity.
        assertGe(pos(NVDA, user).collateral, equity + b.minOut);
        // Attacker profit, if any, stays below the user's slippage buffer (0.5% of the borrow).
        int256 profit = int256(usdgBack) - int256(10_000e6);
        assertLt(profit, int256(borrowAssets * 50 / 10_000), "extraction bounded by slippage");
    }

    function test_sandwich_closeFrontRunPastSlippage_reverts() public {
        openPosition(NVDA, 10e18, 30_000);
        uint256 debt = d.morpho.expectedBorrowAssets(market(NVDA).params, user);
        uint256 expected = quote(NVDA, address(market(NVDA).token), pos(NVDA, user).collateral);
        // Sell-everything close with 0.3% slippage on the quoted output.
        SkateBundles.Bounds memory b = SkateBundles.Bounds(expected * 9_970 / 10_000, 0);
        assertGt(b.minOut, debt);
        Call[] memory bundle =
            SkateBundles.deleverage(ctx(NVDA, user), pos(NVDA, user).borrowShares, type(uint256).max, b, false);

        poolSwap(attacker, NVDA, address(market(NVDA).token), 500e18); // dumps NVDA ~1.8% down

        vm.prank(user);
        vm.expectPartialRevert(IV4Router.V4TooLittleReceived.selector);
        d.bundler3.multicall(bundle);
    }

    /// @dev The oracle floor (minHopPriceX36) rejects a fill below the oracle price less the allowed deviation, even
    /// when the absolute minimum was computed against an already-manipulated quote.
    function test_oracleFloor_rejectsPoisonedQuote() public {
        // The pool is pushed 3% up before the user even quotes, so the quote-based minimum is already bad.
        poolSwap(attacker, NVDA, address(d.usdg), 150_000e6);
        uint256 equity = 10e18;
        (uint256 borrowAssets, SkateBundles.Bounds memory b) = openParams(NVDA, equity, 30_000);
        // Floor: oracle price (collateral raw per USDG raw) less 1.5% max deviation.
        uint256 oracle = IOracle(market(NVDA).oracle).price();
        b.minPriceX36 = uint256(1e36) * 1e36 / oracle * 9_850 / 10_000;
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, user), equity, borrowAssets, b);

        vm.prank(user);
        vm.expectPartialRevert(IV4Router.V4TooLittleReceivedPerHopSingle.selector);
        d.bundler3.multicall(bundle);
    }

    function test_expiredDeadline_reverts() public {
        (uint256 borrowAssets, SkateBundles.Bounds memory b) = openParams(NVDA, 10e18, 30_000);
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, user), 10e18, borrowAssets, b);
        // The signed transaction sits unmined past its deadline (e.g. held back to be included at a worse moment).
        vm.warp(block.timestamp + DEADLINE + 1);
        vm.prank(user);
        vm.expectRevert(IUniversalRouter.TransactionDeadlinePassed.selector);
        d.bundler3.multicall(bundle);
    }
}
