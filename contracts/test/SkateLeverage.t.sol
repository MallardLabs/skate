// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";

import {Call} from "../lib/bundler3/src/interfaces/IBundler3.sol";
import {IMorpho, MarketParams, Id, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";

import {SkateSystem} from "../script/SkateSystem.sol";
import {SkateBundles} from "./SkateBundles.sol";
import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";

contract SkateLeverageTest is Test, SkateSystem {
    using MorphoBalancesLib for IMorpho;

    Deployment internal d;
    address internal user = makeAddr("user");
    address internal attacker = makeAddr("attacker");

    // Index of NVDA in defaultCollaterals.
    uint256 internal constant NVDA = 1;

    function setUp() public {
        vm.warp(1_790_000_000);
        // Memory structs with dynamic arrays can't be assigned to storage directly, so copy field by field.
        Deployment memory dm = deploySkate(address(this), defaultCollaterals(120_000e8, 180e8, 400e8));
        _store(dm);

        vm.startPrank(user);
        market(NVDA).token.faucet(); // 50 NVDA
        market(NVDA).token.approve(address(d.generalAdapter1), type(uint256).max);
        d.morpho.setAuthorization(address(d.generalAdapter1), true);
        vm.stopPrank();
    }

    /* HELPERS */

    function _store(Deployment memory dm) internal {
        d.morpho = dm.morpho;
        d.irm = dm.irm;
        d.bundler3 = dm.bundler3;
        d.generalAdapter1 = dm.generalAdapter1;
        d.wNative = dm.wNative;
        d.oracleFactory = dm.oracleFactory;
        d.swapper = dm.swapper;
        d.usdg = dm.usdg;
        d.usdgFeed = dm.usdgFeed;
        delete d.markets;
        for (uint256 i; i < dm.markets.length; ++i) d.markets.push(dm.markets[i]);
    }

    function market(uint256 i) internal view returns (MarketDeployment storage) {
        return d.markets[i];
    }

    function ctx(uint256 i, address who) internal view returns (SkateBundles.Ctx memory) {
        return SkateBundles.Ctx({
            adapter: address(d.generalAdapter1),
            swapper: address(d.swapper),
            market: market(i).params,
            user: who
        });
    }

    function pos(uint256 i, address who) internal view returns (Position memory) {
        return d.morpho.position(market(i).id, who);
    }

    /// @dev Mirrors the SDK: borrow enough USDG to buy equity*(L-1) collateral, with a 0.5% buffer.
    function openParams(uint256 i, uint256 equity, uint256 leverageBps)
        internal
        view
        returns (uint256 borrowAssets, uint256 minOut)
    {
        minOut = equity * (leverageBps - 10_000) / 10_000;
        uint256 needed = d.swapper.quoteIn(address(d.usdg), address(market(i).token), minOut);
        borrowAssets = needed * 10_050 / 10_000;
    }

    function openPosition(uint256 i, uint256 equity, uint256 leverageBps) internal {
        (uint256 borrowAssets, uint256 minOut) = openParams(i, equity, leverageBps);
        Call[] memory bundle = SkateBundles.open(ctx(i, user), equity, borrowAssets, minOut);
        vm.prank(user);
        d.bundler3.multicall(bundle);
    }

    /* TESTS */

    function test_oraclePriceScaling() public view {
        // 1 NVDA (18 dec) = 180 USDG (6 dec): price = 180 * 1e36 * 1e6 / 1e18.
        assertEq(IOracle(market(NVDA).oracle).price(), 180 * 1e36 * 1e6 / 1e18);
    }

    function test_open3x_singleTransaction() public {
        uint256 equity = 10e18;
        (uint256 borrowAssets, uint256 minOut) = openParams(NVDA, equity, 30_000);
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, user), equity, borrowAssets, minOut);

        vm.prank(user);
        d.bundler3.multicall(bundle);

        Position memory p = pos(NVDA, user);
        // The swap surplus from the 0.5% buffer is re-supplied, so collateral lands just above 3x equity.
        assertGt(p.collateral, 30e18, "collateral >= 3x equity");
        assertLt(p.collateral, 30.2e18);
        assertApproxEqAbs(d.morpho.expectedBorrowAssets(market(NVDA).params, user), borrowAssets, 1);

        // Wallet keeps the untouched 40 NVDA; nothing is left in the adapter or bundler.
        assertEq(market(NVDA).token.balanceOf(user), 40e18);
        assertEq(market(NVDA).token.balanceOf(address(d.generalAdapter1)), 0);
        assertEq(d.usdg.balanceOf(address(d.generalAdapter1)), 0);
        assertEq(d.usdg.balanceOf(address(d.bundler3)), 0);

        // Effective LTV ~ 2/3, under the 77% LLTV.
        uint256 debtValue = d.morpho.expectedBorrowAssets(market(NVDA).params, user);
        uint256 collValue = p.collateral * 180 / 1e12; // USDG units
        assertApproxEqRel(debtValue * 1e18 / collValue, 0.667e18, 0.01e18);
    }

    function test_openBeyondLltv_reverts() public {
        // Max leverage at 77% LLTV is 1/(1-0.77) = 4.35x. 5x must fail Morpho's health check on borrow.
        (uint256 borrowAssets, uint256 minOut) = openParams(NVDA, 10e18, 50_000);
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, user), 10e18, borrowAssets, minOut);
        vm.prank(user);
        vm.expectRevert(bytes("insufficient collateral"));
        d.bundler3.multicall(bundle);
    }

    function test_increaseLeverage_withoutNewEquity() public {
        openPosition(NVDA, 10e18, 20_000); // 2x: 20 collateral, ~3600 debt
        (uint256 borrowAssets, uint256 minOut) = openParams(NVDA, 10e18, 30_000); // add another 1x of equity
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, user), 0, borrowAssets, minOut);
        vm.prank(user);
        d.bundler3.multicall(bundle);
        assertGt(pos(NVDA, user).collateral, 40e18);
    }

    function test_closeToCollateral_afterInterest() public {
        openPosition(NVDA, 10e18, 30_000);
        uint256 walletBefore = market(NVDA).token.balanceOf(user);

        vm.warp(vm.getBlockTimestamp() + 30 days);
        // Feed published recently so the swapper charges the normal fee.
        market(NVDA).feed.setAnswer(180e8, vm.getBlockTimestamp());
        d.usdgFeed.setAnswer(1e8, vm.getBlockTimestamp());

        MarketParams memory mp = market(NVDA).params;
        uint256 debt = d.morpho.expectedBorrowAssets(mp, user);
        uint256 sell = d.swapper.quoteIn(address(market(NVDA).token), address(d.usdg), debt * 10_020 / 10_000);
        Call[] memory bundle =
            SkateBundles.deleverage(ctx(NVDA, user), pos(NVDA, user).borrowShares, sell, debt, true);

        vm.prank(user);
        d.bundler3.multicall(bundle);

        Position memory p = pos(NVDA, user);
        assertEq(p.borrowShares, 0, "debt cleared");
        assertEq(p.collateral, 0, "collateral withdrawn");
        uint256 got = market(NVDA).token.balanceOf(user) - walletBefore;
        assertApproxEqAbs(got, 30.15e18 - sell, 0.05e18, "remaining collateral returned");
        // ~0.2% buffer of USDG comes back too.
        assertGt(d.usdg.balanceOf(user), 0);
        assertEq(d.usdg.balanceOf(address(d.generalAdapter1)), 0);
    }

    function test_closeToUsdg_sellsEverything() public {
        openPosition(NVDA, 10e18, 30_000);
        MarketParams memory mp = market(NVDA).params;
        uint256 debt = d.morpho.expectedBorrowAssets(mp, user);

        Call[] memory bundle =
            SkateBundles.deleverage(ctx(NVDA, user), pos(NVDA, user).borrowShares, type(uint256).max, debt, false);
        vm.prank(user);
        d.bundler3.multicall(bundle);

        assertEq(pos(NVDA, user).collateral, 0);
        assertEq(pos(NVDA, user).borrowShares, 0);
        // 30 NVDA * 180 = 5400 USDG gross, minus ~3618 debt and 2x 10bps fees ≈ 1772.
        assertApproxEqRel(d.usdg.balanceOf(user), 1790e6, 0.01e18);
    }

    function test_partialDeleverage_3xTo2x() public {
        openPosition(NVDA, 10e18, 30_000);
        Position memory before = pos(NVDA, user);
        // Burn half the borrow shares by selling ~half the debt's worth of collateral.
        uint256 halfShares = before.borrowShares / 2;
        uint256 halfDebt = d.morpho.expectedBorrowAssets(market(NVDA).params, user) / 2;
        uint256 sell = d.swapper.quoteIn(address(market(NVDA).token), address(d.usdg), halfDebt * 10_020 / 10_000);

        Call[] memory bundle = SkateBundles.deleverage(ctx(NVDA, user), halfShares, sell, halfDebt, false);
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
        // Even with the adapter authorized, the borrow lands on the attacker's empty position and fails.
        vm.startPrank(attacker);
        d.morpho.setAuthorization(address(d.generalAdapter1), true);
        vm.expectRevert(bytes("insufficient collateral"));
        d.bundler3.multicall(bundle);
        vm.stopPrank();
    }

    function test_staleFeedAddsSurcharge() public {
        (, uint256 fresh) = d.swapper.quote(address(d.usdg), address(market(NVDA).token), 1000e6);
        assertEq(fresh, 10);
        vm.warp(vm.getBlockTimestamp() + 31 minutes);
        (, uint256 stale) = d.swapper.quote(address(d.usdg), address(market(NVDA).token), 1000e6);
        assertEq(stale, 100);
        assertTrue(d.swapper.isStale(address(market(NVDA).token)));
    }

    function test_faucetAndDirectSwap() public {
        SkateMockToken usdg = d.usdg;
        vm.startPrank(user);
        usdg.faucet();
        usdg.approve(address(d.swapper), 1800e6);
        uint256 out = d.swapper.swap(address(usdg), address(market(NVDA).token), 1800e6, 9.9e18, user);
        vm.stopPrank();
        assertApproxEqRel(out, 9.99e18, 0.0001e18); // 10 NVDA minus 10 bps
    }
}
