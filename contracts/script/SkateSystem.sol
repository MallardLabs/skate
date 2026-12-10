// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Vm, VmSafe} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";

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
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {RouterParameters} from "../lib/universal-router/contracts/types/RouterParameters.sol";

// Testnet-only mocks.
import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";
import {SkateMockFeed} from "../src/mocks/SkateMockFeed.sol";
import {SkateMarketMaker, IMorphoOracle} from "../src/mocks/SkateMarketMaker.sol";
import {SkateMockSparkVault} from "../src/mocks/SkateMockSparkVault.sol";

// skate9 accounts: one per wallet, holding the Morpho position and taking skate9's fee on each trade.
import {SkateAccountFactory, IChainlinkOracleLike} from "../src/SkateAccountFactory.sol";
import {PreLiquidationParams} from "../src/SkateAccountCore.sol";
import {SkateVaultRouter} from "../src/SkateVaultRouter.sol";
import {SkateAccountMoves} from "../src/SkateAccountMoves.sol";
import {NyseCalendar} from "./NyseCalendar.sol";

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
abstract contract SkateSystem is NyseCalendar {
    using MarketParamsLib for MarketParams;

    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint8 internal constant FEED_DECIMALS = 8;

    /// @dev Official Uniswap deployments, identical on Robinhood Chain testnet (46630) and mainnet (4663).
    address internal constant RH_POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address internal constant RH_V4_QUOTER = 0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94;
    address internal constant RH_UNIVERSAL_ROUTER = 0x8876789976dEcBfCbBbe364623C63652db8C0904; // 2.1.1
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;

    /// @dev The accounts' moves module (v12), one per Morpho: it holds no state, so every factory on that Morpho can
    /// build its accounts with the same one.
    SkateAccountMoves private _movesModule;

    /// @notice The moves module for `morpho`, deployed on first use.
    function movesModule(IMorpho morpho) internal returns (address) {
        if (address(_movesModule) == address(0) || _movesModule.MORPHO() != morpho) {
            _movesModule = new SkateAccountMoves(morpho);
        }
        return address(_movesModule);
    }

    /// @dev The market maker re-aligns a pool once it is more than 10 bps off the oracle.
    uint16 internal constant ALIGN_THRESHOLD_BPS = 10;

    /// @dev Robinhood Chain mainnet. The mocks (public faucets, keeper-fed feeds, the minting market maker) must never
    /// reach it.
    uint256 internal constant MAINNET_CHAIN_ID = 4663;
    /// @dev The chains that count as testnets: Robinhood Chain testnet, Base Sepolia (the Base mainnet mirror,
    /// BaseMirror.sol) and a local node. Every other chain gets mainnet's protections, so a new production chain can't
    /// inherit testnet settings by accident.
    uint256 internal constant TESTNET_CHAIN_ID = 46630;
    uint256 internal constant BASE_SEPOLIA_CHAIN_ID = 84532;
    uint256 internal constant LOCAL_CHAIN_ID = 31337;

    /// @dev Uniswap's official v4 PoolManager and V4Quoter on Base Sepolia. The SDK encodes UniversalRouter 2.1.1's v4
    /// calls (per-hop price floors), so the mirror runs that build on top of the official PoolManager rather than
    /// relying on whichever router version the chain has.
    address internal constant BASE_SEPOLIA_POOL_MANAGER = 0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408;
    address internal constant BASE_SEPOLIA_V4_QUOTER = 0x4A6513c898fe1B2d0E78d3b0e0A4a151589B1cBa;
    /// @dev The account version this source deploys, recorded in the deployment file for the SDK.
    uint256 internal constant ACCOUNT_VERSION = 12;

    function isTestnet() internal view returns (bool) {
        return block.chainid == TESTNET_CHAIN_ID || block.chainid == BASE_SEPOLIA_CHAIN_ID
            || block.chainid == LOCAL_CHAIN_ID;
    }

    /// @dev How long a successor factory waits before accounts can hand positions to it: an hour on testnets, a week
    /// everywhere else.
    function successorDelay() internal view returns (uint256) {
        return isTestnet() ? 1 hours : 7 days;
    }

    /// @dev How long a fee increase waits before it applies: an hour on testnets, a week everywhere else (as long as a
    /// chunk order can live).
    function feeDelay() internal view returns (uint256) {
        return isTestnet() ? 1 hours : 7 days;
    }

    /// @dev Reverts anywhere but a testnet: for every path that deploys mock tokens, feeds or the market maker.
    function requireTestnet() internal view {
        require(isTestnet(), "mocks are testnet only");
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
        // Non-zero: the collateral is a mock Spark savings vault on USDG growing at this rate (per second, ray), priced
        // by the vault itself and entered and exited through the vault router, as on mainnet. No feed, no pool.
        uint256 vaultVsr;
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
        bool vault; // `token` is an ERC-4626 vault on USDG, bought and sold through the vault router (no feed, no pool)
        // The market's key in the deployment file and the app ("" means its collateral symbol). Markets that share a
        // collateral (v12: NVDA-galaxy, NVDA-thesis next to NVDA) need their own.
        string key;
        // Who curates the market, as the app names it ("" for none): e.g. Galaxy, Thesis.
        string curator;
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
        SkateVaultRouter vaultRouter; // enters and exits vault markets; zero until one is deployed
        // vaultRouter takes its input by approval too (v11 source), not only prefunded: v11 accounts approve it
        bool vaultRouterPull;
        uint256 accountVersion; // accountFactory's version (ACCOUNT_VERSION for one this source deployed)
        uint256 previousAccountVersion;
        // Factories older than the previous one whose accounts may still hold positions, newest first: the app,
        // keepers and alerts read them, and moves from them stay open (DeployAccounts PREDECESSORS).
        OlderAccounts[] olderAccounts;
    }

    /// @dev One entry of the file's olderAccountFactories. The version is the file's number as text: one may be 7.1,
    /// which no uint holds, and a rewrite of the file keeps it as it was.
    struct OlderAccounts {
        address factory;
        address implementation;
        string version;
    }

    /// @notice The factory a redeploy replaces, when users move from an older one instead (DeployAccounts PREVIOUS): its
    /// trim contracts are reused too.
    SkateAccountFactory internal replacedAccountFactory;

    /// @notice Whether listAccountMarket lists the market or only sets it up (guard, fee, trims) for ListAccountMarkets
    /// to list once its fee is in force (DeployAccounts LIST_LATER).
    bool internal listMarkets = true;

    /// @notice skate9's fee on each trade per market (docs/fees.md): 10 bps on longs, 1 bp on Earn's yield loops.
    uint16 internal constant LONG_FEE_BPS = 10;
    uint16 internal constant EARN_FEE_BPS = 1;

    function accountFeeBps(string memory symbol) internal pure returns (uint16) {
        return isYield(symbol) ? EARN_FEE_BPS : LONG_FEE_BPS;
    }

    /// @notice Earn's yield-bearing dollars, looped against USDG: Spark's spUSDG, Maple's syrupUSDG, Midas's mGLO and
    /// Ethena's sUSDe.
    function isYield(string memory symbol) internal pure returns (bool) {
        bytes32 s = keccak256(bytes(symbol));
        return s == keccak256("spUSDG") || s == keccak256("syrupUSDG") || s == keccak256("mGLO")
            || s == keccak256("sUSDe");
    }

    /// @notice Markets being closed to new positions: none today. syrupUSDG was one from 2026-10 (spUSDG replaced it on
    /// Earn) until 2026-12-04, when Earn began offering several strategies and it came back (ListAccountMarkets lists
    /// it again). Delisting is its own step (retireMarkets, AddMarkets with RETIRE=true): a delisted market's
    /// positions can still be reduced and closed, but an account refuses to move one in, so a new account version
    /// lists it like any other until its owners have moved their positions over.
    function isRetired(string memory) internal pure returns (bool) {
        return false;
    }

    /// @notice Markets closed to new positions by key, where a symbol can't name them: on Robinhood testnet, NVDA's 77%
    /// market and Thesis's (delisted 2026-12-04; Galaxy's is the NVDA market, as on mainnet). ListAccountMarkets
    /// leaves them unlisted.
    function isClosed(MarketDeployment memory m) internal view returns (bool) {
        if (block.chainid != 46630) return false;
        bytes32 k = keccak256(bytes(bytes(m.key).length > 0 ? m.key : m.token.symbol()));
        return k == keccak256("NVDA") || k == keccak256("NVDA-thesis");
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
    /// scheduled closure (a long weekend, 72h) and a margin. Crypto, USDG and the yield tokens' exchange rates get 26
    /// hours.
    uint32 internal constant STOCK_PRICE_AGE = 100 hours;
    uint32 internal constant DAILY_PRICE_AGE = 26 hours;
    /// @notice How far above the oracle value a buy may fill before the price counts as behind the market: 3% for
    /// stocks and crypto, 0.5% for the yield tokens (their pools trade within ~0.1% of NAV).
    uint16 internal constant PREMIUM_BPS = 300;
    uint16 internal constant YIELD_PREMIUM_BPS = 50;
    /// @notice Least USDG per chunk of a chunk order: a fill costs the keeper ~0.4M gas.
    uint128 internal constant MIN_CHUNK_USDG = 100e6;

    /// @notice Everything but crypto and the yield tokens: cbBTC and WETH, and on Base mainnet cbETH, cbXRP and SOL,
    /// which trade around the clock.
    function isStock(string memory symbol) internal pure returns (bool) {
        bytes32 s = keccak256(bytes(symbol));
        return s != keccak256("cbBTC") && s != keccak256("WETH") && s != keccak256("LAB") && s != keccak256("cbETH")
            && s != keccak256("cbXRP") && s != keccak256("SOL") && !isYield(symbol);
    }

    /// @notice The price guard for `m`: an age for each feed its oracle reads (the collateral's own feed, and USDG /
    /// USD where the oracle divides by it).
    function accountGuard(MarketDeployment memory m) internal view returns (SkateAccountFactory.Guard memory g) {
        string memory symbol = m.token.symbol();
        bool yield = isYield(symbol);
        IChainlinkOracleLike o = IChainlinkOracleLike(m.oracle);
        uint32 base = isStock(symbol) ? STOCK_PRICE_AGE : DAILY_PRICE_AGE;
        if (o.BASE_FEED_1() != address(0)) g.maxAge[0] = base;
        if (o.BASE_FEED_2() != address(0)) g.maxAge[1] = base;
        if (o.QUOTE_FEED_1() != address(0)) g.maxAge[2] = DAILY_PRICE_AGE;
        if (o.QUOTE_FEED_2() != address(0)) g.maxAge[3] = DAILY_PRICE_AGE;
        g.maxPremiumBps = yield ? YIELD_PREMIUM_BPS : PREMIUM_BPS;
        g.minChunk = MIN_CHUNK_USDG;
        if (m.poolKey.tickSpacing != 0) g.poolId = PoolId.unwrap(PoolIdLibrary.toId(m.poolKey));
        // Stock feeds follow the 24/5 session (the testnet keeper's copies too). A stock token that reports
        // oraclePaused() (the real ones, and mocks deployed from this source) must keep answering it; older testnet
        // mocks don't have it.
        g.session = isStock(symbol);
        // With the factory's cap (PAUSE_PROBE_GAS): WETH9's fallback deposits, which a staticcall can't, so the call
        // fails having burned all the gas it was handed (Base's WETH).
        (bool ok, bytes memory paused) =
            address(m.token).staticcall{gas: 100_000}(abi.encodeWithSignature("oraclePaused()"));
        g.pauseProbe = isStock(symbol) && ok && paused.length == 32;
    }

    /// @notice Deploys Morpho's PreLiquidationFactory and the account factory with `owner` as admin and `keeper` as
    /// the chunk filler, lists every market in `d` at its fee and price guard with a PreLiquidation contract for gentle
    /// trims, and allows UniversalRouter and, once there is one, the vault router. Aggregator routers are added on
    /// mainnet, where they exist. On mainnet the owner must be a TimelockController with a delay of at least 7 days,
    /// never a key or a multisig on its own (checkMainnetRoles).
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
        // Off a testnet the guard's pool checks need Uniswap's PoolManager (B:L-52).
        require(isTestnet() || address(d.uniswap.poolManager) != address(0), "no Uniswap PoolManager");
        d.accountFactory = new SkateAccountFactory(
            d.morpho, owner, feeRecipient, plFactory, successorDelay(), feeDelay(), d.uniswap.poolManager,
            movesModule(d.morpho)
        );
        d.accountFactory.setKeeper(keeper);
        // Keeper fills on stock markets stop on holidays and once the calendar runs out (v10), so it starts with one.
        d.accountFactory.setClosures(upcoming(nyseClosures(), block.timestamp));
        for (uint256 i; i < d.markets.length; ++i) {
            listAccountMarket(d, d.markets[i]);
        }
        d.accountFactory.setRouter(d.uniswap.universalRouter, true);
        if (address(d.vaultRouter) != address(0)) {
            // v11 accounts approve the vault router (it pulls exactly what they sell, so a full close never takes
            // shares parked there), which a router from before v11 can't use: deploy one that can.
            if (!d.vaultRouterPull) replaceVaultRouter(d);
            allowVaultRouter(d.accountFactory, d.vaultRouter);
        }
    }

    /// @notice Deploy a SkateVaultRouter from this source (it takes its input by approval as well as prefunded) in
    /// place of `d`'s, and list it on every older factory in `d` (the replaced, previous and older ones), whose
    /// accounts sell and close their vault positions through the file's router. A factory the broadcaster doesn't own
    /// is logged for its owner to list it on.
    function replaceVaultRouter(Deployment memory d) internal {
        d.vaultRouter = new SkateVaultRouter();
        d.vaultRouterPull = true;
        listVaultRouterOn(address(replacedAccountFactory), d.vaultRouter);
        listVaultRouterOn(address(d.previousAccountFactory), d.vaultRouter);
        for (uint256 i; i < d.olderAccounts.length; ++i) {
            listVaultRouterOn(d.olderAccounts[i].factory, d.vaultRouter);
        }
    }

    /// @notice DeployVaultRouter's swap: a router from this source in place of `d`'s (replaceVaultRouter, which lists
    /// it on the older factories too), allowed on `d`'s account factory as a router and an approval target, and the old
    /// one taken off that factory as both. The older factories keep the old one as well as the new.
    function swapVaultRouter(Deployment memory d) internal {
        SkateVaultRouter old = d.vaultRouter;
        replaceVaultRouter(d);
        allowVaultRouter(d.accountFactory, d.vaultRouter);
        if (address(old) == address(0)) return;
        if (d.accountFactory.isRouter(address(old))) d.accountFactory.setRouter(address(old), false);
        // Left an approval target, the old one would be harmless (it pulls only from its caller, and no allowed router
        // can call it as the account), but nothing should approve it any more.
        if (d.accountFactory.isSpender(address(old))) d.accountFactory.setSpender(address(old), false);
    }

    /// @notice Allow `router` on `f` as a router and an approval target: v11 accounts approve it (pull), older ones
    /// prefund it.
    function allowVaultRouter(SkateAccountFactory f, SkateVaultRouter router) internal {
        f.setRouter(address(router), true);
        f.setSpender(address(router), true);
    }

    /// @notice List `router` on the older factory `f` (zero: none) if the broadcaster owns it: as a router, and as an
    /// approval target where the version has one, so its accounts can pull from it as v11's do. Otherwise log what its
    /// owner must send. Every version has the owner and the router allowlist.
    function listVaultRouterOn(address f, SkateVaultRouter router) internal {
        if (f == address(0)) return;
        SkateAccountFactory older = SkateAccountFactory(f);
        if (older.isRouter(address(router))) return;
        if (older.owner() != msg.sender) {
            console2.log("List the vault router on this factory (setRouter, setSpender):", f);
            return;
        }
        older.setRouter(address(router), true);
        (bool ok,) = f.call(abi.encodeWithSignature("setSpender(address,bool)", address(router), true));
        if (!ok) console2.log("No approval targets on this factory; its accounts prefund the vault router:", f);
    }

    /// @notice Lists `m` on the account factory at its fee and price guard, with a PreLiquidation contract for gentle
    /// trims (one per market and parameter set: an existing one is reused).
    function listAccountMarket(Deployment memory d, MarketDeployment memory m) internal {
        // A market lists only once it has a guard. Its fee, like every increase, applies FEE_DELAY later. Off a
        // testnet every market but a vault's is checked against its pool, so a file entry without one is refused
        // rather than listed without the check (B:L-52).
        SkateAccountFactory.Guard memory g = accountGuard(m);
        require(isTestnet() || m.vault || g.poolId != bytes32(0), "market has no pool for its guard");
        d.accountFactory.setGuard(m.params, g, m.poolKey);
        d.accountFactory.setMarket(m.params, listMarkets, accountFeeBps(m.token.symbol()));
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

    /// @dev Outside a testnet the factory must end up with a slow owner and a fast guardian, and fees must go where
    /// someone chose. A plain key, a key with an EIP-7702 delegation (23 bytes of code that one key still controls) or a
    /// contract that isn't a timelock with a delay as long as a chunk order's life doesn't count.
    function checkMainnetRoles(address finalOwner, address feeRecipient, address guardian) internal view {
        require(feeRecipient != address(0), "FEE_RECIPIENT is required");
        require(guardian != address(0), "GUARDIAN is required");
        bytes memory code = finalOwner.code;
        require(code.length > 0, "FINAL_OWNER must be a timelock");
        require(!(code.length == 23 && bytes3(code) == 0xef0100), "FINAL_OWNER is a delegated key, not a timelock");
        (bool ok, bytes memory ret) = finalOwner.staticcall(abi.encodeWithSignature("getMinDelay()"));
        require(ok && ret.length == 32, "FINAL_OWNER must be a TimelockController");
        // MAX_ORDER_LIFETIME: a constant of every factory version this script deploys.
        require(abi.decode(ret, (uint256)) >= 7 days, "FINAL_OWNER's delay is shorter than a chunk order's life");
    }

    /// @notice Delists every retired market in `d` that the account factory still lists, keeping its fee.
    /// @return retired How many markets were delisted.
    function retireMarkets(Deployment memory d) internal returns (uint256 retired) {
        for (uint256 i; i < d.markets.length; ++i) {
            MarketDeployment memory m = d.markets[i];
            string memory symbol = m.token.symbol();
            if (!isRetired(symbol) || !d.accountFactory.isListed(m.id)) continue;
            d.accountFactory.setMarket(m.params, false, accountFeeBps(symbol));
            ++retired;
        }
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
            poolDepth: 10_000_000e6,
            vaultVsr: 0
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
            poolDepth: 10_000_000e6,
            vaultVsr: 0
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
            poolDepth: 5_000_000e6,
            vaultVsr: 0
        });
    }

    /// @notice USDe per sUSDe on Ethereum (sUSDe.convertToAssets(1e18)) on 2026-12-04.
    uint256 internal constant SUSDE_RATE_DEFAULT = 1_261_586_162_044_478_148;

    /// @notice Spark's savings rate on spUSDG (Robinhood Chain mainnet `vsr`, 2026-10-19): 3.80% a year.
    uint256 internal constant SPUSDG_VSR = 1_000_000_001_182_641_576_793_209_935;

    /// @notice Markets added after launch: script/AddMarkets.s.sol adds them to the live testnet, and a fresh
    /// DeploySkate deploys them with the rest. Both are yield-bearing dollars looped against USDG at 91.5% LLTV with
    /// each priced at NAV (USDG = 1, no quote feed), never at a DEX discount. syrupUSDG, spUSDG and mGLO copy their
    /// mainnet Morpho markets; sUSDe has none there.
    ///  - syrupUSDG, Maple's (mainnet market 0x919a…61c7): an 18-decimal "syrupUSDG / USDG Exchange Rate" feed the
    ///    keeper copies from Chainlink's mainnet feed; SYRUPUSDG_RATE sets the start value (default: the mainnet answer
    ///    on 2026-10-12). Its pool copies mainnet's deepest syrupUSDG/USDG pool (v4, 0.08%, tick spacing 5), whose
    ///    concentrated liquidity moves the price ~0.06% per $100k: full range needs ~350M USDG a side to match.
    ///  - spUSDG, Spark Savings USDG (mainnet market 0x0309…4114), Earn's market: a mock SparkVault V2 at Spark's
    ///    savings rate (SPUSDG_VSR; an env var of that name overrides it), priced by the vault itself (the oracle's
    ///    BASE_VAULT, sampling 1e8 shares, no feeds) as mainnet's oracle 0xe694…1574 is. Mainnet has no spUSDG pool
    ///    liquidity, so neither does the testnet: loops deposit into and redeem from the vault through the vault
    ///    router.
    ///  - mGLO, Midas Fasanara Global Open (mainnet market 0x93ed…8cdb, 18 decimals): mainnet prices it with an
    ///    8-decimal "mGLO/USD PriceLowered" feed that publishes the fund's NAV about once a month. The account
    ///    factory's guard takes a price at most MAX_PRICE_AGE (5 days) old, so the testnet feed starts from mainnet's
    ///    answer (MGLO_PRICE; default: the round of 2026-11-25) and the keeper publishes a round a day, grown at the
    ///    rate of mainnet's last rounds. Mainnet has no mGLO pool of any depth; the testnet's copies syrupUSDG's.
    ///  - sUSDe, Ethena's staked USDe (18 decimals): testnet only. Robinhood Chain's Ethena market is plain USDe,
    ///    which earns nothing to loop. An 18-decimal "sUSDe / USDG Exchange Rate" feed starts from Ethereum's
    ///    sUSDe.convertToAssets (SUSDE_RATE; default: 2026-12-04's) and the keeper grows it a round a day at Ethena's
    ///    published staking yield. Parameters as syrupUSDG's.
    function addedCollaterals() internal view returns (CollateralConfig[] memory cs) {
        // spUSDG last: the vault market, which a fresh deployment's vault router comes with.
        cs = new CollateralConfig[](4);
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
            poolDepth: 350_000_000e6,
            vaultVsr: 0
        });
        cs[1] = CollateralConfig({
            name: "Midas Fasanara Global Open (skate9 testnet)",
            symbol: "mGLO",
            decimals: 18,
            faucetAmount: 10_000e18,
            feedDescription: "mGLO/USD PriceLowered",
            feedDecimals: 8,
            feedInUsdg: true,
            initialPrice: _envPrice("MGLO_PRICE", 99_685_639),
            lltv: 0.915e18,
            seedLiquidity: 10_000_000e6,
            poolFee: 800,
            tickSpacing: 5,
            poolDepth: 350_000_000e6,
            vaultVsr: 0
        });
        cs[2] = CollateralConfig({
            name: "Staked USDe (skate9 testnet)",
            symbol: "sUSDe",
            decimals: 18,
            faucetAmount: 10_000e18,
            feedDescription: "sUSDe / USDG Exchange Rate",
            feedDecimals: 18,
            feedInUsdg: true,
            initialPrice: _envPrice("SUSDE_RATE", SUSDE_RATE_DEFAULT),
            lltv: 0.915e18,
            seedLiquidity: 10_000_000e6,
            poolFee: 800,
            tickSpacing: 5,
            poolDepth: 350_000_000e6,
            vaultVsr: 0
        });
        cs[3] = CollateralConfig({
            name: "Spark Savings USDG (skate9 testnet)",
            symbol: "spUSDG",
            decimals: 6,
            faucetAmount: 10_000e6,
            feedDescription: "",
            feedDecimals: 0,
            feedInUsdg: true,
            initialPrice: 0,
            lltv: 0.915e18,
            seedLiquidity: 10_000_000e6,
            poolFee: 0,
            tickSpacing: 0,
            poolDepth: 0,
            vaultVsr: VM.envOr("SPUSDG_VSR", SPUSDG_VSR)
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
    /// of either); on Base Sepolia the official PoolManager and V4Quoter with UniversalRouter 2.1.1 deployed on top;
    /// otherwise fresh deployments of the same code.
    function uniswapForChain(address owner, address wNative) internal returns (Uniswap memory u) {
        if (RH_UNIVERSAL_ROUTER.code.length > 0 && RH_POOL_MANAGER.code.length > 0 && RH_V4_QUOTER.code.length > 0) {
            return Uniswap(IPoolManager(RH_POOL_MANAGER), RH_V4_QUOTER, RH_UNIVERSAL_ROUTER);
        }
        if (block.chainid == BASE_SEPOLIA_CHAIN_ID && BASE_SEPOLIA_POOL_MANAGER.code.length > 0) {
            u.poolManager = IPoolManager(BASE_SEPOLIA_POOL_MANAGER);
            u.v4Quoter = BASE_SEPOLIA_V4_QUOTER;
        } else {
            u.poolManager = IPoolManager(VM.deployCode("PoolManager.sol:PoolManager", abi.encode(owner)));
            u.v4Quoter = VM.deployCode("V4Quoter.sol:V4Quoter", abi.encode(address(u.poolManager)));
        }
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
        return deploySkate(owner, owner, collaterals);
    }

    /// @notice As above, with `keeper` as the account factory's keeper and an updater on every feed (the rate setter
    /// on a vault market), as the deployment file records it.
    function deploySkate(address owner, address keeper, CollateralConfig[] memory collaterals)
        internal
        returns (Deployment memory d)
    {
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
        if (keeper != owner) {
            d.usdgFeed.setUpdater(keeper, true);
            for (uint256 i; i < d.markets.length; ++i) {
                // A vault market has no feed: the keeper copies mainnet's rate into the vault instead.
                if (d.markets[i].vault) SkateMockSparkVault(address(d.markets[i].token)).setSetter(keeper, true);
                else d.markets[i].feed.setUpdater(keeper, true);
            }
        }
        deployAccountFactory(d, owner, owner, keeper);
        d.accountVersion = ACCOUNT_VERSION;
    }

    function _deployMarket(Deployment memory d, address owner, CollateralConfig memory c)
        internal
        returns (MarketDeployment memory m)
    {
        requireTestnet();
        if (c.vaultVsr != 0) {
            _deployVault(d, owner, c, m);
        } else {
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
        }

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

        if (!m.vault) {
            (m.poolKey, m.poolIndex) = deployPool(d.marketMaker, address(m.token), address(d.usdg), m.oracle, c);
        }
    }

    /// @dev A vault market's collateral: a mock Spark vault on USDG, which mints the USDG its yield pays out, priced by
    /// a MorphoChainlinkOracleV2 that reads the vault (BASE_VAULT, sampling 1e8 shares as mainnet's does, no feeds).
    /// The vault router, deployed with the first vault market, is how accounts buy and sell it.
    function _deployVault(Deployment memory d, address owner, CollateralConfig memory c, MarketDeployment memory m)
        internal
    {
        require(c.decimals == d.usdg.decimals(), "vault shares need the asset's decimals");
        SkateMockSparkVault v =
            new SkateMockSparkVault(address(d.usdg), c.name, c.symbol, c.vaultVsr, c.faucetAmount, owner);
        d.usdg.setMinter(address(v), true);
        m.token = SkateMockToken(address(v));
        m.vault = true;
        m.oracle = d.oracleFactory
            .createMorphoChainlinkOracleV2(
                address(v),
                1e8,
                address(0),
                address(0),
                c.decimals,
                address(0),
                1,
                address(0),
                address(0),
                d.usdg.decimals(),
                keccak256(bytes(c.symbol))
            );
        if (address(d.vaultRouter) == address(0)) {
            d.vaultRouter = new SkateVaultRouter();
            d.vaultRouterPull = true;
            if (address(d.accountFactory) != address(0)) allowVaultRouter(d.accountFactory, d.vaultRouter);
        }
    }

    /// @notice Mint at least `amount` of `m`'s collateral to `to`. A vault's shares come from depositing USDG `owner`
    /// mints, so `owner` must be the caller and own USDG. It deposits 0.1% over the price now: a broadcast lands later
    /// than its simulation, when a share costs a little more.
    function mintCollateral(Deployment memory d, MarketDeployment memory m, address owner, address to, uint256 amount)
        internal
    {
        if (!m.vault) {
            m.token.mint(to, amount);
            return;
        }
        SkateMockSparkVault v = SkateMockSparkVault(address(m.token));
        uint256 assets = v.previewMint(amount) * 1001 / 1000 + 1;
        d.usdg.mint(owner, assets);
        d.usdg.approve(address(v), assets);
        v.deposit(assets, to);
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
            // The keeper updates the feed, or for a vault copies mainnet's rate (setVsr).
            if (keeper != owner) {
                if (all[n].vault) SkateMockSparkVault(address(all[n].token)).setSetter(keeper, true);
                else all[n].feed.setUpdater(keeper, true);
            }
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
    /// rate at target decays ~12.8%/day). `owner` must be the caller and able to mint the collateral (or USDG, for a
    /// vault).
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
        mintCollateral(d, m, owner, owner, collateral);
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
        checkChain(json, address(d.morpho));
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
            // Files from before v9 don't record versions: the account factory was v8 and the previous one v7.1 (7: the
            // same ABI as v7).
            d.accountVersion = versionAt(json, ".accountVersion", 8);
        }
        if (VM.keyExistsJson(json, ".previousAccountFactory")) {
            d.previousAccountFactory = SkateAccountFactory(VM.parseJsonAddress(json, ".previousAccountFactory"));
            d.previousAccountVersion = versionAt(json, ".previousAccountVersion", 7);
        }
        if (VM.keyExistsJson(json, ".olderAccountFactories")) {
            // One by one: a version may be 7.1, which no uint parses, so it is kept as text.
            uint256 n;
            while (VM.keyExistsJson(json, string.concat(".olderAccountFactories[", VM.toString(n), "]"))) ++n;
            d.olderAccounts = new OlderAccounts[](n);
            for (uint256 i; i < n; ++i) {
                string memory k = string.concat(".olderAccountFactories[", VM.toString(i), "]");
                d.olderAccounts[i] = OlderAccounts(
                    VM.parseJsonAddress(json, string.concat(k, ".factory")),
                    VM.parseJsonAddress(json, string.concat(k, ".implementation")),
                    VM.parseJsonString(json, string.concat(k, ".version"))
                );
            }
        }
        if (VM.keyExistsJson(json, ".vaultRouter")) {
            d.vaultRouter = SkateVaultRouter(VM.parseJsonAddress(json, ".vaultRouter"));
            // Files from before v11 have no flag: their router only takes prefunded input.
            d.vaultRouterPull =
                VM.keyExistsJson(json, ".vaultRouterPull") && VM.parseJsonBool(json, ".vaultRouterPull");
        }
    }

    /// @dev Reverts unless `json` is this chain's file and the RPC's chain has the file's Morpho at `morpho`: a node
    /// that only reports the chain id (a fresh local node started with 46630) has none, so no script reads its state
    /// as the file's, or rewrites the file from it.
    function checkChain(string memory json, address morpho) internal view {
        require(VM.parseJsonUint(json, ".chainId") == block.chainid, "the deployment file is another chain's");
        require(morpho.code.length > 0, "the deployment file's Morpho has no code on this RPC's chain");
    }

    /// @dev For a fresh deploy: reverts while this chain already has a deployment file, unless REPLACE=true (a local
    /// node's file is always replaced). A node that only reports a known chain id can't have its new system written
    /// over that chain's address book.
    function requireNoDeploymentFile() internal view {
        string memory path = string.concat("deployments/", VM.toString(block.chainid), ".json");
        require(
            block.chainid == LOCAL_CHAIN_ID || !VM.exists(path) || VM.envOr("REPLACE", false),
            string.concat(path, " exists: set REPLACE=true to replace it")
        );
    }

    /* RETIRING A VERSION */

    /// @dev Retire `f`: delist every market in the file with fee zero (positions there can still be reduced, closed and
    /// moved, but no longer opened), stop its keeper (older versions' fills have fewer bounds), and move every account
    /// that still stores an interest-cut rate (v5 and v6 charge the rate stored at their last action) to the zero rate
    /// now, so interest after retirement isn't charged. Only markets in the current file are delisted: a market removed
    /// from the file must be delisted by hand.
    function retireFactory(SkateAccountFactory f, Deployment memory d) internal {
        address a = address(f);
        for (uint256 i; i < d.markets.length; ++i) {
            // Every version since v1 has this setMarket.
            (bool ok,) = a.call(
                abi.encodeWithSignature(
                    "setMarket((address,address,address,address,uint256),bool,uint16)", d.markets[i].params, false, 0
                )
            );
            require(ok, "setMarket failed");
        }
        // v3 on have a keeper; older versions answer nothing.
        (bool has, bytes memory k) = a.staticcall(abi.encodeWithSignature("keeper()"));
        if (has && k.length == 32 && abi.decode(k, (address)) != address(0)) {
            (bool ok,) = a.call(abi.encodeWithSignature("setKeeper(address)", address(0)));
            require(ok, "setKeeper failed");
        }
        checkpointStoredRates(a, d);
    }

    /// @dev For each account of `factory` and each market in the file, call checkpoint(mp) where the account stores a
    /// non-zero fee rate. Uses view reads first, so nothing that would revert is broadcast; versions with no stored rate
    /// (v1 to v4, v7 on) answer nothing and are skipped.
    function checkpointStoredRates(address factory, Deployment memory d) internal {
        address[] memory accounts = accountsOf(factory);
        for (uint256 a; a < accounts.length; ++a) {
            for (uint256 i; i < d.markets.length; ++i) {
                (bool ok, bytes memory ret) =
                    accounts[a].staticcall(abi.encodeWithSignature("feeRate(bytes32)", Id.unwrap(d.markets[i].id)));
                if (!ok || ret.length != 32 || abi.decode(ret, (uint256)) == 0) continue;
                (ok,) = accounts[a].call(
                    abi.encodeWithSignature("checkpoint((address,address,address,address,uint256))", d.markets[i].params)
                );
                require(ok, "checkpoint failed");
                
            }
        }
    }

    /// @dev Every account `factory` made: accountCount/accountsPage (v5 on), or allAccounts (v4 and before).
    function accountsOf(address factory) internal view returns (address[] memory accounts) {
        (bool ok, bytes memory ret) = factory.staticcall(abi.encodeWithSignature("accountCount()"));
        if (ok && ret.length == 32) {
            uint256 n = abi.decode(ret, (uint256));
            (ok, ret) = factory.staticcall(abi.encodeWithSignature("accountsPage(uint256,uint256)", 0, n));
            require(ok, "accountsPage");
            return abi.decode(ret, (address[]));
        }
        (ok, ret) = factory.staticcall(abi.encodeWithSignature("allAccounts()"));
        if (ok) accounts = abi.decode(ret, (address[]));
    }

    /// @dev An account version from the file (`dflt` when absent). Versions are whole numbers, except v7.1, which
    /// the SDK records as 7.1: it has v7's ABI, so it reads as 7 here.
    function versionAt(string memory json, string memory key, uint256 dflt) internal view returns (uint256) {
        if (!VM.keyExistsJson(json, key)) return dflt;
        try VM.parseJsonUint(json, key) returns (uint256 v) {
            return v;
        } catch {
            return 7;
        }
    }

    /// @notice Every market in the file, in its key order.
    function loadMarkets(string memory json, Deployment memory d) internal view returns (MarketDeployment[] memory ms) {
        string[] memory keys = VM.parseJsonKeys(json, ".markets");
        ms = new MarketDeployment[](keys.length);
        for (uint256 i; i < keys.length; ++i) {
            ms[i] = loadMarket(json, keys[i], d);
            ms[i].key = keys[i];
            string memory curatorKey = string.concat(".markets.", keys[i], ".curator");
            if (VM.keyExistsJson(json, curatorKey)) ms[i].curator = VM.parseJsonString(json, curatorKey);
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
        // The id the scripts check (isListed, feeBps) must be the market of the params they then send (setMarket).
        require(
            Id.unwrap(m.params.id()) == Id.unwrap(m.id),
            string.concat("deployment file: ", k, ".id isn't the id of its params")
        );
        string memory vaultKey = string.concat(k, ".vault");
        m.vault = VM.keyExistsJson(json, vaultKey) && VM.parseJsonBool(json, vaultKey);
        if (!m.vault && VM.keyExistsJson(json, string.concat(k, ".poolIndex"))) {
            m.poolIndex = VM.parseJsonUint(json, string.concat(k, ".poolIndex"));
            m.poolKey = d.marketMaker.pool(m.poolIndex).key;
        } else if (!m.vault && VM.keyExistsJson(json, string.concat(k, ".poolTickSpacing"))) {
            // No market maker (mainnet): the pool the file records, so the account guard gets its pool check.
            int256 spacing = VM.parseJsonInt(json, string.concat(k, ".poolTickSpacing"));
            if (spacing != 0) {
                (address c0, address c1) = address(m.token) < address(d.usdg)
                    ? (address(m.token), address(d.usdg))
                    : (address(d.usdg), address(m.token));
                m.poolKey = PoolKey({
                    currency0: Currency.wrap(c0),
                    currency1: Currency.wrap(c1),
                    fee: uint24(VM.parseJsonUint(json, string.concat(k, ".poolFee"))),
                    tickSpacing: int24(spacing),
                    hooks: IHooks(VM.parseJsonAddress(json, string.concat(k, ".poolHooks")))
                });
            }
        }
    }

    /// @dev Whether forge is sending this run's transactions (--broadcast, or --resume). A dry run and a test write no
    /// deployment file, so simulating a script, against any RPC, leaves the committed address book as it is.
    function broadcasting() internal view returns (bool) {
        return VM.isContext(VmSafe.ForgeContext.ScriptBroadcast) || VM.isContext(VmSafe.ForgeContext.ScriptResume);
    }

    /// @dev Writes `json` to `path` (at `key`; "" for the whole file) when broadcasting, and says what it did.
    function saveJson(string memory json, string memory path, string memory key) internal {
        if (!broadcasting()) {
            console2.log("Dry run, not written:", path);
            return;
        }
        if (bytes(key).length == 0) VM.writeJson(json, path);
        else VM.writeJson(json, path, key);
        console2.log("Wrote", path);
    }

    /// @notice Writes deployments/<chainId>.json, which scripts/sync-deployments.mjs turns into the SDK's config. Only
    /// when broadcasting (see `broadcasting`).
    function writeDeployment(Deployment memory d, uint256 deployedAtBlock, address deployer, address keeper)
        internal
        returns (string memory path)
    {
        string memory out = deploymentJson(d, deployedAtBlock, deployer, keeper);
        path = string.concat("deployments/", VM.toString(block.chainid), ".json");
        saveJson(out, path, "");
        if (d.olderAccounts.length > 0 && broadcasting()) {
            VM.writeJson(olderAccountsJson(d.olderAccounts), path, ".olderAccountFactories");
        }
    }

    /// @notice What writeDeployment writes for `d`, but olderAccountFactories, which it fills in after (an empty
    /// placeholder here).
    function deploymentJson(Deployment memory d, uint256 deployedAtBlock, address deployer, address keeper)
        internal
        returns (string memory)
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
        // The loan token's decimals, which the SDK reads as `loanDecimals` (absent: 6, as USDG and Base's USDC have).
        // Read from the token, so a loan token with other decimals says so.
        if (address(d.usdg) != address(0)) VM.serializeUint(root, "loanDecimals", d.usdg.decimals());
        if (address(d.accountFactory) != address(0)) {
            VM.serializeAddress(root, "accountFactory", address(d.accountFactory));
            VM.serializeAddress(root, "accountImplementation", d.accountFactory.IMPLEMENTATION());
            VM.serializeUint(root, "accountVersion", d.accountVersion == 0 ? ACCOUNT_VERSION : d.accountVersion);
            // The accounts' moves module (v12 on): `migrate` and `migrateMarket` run there, by delegatecall.
            (bool hasMoves, bytes memory moves) =
                d.accountFactory.IMPLEMENTATION().staticcall(abi.encodeWithSignature("MOVES()"));
            if (hasMoves && moves.length == 32) VM.serializeAddress(root, "accountMoves", abi.decode(moves, (address)));
        }
        if (address(d.vaultRouter) != address(0)) {
            VM.serializeAddress(root, "vaultRouter", address(d.vaultRouter));
            // Whether accounts may approve the vault router rather than prefund it (the SDK's pull legs, v11 on).
            VM.serializeBool(root, "vaultRouterPull", d.vaultRouterPull);
        }
        if (address(d.previousAccountFactory) != address(0)) {
            VM.serializeAddress(root, "previousAccountFactory", address(d.previousAccountFactory));
            VM.serializeAddress(root, "previousAccountImplementation", d.previousAccountFactory.IMPLEMENTATION());
            VM.serializeUint(root, "previousAccountVersion", d.previousAccountVersion);
        }
        // Written as a placeholder here and filled in by writeDeployment once the file is out: forge serializes no
        // arrays of objects.
        if (d.olderAccounts.length > 0) VM.serializeString(root, "olderAccountFactories", "");

        string memory marketsJson;
        for (uint256 i; i < d.markets.length; ++i) {
            // The trim contract accounts authorize (the listed one, if it passes the factory's checks), pinned so the
            // keeper never takes an RPC's word for it. Zero: no trims.
            if (address(d.accountFactory) != address(0)) {
                VM.serializeAddress(
                    string.concat("market:", marketKey(d.markets[i])),
                    "preLiquidation",
                    d.accountFactory.trimmerFor(d.markets[i].params)
                );
            }
            marketsJson = VM.serializeString("markets", marketKey(d.markets[i]), marketJson(d.markets[i]));
        }
        return VM.serializeString(root, "markets", marketsJson);
    }

    /// @dev `older` as a JSON array of {factory, implementation, version} objects, each version the number it was.
    function olderAccountsJson(OlderAccounts[] memory older) internal pure returns (string memory out) {
        out = "[";
        for (uint256 i; i < older.length; ++i) {
            out = string.concat(
                out,
                i == 0 ? "" : ",",
                '{"factory":"',
                VM.toString(older[i].factory),
                '","implementation":"',
                VM.toString(older[i].implementation),
                '","version":',
                older[i].version,
                "}"
            );
        }
        out = string.concat(out, "]");
    }

    /// @notice `m`'s key in the deployment file: its own, or its collateral's symbol.
    function marketKey(MarketDeployment memory m) internal view returns (string memory) {
        return bytes(m.key).length > 0 ? m.key : m.token.symbol();
    }

    /// @dev One market's entry: the Morpho market, its feed, and its Uniswap v4 pool. A vault market has neither: its
    /// feed and pool fields are zero, with no pool index, and `vault` is true.
    function marketJson(MarketDeployment memory m) internal returns (string memory) {
        string memory k = string.concat("market:", marketKey(m));
        VM.serializeBool(k, "vault", m.vault);
        VM.serializeString(k, "key", marketKey(m));
        if (bytes(m.curator).length > 0) VM.serializeString(k, "curator", m.curator);
        VM.serializeString(k, "symbol", m.token.symbol());
        VM.serializeAddress(k, "collateralToken", address(m.token));
        VM.serializeUint(k, "collateralDecimals", m.token.decimals());
        VM.serializeAddress(k, "feed", address(m.feed));
        VM.serializeAddress(k, "oracle", m.oracle);
        VM.serializeUint(k, "lltv", m.params.lltv);
        VM.serializeUint(k, "poolFee", m.poolKey.fee);
        VM.serializeInt(k, "poolTickSpacing", m.poolKey.tickSpacing);
        VM.serializeAddress(k, "poolHooks", address(m.poolKey.hooks));
        if (!m.vault) VM.serializeUint(k, "poolIndex", m.poolIndex);
        return VM.serializeBytes32(k, "id", Id.unwrap(m.id));
    }
}
