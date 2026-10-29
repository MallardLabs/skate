// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {Bundler3} from "../lib/bundler3/src/Bundler3.sol";
import {GeneralAdapter1} from "../lib/bundler3/src/adapters/GeneralAdapter1.sol";
import {WETH} from "solmate/src/tokens/WETH.sol";
import {IMorpho, MarketParams, Market, Id} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MarketParamsLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";

import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";
import {SkateMockFeed} from "../src/mocks/SkateMockFeed.sol";
import {SkateMarketMaker, IMorphoOracle} from "../src/mocks/SkateMarketMaker.sol";
import {SkateMirrorIrm} from "../src/mocks/SkateMirrorIrm.sol";
import {SkateFaucet} from "../src/mocks/SkateFaucet.sol";
import {SkateMirrorRouter} from "../src/mocks/SkateMirrorRouter.sol";
import {SkateSystem, IMorphoChainlinkOracleV2Factory} from "./SkateSystem.sol";

/// @dev Base's B20 factory precompile (base-std v1.0.0 IB20Factory, trimmed to what the mirror uses).
interface IB20FactoryLike {
    function createB20(uint8 variant, bytes32 salt, bytes calldata params, bytes[] calldata initCalls)
        external
        returns (address token);
}

/// @dev Base's policy registry precompile (base-std v1.0.0 IPolicyRegistry). PolicyType 0 is BLOCKLIST.
interface IPolicyRegistryLike {
    function createPolicy(address admin, uint8 policyType) external returns (uint64 policyId);
}

/// @dev The B20 token calls the mirror makes (base-std v1.0.0 IB20, IB20Asset).
interface IB20Like {
    function grantRole(bytes32 role, address account) external;
    function updatePolicy(bytes32 policyScope, uint64 newPolicyId) external;
    function updateMultiplier(uint256 newMultiplier) external;
}

/// @dev B20AssetCreateParams, version 1.
struct B20AssetParams {
    uint8 version;
    string name;
    string symbol;
    address initialAdmin;
    uint8 decimals;
}

/// @notice TESTNET ONLY. A Base Sepolia copy of Base mainnet's Morpho stock markets: Coinbase's tokenized stocks (B20
/// tokens, 8 decimals, a blocklist on every transfer scope, as mainnet's) and Centrifuge's deSPXA, each borrowing USDC
/// at its mainnet market's LLTV through a MorphoChainlinkOracleV2 that reads one feed and takes USDC as $1, as mainnet's
/// oracles do. The deploy reads Base mainnet (BASE_RPC_URL) for each market's params, feed answer, supply, borrow
/// rate and B20 multiplier; from then on the worker's keeper copies them every minute: feed rounds, the supplied USDC
/// and the borrowed USDC (from its own position, net of everyone else's), the borrow rate (SkateMirrorIrm) and the
/// multiplier. Pools are Uniswap v4 full-range positions the market maker holds at the oracle, sized so a $10k and a
/// $100k trade cost about what Base mainnet's aggregators charged on 2026-10-26 (fee plus price impact, half the
/// round trip).
/// @dev The deployer owns Morpho (SkateMirrorIrm needs an owner who can enable it), the mocks, the B20 tokens' admin
/// role and the market maker. The keeper gets what mirroring needs: feed updater, rate setter, USDC minter and the B20
/// MINT_ROLE (its own supply and collateral) and OPERATOR_ROLE (the multiplier).
abstract contract BaseMirror is SkateSystem {
    using MarketParamsLib for MarketParams;

    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 internal constant BASE_MAINNET_CHAIN_ID = 8453;
    /// @dev Morpho Blue on Base mainnet: the markets the mirror copies.
    address internal constant BASE_MORPHO = 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb;
    /// @dev Chainlink's USDC / USD on Base mainnet. Mainnet's stock oracles don't read it (USDC counts as $1); the
    /// mirror copies it into the deployment's loan-token feed for the app.
    address internal constant BASE_USDC_USD_FEED = 0x7e860098F58bBFC8648a4311b374B1D669a2bc6B;
    /// @dev Predeploys and canonical contracts, the same on Base mainnet and Base Sepolia.
    address internal constant BASE_WETH = 0x4200000000000000000000000000000000000006;
    address internal constant BASE_ORACLE_FACTORY = 0x2DC205F24BCb6B311E5cdf0745B0741648Aebd3d;
    IB20FactoryLike internal constant B20_FACTORY = IB20FactoryLike(0xB20f000000000000000000000000000000000000);
    IPolicyRegistryLike internal constant POLICY_REGISTRY =
        IPolicyRegistryLike(0x8453000000000000000000000000000000000002);

    uint8 internal constant B20_ASSET = 0;
    uint8 internal constant BLOCKLIST = 0;
    bytes32 internal constant MINT_ROLE = keccak256("MINT_ROLE");
    bytes32 internal constant BURN_ROLE = keccak256("BURN_ROLE");
    bytes32 internal constant PAUSE_ROLE = keccak256("PAUSE_ROLE");
    bytes32 internal constant UNPAUSE_ROLE = keccak256("UNPAUSE_ROLE");
    bytes32 internal constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

    /// @notice The keeper's starting collateral on each market: worth this many times the market's mainnet supply
    /// (at least MIN_KEEPER_COLLATERAL USDC), so it can borrow all of it at a 10% LTV. It mints more as supply grows.
    uint256 internal constant KEEPER_COLLATERAL_MULTIPLE = 10;
    uint256 internal constant MIN_KEEPER_COLLATERAL = 100_000e6;

    /// @notice One mirrored market. `poolFee` (hundredths of a bip) and `poolDepth` (USDC a side, full range) come from
    /// Base mainnet KyberSwap quotes on 2026-10-26: per-side cost c10 and c100 at $10k and $100k (half each round
    /// trip), fitted as fee + size / depth (with fee at least 0.01%).
    struct MirrorMarket {
        string symbol;
        string name;
        /// A Coinbase stock: a B20 token. Otherwise (deSPXA, an ordinary ERC-20 on mainnet) a SkateMockToken.
        bool b20;
        uint8 decimals;
        uint8 feedDecimals;
        string feedDescription;
        uint256 faucetAmount;
        uint24 poolFee;
        int24 tickSpacing;
        uint256 poolDepth;
        bytes32 mainnetId;
        address mainnetFeed;
        address mainnetToken;
    }

    /// @notice What the deploy adds to a Deployment: the faucet and each market's mainnet source.
    struct Mirror {
        SkateMirrorIrm irm;
        SkateFaucet faucet;
        /// Where the markets trade: mainnet's aggregator prices, which the keeper copies (deployMirrorRouter).
        SkateMirrorRouter router;
        uint64 policyId;
        MirrorMarket[] markets;
    }

    /// @notice Base mainnet's largest Morpho market with a Chainlink oracle per asset (2026-10-26): the seven Coinbase
    /// stocks at 62.5% LLTV and deSPXA at 77%. Faucet amounts are about $2,500 of each.
    function baseMirrorMarkets() internal pure returns (MirrorMarket[] memory ms) {
        ms = new MirrorMarket[](8);
        // c10 0.085%, c100 0.52%.
        ms[0] = _stock(
            "NVDAc",
            "NVIDIA Corporation",
            12e8,
            400,
            10,
            20_000_000e6,
            0xb4b42dd66cef25614b94510a910d54b2c148e7621d22b4271566724beda63d13,
            0x04689a41629776563E6822F76f2e57D148d28513,
            0xb20000000000000000000078ee7ce2fE4908108C
        );
        // c10 0.03%, c100 0.59%.
        ms[1] = _stock(
            "SPCXc",
            "Space Exploration Technologies Corp.",
            17e8,
            100,
            1,
            17_000_000e6,
            0xce983b9ee6344e16ebbcc66812f23caafc63ae83fcc14fa29b66c7e69e9cecf6,
            0x6A634B235903C4ad6376892180d6fF8612e3Fa68,
            0xb2000000000000000000007b9fcbd005511aCBd5
        );
        // c10 0.27%, c100 6.0%: mainnet's buy side is thin past $10k, and the pool is too.
        ms[2] = _stock(
            "AAPLc",
            "Apple Inc.",
            7e8,
            500,
            10,
            1_700_000e6,
            0xae1a30486234bf7e7ac166c7c03d9bc5f2cd8a39be2c48e73c665ac7148c3c28,
            0x787f13dEa48Db0897CbCDD985de77809D837F988,
            0xb200000000000000000000C2e324d24d7eEcd1fb
        );
        // c10 0.11%, c100 0.47%.
        ms[3] = _stock(
            "METAc",
            "Meta Platforms Inc.",
            4e8,
            700,
            10,
            25_000_000e6,
            0x44b343b5087c0bd34207cb5c199f12030777bf6b8c0a128438246f1212f37ca5,
            0x6526aE6797A76123638b863AeE4dD27Ba4E4b27D,
            0xb2000000000000000000008bC8786B856E61707C
        );
        // c10 0.037%, c100 0.24%.
        ms[4] = _stock(
            "AMZNc",
            "Amazon.com Inc.",
            10e8,
            100,
            1,
            44_000_000e6,
            0xcca091ada0a486dd74743ab5f1b1b972adefaad357e2634fd7362a0d798dcd42,
            0x06A8E4b3aBB3B7543d8396FB2B763d22820cB295,
            0xb200000000000000000000d9192b6B456483C2E8
        );
        // c10 0.22%, c100 0.54%.
        ms[5] = _stock(
            "TSLAc",
            "Tesla Inc.",
            6e8,
            1800,
            30,
            28_000_000e6,
            0xc819df1685193012fc1d189e4ae22f6658442805f121303aebb04c81bd6d55d5,
            0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4,
            0xb2000000000000000000001e800a7f5189430cD0
        );
        // c10 0.14%, c100 0.39%.
        ms[6] = _stock(
            "MSFTc",
            "Microsoft Corporation",
            5e8,
            1100,
            20,
            36_000_000e6,
            0x4f9329a87a70e722cdab07b3647ef705671b25079d4f3bae559be5cfe12a7318,
            0xeB10A6c9aa7E537aEd766C08c35Dae35B321b18c,
            0xB200000000000000000000Ab99cFa739E253872B
        );
        // c10 0.08%, c100 0.35%. Mainnet's oracle reads an 18-decimal NAV feed with no description.
        ms[7] = MirrorMarket({
            symbol: "deSPXA",
            name: "S&P 500 DeFi (Centrifuge) (skate9 testnet)",
            b20: false,
            decimals: 18,
            feedDecimals: 18,
            feedDescription: "deSPXA / USD NAV",
            faucetAmount: 3e18,
            poolFee: 500,
            tickSpacing: 10,
            poolDepth: 33_000_000e6,
            mainnetId: 0x4440abd9eff38ebf76b8f64c074682acef8c89e77555075478a7582883206604,
            mainnetFeed: 0x97165Ad36D96567a521958cc46914160B968752b,
            mainnetToken: 0x9c5C365e764829876243d0b289733B9D2b729685
        });
    }

    function _stock(
        string memory symbol,
        string memory name,
        uint256 faucetAmount,
        uint24 poolFee,
        int24 tickSpacing,
        uint256 poolDepth,
        bytes32 mainnetId,
        address mainnetFeed,
        address mainnetToken
    ) private pure returns (MirrorMarket memory) {
        return MirrorMarket({
            symbol: symbol,
            name: string.concat(name, " (skate9 testnet)"),
            b20: true,
            decimals: 8,
            feedDecimals: 8,
            feedDescription: string.concat("Coinbase ", _ticker(symbol)),
            faucetAmount: faucetAmount,
            poolFee: poolFee,
            tickSpacing: tickSpacing,
            poolDepth: poolDepth,
            mainnetId: mainnetId,
            mainnetFeed: mainnetFeed,
            mainnetToken: mainnetToken
        });
    }

    /// @dev "NVDAc" -> "NVDA": mainnet's feeds are named after the ticker.
    function _ticker(string memory symbol) private pure returns (string memory) {
        bytes memory s = bytes(symbol);
        bytes memory t = new bytes(s.length - 1);
        for (uint256 i; i < t.length; ++i) {
            t[i] = s[i];
        }
        return string(t);
    }

    /* DEPLOY */

    /// @notice Deploys the mirror: Morpho with SkateMirrorIrm, Bundler3 and GeneralAdapter1, mock USDC and its feed,
    /// the faucet, the market maker on the official v4 PoolManager, every market in `ms` with its feed, oracle, pool,
    /// mainnet supply (on the keeper's behalf) and mainnet borrow rate, and the account factory. `owner` must be the
    /// account executing the deploy.
    function deployBaseMirror(address owner, address keeper, MirrorMarket[] memory ms)
        internal
        returns (Deployment memory d, Mirror memory x)
    {
        require(block.chainid == BASE_SEPOLIA_CHAIN_ID, "the Base mirror deploys to Base Sepolia only");
        _deployMirrorCore(d, x, owner, keeper);
        x.markets = ms;
        d.markets = new MarketDeployment[](ms.length);
        for (uint256 i; i < ms.length; ++i) {
            d.markets[i] = _deployMirrorMarket(d, x, owner, keeper, ms[i]);
        }
        if (keeper != owner) {
            x.irm.setSetter(keeper, true);
            d.usdgFeed.setUpdater(keeper, true);
            for (uint256 i; i < d.markets.length; ++i) {
                d.markets[i].feed.setUpdater(keeper, true);
            }
        }
        deployAccountFactory(d, owner, owner, keeper);
        d.accountVersion = ACCOUNT_VERSION;
        x.router = deployMirrorRouter(d, owner, keeper, ms);
    }

    /// @notice Deploys SkateMirrorRouter, where the markets trade instead of their pools: an aggregator stand-in that
    /// fills at mainnet's aggregator prices, which the keeper copies every few minutes. It gets mint rights on the loan
    /// token and every collateral, starting quotes (the oracle price, the pool fee as the spread and a slope from the
    /// pool's depth, until the keeper's first copy), the keeper as setter, and a place on the account factory's router
    /// and spender allowlists. `owner` must own the mocks and the factory and hold the B20 tokens' admin role.
    function deployMirrorRouter(Deployment memory d, address owner, address keeper, MirrorMarket[] memory ms)
        internal
        returns (SkateMirrorRouter router)
    {
        router = new SkateMirrorRouter(address(d.usdg), d.usdg.decimals(), owner);
        d.usdg.setMinter(address(router), true);
        address[] memory collaterals = new address[](d.markets.length);
        SkateMirrorRouter.Quote[] memory quotes = new SkateMirrorRouter.Quote[](d.markets.length);
        for (uint256 i; i < d.markets.length; ++i) {
            MarketDeployment memory m = d.markets[i];
            MirrorMarket memory c = _mirrorMarket(ms, m.token.symbol());
            if (c.b20) IB20Like(address(m.token)).grantRole(MINT_ROLE, address(router));
            else m.token.setMinter(address(router), true);
            // poolFee is in hundredths of a bip (1e-6), the spread in WAD; the slope makes a trade of the pool's
            // depth cost all of it, as a full-range pool roughly does.
            uint64 spread = uint64(uint256(c.poolFee) * 1e12);
            uint64 slope = uint64(1e18 * 10 ** d.usdg.decimals() / c.poolDepth);
            collaterals[i] = address(m.token);
            quotes[i] = SkateMirrorRouter.Quote(IOracle(m.oracle).price(), spread, spread, slope, slope, 0);
        }
        router.setQuotes(collaterals, quotes);
        if (keeper != owner) router.setSetter(keeper, true);
        d.accountFactory.setRouter(address(router), true);
        d.accountFactory.setSpender(address(router), true);
    }

    function _mirrorMarket(MirrorMarket[] memory ms, string memory symbol) internal pure returns (MirrorMarket memory) {
        for (uint256 i; i < ms.length; ++i) {
            if (keccak256(bytes(ms[i].symbol)) == keccak256(bytes(symbol))) return ms[i];
        }
        revert(string.concat("not a mirror market: ", symbol));
    }

    /// @dev Everything but the markets and the account factory.
    function _deployMirrorCore(Deployment memory d, Mirror memory x, address owner, address keeper) internal {
        d.morpho = IMorpho(VM.deployCode("Morpho.sol:Morpho", abi.encode(owner)));
        x.irm = new SkateMirrorIrm(d.morpho, owner);
        d.irm = address(x.irm);
        d.morpho.enableIrm(d.irm);
        d.wNative = WETH(payable(BASE_WETH));
        d.bundler3 = new Bundler3();
        d.generalAdapter1 = new GeneralAdapter1(address(d.bundler3), address(d.morpho), BASE_WETH);
        d.oracleFactory = IMorphoChainlinkOracleV2Factory(BASE_ORACLE_FACTORY);
        d.uniswap = uniswapForChain(owner, BASE_WETH);
        d.marketMaker = new SkateMarketMaker(owner, d.uniswap.poolManager, ALIGN_THRESHOLD_BPS);
        x.faucet = new SkateFaucet(owner);

        d.usdg = new SkateMockToken("USD Coin (skate9 testnet)", "USDC", 6, 10_000e6, owner);
        d.usdgFeed = new SkateMockFeed(FEED_DECIMALS, "USDC / USD", _mainnetAnswer(BASE_USDC_USD_FEED), owner);
        d.usdg.setMinter(address(d.marketMaker), true);
        d.usdg.setMinter(address(x.faucet), true);
        d.usdg.setMinter(keeper, true);
        x.faucet.setAmount(address(d.usdg), d.usdg.faucetAmount());

        // One blocklist for every token and scope, as Coinbase's tokens share one on mainnet. Nobody is on it. Policy
        // ids come from a chain-wide counter, so a broadcast creates it first (B20_POLICY_ID, see DeployBaseTestnet):
        // one created inside the deploy could get a different id on chain than in the simulation the token calls
        // were built from.
        x.policyId = uint64(VM.envOr("B20_POLICY_ID", uint256(0)));
        if (x.policyId == 0) x.policyId = POLICY_REGISTRY.createPolicy(owner, BLOCKLIST);
    }

    function _deployMirrorMarket(
        Deployment memory d,
        Mirror memory x,
        address owner,
        address keeper,
        MirrorMarket memory c
    ) internal returns (MarketDeployment memory m) {
        m.token = c.b20 ? _createStock(d, x, owner, keeper, c) : _createMock(d, x, owner, keeper, c);
        x.faucet.setAmount(address(m.token), c.faucetAmount);
        m.feed = new SkateMockFeed(c.feedDecimals, c.feedDescription, _mainnetAnswer(c.mainnetFeed), owner);
        m.oracle = _mirrorOracle(d, m, c);
        _createMirrorMarket(d, m, c.mainnetId);
        _seedMirrorMarket(d, x, m, owner, keeper, c.mainnetId);
        CollateralConfig memory pool;
        pool.poolFee = c.poolFee;
        pool.tickSpacing = c.tickSpacing;
        pool.poolDepth = c.poolDepth;
        (m.poolKey, m.poolIndex) = deployPool(d.marketMaker, address(m.token), address(d.usdg), m.oracle, pool);
    }

    /// @dev As mainnet's: the collateral's feed alone, USDC taken as $1 (no quote feed).
    function _mirrorOracle(Deployment memory d, MarketDeployment memory m, MirrorMarket memory c)
        internal
        returns (address)
    {
        return d.oracleFactory
            .createMorphoChainlinkOracleV2(
                address(0),
                1,
                address(m.feed),
                address(0),
                c.decimals,
                address(0),
                1,
                address(0),
                address(0),
                d.usdg.decimals(),
                keccak256(abi.encode("skate9-mirror", c.symbol, address(m.feed)))
            );
    }

    /// @dev The Morpho market at the mainnet market's LLTV, borrowing the mock USDC through the mirror IRM.
    function _createMirrorMarket(Deployment memory d, MarketDeployment memory m, bytes32 mainnetId) internal {
        uint256 lltv = _mainnetParams(mainnetId).lltv;
        if (!d.morpho.isLltvEnabled(lltv)) d.morpho.enableLltv(lltv);
        m.params = MarketParams({
            loanToken: address(d.usdg), collateralToken: address(m.token), oracle: m.oracle, irm: d.irm, lltv: lltv
        });
        m.id = m.params.id();
        d.morpho.createMarket(m.params);
    }

    /// @dev Mainnet's supply, on the keeper's behalf so it can follow mainnet down as well as up; mainnet's borrow
    /// rate; and the keeper's collateral, so its first run can borrow mainnet's borrow.
    function _seedMirrorMarket(
        Deployment memory d,
        Mirror memory x,
        MarketDeployment memory m,
        address owner,
        address keeper,
        bytes32 mainnetId
    ) internal {
        Market memory mk = _mainnetMarket(mainnetId);
        if (mk.totalSupplyAssets > 0) {
            d.usdg.mint(owner, mk.totalSupplyAssets);
            d.usdg.approve(address(d.morpho), mk.totalSupplyAssets);
            d.morpho.supply(m.params, mk.totalSupplyAssets, 0, keeper, "");
        }
        MarketParams[] memory one = new MarketParams[](1);
        uint256[] memory rate = new uint256[](1);
        one[0] = m.params;
        rate[0] = _mainnetRate(_mainnetParams(mainnetId), mk);
        x.irm.setRates(one, rate);

        uint256 value = mk.totalSupplyAssets * KEEPER_COLLATERAL_MULTIPLE;
        if (value < MIN_KEEPER_COLLATERAL) value = MIN_KEEPER_COLLATERAL;
        uint256 collateral = value * 1e36 / IOracle(m.oracle).price();
        m.token.mint(owner, collateral);
        m.token.approve(address(d.morpho), collateral);
        d.morpho.supplyCollateral(m.params, collateral, keeper, "");
    }

    /// @dev A B20 asset token on the shared blocklist, with mainnet's multiplier. Roles: the deployer mints and
    /// pauses, the market maker mints and burns, the faucet mints, the keeper mints and sets the multiplier.
    function _createStock(Deployment memory d, Mirror memory x, address owner, address keeper, MirrorMarket memory c)
        internal
        returns (SkateMockToken)
    {
        uint256 multiplier = _mainnetMultiplier(c.mainnetToken);
        bytes[] memory init = new bytes[](multiplier == 1e18 ? 12 : 13);
        bytes32[4] memory scopes = [
            keccak256("TRANSFER_SENDER_POLICY"),
            keccak256("TRANSFER_RECEIVER_POLICY"),
            keccak256("TRANSFER_EXECUTOR_POLICY"),
            keccak256("MINT_RECEIVER_POLICY")
        ];
        for (uint256 i; i < 4; ++i) {
            init[i] = abi.encodeCall(IB20Like.updatePolicy, (scopes[i], x.policyId));
        }
        init[4] = abi.encodeCall(IB20Like.grantRole, (MINT_ROLE, owner));
        init[5] = abi.encodeCall(IB20Like.grantRole, (PAUSE_ROLE, owner));
        init[6] = abi.encodeCall(IB20Like.grantRole, (UNPAUSE_ROLE, owner));
        init[7] = abi.encodeCall(IB20Like.grantRole, (MINT_ROLE, address(d.marketMaker)));
        init[8] = abi.encodeCall(IB20Like.grantRole, (BURN_ROLE, address(d.marketMaker)));
        init[9] = abi.encodeCall(IB20Like.grantRole, (MINT_ROLE, address(x.faucet)));
        init[10] = abi.encodeCall(IB20Like.grantRole, (MINT_ROLE, keeper));
        init[11] = abi.encodeCall(IB20Like.grantRole, (OPERATOR_ROLE, keeper));
        if (multiplier != 1e18) init[12] = abi.encodeCall(IB20Like.updateMultiplier, (multiplier));
        bytes memory params = abi.encode(B20AssetParams(1, c.name, c.symbol, owner, c.decimals));
        bytes32 salt = keccak256(abi.encode("skate9-mirror", c.symbol, VM.envOr("B20_SALT", uint256(1))));
        return SkateMockToken(B20_FACTORY.createB20(B20_ASSET, salt, params, init));
    }

    function _createMock(Deployment memory d, Mirror memory x, address owner, address keeper, MirrorMarket memory c)
        internal
        returns (SkateMockToken t)
    {
        t = new SkateMockToken(c.name, c.symbol, c.decimals, c.faucetAmount, owner);
        t.setMinter(address(d.marketMaker), true);
        t.setMinter(address(x.faucet), true);
        t.setMinter(keeper, true);
    }

    /* BASE MAINNET READS */

    function _mainnetParams(bytes32 id) internal returns (MarketParams memory) {
        return abi.decode(_mainnetCall(BASE_MORPHO, abi.encodeCall(IMorpho.idToMarketParams, (Id.wrap(id)))), (MarketParams));
    }

    function _mainnetMarket(bytes32 id) internal returns (Market memory) {
        return abi.decode(_mainnetCall(BASE_MORPHO, abi.encodeCall(IMorpho.market, (Id.wrap(id)))), (Market));
    }

    /// @dev The mainnet market's borrow rate per second now, as its IRM reports it.
    function _mainnetRate(MarketParams memory mp, Market memory mk) internal returns (uint256) {
        return abi.decode(
            _mainnetCall(mp.irm, abi.encodeWithSignature(
                "borrowRateView((address,address,address,address,uint256),(uint128,uint128,uint128,uint128,uint128,uint128))",
                mp,
                mk
            )),
            (uint256)
        );
    }

    function _mainnetAnswer(address feed) internal returns (int256 answer) {
        (, answer,,,) = abi.decode(
            _mainnetCall(feed, abi.encodeWithSignature("latestRoundData()")), (uint80, int256, uint256, uint256, uint80)
        );
    }

    function _mainnetMultiplier(address token) internal returns (uint256) {
        return abi.decode(_mainnetCall(token, abi.encodeWithSignature("multiplier()")), (uint256));
    }

    function _mainnetCall(address to, bytes memory data) internal returns (bytes memory) {
        string memory rpc = VM.envOr("BASE_RPC_URL", string("https://mainnet.base.org"));
        string memory params =
            string.concat('[{"to":"', VM.toString(to), '","data":"', VM.toString(data), '"},"latest"]');
        return VM.rpc(rpc, "eth_call", params);
    }

    /* DEPLOYMENT FILE */

    /// @notice Serializes the Base-only fields of `json` (deployments/84532.json as it is) ahead of writeDeployment, so
    /// a script that rewrites the file, like DeployAccounts replacing the account factory, keeps them.
    function keepBaseFields(string memory json, MarketDeployment[] memory markets) internal {
        VM.serializeString("root", "loanSymbol", VM.parseJsonString(json, ".loanSymbol"));
        VM.serializeString("root", "irmKind", VM.parseJsonString(json, ".irmKind"));
        VM.serializeAddress("root", "faucet", VM.parseJsonAddress(json, ".faucet"));
        VM.serializeAddress("root", "mirrorRouter", VM.parseJsonAddress(json, ".mirrorRouter"));
        VM.serializeUint("root", "mirrorChainId", VM.parseJsonUint(json, ".mirrorChainId"));
        VM.serializeAddress("root", "mirrorMorpho", VM.parseJsonAddress(json, ".mirrorMorpho"));
        VM.serializeAddress("root", "mirrorLoanFeed", VM.parseJsonAddress(json, ".mirrorLoanFeed"));
        VM.serializeUint("root", "b20PolicyId", VM.parseJsonUint(json, ".b20PolicyId"));
        for (uint256 i; i < markets.length; ++i) {
            string memory symbol = markets[i].token.symbol();
            string memory k = string.concat("market:", symbol);
            string memory at = string.concat(".markets.", symbol, ".");
            VM.serializeBool(k, "b20", VM.parseJsonBool(json, string.concat(at, "b20")));
            VM.serializeBytes32(k, "mirrorMarketId", VM.parseJsonBytes32(json, string.concat(at, "mirrorMarketId")));
            VM.serializeAddress(k, "mirrorFeed", VM.parseJsonAddress(json, string.concat(at, "mirrorFeed")));
            VM.serializeAddress(k, "mirrorToken", VM.parseJsonAddress(json, string.concat(at, "mirrorToken")));
        }
    }

    /// @notice Writes deployments/84532.json: the usual file plus the loan token's symbol, the faucet, the IRM's kind
    /// and each market's mainnet source, which the worker's mirror keeper reads.
    function writeBaseDeployment(
        Deployment memory d,
        Mirror memory x,
        uint256 deployedAtBlock,
        address deployer,
        address keeper
    ) internal returns (string memory) {
        // Keys serialized ahead into the same objects end up in what writeDeployment writes.
        VM.serializeString("root", "loanSymbol", "USDC");
        VM.serializeString("root", "irmKind", "mirror");
        VM.serializeAddress("root", "faucet", address(x.faucet));
        VM.serializeAddress("root", "mirrorRouter", address(x.router));
        VM.serializeUint("root", "mirrorChainId", BASE_MAINNET_CHAIN_ID);
        VM.serializeAddress("root", "mirrorMorpho", BASE_MORPHO);
        VM.serializeAddress("root", "mirrorLoanFeed", BASE_USDC_USD_FEED);
        VM.serializeUint("root", "b20PolicyId", x.policyId);
        for (uint256 i; i < x.markets.length; ++i) {
            string memory k = string.concat("market:", x.markets[i].symbol);
            VM.serializeBool(k, "b20", x.markets[i].b20);
            VM.serializeBytes32(k, "mirrorMarketId", x.markets[i].mainnetId);
            VM.serializeAddress(k, "mirrorFeed", x.markets[i].mainnetFeed);
            VM.serializeAddress(k, "mirrorToken", x.markets[i].mainnetToken);
        }
        return writeDeployment(d, deployedAtBlock, deployer, keeper);
    }
}
