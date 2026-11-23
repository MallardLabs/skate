// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {console2} from "forge-std/console2.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {Call} from "../lib/bundler3/src/interfaces/IBundler3.sol";
import {IMorpho, MarketParams} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MarketParamsLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";
import {SharesMathLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/SharesMathLib.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {Pool} from "@uniswap/v4-core/src/libraries/Pool.sol";
import {BaseTestHooks} from "@uniswap/v4-core/src/test/BaseTestHooks.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {LiquidityAmounts} from "@uniswap/v4-periphery/src/libraries/LiquidityAmounts.sol";
import {IV4Router} from "@uniswap/v4-periphery/src/interfaces/IV4Router.sol";
import {IUniversalRouter} from "../lib/universal-router/contracts/interfaces/IUniversalRouter.sol";

import {SkateBundles} from "./SkateBundles.sol";
import {SkateTestBase} from "./SkateLeverage.t.sol";
import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";
import {SkateMockFeed} from "../src/mocks/SkateMockFeed.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";

/// @dev A malicious v4 hook: takes `skimBps` of every swap's output.
contract SkimHook is BaseTestHooks {
    IPoolManager internal immutable manager;
    uint256 public skimBps;

    constructor(IPoolManager manager_) {
        manager = manager_;
    }

    function setSkim(uint256 bps) external {
        skimBps = bps;
    }

    function afterSwap(address, PoolKey calldata key, SwapParams calldata params, BalanceDelta delta, bytes calldata)
        external
        override
        returns (bytes4, int128)
    {
        require(msg.sender == address(manager));
        bool specifiedIs0 = (params.amountSpecified < 0 == params.zeroForOne);
        (Currency c, int128 amount) = specifiedIs0 ? (key.currency1, delta.amount1()) : (key.currency0, delta.amount0());
        if (amount < 0) amount = -amount;
        uint256 skim = uint256(uint128(amount)) * skimBps / 10_000;
        manager.take(c, address(this), skim);
        return (IHooks.afterSwap.selector, int128(int256(skim)));
    }
}

/// @notice Sandwich and manipulation tests against the real Bundler3 + GeneralAdapter1 + UniversalRouter 2.1.1 + v4
/// PoolManager path. The planner below mirrors the SDK (packages/sdk/src/plan.ts): every swap minimum is the plan's own
/// minimum raised to the oracle limit (max deviation + slippage) on what the router sells, and minHopPriceX36 is that
/// limit
/// per unit.
/// Claim proven here: whatever an attacker does to the pool before or around the user's bundle, it either reverts or
/// fills at most `tolBps` below the Morpho oracle value of what it sells (default 180 bps), and an attacker can push
/// the user exactly to that minimum, never past it.
contract SkateMevTest is SkateTestBase {
    using MorphoBalancesLib for IMorpho;
    using MarketParamsLib for MarketParams;

    uint256 internal constant BPS = 10_000;

    /// @dev SDK ProtectionOptions, in bps.
    struct Prot {
        uint256 slip;
        uint256 maxDev;
    }

    /// @dev What the SDK planner produces for one swap.
    struct SwapPlan {
        bool refused; // PriceDeviationError at planning
        uint256 devBps; // quote vs oracle
        uint256 amountIn; // what the router sells
        uint256 tolBps; // on-chain loss limit vs the oracle
        SkateBundles.Bounds b;
        uint256 borrowAssets; // opens
        uint256 repayShares; // partial deleverage
    }

    struct Fill {
        bool landed;
        bytes4 err;
        uint256 out; // swap output: collateral for opens, USDG for exits
    }

    Prot internal P = Prot({slip: 30, maxDev: 150});

    function setUp() public {
        vm.warp(1_790_000_000);
        _deploy();
    }

    /* EVERY DECIMALS, TOKEN ORDER AND DIRECTION */

    // Collateral with 6, 8 and 18 decimals, as currency0 (token below USDG) and as currency1 (above it). Each proves
    // the bound on an open (buying collateral) and three exits (selling it).

    function test_bound_6dec_collateralIsCurrency0() public {
        _proveMarket(_addMarket("LO6", 6, 101_440_000, _low(1)), 10_000e6);
    }

    function test_bound_6dec_collateralIsCurrency1() public {
        _proveMarket(_addMarket("HI6", 6, 101_440_000, _high(1)), 10_000e6);
    }

    function test_bound_8dec_collateralIsCurrency0() public {
        _proveMarket(_addMarket("LO8", 8, 120_000e8, _low(2)), 0.1e8);
    }

    function test_bound_8dec_collateralIsCurrency1() public {
        _proveMarket(_addMarket("HI8", 8, 120_000e8, _high(2)), 0.1e8);
    }

    function test_bound_18dec_collateralIsCurrency0() public {
        _proveMarket(_addMarket("LO18", 18, 180e8, _low(3)), 50e18);
    }

    function test_bound_18dec_collateralIsCurrency1() public {
        _proveMarket(_addMarket("HI18", 18, 180e8, _high(3)), 50e18);
    }

    /// @dev The launch markets as deployed: cbBTC, NVDA, and MSTR, whose pool charges 0.3%.
    function test_bound_launch_cbBTC() public {
        _proveMarket(0, 0.1e8);
    }

    function test_bound_launch_NVDA() public {
        _proveMarket(NVDA, 50e18);
    }

    function test_bound_launch_MSTR() public {
        _proveMarket(2, 20e18, 23_000, 15_000); // 62.5% LLTV: 2.67x max
    }

    /* SANDWICHES: ATTACKER PNL ACROSS PUSH SIZES */

    /// @dev (a) A searcher buys NVDA ahead of a 3x open and sells after. Prints what each push size earns.
    function test_sandwich_open_attackerPnl() public {
        uint256 equity = 100e18; // ~$18k equity, ~$36k swap
        _fund(NVDA, equity);
        SwapPlan memory s = _planOpen(NVDA, equity, 30_000, P);
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, user), equity, s.borrowAssets, s.b);
        _pnlTable("open 3x, 100 NVDA equity", NVDA, bundle, s, true);
    }

    /// @dev (b) A searcher dumps NVDA ahead of a close to USDG and buys back after.
    function test_sandwich_close_attackerPnl() public {
        uint256 equity = 100e18;
        _openHonestly(NVDA, equity, 30_000);
        SwapPlan memory s = _planSell(NVDA, pos(NVDA, user).collateral, P);
        Call[] memory bundle =
            SkateBundles.deleverage(ctx(NVDA, user), pos(NVDA, user).borrowShares, type(uint256).max, s.b, false);
        _pnlTable("close 3x to USDG, ~300 NVDA", NVDA, bundle, s, false);
    }

    /* QUOTE POISONING */

    /// @dev (c) The pool is pushed before the user plans. Past the deviation limit planning refuses; inside it, the
    /// worst case (poison + a sandwich on top) still stays inside the oracle limit.
    function test_poisonedQuote_refusedOrBounded() public {
        uint256 equity = 10e18;
        console2.log(
            "poison (USDG) | planning | quote vs oracle (bps) | user loss vs oracle (bps) | attacker PnL (USDG)"
        );
        uint256[8] memory pushes = [uint256(0), 20_000e6, 50_000e6, 70_000e6, 75_000e6, 80_000e6, 150_000e6, 400_000e6];
        bool sawRefusal;
        for (uint256 k; k < pushes.length; ++k) {
            uint256 snap = vm.snapshotState();
            uint256 bought = pushes[k] > 0 ? poolSwap(attacker, NVDA, address(d.usdg), pushes[k]) : 0;
            SwapPlan memory s = _planOpen(NVDA, equity, 30_000, P);
            if (s.refused) {
                sawRefusal = true;
                assertGt(s.devBps, P.maxDev);
                console2.log(string.concat(_usd(int256(pushes[k])), " | refused | ", vm.toString(s.devBps), " | - | -"));
            } else {
                Fill memory f = _run(NVDA, SkateBundles.open(ctx(NVDA, user), equity, s.borrowAssets, s.b), true);
                assertTrue(f.landed, "lands at the poisoned price");
                uint256 lossBps = _lossBps(NVDA, s, f, true);
                assertLe(lossBps, s.tolBps, "poisoning costs at most max deviation + slippage");
                int256 pnl = bought > 0
                    ? int256(poolSwap(attacker, NVDA, address(market(NVDA).token), bought)) - int256(pushes[k])
                    : int256(0);
                console2.log(
                    string.concat(
                        _usd(int256(pushes[k])),
                        " | accepted | ",
                        vm.toString(s.devBps),
                        " | ",
                        vm.toString(lossBps),
                        " | ",
                        _usd(pnl)
                    )
                );
            }
            vm.revertToState(snap);
        }
        assertTrue(sawRefusal);
    }

    /// @dev The worst a single attacker can do: poison the pool to just inside the planning limit, let the user plan
    /// on it, then sandwich the signed bundle to its minimum. Still at most max deviation + slippage vs the oracle.
    function test_poisonedQuote_plusSandwich_staysInsideOracleLimit() public {
        uint256 equity = 10e18;
        // Largest pre-plan push the planner still accepts.
        uint256 lo;
        uint256 hi = 1_000_000e6;
        for (uint256 k; k < 22; ++k) {
            uint256 mid = (lo + hi) / 2;
            uint256 snap = vm.snapshotState();
            poolSwap(attacker, NVDA, address(d.usdg), mid);
            bool refused = _planOpen(NVDA, equity, 30_000, P).refused;
            vm.revertToState(snap);
            if (refused) hi = mid;
            else lo = mid;
        }
        uint256 poisonBought = poolSwap(attacker, NVDA, address(d.usdg), lo);
        SwapPlan memory s = _planOpen(NVDA, equity, 30_000, P);
        assertFalse(s.refused);
        assertGe(s.devBps, P.maxDev - 2, "planned right at the deviation limit");
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, user), equity, s.borrowAssets, s.b);

        uint256 edge = _maxLandingPush(NVDA, bundle, true, 2_000_000e6);
        uint256 frontBought = edge > 0 ? poolSwap(attacker, NVDA, address(d.usdg), edge) : 0;
        Fill memory f = _run(NVDA, bundle, true);
        assertTrue(f.landed);
        uint256 lossBps = _lossBps(NVDA, s, f, true);
        assertLe(lossBps, s.tolBps, "poison + sandwich stays inside the oracle limit");
        int256 pnl = int256(poolSwap(attacker, NVDA, address(market(NVDA).token), poisonBought + frontBought))
            - int256(lo) - int256(edge);
        console2.log("poison", _usd(int256(lo)), "quote vs oracle (bps)", s.devBps);
        console2.log("sandwich push", _usd(int256(edge)), "user loss vs oracle (bps)", lossBps);
        console2.log("attacker PnL (USDG)", _usd(pnl), "limit (bps)", s.tolBps);
    }

    /// @dev The oracle limit alone (no quote-based minimum at all) caps the loss: what protects a plan whose quote
    /// was wrong for any reason.
    function test_oracleLimitAlone_capsLoss() public {
        uint256 equity = 10e18;
        SwapPlan memory s = _planOpen(NVDA, equity, 30_000, P);
        uint256 price = _price(NVDA);
        s.b = SkateBundles.Bounds(_oracleMin(s.amountIn, price, true, s.tolBps), _floorX36(price, true, s.tolBps));
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, user), equity, s.borrowAssets, s.b);
        uint256 edge = _maxLandingPush(NVDA, bundle, true, 2_000_000e6);
        (Fill memory f,) = _sandwich(NVDA, bundle, true, edge);
        assertTrue(f.landed);
        uint256 lossBps = _lossBps(NVDA, s, f, true);
        assertLe(lossBps, s.tolBps);
        assertGe(lossBps, s.tolBps - 1, "the attacker can reach the limit, not pass it");
        (Fill memory past,) = _sandwich(NVDA, bundle, true, edge + edge / 100);
        assertFalse(past.landed);
    }

    /* DEADLINE */

    /// @dev (d) The router honours the deadline up to and including its second, then refuses, for opens and exits.
    function test_deadline_enforced() public {
        SwapPlan memory s = _planOpen(NVDA, 10e18, 30_000, P);
        SkateBundles.Ctx memory c = ctx(NVDA, user);
        Call[] memory late = SkateBundles.open(c, 10e18, s.borrowAssets, s.b);
        vm.warp(c.deadline + 1);
        Fill memory f = _run(NVDA, late, true);
        assertFalse(f.landed);
        assertEq(f.err, IUniversalRouter.TransactionDeadlinePassed.selector);

        s = _planOpen(NVDA, 10e18, 30_000, P);
        c = ctx(NVDA, user);
        Call[] memory onTime = SkateBundles.open(c, 10e18, s.borrowAssets, s.b);
        vm.warp(c.deadline);
        assertTrue(_run(NVDA, onTime, true).landed, "valid at the deadline itself");

        s = _planSell(NVDA, pos(NVDA, user).collateral, P);
        c = ctx(NVDA, user);
        Call[] memory exit = SkateBundles.deleverage(c, pos(NVDA, user).borrowShares, type(uint256).max, s.b, false);
        vm.warp(c.deadline + 1);
        f = _run(NVDA, exit, false);
        assertFalse(f.landed);
        assertEq(f.err, IUniversalRouter.TransactionDeadlinePassed.selector);
    }

    /* POOL KEY INTEGRITY */

    /// @dev (e) A key for a pool that doesn't exist (another fee tier) can't be swapped into.
    function test_poolKey_unknownFeeTier_reverts() public {
        SwapPlan memory s = _planOpen(NVDA, 10e18, 30_000, P);
        SkateBundles.Ctx memory c = ctx(NVDA, user);
        c.pool.fee = 3000;
        c.pool.tickSpacing = 60;
        Fill memory f = _run(NVDA, SkateBundles.open(c, 10e18, s.borrowAssets, s.b), true);
        assertFalse(f.landed);
        assertEq(f.err, Pool.PoolNotInitialized.selector);
    }

    /// @dev (e) An attacker's own pool for the same pair (1% fee, thin, pushed): a bundle routed there by mistake
    /// reverts on the oracle limit, and planning against it refuses.
    function test_poolKey_attackerPool_revertsOrRefused() public {
        SwapPlan memory s = _planOpen(NVDA, 10e18, 30_000, P);
        PoolKey memory rogue = _pointMarketAtPool(NVDA, 10_000, 200, IHooks(address(0)), 50_000e6);
        poolSwap(attacker, NVDA, address(d.usdg), 2_000e6); // and push it a little
        SkateBundles.Ctx memory c = ctx(NVDA, user);
        assertEq(c.pool.fee, rogue.fee);
        Fill memory f = _run(NVDA, SkateBundles.open(c, 10e18, s.borrowAssets, s.b), true);
        assertFalse(f.landed);
        assertTrue(_isLimitError(f.err));
        assertTrue(_planOpen(NVDA, 10e18, 30_000, P).refused, "planning on it refuses");
    }

    /// @dev (e) A pool whose hook skims every fill. The SDK never builds a hooked key; if one were used anyway, the
    /// hook can take at most the oracle limit: a 1% skim plans and lands inside it, 5% is refused at planning, and a
    /// hook that raises its skim after the user signs makes the bundle revert.
    function test_poolKey_skimmingHook_boundedOrReverts() public {
        address hookAddr = address(uint160((uint256(1) << 156) | 0x44)); // AFTER_SWAP | AFTER_SWAP_RETURNS_DELTA
        deployCodeTo("SkateMev.t.sol:SkimHook", abi.encode(address(d.uniswap.poolManager)), hookAddr);
        SkimHook hook = SkimHook(hookAddr);
        _pointMarketAtPool(NVDA, 500, 10, IHooks(hookAddr), 10_000_000e6);

        hook.setSkim(100);
        SwapPlan memory s = _planOpen(NVDA, 10e18, 30_000, P);
        assertFalse(s.refused);
        uint256 snap = vm.snapshotState();
        Fill memory f = _run(NVDA, SkateBundles.open(ctx(NVDA, user), 10e18, s.borrowAssets, s.b), true);
        assertTrue(f.landed);
        uint256 lossBps = _lossBps(NVDA, s, f, true);
        assertGe(lossBps, 100);
        assertLe(lossBps, s.tolBps);
        vm.revertToState(snap);

        hook.setSkim(500);
        assertTrue(_planOpen(NVDA, 10e18, 30_000, P).refused, "a 5% skim is refused at planning");

        hook.setSkim(0);
        s = _planOpen(NVDA, 10e18, 30_000, P);
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, user), 10e18, s.borrowAssets, s.b);
        hook.setSkim(500);
        f = _run(NVDA, bundle, true);
        assertFalse(f.landed);
        assertTrue(_isLimitError(f.err));
    }

    /* SETTLEMENT */

    /// @dev Stray tokens never stay behind, and none are bought with: USDG parked in the router goes back to the user's
    /// wallet (the open settles exactly its borrow and sweeps the rest, so a donation can't push the buy past its
    /// premium), and collateral parked in the adapter is added to the position. Between transactions they are anyone's.
    /// No allowance to the router or Permit2 survives the bundle. A sale of the router's whole balance is another
    /// matter: a large donation of its input can drag it under its per-hop floor (V11SaleSettle).
    function test_settlement_noLeakNoAllowances() public {
        SwapPlan memory s = _planOpen(NVDA, 10e18, 30_000, P);
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, user), 10e18, s.borrowAssets, s.b);
        address router = d.uniswap.universalRouter;
        address adapter = address(d.generalAdapter1);
        deal(address(d.usdg), router, 100e6);
        deal(address(market(NVDA).token), adapter, 1e18);
        uint256 walletUsdg = d.usdg.balanceOf(user);
        Fill memory f = _run(NVDA, bundle, true);
        assertTrue(f.landed);
        assertGe(f.out, s.b.minOut + 1e18, "the adapter's collateral went to the user");
        assertEq(d.usdg.balanceOf(user) - walletUsdg, 100e6, "the router's USDG went back to the user, unspent");

        SkateMockToken[2] memory tokens = [d.usdg, market(NVDA).token];
        for (uint256 k; k < 2; ++k) {
            assertEq(tokens[k].balanceOf(router), 0);
            assertEq(tokens[k].balanceOf(adapter), 0);
            assertEq(tokens[k].balanceOf(address(d.bundler3)), 0);
            assertEq(tokens[k].allowance(adapter, router), 0);
            assertEq(tokens[k].allowance(adapter, PERMIT2), 0);
            assertEq(tokens[k].allowance(user, router), 0);
            assertEq(tokens[k].allowance(user, PERMIT2), 0);
        }
    }

    /* LIQUIDATION INTERPLAY */

    /// @dev Morpho prices collateral from the oracle, so crashing the pool neither makes a position liquidatable nor
    /// forces a sale: the user's own exit is refused at planning until the pool recovers.
    function test_poolCrash_cannotLiquidateOrForceASale() public {
        _openHonestly(NVDA, 10e18, 40_000); // 4x of a 4.35x max
        uint256 oracleBefore = _price(NVDA);
        poolSwap(attacker, NVDA, address(market(NVDA).token), 5_000e18); // ~$900k dump
        assertGt(d.marketMaker.deviationBps(market(NVDA).poolIndex), 1_000, "pool >10% below the oracle");
        assertEq(_price(NVDA), oracleBefore);

        deal(address(d.usdg), attacker, 1_000_000e6);
        vm.startPrank(attacker);
        d.usdg.approve(address(d.morpho), type(uint256).max);
        vm.expectRevert(bytes("position is healthy"));
        d.morpho.liquidate(market(NVDA).params, user, 1e18, 0, "");
        vm.stopPrank();

        assertTrue(_planSell(NVDA, pos(NVDA, user).collateral, P).refused, "exit waits for the pool");
    }

    /* PROOF HELPERS */

    function _proveMarket(uint256 i, uint256 equity) internal {
        _proveMarket(i, equity, 30_000, 20_000);
    }

    /// @dev Proves the bound on an open and on a decrease, a close to USDG and a close to the collateral.
    function _proveMarket(uint256 i, uint256 equity, uint256 openBps, uint256 downBps) internal {
        _fund(i, equity);
        SwapPlan memory s = _planOpen(i, equity, openBps, P);
        assertFalse(s.refused, "open plans");
        Call[] memory bundle = SkateBundles.open(ctx(i, user), equity, s.borrowAssets, s.b);
        _proveBound(i, bundle, s, true, "open");

        assertTrue(_run(i, bundle, true).landed);
        d.marketMaker.align(market(i).poolIndex);

        s = _planDecrease(i, user, downBps, P);
        _proveBound(
            i, SkateBundles.deleverage(ctx(i, user), s.repayShares, s.amountIn, s.b, false), s, false, "decrease"
        );

        s = _planSell(i, pos(i, user).collateral, P);
        _proveBound(
            i,
            SkateBundles.deleverage(ctx(i, user), pos(i, user).borrowShares, type(uint256).max, s.b, false),
            s,
            false,
            "close to USDG"
        );

        s = _planCloseToCollateral(i, user, P);
        _proveBound(
            i,
            SkateBundles.deleverage(ctx(i, user), pos(i, user).borrowShares, s.amountIn, s.b, true),
            s,
            false,
            "close to collateral"
        );
    }

    /// @dev Finds the largest front-run the bundle survives. There the fill sits on its minimum and loses at most
    /// `tolBps` vs the oracle; 1% more and it reverts with a router limit error.
    function _proveBound(uint256 i, Call[] memory bundle, SwapPlan memory s, bool buy, string memory label) internal {
        assertFalse(s.refused, label);
        assertGt(s.b.minOut, 0);
        assertEq(s.b.minPriceX36, _floorX36(_price(i), buy, s.tolBps), "per-unit floor = oracle limit");
        assertGe(s.b.minOut, _oracleMin(s.amountIn, _price(i), buy, s.tolBps), "minimum never below the oracle limit");

        uint256 snap = vm.snapshotState();
        (Fill memory honest,) = _sandwich(i, bundle, buy, 0);
        assertTrue(honest.landed, "lands unsandwiched");
        vm.revertToState(snap);

        uint256 hi = buy ? 2_000_000e6 : 2_000_000e6 * 1e36 / _price(i);
        uint256 edge = _maxLandingPush(i, bundle, buy, hi);
        (Fill memory worst, int256 pnl) = _sandwich(i, bundle, buy, edge);
        assertTrue(worst.landed);
        uint256 lossBps = _lossBps(i, s, worst, buy);
        assertLe(lossBps, s.tolBps, "worst fill within the oracle limit");
        assertGe(worst.out, s.b.minOut);
        assertLe(worst.out - s.b.minOut, s.b.minOut / 1_000 + 1, "attacker reaches the minimum");
        vm.revertToState(snap);

        (Fill memory past,) = _sandwich(i, bundle, buy, edge + edge / 100 + 1);
        assertFalse(past.landed, "one step further reverts");
        assertTrue(_isLimitError(past.err));
        vm.revertToState(snap);

        Currency c0 = market(i).poolKey.currency0;
        console2.log(
            string.concat(
                market(i).token.symbol(),
                " (",
                vm.toString(market(i).token.decimals()),
                " dec, collateral is currency",
                Currency.unwrap(c0) == address(market(i).token) ? "0) " : "1) ",
                label
            )
        );
        console2.log(
            string.concat(
                "  max push ",
                _usd(int256(buy ? edge : value(i, edge))),
                " USDG | quote vs oracle ",
                vm.toString(s.devBps),
                " bps | worst loss vs oracle ",
                vm.toString(lossBps),
                " bps (limit ",
                vm.toString(s.tolBps),
                ") | attacker PnL ",
                _usd(pnl)
            )
        );
    }

    /// @dev Prints attacker PnL and user loss for pushes from 0 to 2x the largest landing push.
    function _pnlTable(string memory label, uint256 i, Call[] memory bundle, SwapPlan memory s, bool buy) internal {
        uint256 edge = _maxLandingPush(i, bundle, buy, buy ? 2_000_000e6 : 2_000_000e6 * 1e36 / _price(i));
        uint256 snap = vm.snapshotState();
        (Fill memory honest,) = _sandwich(i, bundle, buy, 0);
        vm.revertToState(snap);
        uint256 honestValue = buy ? value(i, honest.out) : honest.out;

        console2.log(label);
        console2.log(
            string.concat(
                "  swap ",
                _usd(int256(buy ? s.amountIn : value(i, s.amountIn))),
                " USDG, limit ",
                vm.toString(s.tolBps),
                " bps vs oracle"
            )
        );
        console2.log(
            "  push (USDG) | lands | user loss vs oracle (bps) | user loss to sandwich (USDG) | attacker PnL (USDG)"
        );
        uint16[9] memory pct = [uint16(0), 25, 50, 75, 90, 100, 101, 150, 300];
        int256 best = type(int256).min;
        for (uint256 k; k < pct.length; ++k) {
            uint256 push = edge * pct[k] / 100;
            (Fill memory f, int256 pnl) = _sandwich(i, bundle, buy, push);
            vm.revertToState(snap);
            string memory row =
                string.concat("  ", _usd(int256(buy ? push : value(i, push))), " | ", f.landed ? "yes" : "no ");
            if (f.landed) {
                uint256 lossBps = _lossBps(i, s, f, buy);
                assertLe(lossBps, s.tolBps);
                uint256 outValue = buy ? value(i, f.out) : f.out;
                int256 sandwichLoss = int256(honestValue) - int256(outValue);
                // A sandwich only pays out of the user's loss to it (LP fees take the rest).
                assertLe(pnl, sandwichLoss + int256(value(i, 1) + 2));
                row = string.concat(row, " | ", vm.toString(lossBps), " | ", _usd(sandwichLoss));
            } else {
                assertTrue(_isLimitError(f.err));
                row = string.concat(row, " | reverted | 0.00");
            }
            if (pnl > best) best = pnl;
            console2.log(string.concat(row, " | ", _usd(pnl)));
        }
        uint256 swapValue = buy ? s.amountIn : value(i, s.amountIn);
        assertLe(best, int256(swapValue * s.tolBps / BPS));
        console2.log("  best attacker PnL (USDG)", _usd(best));
    }

    /// @dev Largest front-run (in the user's input token) after which the bundle still lands.
    function _maxLandingPush(uint256 i, Call[] memory bundle, bool buy, uint256 hi) internal returns (uint256 lo) {
        for (uint256 k; k < 24; ++k) {
            uint256 mid = (lo + hi) / 2;
            uint256 snap = vm.snapshotState();
            (Fill memory f,) = _sandwich(i, bundle, buy, mid);
            vm.revertToState(snap);
            if (f.landed) lo = mid;
            else hi = mid;
        }
    }

    /// @dev Front-run: the attacker sells `push` of the user's input token. Then the user's bundle. Back-run: the
    /// attacker sells what it bought. PnL in USDG at the oracle price.
    function _sandwich(uint256 i, Call[] memory bundle, bool buy, uint256 push)
        internal
        returns (Fill memory f, int256 pnl)
    {
        address collateral = address(market(i).token);
        address tokenIn = buy ? address(d.usdg) : collateral;
        address tokenOut = buy ? collateral : address(d.usdg);
        uint256 got = push > 0 ? poolSwap(attacker, i, tokenIn, push) : 0;
        f = _run(i, bundle, buy);
        uint256 back = got > 0 ? poolSwap(attacker, i, tokenOut, got) : 0;
        pnl = buy ? int256(back) - int256(push) : int256(value(i, back)) - int256(value(i, push));
    }

    /// @dev Runs the user's bundle and measures the swap output from the position and wallet.
    function _run(uint256 i, Call[] memory bundle, bool buy) internal returns (Fill memory f) {
        MarketParams memory mp = market(i).params;
        uint256 collBefore = pos(i, user).collateral + market(i).token.balanceOf(user);
        uint256 usdgBefore = d.usdg.balanceOf(user);
        uint256 debtBefore = d.morpho.expectedBorrowAssets(mp, user);
        vm.prank(user);
        (bool ok, bytes memory ret) = address(d.bundler3).call(abi.encodeCall(d.bundler3.multicall, (bundle)));
        f.landed = ok;
        if (!ok) {
            f.err = ret.length >= 4 ? bytes4(ret) : bytes4(0);
            return f;
        }
        if (buy) {
            f.out = pos(i, user).collateral + market(i).token.balanceOf(user) - collBefore;
        } else {
            // USDG out = debt repaid + USDG swept to the wallet.
            f.out = debtBefore - d.morpho.expectedBorrowAssets(mp, user) + d.usdg.balanceOf(user) - usdgBefore;
        }
    }

    function _lossBps(uint256 i, SwapPlan memory s, Fill memory f, bool buy) internal view returns (uint256) {
        uint256 swapValue = buy ? s.amountIn : value(i, s.amountIn);
        uint256 outValue = buy ? value(i, f.out) : f.out;
        return outValue >= swapValue ? 0 : (swapValue - outValue) * BPS / swapValue;
    }

    function _isLimitError(bytes4 err) internal pure returns (bool) {
        return
            err == IV4Router.V4TooLittleReceived.selector || err == IV4Router.V4TooLittleReceivedPerHopSingle.selector;
    }

    /* SDK PLANNER MIRROR (plan.ts) */

    function _price(uint256 i) internal view returns (uint256) {
        return IOracle(market(i).oracle).price();
    }

    /// @dev swap.ts oracleFloorX36: output raw per input raw, 1e36, at the oracle price less `tolBps`.
    function _floorX36(uint256 price, bool buy, uint256 tolBps) internal pure returns (uint256) {
        uint256 fair = buy ? 1e72 / price : price;
        return fair * (BPS - tolBps) / BPS;
    }

    /// @dev swap.ts oracleMinOut: amountIn × floor, rounded up.
    function _oracleMin(uint256 amountIn, uint256 price, bool buy, uint256 tolBps) internal pure returns (uint256) {
        return Math.mulDiv(amountIn, _floorX36(price, buy, tolBps), 1e36, Math.Rounding.Ceil);
    }

    /// @dev plan.ts increaseSwapValue: what an increase must buy to land on `leverageBps` after the pool fee.
    function _increaseSwapValue(uint256 leverageBps, uint256 eq, uint256 v0, uint256 fee)
        internal
        pure
        returns (uint256)
    {
        uint256 lev = leverageBps * eq / BPS;
        if (lev <= v0) return 0;
        return (lev - v0) * (BPS - fee) * BPS / ((BPS - fee) * BPS + leverageBps * fee);
    }

    /* SHARED VECTORS (packages/sdk/test/vectors.test.ts writes test/vectors/oracle-limits.json from the SDK itself) */

    /// @dev The mirror above computes exactly what the SDK does, and the account's own on-chain floor (the factory's
    /// swapBounds) never asks for more than the SDK's minimum, so the SDK's limit is the one that binds.
    function test_sdkVectors_mirrorAndAccountAgreeWithSdk() public {
        string memory json = vm.readFile("test/vectors/oracle-limits.json");
        uint256[] memory price = vm.parseJsonUintArray(json, ".floor.price");
        bool[] memory buy = vm.parseJsonBoolArray(json, ".floor.buy");
        uint256[] memory tol = vm.parseJsonUintArray(json, ".floor.tolBps");
        uint256[] memory amountIn = vm.parseJsonUintArray(json, ".floor.amountIn");
        uint256[] memory floorX36 = vm.parseJsonUintArray(json, ".floor.floorX36");
        uint256[] memory minOut = vm.parseJsonUintArray(json, ".floor.minOut");
        assertGt(price.length, 0);

        SkateAccountFactory f = new SkateAccountFactory(d.morpho, address(this), address(this), address(0), 0, 0, d.uniswap.poolManager, movesModule(d.morpho));
        MarketParams memory mp;
        mp.oracle = makeAddr("vector oracle");
        vm.etch(mp.oracle, hex"00");
        for (uint256 i; i < price.length; ++i) {
            assertEq(_floorX36(price[i], buy[i], tol[i]), floorX36[i], "floor");
            assertEq(_oracleMin(amountIn[i], price[i], buy[i], tol[i]), minOut[i], "min out");
            if (tol[i] > (buy[i] ? f.MAX_BUY_TOLERANCE_BPS() : f.MAX_SELL_TOLERANCE_BPS())) continue;
            vm.mockCall(mp.oracle, abi.encodeCall(IOracle.price, ()), abi.encode(price[i]));
            (, uint256 minimum) = f.swapBounds(mp, amountIn[i], !buy[i], tol[i], 0);
            assertLe(minimum, minOut[i], "account floor above the SDK's");
            assertLe(minOut[i] - minimum, 2, "account floor looser than rounding");
        }

        uint256[] memory lev = vm.parseJsonUintArray(json, ".size.leverageBps");
        uint256[] memory eq = vm.parseJsonUintArray(json, ".size.equity");
        uint256[] memory v0 = vm.parseJsonUintArray(json, ".size.collateralValue");
        uint256[] memory fee = vm.parseJsonUintArray(json, ".size.feeBps");
        uint256[] memory value = vm.parseJsonUintArray(json, ".size.value");
        assertGt(lev.length, 0);
        for (uint256 i; i < lev.length; ++i) {
            assertEq(_increaseSwapValue(lev[i], eq[i], v0[i], fee[i]), value[i], "increase sizing");
        }
    }

    /// @dev planIncrease from collateral equity on an empty position.
    function _planOpen(uint256 i, uint256 equity, uint256 leverageBps, Prot memory p)
        internal
        returns (SwapPlan memory s)
    {
        uint256 price = _price(i);
        uint256 fee = market(i).poolKey.fee / 100;
        uint256 eq = equity * price / 1e36;
        uint256 target = _increaseSwapValue(leverageBps, eq, eq, fee) * 1e36 / price;
        uint256 needed = quoteIn(i, address(d.usdg), target);
        uint256 fair = Math.mulDiv(target, price, 1e36, Math.Rounding.Ceil);
        s.devBps = needed > fair ? (needed - fair) * BPS / fair : 0;
        if (s.devBps > p.maxDev) {
            s.refused = true;
            return s;
        }
        s.amountIn = Math.mulDiv(needed, BPS + p.slip, BPS, Math.Rounding.Ceil);
        s.borrowAssets = s.amountIn;
        s.tolBps = p.maxDev + p.slip;
        s.b = SkateBundles.Bounds(
            Math.max(target, _oracleMin(s.amountIn, price, true, s.tolBps)), _floorX36(price, true, s.tolBps)
        );
    }

    /// @dev The sale in planDecrease and in planClose(receive: "loan").
    function _planSell(uint256 i, uint256 sell, Prot memory p) internal returns (SwapPlan memory s) {
        uint256 price = _price(i);
        uint256 expected = quote(i, address(market(i).token), sell);
        uint256 fair = sell * price / 1e36;
        s.devBps = expected < fair ? (fair - expected) * BPS / fair : 0;
        if (s.devBps > p.maxDev) {
            s.refused = true;
            return s;
        }
        s.amountIn = sell;
        s.tolBps = p.maxDev + p.slip;
        s.b = SkateBundles.Bounds(
            Math.max(expected * (BPS - p.slip) / BPS, _oracleMin(sell, price, false, s.tolBps)),
            _floorX36(price, false, s.tolBps)
        );
    }

    /// @dev planDecrease: sell enough to land on `leverageBps`, burning shares worth a little less than the minimum.
    function _planDecrease(uint256 i, address who, uint256 leverageBps, Prot memory p)
        internal
        returns (SwapPlan memory s)
    {
        uint256 price = _price(i);
        MarketParams memory mp = market(i).params;
        uint256 v = pos(i, who).collateral * price / 1e36;
        uint256 eq = v - d.morpho.expectedBorrowAssets(mp, who);
        uint256 fee = market(i).poolKey.fee / 100;
        uint256 sellValue = (v - leverageBps * eq / BPS) * BPS * BPS / (BPS * BPS - leverageBps * fee);
        s = _planSell(i, sellValue * 1e36 / price, p);
        (,, uint256 totalBorrowAssets, uint256 totalBorrowShares) = d.morpho.expectedMarketBalances(mp);
        s.repayShares = SharesMathLib.toSharesDown(s.b.minOut * (BPS - 5) / BPS, totalBorrowAssets, totalBorrowShares);
    }

    /// @dev planClose(receive: "collateral"): sell just enough to repay, the rest comes back as collateral.
    function _planCloseToCollateral(uint256 i, address who, Prot memory p) internal returns (SwapPlan memory s) {
        uint256 price = _price(i);
        uint256 debt =
            Math.mulDiv(d.morpho.expectedBorrowAssets(market(i).params, who), BPS + 5, BPS, Math.Rounding.Ceil);
        uint256 sellExact = quoteIn(i, address(market(i).token), debt);
        uint256 fair = Math.mulDiv(debt, 1e36, price, Math.Rounding.Ceil);
        s.devBps = sellExact > fair ? (sellExact - fair) * BPS / fair : 0;
        if (s.devBps > p.maxDev) {
            s.refused = true;
            return s;
        }
        s.amountIn = Math.min(Math.mulDiv(sellExact, BPS + p.slip, BPS, Math.Rounding.Ceil), pos(i, who).collateral);
        s.tolBps = p.maxDev + p.slip;
        s.b = SkateBundles.Bounds(
            Math.max(debt, _oracleMin(s.amountIn, price, false, s.tolBps)), _floorX36(price, false, s.tolBps)
        );
    }

    /* SETUP HELPERS */

    function _fund(uint256 i, uint256 amount) internal {
        deal(address(market(i).token), user, amount);
        vm.prank(user);
        market(i).token.approve(address(d.generalAdapter1), type(uint256).max);
    }

    /// @dev Opens through the mirrored planner with no attacker, then lets the market maker re-align the pool.
    function _openHonestly(uint256 i, uint256 equity, uint256 leverageBps) internal {
        _fund(i, equity);
        SwapPlan memory s = _planOpen(i, equity, leverageBps, P);
        assertTrue(_run(i, SkateBundles.open(ctx(i, user), equity, s.borrowAssets, s.b), true).landed);
        d.marketMaker.align(market(i).poolIndex);
    }

    function _low(uint256 k) internal pure returns (address) {
        return address(uint160(0x5ca7e0000 + k));
    }

    function _high(uint256 k) internal pure returns (address) {
        return address(type(uint160).max - uint160(0x5ca7e0000 + k));
    }

    /// @dev A USDG market for a collateral token placed at `at`, so its side of the pool is chosen. Same setup as
    /// SkateSystem's markets: mock feed, MorphoChainlinkOracleV2, 5M USDG to borrow, a 10M-deep 0.05% pool.
    function _addMarket(string memory symbol, uint8 decimals, int256 usd8, address at) internal returns (uint256 i) {
        deployCodeTo(
            "SkateMockToken.sol:SkateMockToken", abi.encode(symbol, symbol, decimals, uint256(0), address(this)), at
        );
        SkateMockToken token = SkateMockToken(at);
        token.setMinter(address(d.marketMaker), true);
        SkateMockFeed feed = new SkateMockFeed(FEED_DECIMALS, symbol, usd8, address(this));
        address oracle = d.oracleFactory
            .createMorphoChainlinkOracleV2(
                address(0),
                1,
                address(feed),
                address(0),
                decimals,
                address(0),
                1,
                address(d.usdgFeed),
                address(0),
                6,
                keccak256(bytes(symbol))
            );
        MarketParams memory mp = MarketParams(address(d.usdg), at, oracle, d.irm, 0.86e18);
        d.morpho.createMarket(mp);
        d.usdg.mint(address(this), 5_000_000e6);
        d.usdg.approve(address(d.morpho), 5_000_000e6);
        d.morpho.supply(mp, 5_000_000e6, 0, address(this), "");

        CollateralConfig memory c;
        c.poolFee = 500;
        c.tickSpacing = 10;
        c.poolDepth = 10_000_000e6;
        (PoolKey memory key, uint256 idx) = deployPool(d.marketMaker, at, address(d.usdg), oracle, c);
        d.markets
            .push(
                MarketDeployment({
                    token: token,
                    feed: feed,
                    oracle: oracle,
                    params: mp,
                    id: mp.id(),
                    poolKey: key,
                    poolIndex: idx,
                    vault: false,
                    key: "",
                    curator: ""
                })
            );
        i = d.markets.length - 1;
        bool low = at < address(d.usdg);
        assertEq(Currency.unwrap(key.currency0) == at, low, "token order as intended");
    }

    /// @dev Creates another pool for market `i`'s pair at the oracle price with full-range `depth` USDG a side, and
    /// points the market (quotes, ctx, attacker trades) at it, as a misconfigured deployment would.
    function _pointMarketAtPool(uint256 i, uint24 fee, int24 spacing, IHooks hook, uint256 depth)
        internal
        returns (PoolKey memory key)
    {
        PoolKey memory k = market(i).poolKey;
        key = PoolKey({currency0: k.currency0, currency1: k.currency1, fee: fee, tickSpacing: spacing, hooks: hook});
        uint160 sqrtP = d.marketMaker.oracleSqrtPriceX96(market(i).poolIndex);
        d.uniswap.poolManager.initialize(key, sqrtP);

        uint256 coll = depth * 1e36 / _price(i);
        (uint256 a0, uint256 a1) =
            Currency.unwrap(k.currency0) == address(market(i).token) ? (coll, depth) : (depth, coll);
        int24 lower = TickMath.minUsableTick(spacing);
        int24 upper = TickMath.maxUsableTick(spacing);
        uint128 liquidity = LiquidityAmounts.getLiquidityForAmounts(
            sqrtP, TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), a0, a1
        );
        PoolModifyLiquidityTest lp = new PoolModifyLiquidityTest(d.uniswap.poolManager);
        market(i).token.mint(address(this), coll * 2);
        d.usdg.mint(address(this), depth * 2);
        market(i).token.approve(address(lp), type(uint256).max);
        d.usdg.approve(address(lp), type(uint256).max);
        lp.modifyLiquidity(
            key,
            ModifyLiquidityParams({
                tickLower: lower, tickUpper: upper, liquidityDelta: int256(uint256(liquidity)), salt: 0
            }),
            ""
        );
        d.markets[i].poolKey = key;
    }

    /// @dev USDG raw (6 decimals) as "1234.56".
    function _usd(int256 raw) internal pure returns (string memory) {
        bool neg = raw < 0;
        uint256 cents = (uint256(neg ? -raw : raw) + 5_000) / 10_000;
        uint256 c = cents % 100;
        return string.concat(neg ? "-" : "", vm.toString(cents / 100), ".", c < 10 ? "0" : "", vm.toString(c));
    }
}
