// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {IMorpho, MarketParams, Id, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {ActionConstants} from "@uniswap/v4-periphery/src/libraries/ActionConstants.sol";
import {IV4Quoter} from "@uniswap/v4-periphery/src/interfaces/IV4Quoter.sol";
import {Commands} from "../lib/universal-router/contracts/libraries/Commands.sol";

import {SkateAccount} from "../src/SkateAccount.sol";
import {SkateAccountCore, Swap, ChunkParams} from "../src/SkateAccountCore.sol";
import {SkateAccountFactory, IChainlinkOracleLike} from "../src/SkateAccountFactory.sol";
import {SkateBundles} from "./SkateBundles.sol";
import {BaseMainnet} from "../script/BaseMainnet.sol";
import {DeployBaseMainnet} from "../script/DeployBaseMainnet.s.sol";

/// @dev Uniswap v3's QuoterV2 (it reverts internally and catches it, so it isn't a view).
interface IQuoterV2Like {
    function quoteExactInput(bytes memory path, uint256 amountIn)
        external
        returns (uint256 amountOut, uint160[] memory, uint32[] memory, uint256 gasEstimate);
}

interface IFeedRounds {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

/// @dev Base's B20 token interface (base-std v1.0.0 IB20), what the test reads.
interface IB20Policies {
    function policyId(bytes32 scope) external view returns (uint64);
}

/// @notice Runs DeployBaseMainnet's deploy on a Base mainnet fork and trades through it: Base's real Morpho markets,
/// Morpho's PreLiquidationFactory, Uniswap v4's PoolManager for the price guard and UniversalRouter 2.1.1 as the
/// route, with a real TimelockController as the owner. Nothing is sent to Base.
/// @dev Skipped unless BASE_RPC_URL is set. The stock markets are B20 tokens, Base precompiles, so it needs
/// `--network base --hardfork base:beryl` (the hardfork switches the precompiles on):
///   BASE_RPC_URL=https://base-rpc.publicnode.com \
///   forge test --network base --hardfork base:beryl --match-contract SkateBaseMainnetFork -vv
/// BASE_FORK_BLOCK pins another block (FORK_BLOCK by default; Foundry caches its state, so reruns read little).
contract SkateBaseMainnetForkTest is Test, BaseMainnet {
    using MorphoBalancesLib for IMorpho;

    /// @dev 2026-12-09 03:4x UTC, a Wednesday: every feed fresh, the US stock session open.
    uint256 internal constant FORK_BLOCK = 67_985_000;
    /// @dev The SDK refuses a quote more than 1.5% worse than the oracle value (PriceDeviationError).
    uint16 internal constant SDK_DEVIATION_BPS = 150;
    uint256 internal constant DEADLINE = 10 minutes;
    /// @dev Every user and keeper action is sent with this gas limit, as a transaction would be (a Base block holds 40M
    /// on the fork block): what an action burns shows up as its cost rather than exhausting the test.
    uint256 internal constant TX_GAS = 30_000_000;

    IMorpho internal constant MORPHO = IMorpho(BASE_MORPHO);
    IERC20 internal constant USDC = IERC20(BASE_USDC);

    SkateAccountFactory internal factory;
    TimelockController internal timelock;
    address internal guardian = makeAddr("guardian");
    address internal keeper = makeAddr("keeper");
    address internal feeRecipient = makeAddr("feeRecipient");
    address internal user = makeAddr("user");
    address internal trader = makeAddr("trader");
    uint256 internal deployGas;

    /// @dev The timelock's launch batch: accept the factory, then list every market the deploy set up.
    address[] internal targets;
    uint256[] internal values;
    bytes[] internal payloads;

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc, vm.envOr("BASE_FORK_BLOCK", FORK_BLOCK));
        (bool b20,) = GOOGLC.staticcall(abi.encodeWithSignature("decimals()"));
        require(b20, "run with --network base --hardfork base:beryl: the stock tokens are Base's B20 precompiles");

        address[] memory us = new address[](1);
        us[0] = address(this);
        timelock = TimelockController(
            payable(vm.deployCode(
                    "TimelockController.sol:TimelockController", abi.encode(uint256(7 days), us, us, address(0))
                ))
        );

        // The script's runtime holds the factory's creation code, over the contract size limit: etch it.
        DeployBaseMainnet script = DeployBaseMainnet(makeAddr("DeployBaseMainnet"));
        vm.etch(address(script), vm.getDeployedCode("DeployBaseMainnet.s.sol:DeployBaseMainnet"));
        uint256 g = gasleft();
        factory = script.deploy(BaseRoles(address(timelock), guardian, keeper, feeRecipient), false);
        deployGas = g - gasleft();

        // Scheduled at once and run when the fees are in force: the timelock's delay is the fee delay.
        targets.push(address(factory));
        values.push(0);
        payloads.push(abi.encodeCall(SkateAccountFactory.acceptOwnership, ()));
        BaseMarket[] memory ms = listed();
        for (uint256 i; i < ms.length; ++i) {
            targets.push(address(factory));
            values.push(0);
            payloads.push(abi.encodeCall(SkateAccountFactory.setMarket, (params(ms[i]), true, LONG_FEE_BPS)));
        }
        timelock.scheduleBatch(targets, values, payloads, bytes32(0), bytes32(0), 7 days);
    }

    /* DEPLOY */

    function test_deploy_setsUpBaseMarkets() public view {
        console2.log("deploy gas (factory, implementation, moves module, guards, trims)", deployGas);
        assertEq(address(factory.MORPHO()), BASE_MORPHO);
        assertEq(address(factory.POOL_MANAGER()), BASE_POOL_MANAGER);
        assertEq(factory.PRE_LIQUIDATION_FACTORY(), BASE_PRE_LIQUIDATION_FACTORY);
        assertEq(factory.SUCCESSOR_DELAY(), 7 days);
        assertEq(factory.FEE_DELAY(), 7 days);
        assertEq(factory.pendingOwner(), address(timelock));
        assertEq(factory.guardian(), guardian);
        assertEq(factory.keeper(), keeper);
        assertEq(factory.feeRecipient(), feeRecipient);
        assertTrue(factory.isRouter(BASE_UNIVERSAL_ROUTER));
        assertGt(factory.calendarEnd(), vm.getBlockTimestamp() + 180 days);

        BaseMarket[] memory ms = baseMarkets();
        for (uint256 i; i < ms.length; ++i) {
            BaseMarket memory c = ms[i];
            Id id = Id.wrap(c.id);
            if (bytes(c.skip).length > 0) {
                assertEq(factory.guardCount(id), 0, c.key);
                continue;
            }
            MarketParams memory mp = params(c);
            // Set up but not listed, its fee scheduled for FEE_DELAY from now: no trade is fee-free.
            assertFalse(factory.isListed(id), c.key);
            assertEq(factory.feeBps(id), 0, c.key);
            (,, uint16 next, uint40 from,) = factory.marketConfig(id);
            assertEq(next, LONG_FEE_BPS, c.key);
            assertEq(from, vm.getBlockTimestamp() + 7 days, c.key);
            SkateAccountFactory.Guard memory g = factory.guardOf(id);
            assertEq(g.poolId, keccak256(abi.encode(guardPool(c))), c.key);
            assertEq(g.session, isStock(c.key), c.key);
            assertEq(g.maxAge[0], isStock(c.key) ? STOCK_PRICE_AGE : DAILY_PRICE_AGE, c.key);
            // WETH's oracle divides by USDC / USD, the only quote feed among them.
            assertEq(g.maxAge[2], IChainlinkOracleLike(c.oracle).QUOTE_FEED_1() == address(0) ? 0 : DAILY_PRICE_AGE);
            // The trim contract came from Morpho's PreLiquidationFactory and passes the factory's own checks.
            assertTrue(factory.trimmerFor(mp) != address(0), c.key);
        }
    }

    /// @dev The timelock takes the factory and lists the markets one fee delay after the deploy.
    function test_timelockListsOnceFeesAreInForce() public {
        vm.expectRevert();
        timelock.executeBatch(targets, values, payloads, bytes32(0), bytes32(0));
        _launch();
        assertEq(factory.owner(), address(timelock));
        BaseMarket[] memory ms = listed();
        for (uint256 i; i < ms.length; ++i) {
            assertTrue(factory.isListed(Id.wrap(ms[i].id)), ms[i].key);
            assertEq(factory.feeBps(Id.wrap(ms[i].id)), LONG_FEE_BPS, ms[i].key);
            factory.checkOpen{gas: 5_000_000}(params(ms[i]));
        }
    }

    /* ROUND TRIPS: open from USDC, reduce, close to the asset; open from the asset, close to USDC */

    function test_cbBTC_roundTrip() public {
        _launch();
        _roundTrip(market("cbBTC"), 10_000e6, 3);
    }

    function test_WETH_roundTrip() public {
        _launch();
        _roundTrip(market("WETH"), 10_000e6, 3);
    }

    /// @dev 6-decimal collateral, through the guard's v4 pool at a size it can fill within 1.5% (about $180).
    function test_cbXRP_roundTrip() public {
        _launch();
        _roundTrip(market("cbXRP"), 40e6, 2);
    }

    function test_cbETH_roundTrip() public {
        _launch();
        _roundTrip(market("cbETH"), 2_000e6, 3);
    }

    /// @dev A B20 stock token through an account: bought from a v3 pool, supplied to and withdrawn from Morpho, sent
    /// to the owner and the fee recipient, under Coinbase's transfer policies. $589 was borrowable on the fork block.
    function test_GOOGLc_roundTrip() public {
        _launch();
        BaseMarket memory c = market("GOOGLc");
        bytes32[4] memory scopes = [
            keccak256("TRANSFER_SENDER_POLICY"),
            keccak256("TRANSFER_RECEIVER_POLICY"),
            keccak256("TRANSFER_EXECUTOR_POLICY"),
            keccak256("MINT_RECEIVER_POLICY")
        ];
        for (uint256 i; i < 4; ++i) {
            console2.log("GOOGLc policy", i, IB20Policies(GOOGLC).policyId(scopes[i]));
        }
        _roundTrip(c, 100e6, 3);
    }

    /// @dev $75 was borrowable on the fork block: the test lends its own USDC first.
    function test_NVDAc_roundTrip() public {
        _launch();
        BaseMarket memory c = market("NVDAc");
        _lend(c, 5_000e6);
        _roundTrip(c, 500e6, 2);
    }

    /* ORACLE LIMITS */

    /// @dev Someone buys the route's pool up first: the open's own swap then fills more than 1.5% under the oracle value,
    /// and the account refuses it whatever the route's own minimum says (zero here).
    function test_oracleLimit_routePushedAboveOracle() public {
        _launch();
        BaseMarket memory c = market("cbBTC");
        _trade(c.buy, BASE_USDC, 1_000_000e6);
        SkateAccount.OpenParams memory p = _openFromUsdc(c, 10_000e6, 3);
        vm.prank(user);
        vm.expectPartialRevert(SkateAccountCore.TooLittleReceived.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    /// @dev Someone sells the guard's pool more than 3% under the oracle: opens stop (the oracle may be behind the
    /// market), and a position already open still reduces and closes, through the route.
    function test_oracleLimit_guardPoolBelowOracle() public {
        _launch();
        BaseMarket memory c = market("cbBTC");
        MarketParams memory mp = params(c);
        SkateAccount.OpenParams memory p = _openFromUsdc(c, 10_000e6, 3);
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));

        _dumpIntoGuardPool(c, 2e8);
        assertLt(factory.poolPrice(mp, keccak256(abi.encode(guardPool(c)))), IOracle(c.oracle).price() * 97 / 100);
        p = _openFromUsdc(c, 1_000e6, 2);
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));

        _closeToAsset(c);
        assertEq(MORPHO.position(Id.wrap(c.id), _account()).borrowShares, 0);
    }

    /* CHUNK ORDERS */

    /// @dev A cbBTC order in three chunks: the owner's first, then two keeper fills a minute apart.
    function test_chunkOrder_keeperFills() public {
        _launch();
        BaseMarket memory c = market("cbBTC");
        SkateAccount.OpenParams memory first = _openFromUsdc(c, 1_000e6, 3);
        ChunkParams memory rest = ChunkParams({
            depositLoan: 2_000e6,
            borrowAssets: 4_000e6,
            chunks: 2,
            maxOracleDeviationBps: 100,
            minInterval: 60,
            deadline: uint40(vm.getBlockTimestamp() + 1 days),
            maxLtv: 0.7e18
        });
        deal(BASE_USDC, user, USDC.balanceOf(user) + 2_000e6);
        vm.startPrank(user);
        USDC.approve(_account(), type(uint256).max);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        vm.stopPrank();

        address acct = _account();
        for (uint256 i; i < 2; ++i) {
            skip(60);
            _refreshFeeds();
            vm.prank(keeper, keeper);
            uint256 g = gasleft();
            uint256 bought = SkateAccount(acct).fillChunk{gas: TX_GAS}(Id.wrap(c.id), 0, _route(c, true, acct));
            console2.log("cbBTC chunk fill gas", g - gasleft());
            assertGt(bought, 0);
        }
        (Id[] memory live,) = SkateAccount(acct).liveOrders();
        assertEq(live.length, 0);
        _assertEmpty(c, acct);
        assertApproxEqAbs(_ltv(c, acct), 0.667e18, 0.02e18);
    }

    /* WETH AND THE PAUSE PROBE */

    /// @dev The factory probes each collateral for `oraclePaused()`. Base's WETH is WETH9, whose fallback deposits: in
    /// a staticcall that halts and burns everything the probe was handed. Uncapped, that was 63/64 of what the guard
    /// had, and a $10k WETH open needed a 16.05M gas limit against cbBTC's 0.85M. The probe now gets at most
    /// PAUSE_PROBE_GAS, so WETH costs about what cbBTC does.
    function test_WETH_pauseProbeCapped() public {
        _launch();
        uint256 btc = _leastGasToOpen(market("cbBTC"));
        uint256 eth = _leastGasToOpen(market("WETH"));
        console2.log("least gas limit for a $10k 3x open, cbBTC", btc);
        console2.log("least gas limit for a $10k 3x open, WETH", eth);
        assertLt(eth, btc * 2);

        // checkOpen alone, handed 1M gas: on WETH the probe fails at its cap and the check passes.
        uint256 g = gasleft();
        factory.checkOpen{gas: 1_000_000}(params(market("cbBTC")));
        console2.log("checkOpen gas, cbBTC", g - gasleft());
        g = gasleft();
        factory.checkOpen{gas: 1_000_000}(params(market("WETH")));
        uint256 used = g - gasleft();
        console2.log("checkOpen gas, WETH", used);
        assertLt(used, factory.PAUSE_PROBE_GAS() + 150_000);
    }

    /// @dev The smallest gas limit a $10k 3x open from USDC (the account created on the way) goes through with.
    function _leastGasToOpen(BaseMarket memory c) internal returns (uint256 hi) {
        SkateAccount.OpenParams memory p = _openFromUsdc(c, 10_000e6, 3);
        bytes memory data = abi.encodeCall(SkateAccountFactory.createAndCall, (abi.encodeCall(SkateAccount.open, (p))));
        uint256 lo = 100_000;
        hi = 60_000_000;
        for (uint256 i; i < 20; ++i) {
            uint256 mid = (lo + hi) / 2;
            uint256 snap = vm.snapshotState();
            vm.prank(user);
            (bool ok,) = address(factory).call{gas: mid}(data);
            vm.revertToState(snap);
            if (ok) hi = mid;
            else lo = mid;
        }
        require(hi < 60_000_000, "no open went through");
    }

    /* WHAT DOESN'T LIST */

    /// @dev Off the test chains a market priced by feeds needs a hookless v4 pool for its guard: SOL, AAPLc, METAc and
    /// SPCXc have none on Base. deSPXA's NAV feed answers only callers Centrifuge allows, which the factory isn't.
    function test_marketsTheFactoryRefuses() public {
        _launch();
        BaseMarket memory sol = market("SOL");
        SkateAccountFactory.Guard memory g;
        g.maxAge[0] = DAILY_PRICE_AGE;
        g.maxPremiumBps = PREMIUM_BPS;
        g.minChunk = MIN_CHUNK_USDG;
        PoolKey memory none;
        vm.startPrank(address(timelock));
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(params(sol), g, none);
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setMarket(params(sol), true, LONG_FEE_BPS);
        vm.stopPrank();

        BaseMarket memory despxa = market("deSPXA");
        address feed = IChainlinkOracleLike(despxa.oracle).BASE_FEED_1();
        vm.prank(address(factory));
        (bool ok, bytes memory ret) = feed.staticcall(abi.encodeCall(IFeedRounds.latestRoundData, ()));
        assertFalse(ok);
        assertTrue(bytes4(ret) == bytes4(keccak256("NotTolled(address)")));
        // The market's own oracle is allowed, so Morpho can still price it.
        assertGt(IOracle(despxa.oracle).price(), 0);
    }

    /* ROUTE DEPTH */

    /// @dev The largest buy and sale, in USDC, that each market's route fills within the SDK's 1.5% of the oracle
    /// value, through Uniswap's quoters at the fork block. Logged for docs/base-mainnet.md.
    function test_routeDepth() public {
        BaseMarket[] memory ms = baseMarkets();
        for (uint256 i; i < ms.length; ++i) {
            uint256 price = IOracle(ms[i].oracle).price();
            console2.log(ms[i].key);
            console2.log("  buy  USDC within 1.5%", _depth(ms[i], price, true));
            console2.log("  sale USDC within 1.5%", _depth(ms[i], price, false));
            console2.log("  $1,000 buy vs oracle, bps", _costBps(ms[i], price, true, 1_000e6));
            console2.log("  $1,000 sale vs oracle, bps", _costBps(ms[i], price, false, 1_000e6));
        }
    }

    /* ROUND TRIP */

    function _roundTrip(BaseMarket memory c, uint256 equity, uint256 lev) internal {
        address acct = _account();
        MarketParams memory mp = params(c);
        Id id = Id.wrap(c.id);
        uint256 target = (lev - 1) * 1e18 / lev;

        // Open from USDC: the fee is 10 bps of what's swapped, in USDC.
        SkateAccount.OpenParams memory p = _openFromUsdc(c, equity, lev);
        uint256 fees = USDC.balanceOf(feeRecipient);
        vm.prank(user);
        uint256 g = gasleft();
        factory.createAndCall{gas: TX_GAS}(abi.encodeCall(SkateAccount.open, (p)));
        _log(c, "open from USDC (creates the account) gas", g - gasleft());
        assertEq(USDC.balanceOf(feeRecipient) - fees, Math.ceilDiv(equity * lev * LONG_FEE_BPS, 10_000), "open fee");
        assertApproxEqAbs(_ltv(c, acct), target, 0.02e18, "LTV after open");
        _assertEmpty(c, acct);

        // Reduce: repay half the debt from a sale. The fee is 10 bps of what the sale brings (or the oracle value).
        uint256 ltv = _ltv(c, acct);
        uint256 debt = MORPHO.expectedBorrowAssets(mp, acct);
        uint256 sell = _collateralFor(c, debt / 2);
        fees = USDC.balanceOf(feeRecipient);
        SkateAccount.ReduceParams memory r = SkateAccount.ReduceParams({
            market: mp,
            repayShares: MORPHO.position(id, acct).borrowShares / 2,
            collateralToSell: sell,
            minLoanOut: 0,
            maxOracleDeviationBps: SDK_DEVIATION_BPS,
            withdrawRest: false,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            swap: _route(c, false, acct)
        });
        vm.prank(user);
        g = gasleft();
        SkateAccount(acct).reduce{gas: TX_GAS}(r);
        _log(c, "reduce gas", g - gasleft());
        uint256 fair = sell * IOracle(c.oracle).price() / 1e36;
        assertApproxEqRel(USDC.balanceOf(feeRecipient) - fees, fair * LONG_FEE_BPS / 10_000, 0.02e18, "sale fee");
        assertLt(_ltv(c, acct), ltv);
        _assertEmpty(c, acct);

        // Close to the asset: sell what repays the debt, and the rest comes back (10 bps of it to the fee recipient).
        uint256 heldBefore = IERC20(c.collateral).balanceOf(user);
        uint256 collateralFees = IERC20(c.collateral).balanceOf(feeRecipient);
        g = gasleft();
        _closeToAsset(c);
        _log(c, "close to the asset gas", g - gasleft());
        Position memory pos = MORPHO.position(id, acct);
        assertEq(pos.collateral, 0);
        assertEq(pos.borrowShares, 0);
        uint256 back = IERC20(c.collateral).balanceOf(user) - heldBefore;
        assertApproxEqRel(IERC20(c.collateral).balanceOf(feeRecipient) - collateralFees, back / 1000, 0.01e18);
        _assertEmpty(c, acct);

        // Open from the asset: the equity is collateral, the whole borrow is swapped.
        uint256 deposit = back;
        uint256 value = deposit * IOracle(c.oracle).price() / 1e36;
        uint256 borrow = value * (lev - 1);
        p.depositCollateral = deposit;
        p.depositLoan = 0;
        p.borrowAssets = borrow;
        p.deadline = vm.getBlockTimestamp() + DEADLINE;
        fees = USDC.balanceOf(feeRecipient);
        vm.prank(user);
        g = gasleft();
        SkateAccount(acct).open{gas: TX_GAS}(p);
        _log(c, "open from the asset gas", g - gasleft());
        assertEq(USDC.balanceOf(feeRecipient) - fees, Math.ceilDiv(borrow * LONG_FEE_BPS, 10_000), "open fee");
        assertApproxEqAbs(_ltv(c, acct), target, 0.02e18, "LTV after open from the asset");
        _assertEmpty(c, acct);

        // Close to USDC: sell everything.
        uint256 usdcBefore = USDC.balanceOf(user);
        r.repayShares = type(uint256).max;
        r.collateralToSell = type(uint256).max;
        r.withdrawRest = true;
        r.deadline = vm.getBlockTimestamp() + DEADLINE;
        vm.prank(user);
        g = gasleft();
        SkateAccount(acct).reduce{gas: TX_GAS}(r);
        _log(c, "close to USDC gas", g - gasleft());
        pos = MORPHO.position(id, acct);
        assertEq(pos.collateral, 0);
        assertEq(pos.borrowShares, 0);
        _assertEmpty(c, acct);
        // About the equity back: the borrow bought and the whole position sold, each through a pool with a fee of up to
        // 1%, and skate9's fees, cost a few percent of it.
        assertApproxEqRel(USDC.balanceOf(user) - usdcBefore, value, 0.08e18, "equity back");
    }

    /// @dev An open of `lev` x from `equity` USDC, through the market's route, signed at the SDK's 1.5% and 10 bps.
    function _openFromUsdc(BaseMarket memory c, uint256 equity, uint256 lev)
        internal
        returns (SkateAccount.OpenParams memory)
    {
        address acct = _account();
        deal(BASE_USDC, user, USDC.balanceOf(user) + equity);
        vm.startPrank(user);
        USDC.approve(acct, type(uint256).max);
        IERC20(c.collateral).approve(acct, type(uint256).max);
        vm.stopPrank();
        return SkateAccount.OpenParams({
            market: params(c),
            depositCollateral: 0,
            depositLoan: equity,
            borrowAssets: equity * (lev - 1),
            minCollateralOut: 0,
            maxOracleDeviationBps: SDK_DEVIATION_BPS,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            maxFeeBps: LONG_FEE_BPS,
            maxLtv: uint64((lev - 1) * 1e18 / lev + 0.03e18),
            swap: _route(c, true, acct)
        });
    }

    /// @dev Repay everything from a sale of what covers the debt; the rest of the collateral goes to the owner.
    function _closeToAsset(BaseMarket memory c) internal {
        address acct = _account();
        MarketParams memory mp = params(c);
        SkateAccount.ReduceParams memory r = SkateAccount.ReduceParams({
            market: mp,
            repayShares: type(uint256).max,
            collateralToSell: _collateralFor(c, MORPHO.expectedBorrowAssets(mp, acct)),
            minLoanOut: 0,
            maxOracleDeviationBps: SDK_DEVIATION_BPS,
            withdrawRest: true,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            swap: _route(c, false, acct)
        });
        vm.prank(user);
        SkateAccount(acct).reduce{gas: TX_GAS}(r);
    }

    /// @dev Collateral whose oracle value covers `usdc` plus the fee and the route's cost (3% over).
    function _collateralFor(BaseMarket memory c, uint256 usdc) internal view returns (uint256) {
        return usdc * 1e36 / IOracle(c.oracle).price() * 103 / 100;
    }

    /* ROUTES */

    /// @dev UniversalRouter 2.1.1 swapping everything the account prefunded through the market's v3 path, the output
    /// to `recipient`; with no v3 path, through the guard's v4 pool as the SDK encodes it (SkateBundles).
    function _route(BaseMarket memory c, bool buying, address recipient) internal view returns (Swap memory) {
        bytes memory data;
        if (c.sell.length == 0) {
            data = SkateBundles.swapCalldata(
                guardPool(c),
                buying ? BASE_USDC : c.collateral,
                SkateBundles.Bounds(0, 0),
                recipient,
                vm.getBlockTimestamp() + DEADLINE
            );
        } else {
            data = _v3Calldata(buying ? c.buy : c.sell, recipient);
        }
        return Swap({target: BASE_UNIVERSAL_ROUTER, spender: address(0), prefund: true, data: data});
    }

    /// @dev V3_SWAP_EXACT_IN of the router's whole balance of the path's first token, with no minimum of its own and
    /// no per-hop floors: the account's checks are what's tested.
    function _v3Calldata(bytes memory path, address recipient) internal view returns (bytes memory) {
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(recipient, ActionConstants.CONTRACT_BALANCE, uint256(0), path, false, new uint256[](0));
        return abi.encodeWithSignature(
            "execute(bytes,bytes[],uint256)",
            abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_IN)),
            inputs,
            vm.getBlockTimestamp() + DEADLINE
        );
    }

    /// @dev The trader swaps `amount` of `tokenIn` along `path` through the router.
    function _trade(bytes memory path, address tokenIn, uint256 amount) internal {
        deal(tokenIn, trader, amount);
        vm.startPrank(trader);
        IERC20(tokenIn).transfer(BASE_UNIVERSAL_ROUTER, amount);
        (bool ok, bytes memory ret) = BASE_UNIVERSAL_ROUTER.call(_v3Calldata(path, trader));
        vm.stopPrank();
        require(ok, string(ret));
    }

    /// @dev The trader sells `amount` collateral into the guard's v4 pool.
    function _dumpIntoGuardPool(BaseMarket memory c, uint256 amount) internal {
        deal(c.collateral, trader, amount);
        vm.startPrank(trader);
        IERC20(c.collateral).transfer(BASE_UNIVERSAL_ROUTER, amount);
        (bool ok, bytes memory ret) = BASE_UNIVERSAL_ROUTER.call(
            SkateBundles.swapCalldata(
                guardPool(c), c.collateral, SkateBundles.Bounds(0, 0), trader, vm.getBlockTimestamp() + DEADLINE
            )
        );
        vm.stopPrank();
        require(ok, string(ret));
    }

    /* DEPTH */

    /// @dev The largest size (USDC, whole units, $100 to $100M) the market's route fills within the SDK's deviation: a
    /// geometric bisection over Uniswap's quoters.
    function _depth(BaseMarket memory c, uint256 price, bool buying) internal returns (uint256) {
        if (!_within(c, price, buying, 100)) return 0;
        uint256 lo = 100;
        uint256 hi = 100_000_000;
        for (uint256 i; i < 14; ++i) {
            uint256 mid = Math.sqrt(lo * hi);
            if (_within(c, price, buying, mid)) lo = mid;
            else hi = mid;
        }
        return lo;
    }

    function _within(BaseMarket memory c, uint256 price, bool buying, uint256 usd) internal returns (bool) {
        int256 bps = _costBps(c, price, buying, usd * 1e6);
        return bps <= int256(uint256(SDK_DEVIATION_BPS));
    }

    /// @dev How far under the oracle value a swap of `usdc` worth fills through the market's route, in bps (negative:
    /// over it), as Uniswap's quoters see it.
    function _costBps(BaseMarket memory c, uint256 price, bool buying, uint256 usdc) internal returns (int256) {
        uint256 amountIn = buying ? usdc : usdc * 1e36 / price;
        uint256 fair = buying ? amountIn * 1e36 / price : amountIn * price / 1e36;
        if (fair == 0) return type(int256).max;
        uint256 out;
        if (c.sell.length == 0) {
            PoolKey memory k = guardPool(c);
            IV4Quoter.QuoteExactSingleParams memory q = IV4Quoter.QuoteExactSingleParams({
                poolKey: k,
                zeroForOne: Currency.unwrap(k.currency0) == (buying ? BASE_USDC : c.collateral),
                exactAmount: uint128(amountIn),
                hookData: ""
            });
            try IV4Quoter(BASE_V4_QUOTER).quoteExactInputSingle(q) returns (uint256 o, uint256) {
                out = o;
            } catch {
                return type(int256).max;
            }
        } else {
            try IQuoterV2Like(BASE_V3_QUOTER).quoteExactInput(buying ? c.buy : c.sell, amountIn) returns (
                uint256 o, uint160[] memory, uint32[] memory, uint256
            ) {
                out = o;
            } catch {
                return type(int256).max;
            }
        }
        return (int256(fair) - int256(out)) * 10_000 / int256(fair);
    }

    /* HELPERS */

    /// @dev Warp past the fee delay, keep the feeds' answers but date them now (a fork's feeds don't move), and run the
    /// timelock's batch: it accepts the factory and lists the markets.
    function _launch() internal {
        skip(7 days + 1);
        _refreshFeeds();
        timelock.executeBatch(targets, values, payloads, bytes32(0), bytes32(0));
    }

    function _refreshFeeds() internal {
        BaseMarket[] memory ms = listed();
        for (uint256 i; i < ms.length; ++i) {
            IChainlinkOracleLike o = IChainlinkOracleLike(ms[i].oracle);
            address[4] memory feeds = [o.BASE_FEED_1(), o.BASE_FEED_2(), o.QUOTE_FEED_1(), o.QUOTE_FEED_2()];
            for (uint256 j; j < 4; ++j) {
                if (feeds[j] == address(0)) continue;
                (uint80 round, int256 answer, uint256 started,, uint80 answeredIn) =
                    IFeedRounds(feeds[j]).latestRoundData();
                vm.mockCall(
                    feeds[j],
                    abi.encodeCall(IFeedRounds.latestRoundData, ()),
                    abi.encode(round, answer, started, vm.getBlockTimestamp(), answeredIn)
                );
            }
        }
    }

    /// @dev A lender supplies `amount` USDC to the market.
    function _lend(BaseMarket memory c, uint256 amount) internal {
        address lender = makeAddr("lender");
        deal(BASE_USDC, lender, amount);
        vm.startPrank(lender);
        USDC.approve(BASE_MORPHO, amount);
        MORPHO.supply(params(c), amount, 0, lender, "");
        vm.stopPrank();
    }

    function _assertEmpty(BaseMarket memory c, address acct) internal view {
        assertEq(USDC.balanceOf(acct), 0, "USDC left in the account");
        assertEq(IERC20(c.collateral).balanceOf(acct), 0, "collateral left in the account");
    }

    function _ltv(BaseMarket memory c, address acct) internal view returns (uint256) {
        (uint256 debt, uint256 value) = factory.health(params(c), acct);
        return value == 0 ? 0 : debt * 1e18 / value;
    }

    function _account() internal view returns (address) {
        return factory.accountOf(user);
    }

    function _log(BaseMarket memory c, string memory what, uint256 gas) internal pure {
        console2.log(string.concat(c.key, " ", what), gas);
    }

    function market(string memory key) internal pure returns (BaseMarket memory) {
        BaseMarket[] memory ms = baseMarkets();
        for (uint256 i; i < ms.length; ++i) {
            if (keccak256(bytes(ms[i].key)) == keccak256(bytes(key))) return ms[i];
        }
        revert(key);
    }

    /// @dev The markets the deploy sets up.
    function listed() internal pure returns (BaseMarket[] memory out) {
        BaseMarket[] memory ms = baseMarkets();
        uint256 n;
        for (uint256 i; i < ms.length; ++i) {
            if (bytes(ms[i].skip).length == 0) ++n;
        }
        out = new BaseMarket[](n);
        n = 0;
        for (uint256 i; i < ms.length; ++i) {
            if (bytes(ms[i].skip).length == 0) out[n++] = ms[i];
        }
    }

    function params(BaseMarket memory c) internal pure returns (MarketParams memory) {
        return MarketParams({
            loanToken: BASE_USDC, collateralToken: c.collateral, oracle: c.oracle, irm: BASE_ADAPTIVE_CURVE_IRM, lltv: c.lltv
        });
    }

    function guardPool(BaseMarket memory c) internal pure returns (PoolKey memory) {
        (address c0, address c1) = c.collateral < BASE_USDC ? (c.collateral, BASE_USDC) : (BASE_USDC, c.collateral);
        return PoolKey(Currency.wrap(c0), Currency.wrap(c1), c.guardFee, c.guardTickSpacing, IHooks(address(0)));
    }
}
