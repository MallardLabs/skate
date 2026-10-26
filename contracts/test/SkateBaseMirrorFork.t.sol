// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IMorpho, MarketParams, Market, Id, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";

import {SkateAccount, Swap} from "../src/SkateAccount.sol";
import {SkateMirrorIrm} from "../src/mocks/SkateMirrorIrm.sol";
import {SkateFaucet} from "../src/mocks/SkateFaucet.sol";
import {SkateMirrorRouter} from "../src/mocks/SkateMirrorRouter.sol";
import {SkateTestBase} from "./SkateLeverage.t.sol";
import {SkateBundles} from "./SkateBundles.sol";
import {BaseMirror} from "../script/BaseMirror.sol";

interface IB20View {
    function policyId(bytes32 scope) external view returns (uint64);
    function multiplier() external view returns (uint256);
    function hasRole(bytes32 role, address account) external view returns (bool);
}

/// @notice Runs the Base mirror deploy on a Base Sepolia fork, reading Base mainnet live, then trades through it: B20
/// stock tokens, the mirror IRM, the official v4 PoolManager with UniversalRouter 2.1.1, and a skate9 account.
/// @dev Skipped unless BASE_SEPOLIA_RPC_URL is set (BASE_RPC_URL, Base mainnet, defaults to https://mainnet.base.org):
///   BASE_SEPOLIA_RPC_URL=https://sepolia.base.org forge test --match-contract SkateBaseMirrorFork
contract SkateBaseMirrorForkTest is SkateTestBase, BaseMirror {
    using MorphoBalancesLib for IMorpho;

    uint256 internal constant NVDAC = 0;

    address internal keeper = makeAddr("keeper");
    SkateMirrorIrm internal irm;
    SkateFaucet internal faucet;
    SkateMirrorRouter internal router;
    uint64 internal policy;

    function setUp() public {
        string memory rpc = vm.envOr("BASE_SEPOLIA_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc);
        (Deployment memory dm, Mirror memory xm) = deployBaseMirror(address(this), keeper, baseMirrorMarkets());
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
        irm = xm.irm;
        faucet = xm.faucet;
        router = xm.router;
        policy = xm.policyId;
    }

    function test_baseMirror_copiesMainnetMarkets() public {
        MirrorMarket[] memory ms = baseMirrorMarkets();
        for (uint256 i; i < ms.length; ++i) {
            MarketParams memory main = _mainnetParams(ms[i].mainnetId);
            Market memory mk = _mainnetMarket(ms[i].mainnetId);
            MarketParams memory mp = market(i).params;
            assertEq(mp.lltv, main.lltv, ms[i].symbol);
            assertEq(mp.irm, address(irm));
            assertEq(market(i).token.decimals(), ms[i].decimals);
            // Same feed answer, same scale: the testnet oracle prices the collateral as mainnet's does (a round may
            // land between the two reads).
            uint256 mainPrice = abi.decode(_mainnetCall(main.oracle, abi.encodeCall(IOracle.price, ())), (uint256));
            assertApproxEqRel(IOracle(mp.oracle).price(), mainPrice, 0.01e18, ms[i].symbol);
            assertApproxEqAbs(d.morpho.expectedSupplyAssets(mp, keeper), mk.totalSupplyAssets, 2, ms[i].symbol);
            // AdaptiveCurveIrm's view rate moves with the time since the market's last update.
            assertApproxEqRel(irm.rateOf(market(i).id), _mainnetRate(main, mk), 0.02e18, ms[i].symbol);
            assertTrue(d.accountFactory.isListed(market(i).id));
        }
    }

    function test_baseMirror_stocksAreB20OnABlocklist() public {
        MirrorMarket[] memory ms = baseMirrorMarkets();
        for (uint256 i; i < ms.length; ++i) {
            if (!ms[i].b20) continue;
            IB20View t = IB20View(address(market(i).token));
            assertEq(t.policyId(keccak256("TRANSFER_RECEIVER_POLICY")), policy, ms[i].symbol);
            assertEq(t.policyId(keccak256("TRANSFER_EXECUTOR_POLICY")), policy, ms[i].symbol);
            assertEq(t.multiplier(), _mainnetMultiplier(ms[i].mainnetToken), ms[i].symbol);
            assertTrue(t.hasRole(keccak256("MINT_ROLE"), address(faucet)));
            assertTrue(t.hasRole(keccak256("OPERATOR_ROLE"), keeper));
        }
    }

    function test_baseMirror_faucetHandsOutStocksAndUsdc() public {
        vm.startPrank(user);
        faucet.faucet(address(market(NVDAC).token));
        faucet.faucet(address(d.usdg));
        vm.stopPrank();
        assertEq(market(NVDAC).token.balanceOf(user), 12e8);
        assertEq(d.usdg.balanceOf(user), 10_000e6);
    }

    function test_baseMirror_keeperBorrowsAndSetsRates() public {
        MarketParams memory mp = market(NVDAC).params;
        uint256 supply = d.morpho.expectedSupplyAssets(mp, keeper);
        vm.prank(keeper);
        d.morpho.borrow(mp, supply / 2, 0, keeper, keeper);

        MarketParams[] memory one = new MarketParams[](1);
        uint256[] memory rate = new uint256[](1);
        one[0] = mp;
        rate[0] = uint256(0.1e18) / 365 days;
        vm.prank(keeper);
        irm.setRates(one, rate);
        uint256 debt = d.morpho.expectedBorrowAssets(mp, keeper);
        skip(365 days);
        // 10% a year, compounded continuously by Morpho's Taylor expansion: ~10.5%.
        assertApproxEqRel(d.morpho.expectedBorrowAssets(mp, keeper), debt * 1105 / 1000, 0.002e18);

        rate[0] = irm.MAX_RATE() + 1;
        vm.prank(keeper);
        vm.expectRevert(SkateMirrorIrm.RateTooHigh.selector);
        irm.setRates(one, rate);
    }

    /// @dev A 2x NVDAc long through a skate9 account and back: B20 transfers into and out of Morpho, the pool and the
    /// account, at mainnet's LLTV and with mainnet's borrowable USDC.
    function test_baseMirror_openAndCloseThroughAnAccount() public {
        SkateMockTokenLike nvdac = SkateMockTokenLike(address(market(NVDAC).token));
        address acct = d.accountFactory.accountOf(user);
        vm.startPrank(user);
        faucet.faucet(address(nvdac));
        nvdac.approve(acct, type(uint256).max);
        d.usdg.approve(acct, type(uint256).max);
        vm.stopPrank();

        uint256 equity = 4e8;
        uint256 minOut = equity; // 2x: buy as much again
        uint256 borrowAssets = quoteIn(NVDAC, address(d.usdg), minOut) * 10_050 / 10_000;
        MarketParams memory mp = market(NVDAC).params;
        SkateAccount.OpenParams memory p = SkateAccount.OpenParams({
            market: mp,
            depositCollateral: equity,
            depositLoan: 0,
            borrowAssets: borrowAssets,
            minCollateralOut: minOut,
            maxOracleDeviationBps: 150,
            deadline: block.timestamp + DEADLINE,
            maxFeeBps: 100,
            maxLtv: 1e18,
            swap: _urSwap(address(d.usdg), acct)
        });
        vm.prank(user);
        d.accountFactory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        Position memory pos_ = d.morpho.position(market(NVDAC).id, acct);
        assertGe(pos_.collateral, equity + minOut);

        uint256 debt = d.morpho.expectedBorrowAssets(mp, acct);
        SkateAccount.ReduceParams memory r = SkateAccount.ReduceParams({
            market: mp,
            repayShares: type(uint256).max,
            collateralToSell: quoteIn(NVDAC, address(nvdac), debt) * 10_050 / 10_000,
            minLoanOut: debt,
            maxOracleDeviationBps: 150,
            withdrawRest: true,
            deadline: block.timestamp + DEADLINE,
            swap: _urSwap(address(nvdac), acct)
        });
        vm.prank(user);
        SkateAccount(acct).reduce(r);
        assertEq(d.morpho.position(market(NVDAC).id, acct).borrowShares, 0);
        // Back to about the equity: the round trip pays two pool fees and price impact on $900 of NVDAc.
        assertApproxEqRel(nvdac.balanceOf(user), 12e8, 0.01e18);
    }

    /// @dev The same long through the mirror router, as an aggregator: the account approves exactly what it sells and
    /// the router fills at the quote (here the deploy's starting one, at the oracle price).
    function test_baseMirror_openAndCloseThroughTheRouter() public {
        SkateMockTokenLike nvdac = SkateMockTokenLike(address(market(NVDAC).token));
        address acct = d.accountFactory.accountOf(user);
        assertTrue(d.accountFactory.isRouter(address(router)) && d.accountFactory.isSpender(address(router)));
        vm.startPrank(user);
        faucet.faucet(address(nvdac));
        nvdac.approve(acct, type(uint256).max);
        vm.stopPrank();

        uint256 equity = 4e8;
        uint256 borrowAssets = router.quoteIn(address(d.usdg), address(nvdac), equity) * 10_050 / 10_000;
        MarketParams memory mp = market(NVDAC).params;
        SkateAccount.OpenParams memory p = SkateAccount.OpenParams({
            market: mp,
            depositCollateral: equity,
            depositLoan: 0,
            borrowAssets: borrowAssets,
            minCollateralOut: equity,
            maxOracleDeviationBps: 150,
            deadline: block.timestamp + DEADLINE,
            maxFeeBps: 100,
            maxLtv: 1e18,
            swap: _routerSwap(address(d.usdg), address(nvdac), borrowAssets, equity, acct)
        });
        vm.prank(user);
        d.accountFactory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        assertGe(d.morpho.position(market(NVDAC).id, acct).collateral, 2 * equity);
        // The router keeps what it took and the account left it no allowance.
        assertEq(d.usdg.allowance(acct, address(router)), 0);

        uint256 debt = d.morpho.expectedBorrowAssets(mp, acct);
        uint256 sell = router.quoteIn(address(nvdac), address(d.usdg), debt) * 10_050 / 10_000;
        SkateAccount.ReduceParams memory r = SkateAccount.ReduceParams({
            market: mp,
            repayShares: type(uint256).max,
            collateralToSell: sell,
            minLoanOut: debt,
            maxOracleDeviationBps: 150,
            withdrawRest: true,
            deadline: block.timestamp + DEADLINE,
            swap: _routerSwap(address(nvdac), address(d.usdg), sell, debt, acct)
        });
        vm.prank(user);
        SkateAccount(acct).reduce(r);
        assertEq(d.morpho.position(market(NVDAC).id, acct).borrowShares, 0);
        assertApproxEqRel(nvdac.balanceOf(user), 12e8, 0.01e18);
    }

    function _routerSwap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, address recipient)
        internal
        view
        returns (Swap memory)
    {
        return Swap({
            target: address(router),
            spender: address(router),
            prefund: false,
            data: abi.encodeCall(
                SkateMirrorRouter.swap, (tokenIn, tokenOut, amountIn, minOut, 1, recipient, block.timestamp + DEADLINE)
            )
        });
    }

    function _urSwap(address tokenIn, address recipient) internal view returns (Swap memory) {
        return Swap({
            target: d.uniswap.universalRouter,
            spender: address(0),
            prefund: true,
            data: SkateBundles.swapCalldata(
                market(NVDAC).poolKey, tokenIn, SkateBundles.Bounds(0, 0), recipient, block.timestamp
            )
        });
    }
}

interface SkateMockTokenLike {
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}
