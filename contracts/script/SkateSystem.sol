// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";

// Audited Morpho contracts, deployed unmodified. Morpho Blue, AdaptiveCurveIrm and the oracle factory pin older
// compilers, so they are built through src/deps/ and deployed from their artifacts.
import {Bundler3} from "../lib/bundler3/src/Bundler3.sol";
import {GeneralAdapter1} from "../lib/bundler3/src/adapters/GeneralAdapter1.sol";
import {WETH} from "solmate/src/tokens/WETH.sol";

// Bundler3's copy of the Morpho interfaces is the single source of the MarketParams type in Skate code.
import {IMorpho, MarketParams, Id} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {MarketParamsLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";

// Testnet-only mocks.
import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";
import {SkateMockFeed} from "../src/mocks/SkateMockFeed.sol";
import {SkateOracleSwapper} from "../src/mocks/SkateOracleSwapper.sol";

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
/// MorphoChainlinkOracleV2 per market, plus mock tokens, mock feeds and the oracle swapper.
/// Shared by the deploy script and the test suite so both exercise the same system.
abstract contract SkateSystem {
    using MarketParamsLib for MarketParams;

    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint8 internal constant FEED_DECIMALS = 8;

    struct CollateralConfig {
        string name;
        string symbol;
        uint8 decimals;
        uint256 faucetAmount;
        string feedDescription;
        int256 initialPrice; // USD, 8 decimals
        uint256 lltv; // WAD
        uint256 seedLiquidity; // USDG supplied by the deployer, in USDG units
    }

    struct MarketDeployment {
        SkateMockToken token;
        SkateMockFeed feed;
        address oracle;
        MarketParams params;
        Id id;
    }

    struct Deployment {
        IMorpho morpho;
        address irm;
        Bundler3 bundler3;
        GeneralAdapter1 generalAdapter1;
        WETH wNative;
        IMorphoChainlinkOracleV2Factory oracleFactory;
        SkateOracleSwapper swapper;
        SkateMockToken usdg;
        SkateMockFeed usdgFeed;
        MarketDeployment[] markets;
    }

    /// @dev Swapper fees: 10 bps normally, +90 bps while a price is older than 30 minutes (closed stock markets).
    uint16 internal constant SWAP_FEE_BPS = 10;
    uint16 internal constant SWAP_STALE_FEE_BPS = 90;
    uint32 internal constant SWAP_STALE_AFTER = 30 minutes;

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
            initialPrice: btcUsd,
            lltv: 0.86e18,
            seedLiquidity: 5_000_000e6
        });
        cs[1] = CollateralConfig({
            name: "NVIDIA (Skate testnet)",
            symbol: "NVDA",
            decimals: 18,
            faucetAmount: 50e18,
            feedDescription: "NVDA / USD",
            initialPrice: nvdaUsd,
            lltv: 0.77e18,
            seedLiquidity: 3_000_000e6
        });
        cs[2] = CollateralConfig({
            name: "Strategy (Skate testnet)",
            symbol: "MSTR",
            decimals: 18,
            faucetAmount: 25e18,
            feedDescription: "MSTR / USD",
            initialPrice: mstrUsd,
            lltv: 0.625e18,
            seedLiquidity: 2_000_000e6
        });
    }

    /// @param owner Owner of Morpho, the mocks, and updater of the feeds. Must be the account executing the deploy.
    function deploySkate(address owner, CollateralConfig[] memory collaterals)
        internal
        returns (Deployment memory d)
    {
        d.morpho = IMorpho(VM.deployCode("Morpho.sol:Morpho", abi.encode(owner)));
        d.irm = VM.deployCode("AdaptiveCurveIrm.sol:AdaptiveCurveIrm", abi.encode(address(d.morpho)));
        d.wNative = new WETH();
        d.bundler3 = new Bundler3();
        d.generalAdapter1 = new GeneralAdapter1(address(d.bundler3), address(d.morpho), address(d.wNative));
        d.oracleFactory =
            IMorphoChainlinkOracleV2Factory(VM.deployCode("MorphoChainlinkOracleV2Factory.sol:MorphoChainlinkOracleV2Factory"));
        d.swapper = new SkateOracleSwapper(owner, SWAP_FEE_BPS, SWAP_STALE_FEE_BPS, SWAP_STALE_AFTER);

        d.morpho.enableIrm(d.irm);

        d.usdg = new SkateMockToken("Global Dollar (Skate testnet)", "USDG", 6, 10_000e6, owner);
        d.usdgFeed = new SkateMockFeed(FEED_DECIMALS, "USDG / USD", 1e8, owner);
        d.usdg.setMinter(address(d.swapper), true);
        d.swapper.setAsset(address(d.usdg), address(d.usdgFeed), true);

        d.markets = new MarketDeployment[](collaterals.length);
        for (uint256 i; i < collaterals.length; ++i) {
            d.markets[i] = _deployMarket(d, owner, collaterals[i]);
        }
    }

    function _deployMarket(Deployment memory d, address owner, CollateralConfig memory c)
        internal
        returns (MarketDeployment memory m)
    {
        m.token = new SkateMockToken(c.name, c.symbol, c.decimals, c.faucetAmount, owner);
        m.feed = new SkateMockFeed(FEED_DECIMALS, c.feedDescription, c.initialPrice, owner);
        m.token.setMinter(address(d.swapper), true);
        d.swapper.setAsset(address(m.token), address(m.feed), true);

        m.oracle = d.oracleFactory.createMorphoChainlinkOracleV2(
            address(0),
            1,
            address(m.feed),
            address(0),
            c.decimals,
            address(0),
            1,
            address(d.usdgFeed),
            address(0),
            d.usdg.decimals(),
            keccak256(bytes(c.symbol))
        );

        if (!d.morpho.isLltvEnabled(c.lltv)) d.morpho.enableLltv(c.lltv);

        m.params = MarketParams({
            loanToken: address(d.usdg),
            collateralToken: address(m.token),
            oracle: m.oracle,
            irm: d.irm,
            lltv: c.lltv
        });
        m.id = m.params.id();
        d.morpho.createMarket(m.params);

        if (c.seedLiquidity > 0) {
            d.usdg.mint(owner, c.seedLiquidity);
            d.usdg.approve(address(d.morpho), c.seedLiquidity);
            d.morpho.supply(m.params, c.seedLiquidity, 0, owner, "");
        }
    }
}
