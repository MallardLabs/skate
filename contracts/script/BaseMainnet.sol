// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {console2} from "forge-std/console2.sol";
import {WETH} from "solmate/src/tokens/WETH.sol";
import {IMorpho, MarketParams, Id} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";

import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";
import {SkateMockFeed} from "../src/mocks/SkateMockFeed.sol";
import {IChainlinkOracleLike} from "../src/SkateAccountFactory.sol";
import {IMorphoChainlinkOracleV2Factory} from "./SkateSystem.sol";
import {BaseMirror} from "./BaseMirror.sol";

/// @notice skate9 accounts on Base mainnet: the real Morpho markets, Morpho's PreLiquidationFactory for gentle trims,
/// Uniswap v4's PoolManager for the price guard and UniversalRouter 2.1.1 as the route. The launch markets and every
/// address they need live here, for DeployBaseMainnet and its fork test. docs/base-mainnet.md has the research.
abstract contract BaseMainnet is BaseMirror {
    /// @dev Base mainnet dependencies, each checked for code on 2026-12-09 (docs/base-mainnet.md has the sources).
    address internal constant BASE_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant BASE_ADAPTIVE_CURVE_IRM = 0x46415998764C29aB2a25CbeA6254146D50D22687;
    address internal constant BASE_PRE_LIQUIDATION_FACTORY = 0x8cd16b62E170Ee0bA83D80e1F80E6085367e2aef;
    address internal constant BASE_POOL_MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;
    address internal constant BASE_V4_QUOTER = 0xE1A6C5803e3c44368b171BD680c7D32dfc92CA47;
    /// @dev UniversalRouter 2.1.1, the build the SDK encodes for (Base's older 2.0 router at 0x6fF5…9b43 decodes v4
    /// swaps without the per-hop price floor and would misread them).
    address internal constant BASE_UNIVERSAL_ROUTER = 0xFdf682F51FE81Aa4898F0AE2163d8A55c127fbC7;
    /// @dev Uniswap v3's QuoterV2, for routes through v3 pools.
    address internal constant BASE_V3_QUOTER = 0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a;

    address internal constant CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
    address internal constant CBXRP = 0xcb585250f852C6c6bf90434AB21A00f02833a4af;
    address internal constant CBETH = 0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22;
    address internal constant SOL = 0x311935Cd80B76769bF2ecC9D8Ab7635b2139cf82;
    address internal constant NVDAC = 0xb20000000000000000000078ee7ce2fE4908108C;
    address internal constant AAPLC = 0xb200000000000000000000C2e324d24d7eEcd1fb;
    address internal constant METAC = 0xb2000000000000000000008bC8786B856E61707C;
    address internal constant SPCXC = 0xb2000000000000000000007b9fcbd005511aCBd5;
    address internal constant GOOGLC = 0xb2000000000000000000002D0BA3164cc74f58B7;
    address internal constant DESPXA = 0x9c5C365e764829876243d0b289733B9D2b729685;

    /// @notice One launch market: Base's own Morpho market (checked on chain at deploy), the pool its price guard
    /// reads, and the route the fork test trades through.
    struct BaseMarket {
        string key;
        bytes32 id;
        address collateral;
        uint8 decimals;
        uint256 lltv;
        address oracle;
        /// A hookless Uniswap v4 collateral/USDC pool for the price guard (tick spacing 0: none). Off the test chains
        /// the factory lists no market priced by feeds without one.
        uint24 guardFee;
        int24 guardTickSpacing;
        /// Uniswap v3 path from the collateral to USDC, and back (empty: through the guard's v4 pool).
        bytes sell;
        bytes buy;
        /// Why the deploy leaves the market out ("" when it lists it).
        string skip;
    }

    /// @notice The roles a mainnet factory ends up with: a TimelockController owner (it accepts the handover), a
    /// guardian, the keeper (a key with no code) and the fee recipient.
    struct BaseRoles {
        address finalOwner;
        address guardian;
        address keeper;
        address feeRecipient;
    }

    /// @notice Base's launch markets against USDC, the deepest Morpho market on each collateral (Morpho API and
    /// idToMarketParams, 2026-12-09). Supply and borrowable USDC on that day are in docs/base-mainnet.md, with the
    /// other markets on the same collateral.
    function baseMarkets() internal pure returns (BaseMarket[] memory ms) {
        ms = new BaseMarket[](11);
        // $1.09B supplied. Route: the v3 0.05% pool ($4.4M); guard: the v4 0.05% pool ($523k).
        ms[0] = _market(
            "cbBTC",
            0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836,
            CBBTC,
            8,
            0.86e18,
            0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9,
            500,
            10,
            _direct(CBBTC, 500),
            ""
        );
        // $81.8M. Route: the v3 0.3% pool ($71M); guard: the v4 0.3% WETH pool ($196k; most v4 ETH liquidity is
        // native ETH, which the guard can't name).
        ms[1] = _market(
            "WETH",
            0x8793cf302b8ffd655ab97bd1c695dbd967807e8367a65cb2f4edaf1380ba1bda,
            BASE_WETH,
            18,
            0.86e18,
            0xFEa2D58cEfCb9fcb597723c6bAE66fFE4193aFE4,
            3000,
            60,
            _direct(BASE_WETH, 3000),
            ""
        );
        // $43.1M. Uniswap holds little cbXRP: its v3 1% pool ($59k) sits over the oracle and fills no buy within 1.5%,
        // so the route is the guard's v4 0.3% pool ($10k), good for about $180 either way.
        ms[2] = _market(
            "cbXRP",
            0xd4a903dc6d949519060c7707f9604fdc9772c046e05c2e3a8fce0bd7196e4109,
            CBXRP,
            6,
            0.625e18,
            0x031b2EFC8d70042Ac8d9f5c793c4149eC4b60fdE,
            3000,
            60,
            _guardPoolRoute(),
            ""
        );
        // $16.0M. No USDC pool of any size: routed cbETH -> WETH (v3 0.01%) -> USDC (v3 0.3%). Guard: the only
        // hookless v4 cbETH/USDC pool, about $80, which anyone can move.
        ms[3] = _market(
            "cbETH",
            0x0ca10126f6c94cbd9cf0a48cc9516ae5e3dec5aa68303e6d988ee37c5149bf0d,
            CBETH,
            18,
            0.77e18,
            0x97FF9CbD7E77348b2B8FfBB883bF29452aD18295,
            100,
            1,
            _via(CBETH, 100, BASE_WETH, 3000),
            ""
        );
        // $6.0M. Route: the v3 0.3% pool ($71k).
        ms[4] = _market(
            "SOL",
            0x7dc02ff6c536b1d49d7fba770438d79f5bd1f1c78884629b7d1aaee19675782b,
            SOL,
            9,
            0.625e18,
            0xE9725430f3A72611ac72EdDc650625bce4F45DC7,
            0,
            0,
            _direct(SOL, 3000),
            "no hookless v4 SOL/USDC pool for the price guard"
        );
        // Coinbase's tokenized stocks (B20, 8 decimals). $786 supplied, $75 borrowable. Route: the v3 0.3% pool
        // ($64k); guard: the hookless v4 0.99% pool ($50k, little traded).
        ms[5] = _market(
            "NVDAc",
            0xb4b42dd66cef25614b94510a910d54b2c148e7621d22b4271566724beda63d13,
            NVDAC,
            8,
            0.625e18,
            0x4F698C04d01d9CebCDd9494c189aBdD6C5453f84,
            9900,
            99,
            _direct(NVDAC, 3000),
            ""
        );
        ms[6] = _market(
            "AAPLc",
            0xae1a30486234bf7e7ac166c7c03d9bc5f2cd8a39be2c48e73c665ac7148c3c28,
            AAPLC,
            8,
            0.625e18,
            0xEcC5c9bf18CB2CfC94C2f7EFf8BDd5837A60AB0e,
            0,
            0,
            _direct(AAPLC, 3000),
            "no hookless v4 AAPLc/USDC pool for the price guard"
        );
        ms[7] = _market(
            "METAc",
            0x44b343b5087c0bd34207cb5c199f12030777bf6b8c0a128438246f1212f37ca5,
            METAC,
            8,
            0.625e18,
            0x4752B27dFc1931eb9a5DFEFC7FBC9d0af9020dC7,
            0,
            0,
            _direct(METAC, 3000),
            "no hookless v4 METAc/USDC pool for the price guard"
        );
        ms[8] = _market(
            "SPCXc",
            0xce983b9ee6344e16ebbcc66812f23caafc63ae83fcc14fa29b66c7e69e9cecf6,
            SPCXC,
            8,
            0.625e18,
            0x9079857a2b5FFfC3d87052b11b866a185B4A6483,
            0,
            0,
            _direct(SPCXC, 10_000),
            "no hookless v4 SPCXc/USDC pool for the price guard"
        );
        // $5.5k supplied, $589 borrowable. Route: the v3 1% pool ($46k); guard: the hookless v4 0.25% pool ($24k).
        ms[9] = _market(
            "GOOGLc",
            0xa3913d896b7e9c0e0a84f1be27d376cf2065616101cb7c44674af8a154e684cc,
            GOOGLC,
            8,
            0.77e18,
            0x24DC11055aa5b2C5692E4B77d7285c4f0fd9Cf99,
            2500,
            25,
            _direct(GOOGLC, 10_000),
            ""
        );
        // Centrifuge's S&P 500 fund (18 decimals). Its NAV feed answers only callers Centrifuge allows.
        ms[10] = _market(
            "deSPXA",
            0x4440abd9eff38ebf76b8f64c074682acef8c89e77555075478a7582883206604,
            DESPXA,
            18,
            0.77e18,
            0x98c27f1C7772d66bCF837F0b8A435A31E6e85b6d,
            0,
            0,
            _direct(DESPXA, 500),
            "its feed reverts NotTolled for the factory, and no hookless v4 deSPXA/USDC pool"
        );
    }

    function _market(
        string memory key,
        bytes32 id,
        address collateral,
        uint8 decimals,
        uint256 lltv,
        address oracle,
        uint24 guardFee,
        int24 guardTickSpacing,
        bytes[2] memory route,
        string memory skip
    ) private pure returns (BaseMarket memory) {
        return BaseMarket({
            key: key,
            id: id,
            collateral: collateral,
            decimals: decimals,
            lltv: lltv,
            oracle: oracle,
            guardFee: guardFee,
            guardTickSpacing: guardTickSpacing,
            sell: route[0],
            buy: route[1],
            skip: skip
        });
    }

    /// @dev One v3 pool between `token` and USDC: [sell path, buy path].
    function _direct(address token, uint24 fee) private pure returns (bytes[2] memory) {
        return [abi.encodePacked(token, fee, BASE_USDC), abi.encodePacked(BASE_USDC, fee, token)];
    }

    /// @dev No v3 path: the route is the guard's v4 pool.
    function _guardPoolRoute() private pure returns (bytes[2] memory) {}

    /// @dev Two v3 pools, through `mid`.
    function _via(address token, uint24 fee1, address mid, uint24 fee2) private pure returns (bytes[2] memory) {
        return [
            abi.encodePacked(token, fee1, mid, fee2, BASE_USDC),
            abi.encodePacked(BASE_USDC, fee2, mid, fee1, token)
        ];
    }

    /// @notice The Base contracts and every launch market the deploy lists, each checked against Base's Morpho.
    function baseDeployment() internal view returns (Deployment memory d) {
        require(block.chainid == BASE_MAINNET_CHAIN_ID, "Base mainnet only");
        d.morpho = IMorpho(BASE_MORPHO);
        d.irm = BASE_ADAPTIVE_CURVE_IRM;
        d.wNative = WETH(payable(BASE_WETH));
        d.oracleFactory = IMorphoChainlinkOracleV2Factory(BASE_ORACLE_FACTORY);
        d.uniswap = Uniswap(IPoolManager(BASE_POOL_MANAGER), BASE_V4_QUOTER, BASE_UNIVERSAL_ROUTER);
        d.usdg = SkateMockToken(BASE_USDC);
        d.usdgFeed = SkateMockFeed(BASE_USDC_USD_FEED);
        BaseMarket[] memory ms = baseMarkets();
        uint256 n;
        for (uint256 i; i < ms.length; ++i) {
            if (bytes(ms[i].skip).length == 0) ++n;
        }
        d.markets = new MarketDeployment[](n);
        n = 0;
        for (uint256 i; i < ms.length; ++i) {
            if (bytes(ms[i].skip).length == 0) d.markets[n++] = baseMarketDeployment(ms[i]);
        }
    }

    /// @notice `c` as the account factory lists it, after checking Base's Morpho has exactly that market: USDC against
    /// the collateral, at the oracle, IRM and LLTV the config names, and the collateral's decimals.
    function baseMarketDeployment(BaseMarket memory c) internal view returns (MarketDeployment memory m) {
        MarketParams memory mp = IMorpho(BASE_MORPHO).idToMarketParams(Id.wrap(c.id));
        require(
            mp.loanToken == BASE_USDC && mp.collateralToken == c.collateral && mp.oracle == c.oracle
                && mp.irm == BASE_ADAPTIVE_CURVE_IRM && mp.lltv == c.lltv,
            string.concat(c.key, ": Base's market has other params")
        );
        require(SkateMockToken(c.collateral).decimals() == c.decimals, string.concat(c.key, ": decimals"));
        m.token = SkateMockToken(c.collateral);
        m.feed = SkateMockFeed(IChainlinkOracleLike(c.oracle).BASE_FEED_1());
        m.oracle = c.oracle;
        m.params = mp;
        m.id = Id.wrap(c.id);
        m.key = c.key;
        if (c.guardTickSpacing != 0) {
            (address c0, address c1) = c.collateral < BASE_USDC ? (c.collateral, BASE_USDC) : (BASE_USDC, c.collateral);
            m.poolKey = PoolKey({
                currency0: Currency.wrap(c0),
                currency1: Currency.wrap(c1),
                fee: c.guardFee,
                tickSpacing: c.guardTickSpacing,
                hooks: IHooks(address(0))
            });
        }
    }

    /// @notice Deploys the account factory (with the account implementation and the moves module) on Base's Morpho,
    /// sets up every listable launch market (price guard, skate9's fee, a gentle-trim contract from Morpho's
    /// PreLiquidationFactory), allows UniversalRouter 2.1.1, names the keeper and guardian, and hands ownership to the
    /// timelock, which must accept it. `admin` is the address sending the calls (the broadcaster). With `listNow` false
    /// the markets are set up unlisted: the timelock lists them once their fees are in force (FEE_DELAY, 7 days).
    function deployBaseMainnet(address admin, BaseRoles memory r, bool listNow) internal returns (Deployment memory d) {
        checkMainnetRoles(r.finalOwner, r.feeRecipient, r.guardian);
        require(r.keeper != address(0) && r.keeper.code.length == 0, "KEEPER must be a key-held address with no code");
        d = baseDeployment();
        listMarkets = listNow;
        deployAccountFactory(d, admin, r.feeRecipient, r.keeper, BASE_PRE_LIQUIDATION_FACTORY);
        d.accountVersion = ACCOUNT_VERSION;
        d.accountFactory.setGuardian(r.guardian);
        d.accountFactory.transferOwnership(r.finalOwner);
    }

    function logBaseDeployment(Deployment memory d) internal view {
        console2.log("SkateAccountFactory", address(d.accountFactory));
        console2.log("Account implementation", d.accountFactory.IMPLEMENTATION());
        console2.log("Pending owner (accepts through the timelock)", d.accountFactory.pendingOwner());
        for (uint256 i; i < d.markets.length; ++i) {
            console2.log(d.markets[i].key, d.accountFactory.isListed(d.markets[i].id) ? "listed" : "set up, unlisted");
        }
        BaseMarket[] memory ms = baseMarkets();
        for (uint256 i; i < ms.length; ++i) {
            if (bytes(ms[i].skip).length > 0) console2.log(ms[i].key, "left out:", ms[i].skip);
        }
    }
}
