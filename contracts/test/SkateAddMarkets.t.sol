// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Call} from "../lib/bundler3/src/interfaces/IBundler3.sol";
import {IMorpho, Market, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";

import {SkateAccount, Swap} from "../src/SkateAccount.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";
import {SkateVaultRouter} from "../src/SkateVaultRouter.sol";
import {SkateMockSparkVault} from "../src/mocks/SkateMockSparkVault.sol";
import {SkateBundles} from "./SkateBundles.sol";
import {SkateTestBase} from "./SkateLeverage.t.sol";

/// @dev The parts of MorphoChainlinkOracleV2 that show its shape.
interface IOracleShape {
    function BASE_VAULT() external view returns (address);
    function BASE_VAULT_CONVERSION_SAMPLE() external view returns (uint256);
    function BASE_FEED_1() external view returns (address);
    function QUOTE_FEED_1() external view returns (address);
    function SCALE_FACTOR() external view returns (uint256);
}

/// @notice The markets script/AddMarkets.s.sol adds to the live testnet, added the same way (`addMarkets`) to a
/// launch-day system: syrupUSDG (a feed and a pool, now retired) and spUSDG (Earn's market: a Spark vault, entered and
/// exited through the vault router), each looped end to end.
contract SkateAddMarketsTest is SkateTestBase {
    using MorphoBalancesLib for IMorpho;

    address internal keeper = makeAddr("keeper");
    uint256 internal launchMarkets;
    uint256 internal syrup;
    uint256 internal sp;
    SkateMockSparkVault internal vault;
    SkateVaultRouter internal router;
    address internal acct;

    /// @dev Mainnet's syrupUSDG / USDG Chainlink answer on 2026-10-12 (18 decimals).
    int256 internal constant SYRUP_RATE = 1_014_482_851_852_623_049;
    uint256 internal constant RAY = 1e27;

    function setUp() public {
        vm.warp(1_790_000_000);
        _deploy();
        launchMarkets = d.markets.length;

        Deployment memory dm = d;
        assertEq(addMarkets(dm, address(this), keeper, addedCollaterals()), 2);
        // A new market's fee, like every increase, applies FEE_DELAY after it is set (v9).
        vm.warp(vm.getBlockTimestamp() + d.accountFactory.FEE_DELAY());
        for (uint256 i = launchMarkets; i < dm.markets.length; ++i) d.markets.push(dm.markets[i]);
        d.vaultRouter = dm.vaultRouter;
        syrup = launchMarkets;
        sp = launchMarkets + 1;
        vault = SkateMockSparkVault(address(market(sp).token));
        router = d.vaultRouter;
        acct = d.accountFactory.accountOf(user);

        vm.startPrank(user);
        d.usdg.faucet(); // 10,000 USDG
        d.usdg.approve(acct, type(uint256).max);
        vm.stopPrank();
    }

    /* ADDING */

    function test_addsSeededMarkets() public view {
        assertEq(d.markets.length, launchMarkets + 2);
        assertEq(market(syrup).token.symbol(), "syrupUSDG");
        assertEq(market(sp).token.symbol(), "spUSDG");
        for (uint256 i = syrup; i <= sp; ++i) {
            Market memory m = d.morpho.market(market(i).id);
            assertGt(m.lastUpdate, 0, "Morpho market created");
            assertEq(m.totalSupplyAssets, 10_000_000e6, "seed USDG supplied");
        }
        // syrupUSDG: a feed the keeper updates, and a pool at the oracle price.
        assertFalse(market(syrup).vault);
        assertTrue(market(syrup).feed.isUpdater(keeper), "keeper updates the new feed");
        assertLe(d.marketMaker.deviationBps(market(syrup).poolIndex), 1, "pool at the oracle price");
        assertFalse(market(NVDA).feed.isUpdater(keeper), "launch feeds untouched");
        // spUSDG: a vault whose rate the keeper sets, which mints its yield's USDG, with no feed and no pool.
        assertTrue(market(sp).vault);
        assertEq(address(market(sp).feed), address(0));
        assertEq(market(sp).poolKey.tickSpacing, 0, "no pool");
        assertTrue(vault.isSetter(keeper));
        assertTrue(d.usdg.isMinter(address(vault)));
        assertNotEq(address(router), address(0), "vault router deployed");
        assertTrue(d.accountFactory.isRouter(address(router)), "and allowed");
    }

    function test_skipsMarketsAlreadyDeployed() public {
        Deployment memory dm = d;
        assertEq(addMarkets(dm, address(this), keeper, allCollaterals(120_000e8, 180e8, 400e8)), 0);
        assertEq(dm.markets.length, d.markets.length);
        assertEq(address(dm.vaultRouter), address(router), "router reused");
    }

    function test_mirrorsMainnetMarkets() public view {
        // Mainnet's syrupUSDG/USDG market: 6-decimal token, 91.5% LLTV, priced by an 18-decimal exchange-rate feed;
        // its deepest pool is v4 0.08% / tick spacing 5.
        assertEq(market(syrup).token.decimals(), 6);
        assertEq(market(syrup).feed.decimals(), 18);
        assertEq(market(syrup).feed.description(), "syrupUSDG / USDG Exchange Rate");
        assertEq(market(syrup).params.lltv, 0.915e18);
        assertEq(market(syrup).poolKey.fee, 800);
        assertEq(market(syrup).poolKey.tickSpacing, 5);
        assertEq(market(syrup).token.faucetAmount(), 10_000e6);

        // Mainnet's spUSDG/USDG market (0x0309…4114): Spark's vault, 6 decimals, 91.5% LLTV, at Spark's 3.80%, and an
        // oracle like mainnet's 0xe694…1574: BASE_VAULT, a 1e8-share sample, no feeds, scale 1e28.
        assertEq(vault.name(), "Spark Savings USDG (skate9 testnet)");
        assertEq(vault.decimals(), 6);
        assertEq(vault.asset(), address(d.usdg));
        assertEq(vault.vsr(), SPUSDG_VSR);
        assertEq(market(sp).params.lltv, 0.915e18);
        IOracleShape o = IOracleShape(market(sp).oracle);
        assertEq(o.BASE_VAULT(), address(vault));
        assertEq(o.BASE_VAULT_CONVERSION_SAMPLE(), 1e8);
        assertEq(o.BASE_FEED_1(), address(0));
        assertEq(o.QUOTE_FEED_1(), address(0));
        assertEq(o.SCALE_FACTOR(), 1e28);
    }

    /* ACCOUNT FACTORY */

    function test_listsSpUsdgForEarn() public view {
        SkateAccountFactory f = d.accountFactory;
        assertTrue(f.isListed(market(sp).id));
        assertEq(f.feeBps(market(sp).id), EARN_FEE_BPS);
        SkateAccountFactory.Guard memory g = f.guardOf(market(sp).id);
        assertEq(g.maxAge[0] | g.maxAge[1] | g.maxAge[2] | g.maxAge[3], 0, "a vault price has no age");
        assertEq(g.poolId, bytes32(0), "no pool");
        assertEq(g.maxPremiumBps, YIELD_PREMIUM_BPS);
        assertNotEq(f.preLiquidationOf(market(sp).id), address(0), "gentle trims");
        assertEq(f.checkOpen(market(sp).params), YIELD_PREMIUM_BPS);
        // The router passes the account's route check both ways.
        f.checkRoute(address(router), address(0), true, address(d.usdg), address(vault));
        f.checkRoute(address(router), address(0), true, address(vault), address(d.usdg));
    }

    function test_retireMarkets_delistsSyrupUsdgOnly() public {
        // Listed like any market until it is retired, so a new account version can still take its loops in.
        SkateAccountFactory f = d.accountFactory;
        assertTrue(f.isListed(market(syrup).id));
        Deployment memory dm = d;
        assertEq(retireMarkets(dm), 1);

        // Then closed to new loops, its fee, guard and trims kept so open ones can still be reduced and closed.
        assertFalse(f.isListed(market(syrup).id));
        assertEq(f.feeBps(market(syrup).id), EARN_FEE_BPS, "fee kept");
        assertEq(f.guardOf(market(syrup).id).poolId, PoolId.unwrap(PoolIdLibrary.toId(market(syrup).poolKey)));
        assertNotEq(f.preLiquidationOf(market(syrup).id), address(0));
        vm.expectRevert(SkateAccountFactory.MarketNotListed.selector);
        f.checkOpen(market(syrup).params);
        assertTrue(f.isListed(market(sp).id), "spUSDG untouched");
        assertTrue(f.isListed(market(NVDA).id), "longs untouched");
        assertEq(retireMarkets(dm), 0, "nothing left to retire");
    }

    /* ORACLE */

    function test_oraclePriceIsTheExchangeRate() public view {
        // USDG = 1, no quote feed: 1 token (6 dec) = the rate in USDG (6 dec), scaled 1e36.
        assertEq(IOracle(market(syrup).oracle).price(), uint256(SYRUP_RATE) * 1e18);
        assertEq(IOracle(market(sp).oracle).price(), vault.convertToAssets(1e8) * 1e28);
    }

    function test_spUsdgPriceGrowsWithTheVault() public {
        uint256 before = IOracle(market(sp).oracle).price();
        vm.warp(vm.getBlockTimestamp() + 365 days);
        uint256 afterYear = IOracle(market(sp).oracle).price();
        assertApproxEqRel(afterYear * 1e18 / before, 1.038e18, 1e12, "Spark's 3.80%");
        // Priced at NAV in USDG, like mainnet: a USDG / USD wobble doesn't move it.
        d.usdgFeed.setAnswer(0.99e8, vm.getBlockTimestamp());
        assertEq(IOracle(market(sp).oracle).price(), afterYear);
    }

    /* SEEDING */

    function test_seedUtilization_borrowsTo92Percent() public {
        Deployment memory dm = d;
        uint256 borrowed = seedUtilization(dm, dm.markets[sp], address(this), 9200);
        assertEq(borrowed, 9_200_000e6);
        Market memory m = d.morpho.market(market(sp).id);
        assertEq(m.totalBorrowAssets * 1e4 / m.totalSupplyAssets, 9200);
        // 10x over-collateralized with vault shares bought with minted USDG, far from the 91.5% LLTV.
        Position memory p = pos(sp, address(this));
        assertApproxEqRel(value(sp, p.collateral), 10 * borrowed, 1e12);
        assertGe(d.usdg.balanceOf(address(vault)), 10 * borrowed, "shares are backed");
        // Already there: nothing more to borrow.
        assertEq(seedUtilization(dm, dm.markets[sp], address(this), 9200), 0);
    }

    /* LOOPS */

    /// @dev A 5x spUSDG loop from 2,000 USDG through the user's skate9 account: borrow 8,000 USDG, deposit all of it
    /// (less skate9's 1 bp) into the vault through the router, and supply the shares.
    function _openLoop() internal returns (uint256 shares) {
        uint256 equity = 2_000e6;
        uint256 borrow = 8_000e6;
        uint256 swapIn = equity + borrow - (equity + borrow) * EARN_FEE_BPS / 10_000;
        uint256 expected = vault.previewDeposit(swapIn);
        SkateAccount.OpenParams memory p = SkateAccount.OpenParams({
            market: market(sp).params,
            depositCollateral: 0,
            depositLoan: equity,
            borrowAssets: borrow,
            minCollateralOut: expected,
            maxOracleDeviationBps: 10,
            deadline: block.timestamp + DEADLINE,
            maxFeeBps: 100,
            maxLtv: 1e18,
            swap: Swap({
                target: address(router),
                spender: address(0),
                prefund: true,
                data: abi.encodeCall(SkateVaultRouter.deposit, (IERC4626(address(vault)), acct, swapIn, expected))
            })
        });
        vm.prank(user);
        d.accountFactory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        shares = pos(sp, acct).collateral;
        assertEq(shares, expected, "every share the vault gave");
    }

    function test_loop5x_opensAndClosesThroughTheVault() public {
        uint256 shares = _openLoop();
        uint256 debt = d.morpho.expectedBorrowAssets(market(sp).params, acct);
        assertEq(debt, 8_000e6);
        // LTV ~ 4/5 = 80%, under the 91.5% LLTV.
        assertApproxEqRel(debt * 1e18 / value(sp, shares), 0.8e18, 0.001e18);
        assertEq(d.usdg.balanceOf(address(router)), 0);

        // A month later, close: redeem every share through the router, repay, and get the rest back in USDG.
        vm.warp(block.timestamp + 30 days);
        debt = d.morpho.expectedBorrowAssets(market(sp).params, acct);
        SkateAccount.ReduceParams memory r = SkateAccount.ReduceParams({
            market: market(sp).params,
            repayShares: type(uint256).max,
            collateralToSell: type(uint256).max,
            minLoanOut: debt,
            maxOracleDeviationBps: 10,
            withdrawRest: false,
            deadline: block.timestamp + DEADLINE,
            swap: Swap({
                target: address(router),
                spender: address(0),
                prefund: true,
                data: abi.encodeCall(SkateVaultRouter.redeem, (IERC4626(address(vault)), acct, shares, debt))
            })
        });
        uint256 before = d.usdg.balanceOf(user);
        vm.prank(user);
        SkateAccount(acct).reduce(r);

        assertEq(pos(sp, acct).collateral, 0);
        assertEq(pos(sp, acct).borrowShares, 0);
        assertEq(vault.balanceOf(address(router)), 0);
        // A month of 3.8% on 10k (~31 USDG) less the nearly idle market's interest on 8k and two 1 bp fees: the
        // spread, with no pool fee or price impact either way.
        uint256 back = d.usdg.balanceOf(user) - before;
        assertGt(back, 2_020e6);
        assertLt(back, 2_031e6);
    }

    function test_open12x_revertsAtLltv() public {
        // Max leverage at 91.5% LLTV is 1/(1-0.915) = 11.8x: 12x from 2,000 USDG needs 22,000 borrowed.
        uint256 swapIn = 24_000e6 - 24_000e6 * EARN_FEE_BPS / 10_000;
        uint256 expected = vault.previewDeposit(swapIn);
        SkateAccount.OpenParams memory p = SkateAccount.OpenParams({
            market: market(sp).params,
            depositCollateral: 0,
            depositLoan: 2_000e6,
            borrowAssets: 22_000e6,
            minCollateralOut: expected,
            maxOracleDeviationBps: 10,
            deadline: block.timestamp + DEADLINE,
            maxFeeBps: 100,
            maxLtv: 1e18,
            swap: Swap({
                target: address(router),
                spender: address(0),
                prefund: true,
                data: abi.encodeCall(SkateVaultRouter.deposit, (IERC4626(address(vault)), acct, swapIn, expected))
            })
        });
        vm.prank(user);
        vm.expectRevert(bytes("insufficient collateral"));
        d.accountFactory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    function test_syrupLoop8x_stillOpensAndClosesThroughItsPool() public {
        // The retired market's bundles still work for wallets that hold it (the Bundler3 path).
        vm.startPrank(user);
        market(syrup).token.faucet();
        market(syrup).token.approve(address(d.generalAdapter1), type(uint256).max);
        vm.stopPrank();
        uint256 equity = 10_000e6;
        openPosition(syrup, equity, 80_000);
        Position memory p = pos(syrup, user);
        assertGt(p.collateral, 80_000e6);

        uint256 debt = d.morpho.expectedBorrowAssets(market(syrup).params, user);
        Call[] memory bundle = SkateBundles.deleverage(
            ctx(syrup, user), p.borrowShares, type(uint256).max, SkateBundles.Bounds(debt, 0), false
        );
        vm.prank(user);
        d.bundler3.multicall(bundle);
        assertEq(pos(syrup, user).collateral, 0);
        assertEq(pos(syrup, user).borrowShares, 0);
    }

    function test_poolDepth_100kMovesSyrupUnderTenthOfAPercent() public {
        // Mainnet's syrupUSDG/USDG pool moves ~0.06% per $100k; the testnet pool should be as deep.
        poolSwap(attacker, syrup, address(d.usdg), 100_000e6);
        assertLe(d.marketMaker.deviationBps(market(syrup).poolIndex), 7);
    }
}
