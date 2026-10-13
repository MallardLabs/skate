// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Call} from "../lib/bundler3/src/interfaces/IBundler3.sol";
import {IMorpho, Market, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";

import {SkateBundles} from "./SkateBundles.sol";
import {SkateTestBase} from "./SkateLeverage.t.sol";

/// @notice The market script/AddMarkets.s.sol adds to the live testnet (syrupUSDG), added the same way (`addMarkets`)
/// to a launch-day system, then looped end to end through the real bundles.
contract SkateAddMarketsTest is SkateTestBase {
    using MorphoBalancesLib for IMorpho;

    address internal keeper = makeAddr("keeper");
    uint256 internal launchMarkets;
    uint256 internal syrup;

    /// @dev Default start value: mainnet's syrupUSDG / USDG exchange rate on 2026-10-12 (18 decimals).
    int256 internal constant SYRUP_RATE = 1_014_482_851_852_623_049;

    function setUp() public {
        vm.warp(1_790_000_000);
        _deploy();
        launchMarkets = d.markets.length;

        Deployment memory dm = d;
        assertEq(addMarkets(dm, address(this), keeper, addedCollaterals()), 1);
        for (uint256 i = launchMarkets; i < dm.markets.length; ++i) d.markets.push(dm.markets[i]);
        syrup = launchMarkets;

        vm.startPrank(user);
        market(syrup).token.faucet(); // 10,000 syrupUSDG
        market(syrup).token.approve(address(d.generalAdapter1), type(uint256).max);
        vm.stopPrank();
    }

    /* ADDING */

    function test_addsSeededSyrupMarket() public view {
        assertEq(d.markets.length, launchMarkets + 1);
        assertEq(market(syrup).token.symbol(), "syrupUSDG");
        Market memory m = d.morpho.market(market(syrup).id);
        assertGt(m.lastUpdate, 0, "Morpho market created");
        assertEq(m.totalSupplyAssets, 10_000_000e6, "seed USDG supplied");
        assertLe(d.marketMaker.deviationBps(market(syrup).poolIndex), 1, "pool at the oracle price");
        assertTrue(market(syrup).feed.isUpdater(keeper), "keeper updates the new feed");
        assertTrue(market(syrup).token.isMinter(address(d.marketMaker)));
        assertFalse(market(NVDA).feed.isUpdater(keeper), "launch feeds untouched");
    }

    function test_skipsMarketsAlreadyDeployed() public {
        Deployment memory dm = d;
        assertEq(addMarkets(dm, address(this), keeper, allCollaterals(120_000e8, 180e8, 400e8)), 0);
        assertEq(dm.markets.length, d.markets.length);
    }

    function test_mirrorsMainnetMarket() public view {
        // Mainnet's syrupUSDG/USDG market: 6-decimal token, 91.5% LLTV, priced by an 18-decimal exchange-rate feed;
        // its deepest pool is v4 0.08% / tick spacing 5.
        assertEq(market(syrup).token.decimals(), 6);
        assertEq(market(syrup).feed.decimals(), 18);
        assertEq(market(syrup).feed.description(), "syrupUSDG / USDG Exchange Rate");
        assertEq(market(syrup).params.lltv, 0.915e18);
        assertEq(market(syrup).poolKey.fee, 800);
        assertEq(market(syrup).poolKey.tickSpacing, 5);
        assertEq(market(syrup).token.faucetAmount(), 10_000e6);
    }

    /* ORACLE */

    function test_oraclePriceIsTheExchangeRate() public view {
        // USDG = 1, no quote feed: 1 syrupUSDG (6 dec) = 1.014482851852623049 USDG (6 dec), scaled 1e36.
        assertEq(IOracle(market(syrup).oracle).price(), uint256(SYRUP_RATE) * 1e18);
    }

    function test_oraclePriceGrowsWithFeed() public {
        uint256 before = IOracle(market(syrup).oracle).price();
        // A year of 5% yield, as the keeper would copy it from mainnet.
        int256 grown = SYRUP_RATE * 105 / 100;
        vm.warp(vm.getBlockTimestamp() + 365 days);
        market(syrup).feed.setAnswer(grown, vm.getBlockTimestamp());
        uint256 afterYear = IOracle(market(syrup).oracle).price();
        assertEq(afterYear, uint256(grown) * 1e18);
        assertApproxEqAbs(afterYear * 1e18 / before, 1.05e18, 1);

        // Priced at NAV in USDG, like mainnet: a USDG / USD wobble doesn't move it.
        d.usdgFeed.setAnswer(0.99e8, vm.getBlockTimestamp());
        assertEq(IOracle(market(syrup).oracle).price(), afterYear);
    }

    /* SEEDING */

    function test_seedUtilization_borrowsTo92Percent() public {
        Deployment memory dm = d;
        uint256 borrowed = seedUtilization(dm, dm.markets[syrup], address(this), 9200);
        assertEq(borrowed, 9_200_000e6);
        Market memory m = d.morpho.market(market(syrup).id);
        assertEq(m.totalBorrowAssets * 1e4 / m.totalSupplyAssets, 9200);
        // 10x over-collateralized, far from the 91.5% LLTV.
        Position memory p = pos(syrup, address(this));
        assertApproxEqRel(value(syrup, p.collateral), 10 * borrowed, 1e12);
        // Already there: nothing more to borrow.
        assertEq(seedUtilization(dm, dm.markets[syrup], address(this), 9200), 0);
    }

    /* LOOPS */

    function test_loop8x_opensAndCloses() public {
        uint256 equity = 10_000e6;
        uint256 equityValue = value(syrup, equity);
        openPosition(syrup, equity, 80_000);

        Position memory p = pos(syrup, user);
        assertGt(p.collateral, 80_000e6, "collateral >= 8x equity");
        assertLt(p.collateral, 80_500e6);
        // LTV ~ 7/8 = 87.5%, under the 91.5% LLTV.
        uint256 debt = d.morpho.expectedBorrowAssets(market(syrup).params, user);
        assertApproxEqRel(debt * 1e18 / value(syrup, p.collateral), 0.875e18, 0.01e18);
        assertEq(d.usdg.balanceOf(address(d.generalAdapter1)), 0);

        vm.warp(vm.getBlockTimestamp() + 7 days);
        debt = d.morpho.expectedBorrowAssets(market(syrup).params, user);
        Call[] memory bundle = SkateBundles.deleverage(
            ctx(syrup, user), p.borrowShares, type(uint256).max, SkateBundles.Bounds(debt, 0), false
        );
        vm.prank(user);
        d.bundler3.multicall(bundle);

        assertEq(pos(syrup, user).collateral, 0);
        assertEq(pos(syrup, user).borrowShares, 0);
        // Two 0.08% swaps on ~8x of equity cost ~1.2% of it; a week of interest on a nearly idle market is ~0.1%.
        uint256 back = d.usdg.balanceOf(user);
        assertLt(back, equityValue);
        assertApproxEqRel(back, equityValue, 0.02e18);
    }

    function test_open12x_revertsAtLltv() public {
        // Max leverage at 91.5% LLTV is 1/(1-0.915) = 11.8x.
        (uint256 borrowAssets, SkateBundles.Bounds memory b) = openParams(syrup, 5_000e6, 120_000);
        Call[] memory bundle = SkateBundles.open(ctx(syrup, user), 5_000e6, borrowAssets, b);
        vm.prank(user);
        vm.expectRevert(bytes("insufficient collateral"));
        d.bundler3.multicall(bundle);
    }

    function test_poolDepth_100kMovesPriceUnderTenthOfAPercent() public {
        // Mainnet's syrupUSDG/USDG pool moves ~0.06% per $100k; the testnet pool should be as deep.
        poolSwap(attacker, syrup, address(d.usdg), 100_000e6);
        assertLe(d.marketMaker.deviationBps(market(syrup).poolIndex), 7);
    }
}
