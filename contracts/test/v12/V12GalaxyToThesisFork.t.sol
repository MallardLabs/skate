// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {
    IMorpho,
    MarketParams,
    Id,
    Position,
    Authorization,
    Signature
} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";

import {SkateAccount} from "../../src/SkateAccount.sol";
import {SkateAccountCore, Swap, SignedAuthorization} from "../../src/SkateAccountCore.sol";
import {SkateAccountMoves, MigrateParams} from "../../src/SkateAccountMoves.sol";
import {SkateAccountFactory, IChainlinkOracleLike} from "../../src/SkateAccountFactory.sol";

/// @dev A stand-in router for the fork (Robinhood mainnet may have no route for NVDA): it fills at the Morpho oracle
/// price less 10 bps from its own inventory. Prefunded: it treats whatever it holds above its books as the input.
contract V12ForkOracleRouter {
    IOracle public immutable ORACLE;
    address public immutable COLLATERAL;
    mapping(address => uint256) public books;

    constructor(IOracle oracle, address collateral) {
        ORACLE = oracle;
        COLLATERAL = collateral;
    }

    function sync(address token) external {
        books[token] = IERC20(token).balanceOf(address(this));
    }

    function swap(address tokenIn, address tokenOut, address to) external {
        uint256 amountIn = IERC20(tokenIn).balanceOf(address(this)) - books[tokenIn];
        uint256 price = ORACLE.price();
        uint256 out = tokenIn == COLLATERAL ? amountIn * price / 1e36 : amountIn * 1e36 / price;
        out = out * 9_990 / 10_000;
        books[tokenIn] += amountIn;
        books[tokenOut] -= out;
        require(IERC20(tokenOut).transfer(to, out), "transfer");
    }
}

/// @notice Rehearsal on a Robinhood Chain mainnet fork (chain 4663): a v12 factory and moves module deployed against
/// the real Morpho, listing Galaxy's NVDA/USDG 62.5% market and Thesis's 38.5% one (same NVDA, USDG and oracle).
/// A ~2x position on Galaxy, held (a) by the user's wallet and (b) by the user's skate9 account, moves to Thesis with
/// a pay-down (wallet USDG plus a sale through a stand-in router) and lands under 38.5% with margin.
///
/// Notes on the fork:
///   - Skipped when the RPC can't be reached (RH_MAINNET_RPC_URL overrides the public endpoint; FORK_BLOCK pins one).
///   - The factory is deployed under a testnet chain id (46630) and then the fork's id is restored: mainnet rules
///     want 7-day fee/successor delays and a Uniswap pool in every guard, and this rehearsal has neither. Nothing
///     the move does reads the chain id (Morpho's signature domain was fixed at its deployment, on 4663).
///   - NVDA comes from Morpho's own balance (it holds the markets' collateral) by prank, not deal(): the stock token
///     is a proxy whose balance slot stdstore needn't find, and a transfer also proves the token lets the account,
///     Morpho and the router move it. USDG comes from deal().
///   - Thesis has ~1 USDG supplied on mainnet today, so the fork supplies liquidity first (as a lender would).
contract V12GalaxyToThesisForkTest is Test {
    using MorphoBalancesLib for IMorpho;

    IMorpho internal constant MORPHO = IMorpho(0x9D53d5E3bd5E8d4Cbfa6DB1ca238AEA02E651010);
    address internal constant NVDA = 0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant ORACLE = 0x37CF511fA79B8446f1C23D6a81Df117F28240bE0;
    Id internal constant GALAXY = Id.wrap(0xf5ff7d546af5e72f3912d2aa723088fd0bf66fddc158714995637714d9db6e4c);
    Id internal constant THESIS = Id.wrap(0xaa5c15428a5532e10f6ef598ff1bfcaffe41f3c3b37247399adb35a1cb5702e2);
    uint16 internal constant FEE = 10;

    bytes32 internal constant AUTHORIZATION_TYPEHASH = keccak256(
        "Authorization(address authorizer,address authorized,bool isAuthorized,uint256 nonce,uint256 deadline)"
    );

    bool internal forked;
    SkateAccountFactory internal factory;
    V12ForkOracleRouter internal router;
    MarketParams internal galaxy;
    MarketParams internal thesis;
    address internal treasury = makeAddr("fork treasury");

    modifier onFork() {
        if (!forked) {
            vm.skip(true, "Robinhood mainnet RPC unreachable");
            return;
        }
        _;
    }

    function setUp() public {
        forked = _fork();
        if (!forked) return;
        assertEq(block.chainid, 4663, "Robinhood Chain mainnet");
        _readMarkets();
        _deploySkate();
        _fund();
    }

    function _rpc() internal view returns (string memory) {
        return vm.envOr("RH_MAINNET_RPC_URL", string("https://rpc.mainnet.chain.robinhood.com"));
    }

    function _fork() internal returns (bool) {
        uint256 blockNumber = vm.envOr("FORK_BLOCK", uint256(0));
        if (blockNumber == 0) {
            try vm.createSelectFork(_rpc()) {
                return true;
            } catch {
                return false;
            }
        }
        try vm.createSelectFork(_rpc(), blockNumber) {
            return true;
        } catch {
            return false;
        }
    }

    function _readMarkets() internal {
        galaxy = _params(GALAXY);
        thesis = _params(THESIS);
        assertEq(galaxy.lltv, 0.625e18);
        assertEq(thesis.lltv, 0.385e18);
        assertEq(galaxy.collateralToken, NVDA);
        assertEq(thesis.collateralToken, NVDA);
        assertEq(galaxy.loanToken, USDG);
        assertEq(thesis.loanToken, USDG);
        assertEq(galaxy.oracle, ORACLE);
        assertEq(thesis.oracle, ORACLE);
    }

    function _deploySkate() internal {
        vm.chainId(46_630);
        address moves = address(new SkateAccountMoves(MORPHO));
        factory = new SkateAccountFactory(MORPHO, address(this), treasury, address(0), 0, 0, IPoolManager(address(0)), moves);
        factory.setGuard(galaxy, _guard(), _noPool());
        factory.setMarket(galaxy, true, FEE);
        factory.setGuard(thesis, _guard(), _noPool());
        factory.setMarket(thesis, true, FEE);
        router = new V12ForkOracleRouter(IOracle(ORACLE), NVDA);
        factory.setRouter(address(router), true);
        vm.chainId(4663);
    }

    /// @dev The router's inventory, and liquidity on both markets.
    function _fund() internal {
        _nvda(address(router), 100e18);
        deal(USDG, address(router), 100_000e6);
        router.sync(NVDA);
        router.sync(USDG);
        address lender = makeAddr("fork lender");
        deal(USDG, lender, 100_000e6);
        vm.startPrank(lender);
        IERC20(USDG).approve(address(MORPHO), type(uint256).max);
        MORPHO.supply(galaxy, 50_000e6, 0, lender, "");
        MORPHO.supply(thesis, 50_000e6, 0, lender, "");
        vm.stopPrank();
    }

    /* HELPERS */

    function _params(Id id) internal view returns (MarketParams memory) {
        return MORPHO.idToMarketParams(id);
    }

    function _guard() internal view returns (SkateAccountFactory.Guard memory g) {
        IChainlinkOracleLike o = IChainlinkOracleLike(ORACLE);
        uint32 age = factory.MAX_PRICE_AGE();
        if (o.BASE_FEED_1() != address(0)) g.maxAge[0] = age;
        if (o.BASE_FEED_2() != address(0)) g.maxAge[1] = age;
        if (o.QUOTE_FEED_1() != address(0)) g.maxAge[2] = age;
        if (o.QUOTE_FEED_2() != address(0)) g.maxAge[3] = age;
    }

    function _noPool() internal pure returns (PoolKey memory k) {}

    function _nvda(address to, uint256 amount) internal {
        vm.prank(address(MORPHO));
        IERC20(NVDA).transfer(to, amount);
    }

    function _price() internal view returns (uint256) {
        return IOracle(ORACLE).price();
    }

    function _ltv(MarketParams memory mp, address who) internal returns (uint256) {
        MORPHO.accrueInterest(mp);
        (uint256 debt, uint256 value) = factory.health(mp, who);
        return debt * 1e18 / value;
    }

    function _route(address tokenIn, address tokenOut, address to) internal view returns (Swap memory) {
        return Swap({
            target: address(router),
            spender: address(0),
            prefund: true,
            data: abi.encodeCall(V12ForkOracleRouter.swap, (tokenIn, tokenOut, to))
        });
    }

    function _signed(uint256 pk, address authorizer, address authorized, bool on, uint256 nonce)
        internal
        view
        returns (SignedAuthorization memory)
    {
        Authorization memory a = Authorization({
            authorizer: authorizer,
            authorized: authorized,
            isAuthorized: on,
            nonce: nonce,
            deadline: block.timestamp + 1 hours
        });
        bytes32 digest = keccak256(
            abi.encodePacked("\x19\x01", MORPHO.DOMAIN_SEPARATOR(), keccak256(abi.encode(AUTHORIZATION_TYPEHASH, a)))
        );
        (uint8 v, bytes32 r, bytes32 s_) = vm.sign(pk, digest);
        return SignedAuthorization({authorization: a, signature: Signature({v: v, r: r, s: s_})});
    }

    /// @dev The move to Thesis: `pullLoan` USDG from the wallet and `sell` NVDA through the stand-in router, landing
    /// at or under 33% (Thesis liquidates at 38.5%).
    function _toThesis(address source, address acct, uint256 pullLoan, uint256 sell)
        internal
        view
        returns (MigrateParams memory p)
    {
        p.from = galaxy;
        p.to = thesis;
        p.source = source;
        p.maxFeeBps = FEE;
        p.pullLoan = pullLoan;
        p.sell = sell;
        p.minLoanOut = sell * _price() / 1e36 * 98 / 100;
        p.maxOracleDeviationBps = 200;
        p.maxLtv = 0.33e18;
        p.deadline = block.timestamp + 10 minutes;
        p.swap = _route(NVDA, USDG, acct);
    }

    /* (a) THE WALLET'S OWN MORPHO POSITION */

    function test_fork_walletGalaxyToThesis() public onFork {
        (address w, uint256 pk) = makeAddrAndKey("fork wallet");
        address acct = factory.accountOf(w);
        uint256 debt = _walletOnGalaxy(w);
        MigrateParams memory p = _toThesis(w, acct, 600e6, 3e18);
        uint256 n = MORPHO.nonce(w);
        p.allow = _signed(pk, w, acct, true, n);
        p.revoke = _signed(pk, w, acct, false, n + 1);
        uint256 tNvda = IERC20(NVDA).balanceOf(treasury);
        uint256 tUsdg = IERC20(USDG).balanceOf(treasury);
        _runWallet(w, acct, p);

        assertFalse(MORPHO.isAuthorized(w, acct), "permission revoked");
        uint256 walletFee = (20e18 * FEE + 9_999) / 10_000;
        assertEq(IERC20(NVDA).balanceOf(treasury) - tNvda, walletFee, "the wallet's fee, in NVDA");
        assertGt(IERC20(USDG).balanceOf(treasury) - tUsdg, 0, "the sale's fee, in USDG");
        assertEq(MORPHO.position(THESIS, acct).collateral, 20e18 - 3e18 - walletFee);
        _assertLanded(w, acct, debt - 600e6);
    }

    /// @dev ~2x on Galaxy straight on Morpho: 20 NVDA in, half its value borrowed (LTV ~50%). Returns the debt.
    function _walletOnGalaxy(address w) internal returns (uint256 debt) {
        _nvda(w, 20e18);
        uint256 borrow = 20e18 * _price() / 1e36 / 2;
        vm.startPrank(w);
        IERC20(NVDA).approve(address(MORPHO), 20e18);
        MORPHO.supplyCollateral(galaxy, 20e18, w, "");
        MORPHO.borrow(galaxy, borrow, 0, w, w);
        vm.stopPrank();
        assertApproxEqRel(_ltv(galaxy, w), 0.5e18, 0.01e18);
        debt = MORPHO.expectedBorrowAssets(galaxy, w);
        deal(USDG, w, borrow + 1_000e6);
    }

    function _runWallet(address w, address acct, MigrateParams memory p) internal {
        vm.startPrank(w);
        IERC20(USDG).approve(acct, type(uint256).max);
        uint256 g = gasleft();
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrateMarket, (p)));
        emit log_named_uint("fork gas: wallet move, pull + sale", g - gasleft());
        vm.stopPrank();
    }

    /// @dev `source` is off Galaxy, `acct` is on Thesis at or under 33% with less than `debtBelow` owed, holding
    /// nothing.
    function _assertLanded(address source, address acct, uint256 debtBelow) internal {
        assertEq(MORPHO.position(GALAXY, source).collateral, 0, "left Galaxy");
        assertEq(MORPHO.position(GALAXY, source).borrowShares, 0);
        uint256 ltv = _ltv(thesis, acct);
        emit log_named_decimal_uint("Thesis LTV after the move", ltv, 16);
        assertLe(ltv, 0.33e18, "lands under 38.5% with margin");
        assertLt(MORPHO.expectedBorrowAssets(thesis, acct), debtBelow);
        assertEq(IERC20(USDG).balanceOf(acct), 0);
        assertEq(IERC20(NVDA).balanceOf(acct), 0);
    }

    /* (b) THE USER'S SKATE9 ACCOUNT */

    function test_fork_accountGalaxyToThesis() public onFork {
        address user = makeAddr("fork user");
        address acct = factory.accountOf(user);
        _accountOnGalaxy(user, acct);
        Position memory before = MORPHO.position(GALAXY, acct);
        uint256 debt = MORPHO.expectedBorrowAssets(galaxy, acct);

        // As is, the position doesn't fit Thesis.
        MigrateParams memory p = _toThesis(acct, acct, 0, 0);
        vm.prank(user);
        vm.expectRevert(bytes("insufficient collateral"));
        SkateAccountMoves(acct).migrateMarket(p);

        p = _toThesis(acct, acct, 400e6, 3e18);
        uint256 tNvda = IERC20(NVDA).balanceOf(treasury);
        vm.prank(user);
        uint256 g = gasleft();
        SkateAccountMoves(acct).migrateMarket(p);
        emit log_named_uint("fork gas: account move, pull + sale", g - gasleft());

        assertEq(MORPHO.position(THESIS, acct).collateral, before.collateral - 3e18, "no collateral fee: own position");
        assertEq(IERC20(NVDA).balanceOf(treasury), tNvda);
        _assertLanded(acct, acct, debt - 400e6);
    }

    /// @dev Open ~2x on Galaxy through the account: 10 NVDA in, ~10 NVDA more bought with USDG borrowed there.
    function _accountOnGalaxy(address user, address acct) internal {
        _nvda(user, 10e18);
        deal(USDG, user, 5_000e6);
        vm.startPrank(user);
        IERC20(NVDA).approve(acct, type(uint256).max);
        IERC20(USDG).approve(acct, type(uint256).max);
        vm.stopPrank();
        // Field by field: a struct literal this wide runs the IR out of stack.
        SkateAccount.OpenParams memory op;
        op.market = galaxy;
        op.depositCollateral = 10e18;
        op.borrowAssets = 10e18 * _price() / 1e36 * 101 / 100;
        op.minCollateralOut = 9.8e18;
        op.maxOracleDeviationBps = 300;
        op.deadline = block.timestamp + 10 minutes;
        op.maxFeeBps = FEE;
        op.maxLtv = 0.55e18;
        op.swap = _route(USDG, NVDA, acct);
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (op)));
        uint256 ltv0 = _ltv(galaxy, acct);
        emit log_named_decimal_uint("Galaxy LTV after the open", ltv0, 16);
        assertApproxEqRel(ltv0, 0.5e18, 0.03e18);
    }
}
