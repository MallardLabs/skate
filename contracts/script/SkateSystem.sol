// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";

// Audited Morpho contracts, deployed unmodified. Morpho Blue, AdaptiveCurveIrm and the oracle factory pin older
// compilers, so they are built through src/deps/ and deployed from their artifacts.
import {Bundler3} from "../lib/bundler3/src/Bundler3.sol";
import {GeneralAdapter1} from "../lib/bundler3/src/adapters/GeneralAdapter1.sol";
import {WETH} from "solmate/src/tokens/WETH.sol";

// Bundler3's copy of the Morpho interfaces is the single source of the MarketParams type in Skate code.
import {IMorpho, MarketParams, Id, Market} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MarketParamsLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";

// Uniswap v4. Robinhood Chain (testnet and mainnet) runs the official PoolManager, V4Quoter and UniversalRouter 2.1.1
// at the same addresses; local chains deploy the same code, compiled through src/deps/UniswapDeps.sol.
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {RouterParameters} from "../lib/universal-router/contracts/types/RouterParameters.sol";

// Testnet-only mocks.
import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";
import {SkateMockFeed} from "../src/mocks/SkateMockFeed.sol";
import {SkateMarketMaker, IMorphoOracle} from "../src/mocks/SkateMarketMaker.sol";

// skate9 accounts: one per wallet, holding the Morpho position and taking skate9's fee on each trade.
import {SkateAccountFactory, IChainlinkOracleLike} from "../src/SkateAccountFactory.sol";
import {PreLiquidationParams} from "../src/SkateAccount.sol";

/// @dev Minimal view of Morpho's audited PreLiquidationFactory (its own interface pins solc 0.8.27).
interface IPreLiquidationFactory {
    function createPreLiquidation(Id id, PreLiquidationParams calldata params) external returns (address);
}

/// @dev Minimal view of the audited MorphoChainlinkOracleV2Factory (its own interface pins solc 0.8.21).
interface IMorphoChainlinkOracleV2Factory {
    function createMorphoChainlinkOracleV2(
        address baseVault,
        uint256 baseVaultConversionSample,
        address baseFeed1,
        address baseFeed2,
        uint256 baseTokenDecimals,
        address quoteVault,
        uint256 quoteVaultConversionSample,
        address quoteFeed1,
        address quoteFeed2,
        uint256 quoteTokenDecimals,
        bytes32 salt
    ) external returns (address oracle);
}

/// @notice Deploys the full Skate testnet system: Morpho Blue, AdaptiveCurveIrm, Bundler3 + GeneralAdapter1,
/// MorphoChainlinkOracleV2 per market, a Uniswap v4 USDG pool per market, plus mock tokens, mock feeds and the market
/// maker that seeds the pools and arbitrages them back to the oracle.
/// Shared by the deploy scripts and the test suite so both exercise the same system.
abstract contract SkateSystem {
    using MarketParamsLib for MarketParams;

    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint8 internal constant FEED_DECIMALS = 8;

    /// @dev Official Uniswap deployments, identical on Robinhood Chain testnet (46630) and mainnet (4663).
    address internal constant RH_POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address internal constant RH_V4_QUOTER = 0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94;
    address internal constant RH_UNIVERSAL_ROUTER = 0x8876789976dEcBfCbBbe364623C63652db8C0904; // 2.1.1
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;

    /// @dev The market maker re-aligns a pool once it is more than 10 bps off the oracle.
    uint16 internal constant ALIGN_THRESHOLD_BPS = 10;

    /// @dev Robinhood Chain mainnet. The mocks (public faucets, keeper-fed feeds, the minting market maker) must never
    /// reach it.
    uint256 internal constant MAINNET_CHAIN_ID = 4663;

    /// @dev How long a successor factory waits before accounts can hand positions to it: a week on mainnet, an hour on
    /// testnets.
    function successorDelay() internal view returns (uint256) {
        return block.chainid == MAINNET_CHAIN_ID ? 7 days : 1 hours;
    }

    /// @dev Reverts on mainnet: for every path that deploys mock tokens, feeds or the market maker.
    function requireTestnet() internal view {
        require(block.chainid != MAINNET_CHAIN_ID, "mocks are testnet only");
    }

    struct CollateralConfig {
        string name;
        string symbol;
        uint8 decimals;
        uint256 faucetAmount;
        string feedDescription;
        uint8 feedDecimals; // 8 for "<X> / USD" feeds, 18 for an exchange rate in USDG
        bool feedInUsdg; // the feed is priced in USDG: the oracle takes USDG = 1 and skips the USDG / USD feed
        int256 initialPrice; // the feed's first answer, at feedDecimals
        uint256 lltv; // WAD
        uint256 seedLiquidity; // USDG supplied by the deployer, in USDG units
        uint24 poolFee; // Uniswap v4 LP fee in hundredths of a bip (500 = 0.05%)
        int24 tickSpacing;
        uint256 poolDepth; // USDG on each side of the market maker's full-range position
    }

    struct Uniswap {
        IPoolManager poolManager;
        address v4Quoter;
        address universalRouter;
    }

    struct MarketDeployment {
        SkateMockToken token;
        SkateMockFeed feed;
        address oracle;
        MarketParams params;
        Id id;
        PoolKey poolKey;
        uint256 poolIndex; // in the market maker
    }

    struct Deployment {
        IMorpho morpho;
        address irm;
        Bundler3 bundler3;
        GeneralAdapter1 generalAdapter1;
        WETH wNative;
        IMorphoChainlinkOracleV2Factory oracleFactory;
        Uniswap uniswap;
        SkateMarketMaker marketMaker;
        SkateMockToken usdg;
        SkateMockFeed usdgFeed;
        MarketDeployment[] markets;
        SkateAccountFactory accountFactory; // zero until DeployAccounts (or a fresh DeploySkate) has run
        SkateAccountFactory previousAccountFactory; // the version accountFactory replaced (zero if none)
    }

    /// @notice The factory a redeploy replaces, when users move from an older one instead (DeployAccounts PREVIOUS): its
    /// trim contracts are reused too.
    SkateAccountFactory internal replacedAccountFactory;

    /// @notice skate9's fee on each trade per market (docs/fees.md): 10 bps on longs, 1 bp on Earn's yield loops.
    uint16 internal constant LONG_FEE_BPS = 10;
    uint16 internal constant EARN_FEE_BPS = 1;

    function accountFeeBps(string memory symbol) internal pure returns (uint16) {
        return keccak256(bytes(symbol)) == keccak256("syrupUSDG") ? EARN_FEE_BPS : LONG_FEE_BPS;
    }

    /// @notice Gentle trims: start 3 LTV points before Morpho's liquidation line, repay 5% of the debt per step there
    /// rising to 20% at the line, and pay the trimmer 1% rising to 2% (Morpho's own liquidation bonus is 2.6–12.7%).
    function trimParams(MarketParams memory mp) internal pure returns (PreLiquidationParams memory) {
        return PreLiquidationParams({
            preLltv: mp.lltv - 0.03e18,
            preLCF1: 0.05e18,
            preLCF2: 0.2e18,
            preLIF1: 1.01e18,
            preLIF2: 1.02e18,
            preLiquidationOracle: mp.oracle
        });
    }

    /// @notice Price guard ages (docs: Robinhood Chain's Chainlink feeds all have a 24h heartbeat). A stock feed
    /// freezes while its market is closed, so it gets 100 hours: a day's heartbeat before the close plus the longest
    /// scheduled closure (a long weekend, 72h) and a margin. Crypto, USDG and syrupUSDG's daily rate get 26 hours.
    uint32 internal constant STOCK_PRICE_AGE = 100 hours;
    uint32 internal constant DAILY_PRICE_AGE = 26 hours;
    /// @notice How far above the oracle value a buy may fill before the price counts as behind the market: 3% for
    /// stocks and crypto, 0.5% for syrupUSDG (its pools trade within ~0.1% of NAV).
    uint16 internal constant PREMIUM_BPS = 300;
    uint16 internal constant YIELD_PREMIUM_BPS = 50;
    /// @notice Least USDG per chunk of a chunk order: a fill costs the keeper ~0.4M gas.
    uint128 internal constant MIN_CHUNK_USDG = 100e6;

    function isStock(string memory symbol) internal pure returns (bool) {
        bytes32 s = keccak256(bytes(symbol));
        return s != keccak256("cbBTC") && s != keccak256("WETH") && s != keccak256("syrupUSDG") && s != keccak256("LAB");
    }

    /// @notice The price guard for `m`: an age for each feed its oracle reads (the collateral's own feed, and USDG /
    /// USD where the oracle divides by it).
    function accountGuard(MarketDeployment memory m) internal view returns (SkateAccountFactory.Guard memory g) {
        string memory symbol = m.token.symbol();
        bool yield = keccak256(bytes(symbol)) == keccak256("syrupUSDG");
        IChainlinkOracleLike o = IChainlinkOracleLike(m.oracle);
        uint32 base = isStock(symbol) ? STOCK_PRICE_AGE : DAILY_PRICE_AGE;
        if (o.BASE_FEED_1() != address(0)) g.maxAge[0] = base;
        if (o.BASE_FEED_2() != address(0)) g.maxAge[1] = base;
        if (o.QUOTE_FEED_1() != address(0)) g.maxAge[2] = DAILY_PRICE_AGE;
        if (o.QUOTE_FEED_2() != address(0)) g.maxAge[3] = DAILY_PRICE_AGE;
        g.maxPremiumBps = yield ? YIELD_PREMIUM_BPS : PREMIUM_BPS;
        g.minChunk = MIN_CHUNK_USDG;
        if (m.poolKey.tickSpacing != 0) g.poolId = PoolId.unwrap(PoolIdLibrary.toId(m.poolKey));
    }

    /// @notice Deploys Morpho's PreLiquidationFactory and the account factory with `owner` as admin and `keeper` as
    /// the chunk filler, lists every market in `d` at its fee and price guard with a PreLiquidation contract for gentle
    /// trims, and allows UniversalRouter. Aggregator routers are added on mainnet, where they exist. On mainnet the
    /// owner must be a contract (a timelock or multisig), never a single key.
    function deployAccountFactory(Deployment memory d, address owner, address feeRecipient, address keeper) internal {
        address plFactory =
            VM.deployCode("PreLiquidationFactory.sol:PreLiquidationFactory", abi.encode(address(d.morpho)));
        deployAccountFactory(d, owner, feeRecipient, keeper, plFactory);
    }

    /// @notice As above, reusing an existing PreLiquidationFactory (zero: no trims).
    function deployAccountFactory(
        Deployment memory d,
        address owner,
        address feeRecipient,
        address keeper,
        address plFactory
    ) internal {
        d.accountFactory = new SkateAccountFactory(
            d.morpho, owner, feeRecipient, plFactory, successorDelay(), d.uniswap.poolManager
        );
        d.accountFactory.setKeeper(keeper);
        for (uint256 i; i < d.markets.length; ++i) {
            listAccountMarket(d, d.markets[i]);
        }
        d.accountFactory.setRouter(d.uniswap.universalRouter, true);
    }

    /// @notice Lists `m` on the account factory at its fee and price guard, with a PreLiquidation contract for gentle
    /// trims (one per market and parameter set: an existing one is reused).
    function listAccountMarket(Deployment memory d, MarketDeployment memory m) internal {
        d.accountFactory.setMarket(m.params, true, accountFeeBps(m.token.symbol()));
        d.accountFactory.setGuard(m.params, accountGuard(m), m.poolKey);
        address plFactory = d.accountFactory.PRE_LIQUIDATION_FACTORY();
        if (plFactory == address(0)) return;
        // PreLiquidation contracts are CREATE2-deployed per (market, params), so a second create reverts.
        SkateAccountFactory prev = d.previousAccountFactory;
        address pl = address(prev) != address(0) && prev.PRE_LIQUIDATION_FACTORY() == plFactory
            ? prev.preLiquidationOf(m.id)
            : address(0);
        SkateAccountFactory replaced = replacedAccountFactory;
        if (pl == address(0) && address(replaced) != address(0) && replaced.PRE_LIQUIDATION_FACTORY() == plFactory) {
            pl = replaced.preLiquidationOf(m.id);
        }
        if (pl == address(0)) pl = IPreLiquidationFactory(plFactory).createPreLiquidation(m.id, trimParams(m.params));
        d.accountFactory.setPreLiquidation(m.params, pl);
    }

    /// @dev Pool fees follow the deepest mainnet USDG pools (NVDA and cbBTC 0.05%; MSTR's mainnet v3 pool is 1%, its
    /// v4 pools are deeper, so 0.3% here). Depths are full-range, so they are set higher than mainnet's concentrated
    /// liquidity to give similar price impact on testnet-sized trades.
    function defaultCollaterals(int256 btcUsd, int256 nvdaUsd, int256 mstrUsd)
        internal
        pure
        returns (CollateralConfig[] memory cs)
    {
        cs = new CollateralConfig[](3);
        cs[0] = CollateralConfig({
            name: "Coinbase Wrapped BTC (Skate testnet)",
            symbol: "cbBTC",
            decimals: 8,
            faucetAmount: 0.1e8,
            feedDescription: "BTC / USD",
            feedDecimals: FEED_DECIMALS,
            feedInUsdg: false,
            initialPrice: btcUsd,
            lltv: 0.86e18,
            seedLiquidity: 5_000_000e6,
            poolFee: 500,
            tickSpacing: 10,
            poolDepth: 10_000_000e6
        });
        cs[1] = CollateralConfig({
            name: "NVIDIA (Skate testnet)",
            symbol: "NVDA",
            decimals: 18,
            faucetAmount: 50e18,
            feedDescription: "NVDA / USD",
            feedDecimals: FEED_DECIMALS,
            feedInUsdg: false,
            initialPrice: nvdaUsd,
            lltv: 0.77e18,
            seedLiquidity: 3_000_000e6,
            poolFee: 500,
            tickSpacing: 10,
            poolDepth: 10_000_000e6
        });
        cs[2] = CollateralConfig({
            name: "Strategy (Skate testnet)",
            symbol: "MSTR",
            decimals: 18,
            faucetAmount: 25e18,
            feedDescription: "MSTR / USD",
            feedDecimals: FEED_DECIMALS,
            feedInUsdg: false,
            initialPrice: mstrUsd,
            lltv: 0.625e18,
            seedLiquidity: 2_000_000e6,
            poolFee: 3000,
            tickSpacing: 60,
            poolDepth: 5_000_000e6
        });
    }

    /// @notice Markets added after launch: script/AddMarkets.s.sol adds them to the live testnet, and a fresh
    /// DeploySkate deploys them with the rest. Today that is syrupUSDG, Maple's yield-bearing USDG, looped against
    /// USDG like the mainnet syrupUSDG/USDG Morpho market (0x919a…61c7): same 91.5% LLTV and 6 decimals.
    /// Its oracle is mainnet's too: a "syrupUSDG / USDG Exchange Rate" feed (18 decimals, USDG per syrupUSDG) with
    /// USDG = 1 and no quote feed, so syrupUSDG is priced at NAV, never at a DEX discount. The keeper copies
    /// Chainlink's mainnet feed onto it; SYRUPUSDG_RATE sets the start value (default: the mainnet answer on
    /// 2026-10-12).
    /// @dev The pool copies mainnet's deepest syrupUSDG/USDG pool (v4, 0.08%, tick spacing 5). That pool's concentrated
    /// liquidity moves the price ~0.06% per $100k; full-range liquidity needs ~350M USDG a side to match.
    function addedCollaterals() internal view returns (CollateralConfig[] memory cs) {
        cs = new CollateralConfig[](1);
        cs[0] = CollateralConfig({
            name: "Syrup USDG (skate9 testnet)",
            symbol: "syrupUSDG",
            decimals: 6,
            faucetAmount: 10_000e6,
            feedDescription: "syrupUSDG / USDG Exchange Rate",
            feedDecimals: 18,
            feedInUsdg: true,
            initialPrice: _envPrice("SYRUPUSDG_RATE", 1_014_482_851_852_623_049),
            lltv: 0.915e18,
            seedLiquidity: 10_000_000e6,
            poolFee: 800,
            tickSpacing: 5,
            poolDepth: 350_000_000e6
        });
    }

    /// @notice Every market a fresh deployment gets: the launch markets, then the added ones.
    function allCollaterals(int256 btcUsd, int256 nvdaUsd, int256 mstrUsd)
        internal
        view
        returns (CollateralConfig[] memory cs)
    {
        CollateralConfig[] memory launch = defaultCollaterals(btcUsd, nvdaUsd, mstrUsd);
        CollateralConfig[] memory added = addedCollaterals();
        cs = new CollateralConfig[](launch.length + added.length);
        for (uint256 i; i < launch.length; ++i) {
            cs[i] = launch[i];
        }
        for (uint256 i; i < added.length; ++i) {
            cs[launch.length + i] = added[i];
        }
    }

    function _envPrice(string memory name, uint256 fallbackPrice) private view returns (int256) {
        return int256(VM.envOr(name, fallbackPrice));
    }

    /// @notice Robinhood Chain's official Uniswap contracts when they exist on this chain (testnet, mainnet or a fork
    /// of either), otherwise fresh deployments of the same code.
    function uniswapForChain(address owner, address wNative) internal returns (Uniswap memory u) {
        if (RH_UNIVERSAL_ROUTER.code.length > 0 && RH_POOL_MANAGER.code.length > 0 && RH_V4_QUOTER.code.length > 0) {
            return Uniswap(IPoolManager(RH_POOL_MANAGER), RH_V4_QUOTER, RH_UNIVERSAL_ROUTER);
        }
        u.poolManager = IPoolManager(VM.deployCode("PoolManager.sol:PoolManager", abi.encode(owner)));
        u.v4Quoter = VM.deployCode("V4Quoter.sol:V4Quoter", abi.encode(address(u.poolManager)));
        RouterParameters memory params = RouterParameters({
            permit2: PERMIT2,
            weth9: wNative,
            v2Factory: address(0),
            v3Factory: address(0),
            pairInitCodeHash: bytes32(0),
            poolInitCodeHash: bytes32(0),
            v4PoolManager: address(u.poolManager),
            v3NFTPositionManager: address(0),
            v4PositionManager: address(0),
            spokePool: address(0)
        });
        u.universalRouter = VM.deployCode("UniversalRouter.sol:UniversalRouter", abi.encode(params));
    }

    /// @param owner Owner of Morpho, the mocks, and updater of the feeds. Must be the account executing the deploy.
    function deploySkate(address owner, CollateralConfig[] memory collaterals) internal returns (Deployment memory d) {
        requireTestnet();
        d.morpho = IMorpho(VM.deployCode("Morpho.sol:Morpho", abi.encode(owner)));
        d.irm = VM.deployCode("AdaptiveCurveIrm.sol:AdaptiveCurveIrm", abi.encode(address(d.morpho)));
        d.wNative = new WETH();
        d.bundler3 = new Bundler3();
        d.generalAdapter1 = new GeneralAdapter1(address(d.bundler3), address(d.morpho), address(d.wNative));
        d.oracleFactory = IMorphoChainlinkOracleV2Factory(
            VM.deployCode("MorphoChainlinkOracleV2Factory.sol:MorphoChainlinkOracleV2Factory")
        );
        d.uniswap = uniswapForChain(owner, address(d.wNative));
        d.marketMaker = new SkateMarketMaker(owner, d.uniswap.poolManager, ALIGN_THRESHOLD_BPS);

        d.morpho.enableIrm(d.irm);

        d.usdg = new SkateMockToken("Global Dollar (Skate testnet)", "USDG", 6, 10_000e6, owner);
        d.usdgFeed = new SkateMockFeed(FEED_DECIMALS, "USDG / USD", 1e8, owner);
        d.usdg.setMinter(address(d.marketMaker), true);

        d.markets = new MarketDeployment[](collaterals.length);
        for (uint256 i; i < collaterals.length; ++i) {
            d.markets[i] = _deployMarket(d, owner, collaterals[i]);
        }
        deployAccountFactory(d, owner, owner, owner);
    }

    function _deployMarket(Deployment memory d, address owner, CollateralConfig memory c)
        internal
        returns (MarketDeployment memory m)
    {
        m.token = new SkateMockToken(c.name, c.symbol, c.decimals, c.faucetAmount, owner);
        m.feed = new SkateMockFeed(c.feedDecimals, c.feedDescription, c.initialPrice, owner);
        m.token.setMinter(address(d.marketMaker), true);

        m.oracle = d.oracleFactory
            .createMorphoChainlinkOracleV2(
                address(0),
                1,
                address(m.feed),
                address(0),
                c.decimals,
                address(0),
                1,
                c.feedInUsdg ? address(0) : address(d.usdgFeed),
                address(0),
                d.usdg.decimals(),
                keccak256(bytes(c.symbol))
            );

        if (!d.morpho.isLltvEnabled(c.lltv)) d.morpho.enableLltv(c.lltv);

        m.params = MarketParams({
            loanToken: address(d.usdg), collateralToken: address(m.token), oracle: m.oracle, irm: d.irm, lltv: c.lltv
        });
        m.id = m.params.id();
        d.morpho.createMarket(m.params);

        if (c.seedLiquidity > 0) {
            d.usdg.mint(owner, c.seedLiquidity);
            d.usdg.approve(address(d.morpho), c.seedLiquidity);
            d.morpho.supply(m.params, c.seedLiquidity, 0, owner, "");
        }

        (m.poolKey, m.poolIndex) = deployPool(d.marketMaker, address(m.token), address(d.usdg), m.oracle, c);
    }

    /// @notice Deploys each collateral in `cs` that `d` doesn't list yet (matched by symbol) and appends it to
    /// `d.markets`. `owner` must own Morpho, USDG and the market maker; `keeper` becomes an updater on the new feeds.
    /// @return added How many markets were deployed.
    function addMarkets(Deployment memory d, address owner, address keeper, CollateralConfig[] memory cs)
        internal
        returns (uint256 added)
    {
        requireTestnet();
        bool[] memory isNew = new bool[](cs.length);
        for (uint256 i; i < cs.length; ++i) {
            isNew[i] = !hasMarket(d, cs[i].symbol);
            if (isNew[i]) ++added;
        }

        MarketDeployment[] memory all = new MarketDeployment[](d.markets.length + added);
        uint256 n;
        for (; n < d.markets.length; ++n) {
            all[n] = d.markets[n];
        }
        for (uint256 i; i < cs.length; ++i) {
            if (!isNew[i]) continue;
            all[n] = _deployMarket(d, owner, cs[i]);
            if (keeper != owner) all[n].feed.setUpdater(keeper, true);
            if (address(d.accountFactory) != address(0)) listAccountMarket(d, all[n]);
            ++n;
        }
        d.markets = all;
    }

    function hasMarket(Deployment memory d, string memory symbol) internal view returns (bool) {
        for (uint256 i; i < d.markets.length; ++i) {
            if (keccak256(bytes(d.markets[i].token.symbol())) == keccak256(bytes(symbol))) return true;
        }
        return false;
    }

    /// @notice Borrows a market up to `targetBps` utilization from `owner`, against freshly minted collateral worth 10x
    /// the borrow (LTV ~10%), so AdaptiveCurveIrm has a borrower before the rate keeper takes over (an idle market's
    /// rate at target decays ~12.8%/day). `owner` must be able to mint the collateral.
    /// @return borrowed USDG borrowed (0 when the market is already at or above `targetBps`).
    function seedUtilization(Deployment memory d, MarketDeployment memory m, address owner, uint256 targetBps)
        internal
        returns (uint256 borrowed)
    {
        d.morpho.accrueInterest(m.params);
        Market memory mk = d.morpho.market(m.id);
        uint256 target = uint256(mk.totalSupplyAssets) * targetBps / 10_000;
        if (mk.totalBorrowAssets >= target) return 0;
        borrowed = target - mk.totalBorrowAssets;
        uint256 collateral = borrowed * 1e36 / IOracle(m.oracle).price() * 10;
        m.token.mint(owner, collateral);
        m.token.approve(address(d.morpho), collateral);
        d.morpho.supplyCollateral(m.params, collateral, owner, "");
        d.morpho.borrow(m.params, borrowed, 0, owner, owner);
    }

    /// @notice Creates the collateral/USDG v4 pool at the oracle price and seeds it. The market maker must already be
    /// a minter of both tokens.
    function deployPool(
        SkateMarketMaker marketMaker,
        address collateral,
        address usdg,
        address oracle,
        CollateralConfig memory c
    ) internal returns (PoolKey memory key, uint256 index) {
        index = marketMaker.createPool(collateral, usdg, c.poolFee, c.tickSpacing, IMorphoOracle(oracle));
        if (c.poolDepth > 0) marketMaker.addLiquidity(index, c.poolDepth);
        key = marketMaker.pool(index).key;
    }

    /* DEPLOYMENT FILES */

    /// @notice The contracts in a deployments/<chainId>.json, without its markets. The Uniswap contracts and market
    /// maker are only filled in once the file has them (after MigrateToUniswap, or from a post-Uniswap deploy).
    function loadDeployment(string memory json) internal view returns (Deployment memory d) {
        d.morpho = IMorpho(VM.parseJsonAddress(json, ".morpho"));
        d.irm = VM.parseJsonAddress(json, ".adaptiveCurveIrm");
        d.bundler3 = Bundler3(VM.parseJsonAddress(json, ".bundler3"));
        d.generalAdapter1 = GeneralAdapter1(payable(VM.parseJsonAddress(json, ".generalAdapter1")));
        d.wNative = WETH(payable(VM.parseJsonAddress(json, ".wNative")));
        d.oracleFactory = IMorphoChainlinkOracleV2Factory(VM.parseJsonAddress(json, ".oracleFactory"));
        d.usdg = SkateMockToken(VM.parseJsonAddress(json, ".usdg"));
        d.usdgFeed = SkateMockFeed(VM.parseJsonAddress(json, ".usdgFeed"));
        if (VM.keyExistsJson(json, ".marketMaker")) {
            d.marketMaker = SkateMarketMaker(VM.parseJsonAddress(json, ".marketMaker"));
            d.uniswap = Uniswap({
                poolManager: IPoolManager(VM.parseJsonAddress(json, ".poolManager")),
                v4Quoter: VM.parseJsonAddress(json, ".v4Quoter"),
                universalRouter: VM.parseJsonAddress(json, ".universalRouter")
            });
        }
        if (VM.keyExistsJson(json, ".accountFactory")) {
            d.accountFactory = SkateAccountFactory(VM.parseJsonAddress(json, ".accountFactory"));
        }
        if (VM.keyExistsJson(json, ".previousAccountFactory")) {
            d.previousAccountFactory = SkateAccountFactory(VM.parseJsonAddress(json, ".previousAccountFactory"));
        }
    }

    /// @notice Every market in the file, in its key order.
    function loadMarkets(string memory json, Deployment memory d) internal view returns (MarketDeployment[] memory ms) {
        string[] memory symbols = VM.parseJsonKeys(json, ".markets");
        ms = new MarketDeployment[](symbols.length);
        for (uint256 i; i < symbols.length; ++i) {
            ms[i] = loadMarket(json, symbols[i], d);
        }
    }

    function loadMarket(string memory json, string memory symbol, Deployment memory d)
        internal
        view
        returns (MarketDeployment memory)
    {
        return loadMarketAt(json, string.concat(".markets.", symbol), d);
    }

    /// @notice The market at JSON path `k` ("" for a single-market file such as the lab's). Its pool is filled in from
    /// the market maker once the file records one.
    function loadMarketAt(string memory json, string memory k, Deployment memory d)
        internal
        view
        returns (MarketDeployment memory m)
    {
        m.token = SkateMockToken(VM.parseJsonAddress(json, string.concat(k, ".collateralToken")));
        m.feed = SkateMockFeed(VM.parseJsonAddress(json, string.concat(k, ".feed")));
        m.oracle = VM.parseJsonAddress(json, string.concat(k, ".oracle"));
        m.id = Id.wrap(VM.parseJsonBytes32(json, string.concat(k, ".id")));
        m.params = MarketParams({
            loanToken: address(d.usdg),
            collateralToken: address(m.token),
            oracle: m.oracle,
            irm: d.irm,
            lltv: VM.parseJsonUint(json, string.concat(k, ".lltv"))
        });
        if (VM.keyExistsJson(json, string.concat(k, ".poolIndex"))) {
            m.poolIndex = VM.parseJsonUint(json, string.concat(k, ".poolIndex"));
            m.poolKey = d.marketMaker.pool(m.poolIndex).key;
        }
    }

    /// @notice Writes deployments/<chainId>.json, which scripts/sync-deployments.mjs turns into the SDK's config.
    function writeDeployment(Deployment memory d, uint256 deployedAtBlock, address deployer, address keeper)
        internal
        returns (string memory path)
    {
        string memory root = "root";
        VM.serializeUint(root, "chainId", block.chainid);
        VM.serializeUint(root, "deployedAtBlock", deployedAtBlock);
        VM.serializeAddress(root, "deployer", deployer);
        VM.serializeAddress(root, "keeper", keeper);
        VM.serializeAddress(root, "morpho", address(d.morpho));
        VM.serializeAddress(root, "adaptiveCurveIrm", d.irm);
        VM.serializeAddress(root, "bundler3", address(d.bundler3));
        VM.serializeAddress(root, "generalAdapter1", address(d.generalAdapter1));
        VM.serializeAddress(root, "wNative", address(d.wNative));
        VM.serializeAddress(root, "oracleFactory", address(d.oracleFactory));
        VM.serializeAddress(root, "poolManager", address(d.uniswap.poolManager));
        VM.serializeAddress(root, "v4Quoter", d.uniswap.v4Quoter);
        VM.serializeAddress(root, "universalRouter", d.uniswap.universalRouter);
        VM.serializeAddress(root, "marketMaker", address(d.marketMaker));
        VM.serializeAddress(root, "usdg", address(d.usdg));
        VM.serializeAddress(root, "usdgFeed", address(d.usdgFeed));
        if (address(d.accountFactory) != address(0)) {
            VM.serializeAddress(root, "accountFactory", address(d.accountFactory));
            VM.serializeAddress(root, "accountImplementation", d.accountFactory.IMPLEMENTATION());
        }
        if (address(d.previousAccountFactory) != address(0)) {
            VM.serializeAddress(root, "previousAccountFactory", address(d.previousAccountFactory));
            VM.serializeAddress(root, "previousAccountImplementation", d.previousAccountFactory.IMPLEMENTATION());
        }

        string memory marketsJson;
        for (uint256 i; i < d.markets.length; ++i) {
            marketsJson = VM.serializeString("markets", d.markets[i].token.symbol(), marketJson(d.markets[i]));
        }
        string memory out = VM.serializeString(root, "markets", marketsJson);

        path = string.concat("deployments/", VM.toString(block.chainid), ".json");
        VM.writeJson(out, path);
    }

    /// @dev One market's entry: the Morpho market, its feed, and its Uniswap v4 pool.
    function marketJson(MarketDeployment memory m) internal returns (string memory) {
        string memory k = string.concat("market:", m.token.symbol());
        VM.serializeString(k, "symbol", m.token.symbol());
        VM.serializeAddress(k, "collateralToken", address(m.token));
        VM.serializeUint(k, "collateralDecimals", m.token.decimals());
        VM.serializeAddress(k, "feed", address(m.feed));
        VM.serializeAddress(k, "oracle", m.oracle);
        VM.serializeUint(k, "lltv", m.params.lltv);
        VM.serializeUint(k, "poolFee", m.poolKey.fee);
        VM.serializeInt(k, "poolTickSpacing", m.poolKey.tickSpacing);
        VM.serializeAddress(k, "poolHooks", address(m.poolKey.hooks));
        VM.serializeUint(k, "poolIndex", m.poolIndex);
        return VM.serializeBytes32(k, "id", Id.unwrap(m.id));
    }
}
