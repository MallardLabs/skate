// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {
    IMorpho,
    MarketParams,
    Id,
    Position,
    Authorization,
    Signature
} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";
import {Call} from "../lib/bundler3/src/interfaces/IBundler3.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";

import {SkateAccount, Swap, SignedAuthorization, PreLiquidationParams, ChunkParams} from "../src/SkateAccount.sol";
import {SkateAccountCore} from "../src/SkateAccountCore.sol";
import {SkateAccountMoves} from "../src/SkateAccountMoves.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";
import {SkateBundles} from "./SkateBundles.sol";
import {IPreLiquidationFactory} from "./SkateLeverage.t.sol";
import {SkateAccountBase, IPreLiquidate} from "./SkateAccountBase.sol";

/// @dev A keeper route that trims the very account it fills while the swap runs, then pays it collateral as the
/// "output" (in production: UniversalRouter through a hooked pool, or an aggregator that can make arbitrary calls).
contract TrimRoute {
    function run(MarketParams calldata mp, address pl, address acct, uint256 shares, uint256 forward) external {
        IERC20(mp.loanToken).approve(pl, type(uint256).max);
        IPreLiquidate(pl).preLiquidate(acct, 0, shares, "");
        IERC20(mp.collateralToken).transfer(acct, forward);
    }
}

/// @dev An aggregator-style route that notes the account's Morpho collateral as it starts, then swaps on
/// UniversalRouter like MockAggregator.
contract SpyRoute {
    uint256 public seen;

    function swap(
        IMorpho morpho,
        Id id,
        address acct,
        address router,
        PoolKey calldata pool,
        address tokenIn,
        uint256 amountIn
    ) external {
        seen = morpho.position(id, acct).collateral;
        IERC20(tokenIn).transferFrom(msg.sender, router, amountIn);
        (bool ok, bytes memory ret) =
            router.call(SkateBundles.swapCalldata(pool, tokenIn, SkateBundles.Bounds(0, 0), acct, block.timestamp));
        if (!ok) {
            assembly { revert(add(ret, 32), mload(ret)) }
        }
    }
}

/// @dev A contract that says the user owns it, and names whatever factory it likes as its maker.
contract FakeSource {
    address public owner;
    address public FACTORY;

    constructor(address owner_, address factory_) {
        owner = owner_;
        FACTORY = factory_;
    }

    function auth(IMorpho m, address who) external {
        m.setAuthorization(who, true);
    }
}

/// @dev A factory that vouches for any account.
contract FakeFactory {
    function isAccount(address) external pure returns (bool) {
        return true;
    }
}

/// @dev Shared setup for the v5 regression tests (the audit findings and their fixes).
abstract contract SkateAccountV5Base is SkateAccountBase {
    using MorphoBalancesLib for IMorpho;

    uint256 internal constant MSTR = 2;
    address internal keeper = makeAddr("keeper");

    bytes32 internal constant AUTHORIZATION_TYPEHASH = keccak256(
        "Authorization(address authorizer,address authorized,bool isAuthorized,uint256 nonce,uint256 deadline)"
    );

    /// @dev A first chunk well over any market's minimum, for checkOrder calls about the later chunks.
    uint256 internal constant FIRST_IN = 1_000e6;

    function _id() internal view returns (Id) {
        return market(NVDA).id;
    }

    function nvda() internal view returns (IERC20) {
        return IERC20(address(market(NVDA).token));
    }

    function usdg() internal view returns (IERC20) {
        return IERC20(address(d.usdg));
    }

    /// @dev A UniversalRouter buy of market `i`'s collateral, paid to the account.
    function _buyOn(uint256 i) internal view returns (Swap memory) {
        return Swap({
            target: d.uniswap.universalRouter,
            spender: address(0),
            prefund: true,
            data: SkateBundles.swapCalldata(
                market(i).poolKey, address(d.usdg), SkateBundles.Bounds(0, 0), acct, vm.getBlockTimestamp()
            )
        });
    }

    /// @dev 4 chunks of USDG at (1 + `borrowPerDeposit`)x on market `i`, as in SkateAccountChunks.
    function _orderOn(uint256 i, uint256 equity, uint256 borrowPerDeposit, uint64 maxLtv)
        internal
        returns (SkateAccount.OpenParams memory first, ChunkParams memory rest)
    {
        uint256 dep = equity / 4;
        uint256 borrow = dep * borrowPerDeposit;
        first = SkateAccount.OpenParams({
            market: market(i).params,
            depositCollateral: 0,
            depositLoan: dep,
            borrowAssets: borrow,
            minCollateralOut: quote(i, address(d.usdg), dep + borrow) * 995 / 1000,
            maxOracleDeviationBps: DEV_BPS,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            maxFeeBps: 100,
            maxLtv: 1e18,
            swap: _buyOn(i)
        });
        rest = ChunkParams({
            depositLoan: equity - dep,
            borrowAssets: borrow * 3,
            chunks: 3,
            maxOracleDeviationBps: 100,
            minInterval: 60,
            deadline: uint40(vm.getBlockTimestamp() + 1 hours),
            maxLtv: maxLtv
        });
    }

    /// @dev 40k USDG opened at 3x on NVDA in 4 chunks, the rest left to the keeper.
    function _chunkSetup() internal returns (SkateAccount.OpenParams memory first, ChunkParams memory rest) {
        factory.setKeeper(keeper);
        deal(address(d.usdg), user, 40_000e6);
        (first, rest) = _orderOn(NVDA, 40_000e6, 2, 0.72e18);
    }

    function _place(SkateAccount.OpenParams memory first, ChunkParams memory rest) internal {
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
    }

    function _place() internal {
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        _place(first, rest);
    }

    /// @dev What the keeper's next fill on NVDA spends.
    function _next() internal view returns (uint256 loanIn, uint256 borrow) {
        SkateAccountCore.ChunkOrder memory o = orderOf(_id());
        loanIn = o.chunksLeft == 1 ? o.loanLeft : o.loanLeft / o.chunksLeft;
        borrow = o.chunksLeft == 1 ? o.borrowLeft : o.borrowLeft / o.chunksLeft;
    }

    /// @dev A keeper fill with a 1-wei minimum: only the order's own oracle floor stands behind it. The route is the
    /// keeper's: exactly what the fill swaps, the rest swept back (S-01).
    function _fill() internal returns (uint256) {
        SkateAccountCore.ChunkOrder memory o = orderOf(_id());
        Swap memory s = urSwap(address(d.usdg));
        if (o.chunksLeft != 0) {
            (uint256 loanIn, uint256 borrow) = _next();
            s = urBuy(fillIn(loanIn + borrow, o.feeBps));
        }
        vm.prank(keeper, keeper);
        return account().fillChunk(_id(), 1, s);
    }

    function _closeFromWallet(uint256 pull) internal {
        vm.prank(user);
        account()
            .repay(
                SkateAccount.RepayParams({
                    market: mp(), pull: pull, repayShares: type(uint256).max, withdrawCollateral: type(uint256).max
                })
            );
    }

    function _withdrawAll() internal {
        vm.prank(user);
        account()
            .repay(
                SkateAccount.RepayParams({market: mp(), pull: 0, repayShares: 0, withdrawCollateral: type(uint256).max})
            );
    }

    /// @dev Gentle trims as SkateSystem lists them (start 3 points under NVDA's 77% LLTV, 1-2% fee).
    function _listTrims() internal returns (address pl) {
        pl = _trimmer(trimParams(mp()).preLltv);
        factory.setPreLiquidation(mp(), pl);
    }

    function _trimmer(uint256 preLltv) internal returns (address) {
        PreLiquidationParams memory t = trimParams(mp());
        t.preLltv = preLltv;
        return IPreLiquidationFactory(plFactory).createPreLiquidation(_id(), t);
    }

    function _trim(address pl, uint256 shares) internal {
        address t = makeAddr("trimmer");
        deal(address(d.usdg), t, 1_000_000e6);
        vm.startPrank(t);
        d.usdg.approve(pl, type(uint256).max);
        IPreLiquidate(pl).preLiquidate(acct, 0, shares, "");
        vm.stopPrank();
    }

    function _liquidate(uint256 seized, uint256 shares) internal {
        address liq = makeAddr("liquidator");
        deal(address(d.usdg), liq, 1_000_000e6);
        vm.startPrank(liq);
        d.usdg.approve(address(d.morpho), type(uint256).max);
        d.morpho.liquidate(mp(), acct, seized, shares, "");
        vm.stopPrank();
    }

    /// @dev Sets NVDA's feed so the account sits at `ltv` (WAD). The oracle is answer * 1e16 per collateral wei.
    function _priceAtLtv(uint256 ltv) internal {
        uint256 answer = owed() * 1e38 / (ltv * pos(NVDA, acct).collateral);
        market(NVDA).feed.setAnswer(int256(answer), vm.getBlockTimestamp());
    }

    /// @dev Other borrowers take NVDA's market to 90% utilization: realistic rates, and a share price that doesn't
    /// reset when the account's own debt leaves.
    function _busyMarket() internal {
        seedUtilization(d, d.markets[NVDA], address(this), 9_000);
    }

    function _empty() internal pure returns (SignedAuthorization memory e) {}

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
            deadline: vm.getBlockTimestamp() + 1 hours
        });
        bytes32 digest = keccak256(
            abi.encodePacked("\x19\x01", d.morpho.DOMAIN_SEPARATOR(), keccak256(abi.encode(AUTHORIZATION_TYPEHASH, a)))
        );
        (uint8 v, bytes32 r, bytes32 s_) = vm.sign(pk, digest);
        return SignedAuthorization({authorization: a, signature: Signature({v: v, r: r, s: s_})});
    }

    /// @dev A wallet with a 3x NVDA position opened the old way (the wallet is the Morpho borrower).
    function _legacyWallet() internal returns (address w, uint256 pk) {
        (w, pk) = makeAddrAndKey("legacy");
        vm.startPrank(w);
        market(NVDA).token.faucet();
        market(NVDA).token.approve(address(d.generalAdapter1), type(uint256).max);
        d.morpho.setAuthorization(address(d.generalAdapter1), true);
        vm.stopPrank();
        (uint256 borrowAssets, SkateBundles.Bounds memory b) = openParams(NVDA, 10e18, 30_000);
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, w), 10e18, borrowAssets, b);
        vm.prank(w);
        d.bundler3.multicall(bundle);
    }

    function _nextVersion() internal returns (SkateAccountFactory next, address b) {
        next = new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 0, 0, d.uniswap.poolManager, movesModule(d.morpho));
        next.setGuard(mp(), testGuard(mp(), 1e6), market(NVDA).poolKey);
        next.setMarket(mp(), true, FEE_BPS);
        b = next.createAccount(user);
    }
}

contract SkateAccountV5Test is SkateAccountV5Base {
    using MorphoBalancesLib for IMorpho;

    /* AMM-1 / TOK-1: a fill's route can't trim the account mid-swap, and the oracle floor goes in up front */

    function test_AMM1_routeCantTrimMidFill() public {
        address pl = _listTrims();
        factory.setKeeper(keeper);
        // 40 NVDA in, a 2k first chunk, then one ~16.9k chunk at the widest buy tolerance (5%). The honest fill lands
        // at ~72.5% LTV, under the 74% trim line; while the route runs (only the 95% floor credited, the whole borrow
        // out) the position sits at ~74.8%, inside the trim band.
        SkateAccount.OpenParams memory first = SkateAccount.OpenParams({
            market: mp(),
            depositCollateral: 40e18,
            depositLoan: 0,
            borrowAssets: 2_000e6,
            minCollateralOut: quote(NVDA, address(d.usdg), 2_000e6) * 995 / 1000,
            maxOracleDeviationBps: DEV_BPS,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            maxFeeBps: 100,
            maxLtv: 1e18,
            swap: urSwap(address(d.usdg))
        });
        ChunkParams memory rest = ChunkParams({
            depositLoan: 0,
            borrowAssets: 16_890e6,
            chunks: 1,
            maxOracleDeviationBps: 500,
            minInterval: 60,
            deadline: uint40(vm.getBlockTimestamp() + 1 hours),
            // Room for a fill at the full 5% under the oracle (v8 refuses an order its worst allowed fill would breach).
            maxLtv: 0.76e18

        });
        // v9 also refuses an order whose worst fill would land past the trim line, so place it with trims off and
        // switch them on after: the route below then finds the position in the band mid-fill.
        address a = factory.createAccount(user);
        vm.prank(user);
        SkateAccount(a).setTrims(mp(), false);
        _place(first, rest);
        vm.prank(user);
        SkateAccount(a).setTrims(mp(), true);
        assertEq(account().trimmer(_id()), pl, "trims on");
        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);

        TrimRoute route = new TrimRoute();
        factory.setRouter(address(route), true);
        uint256 fair = 16_890e6 * 1e36 / IOracle(mp().oracle).price();
        deal(address(nvda()), address(route), fair);
        uint256 shares = uint256(pos(NVDA, acct).borrowShares) / 20;
        Swap memory s = Swap({
            target: address(route),
            spender: address(0),
            prefund: true,
            data: abi.encodeCall(TrimRoute.run, (mp(), pl, acct, shares, fair))
        });
        // The trim itself succeeds inside the route (otherwise PreLiquidation's own error would surface); the
        // account sees its position moved and reverts the fill.
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountCore.PositionMoved.selector);
        account().fillChunk(_id(), 1, s);

        // An honest route fills the same chunk, under the trim line and the order's ceiling.
        _fill();
        assertEq(orderOf(_id()).chunksLeft, 0);
        uint256 ltv = owed() * 1e18 / value(NVDA, pos(NVDA, acct).collateral);
        assertLt(ltv, 0.73e18);
        assertGt(ltv, 0.72e18);
    }

    function _spy() internal returns (SpyRoute spy) {
        spy = new SpyRoute();
        factory.setRouter(address(spy), true);
        factory.setSpender(address(spy), true);
    }

    function _spySwap(SpyRoute spy, uint256 amountIn) internal view returns (Swap memory) {
        return Swap({
            target: address(spy),
            spender: address(spy),
            prefund: false,
            data: abi.encodeCall(
                SpyRoute.swap,
                (d.morpho, _id(), acct, d.uniswap.universalRouter, market(NVDA).poolKey, address(d.usdg), amountIn)
            )
        });
    }

    function test_TOK1_openSuppliesOracleFloorUpFront() public {
        SpyRoute spy = _spy();
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        p.minCollateralOut = 1;
        // The swap gets the borrow less skate9's fee, and the floor is on that. The floor up front is on the borrow
        // less the fee at the open's cap (2026-10-29 final F-22), which the SDK signs as the fee it planned with.
        p.maxFeeBps = FEE_BPS;
        p.swap = _spySwap(spy, afterFee(p.borrowAssets));
        (, uint256 floor) = factory.swapBounds(mp(), afterFee(p.borrowAssets), false, DEV_BPS, 1);
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        // While the route ran, Morpho already held the deposit plus the oracle floor of the borrow, not 1 wei.
        assertEq(spy.seen(), 10e18 + floor);
        assertGt(floor, 19.5e18);
        assertGe(pos(NVDA, acct).collateral, 10e18 + floor);
    }

    function test_TOK1_fillSuppliesOracleFloorUpFront() public {
        _place();
        SpyRoute spy = _spy();
        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
        (uint256 loanIn, uint256 borrow) = _next();
        uint256 amountIn = afterFee(loanIn + borrow);
        (, uint256 floor) = factory.swapBounds(mp(), amountIn, false, 100, 1);
        uint256 before = pos(NVDA, acct).collateral;
        vm.prank(keeper, keeper);
        uint256 bought = account().fillChunk(_id(), 1, _spySwap(spy, amountIn));
        // The order's 1% floor on what's swapped, whatever minimum the keeper passed.
        assertEq(spy.seen() - before, floor);
        assertApproxEqRel(value(NVDA, floor), amountIn * 99 / 100, 0.0001e18);
        assertGe(bought, floor);
    }

    /* LEND-1 / AMM-2: closing ends the order; a fill never re-opens an empty position */

    function test_LEND1_repayCloseEndsOrderAndRefunds() public {
        _place();
        uint256 debt = owed();
        deal(address(d.usdg), user, debt * 2);
        uint256 before = usdg().balanceOf(user);
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(_id(), 3, 30_000e6);
        _closeFromWallet(debt * 10_005 / 10_000);

        assertEq(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertEq(orderOf(_id()).chunksLeft, 0);
        assertEq(account().reserved(address(d.usdg)), 0);
        assertEq(usdg().balanceOf(acct), 0);
        assertEq(factory.ordersCount(), 0);
        // Paid the debt, got the reserve back.
        assertEq(usdg().balanceOf(user), before - debt + 30_000e6);

        vm.warp(vm.getBlockTimestamp() + 61);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountCore.NoOrder.selector);
        account().fillChunk(_id(), 1, urSwap(address(d.usdg)));
    }

    function test_LEND1_repayAndWithdrawEndsOrder() public {
        _place();
        // Everything repaid and withdrawn by amount (not the close flag): v8 ends the order as the collateral leaves,
        // so it can't outlive the position.
        uint256 debt = owed();
        deal(address(d.usdg), user, debt);
        uint256 coll = pos(NVDA, acct).collateral;
        uint256 before = usdg().balanceOf(user) - debt;
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(_id(), 3, 30_000e6);
        vm.prank(user);
        account()
            .repay(
                SkateAccount.RepayParams({
                    market: mp(), pull: debt, repayShares: type(uint256).max, withdrawCollateral: coll
                })
            );
        assertEq(orderOf(_id()).chunksLeft, 0);
        assertEq(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertEq(usdg().balanceOf(user) - before, 30_000e6, "the reserved deposit came back");
        assertEq(account().reserved(address(d.usdg)), 0);
        assertEq(factory.ordersCount(), 0);

        // Nothing is left for the keeper.
        vm.warp(vm.getBlockTimestamp() + 61);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountCore.NoOrder.selector);
        account().fillChunk(_id(), 1, urSwap(address(d.usdg)));
    }


    function test_LEND1_fillOnLiquidatedPositionEndsOrder() public {
        _place();
        // NVDA crashes to 120 and a liquidator seizes every last wei; Morpho writes off the rest of the debt.
        market(NVDA).feed.setAnswer(120e8, vm.getBlockTimestamp());
        _liquidate(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertEq(orderOf(_id()).chunksLeft, 3);

        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
        uint256 before = usdg().balanceOf(user);
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(_id(), 3, 30_000e6);
        assertEq(_fill(), 0);
        assertEq(pos(NVDA, acct).collateral, 0, "not re-opened");
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertEq(usdg().balanceOf(user) - before, 30_000e6);
        assertEq(factory.ordersCount(), 0);
    }

    /* LEND-2: a fill can't leave the position above the order's maxLtv */

    function test_LEND2_fillOverMaxLtvReverts() public {
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        rest.maxLtv = 0.69e18; // the owner's ceiling, a little over the ~67% 3x target
        _place(first, rest);

        // NVDA falls ~8% before the next fill (the pool follows).
        market(NVDA).feed.setAnswer(165e8, vm.getBlockTimestamp());
        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountCore.LtvTooHigh.selector);
        account().fillChunk(_id(), 1, urSwap(address(d.usdg)));

        // Back at 180 the same fill fits under the ceiling.
        market(NVDA).feed.setAnswer(180e8, vm.getBlockTimestamp());
        d.marketMaker.alignAll();
        _fill();
        assertEq(orderOf(_id()).chunksLeft, 2);
        assertLt(owed() * 1e18 / value(NVDA, pos(NVDA, acct).collateral), 0.69e18);
    }

    function test_LEND2_maxLtvBounded() public {
        (, ChunkParams memory rest) = _chunkSetup();
        rest.maxLtv = 0;
        _badOrder(rest);
        rest.maxLtv = uint64(mp().lltv);
        _badOrder(rest);
        rest.maxLtv = uint64(mp().lltv) - 1;
        factory.checkOrder(mp(), FIRST_IN, rest);
    }

    /* LEND-3 / GEN-2 / AMM-3: delisting ends orders instead of filling them */

    function test_LEND3_fillOnDelistedMarketEndsOrder() public {
        _place();
        Position memory before = pos(NVDA, acct);
        factory.setMarket(mp(), false, FEE_BPS);
        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
        uint256 bal = usdg().balanceOf(user);
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(_id(), 3, 30_000e6);
        assertEq(_fill(), 0);
        assertEq(pos(NVDA, acct).borrowShares, before.borrowShares, "no new debt");
        assertEq(pos(NVDA, acct).collateral, before.collateral);
        assertEq(usdg().balanceOf(user) - bal, 30_000e6);
        assertEq(account().reserved(address(d.usdg)), 0);
        assertEq(factory.ordersCount(), 0);
    }

    /* MATH-3 / MATH-4 / GEN-3 / ACL-1 / SK-04: orders are bounded */

    function _badOrder(ChunkParams memory rest) internal {
        (SkateAccount.OpenParams memory first,) = _chunkSetup();
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.BadOrder.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
    }

    function _rest() internal returns (ChunkParams memory rest) {
        (, rest) = _chunkSetup();
    }

    function test_MATH3_chunksRoundingToZeroRefused() public {
        // A 1-wei market minimum, so the rounding rule itself is what's tested (v8 needs a minimum above zero).
        factory.setGuard(
            mp(),
            testGuard(mp(), 1),
            market(NVDA).poolKey
        );
        ChunkParams memory r = _rest();
        r.depositLoan = 2;
        r.borrowAssets = 0;
        r.chunks = 3;
        _badOrder(r);
        r.depositLoan = 0;
        r.borrowAssets = 2;
        _badOrder(r);
        r.borrowAssets = 3;
        factory.checkOrder(mp(), FIRST_IN, r);
    }

    function test_MATH3_deadlineWithinSevenDays() public {
        ChunkParams memory r = _rest();
        r.deadline = type(uint40).max;
        _badOrder(r);
        r.deadline = uint40(vm.getBlockTimestamp() + 7 days + 1);
        _badOrder(r);
        r.deadline = uint40(vm.getBlockTimestamp());
        _badOrder(r);
        r.deadline = uint40(vm.getBlockTimestamp() + 7 days);
        factory.checkOrder(mp(), FIRST_IN, r);
    }

    function test_MATH4_uint128OverflowRefused() public {
        ChunkParams memory r = _rest();
        r.borrowAssets = (uint256(1) << 128) + 5e6; // v4 stored 5 USDG
        _badOrder(r);
        r = _rest();
        r.depositLoan = uint256(1) << 128;
        _badOrder(r);
        r = _rest();
        r.borrowAssets = type(uint128).max;
        factory.checkOrder(mp(), FIRST_IN, r);
    }

    function test_GEN3_chunkCountAndInterval() public {
        ChunkParams memory r = _rest();
        r.chunks = 120;
        _badOrder(r);
        r.chunks = 0;
        _badOrder(r);
        r.chunks = 119;
        factory.checkOrder(mp(), FIRST_IN, r);
        r.chunks = 3;
        r.minInterval = 29;
        _badOrder(r);
        r.minInterval = 30;
        factory.checkOrder(mp(), FIRST_IN, r);
    }

    function test_GEN3_chunkBelowMarketMinimumRefused() public {
        SkateAccountFactory.Guard memory g = testGuard(mp(), 0);
        g.minChunk = 100e6;
        factory.setGuard(mp(), g, market(NVDA).poolKey);
        assertEq(factory.minChunk(_id()), 100e6);
        ChunkParams memory r = _rest();
        r.depositLoan = 150e6;
        r.borrowAssets = 0;
        r.chunks = 2; // 75 USDG a chunk
        _badOrder(r);
        r.borrowAssets = 50e6; // 100 USDG a chunk
        factory.checkOrder(mp(), FIRST_IN, r);
    }

    function test_ACL1_dustOrderRefused() public {
        // The audit's order: 65,534 chunks of 10 units, no interval, no deadline, a 100% tolerance.
        ChunkParams memory r = ChunkParams({
            depositLoan: 655_340,
            borrowAssets: 0,
            chunks: 65_534,
            maxOracleDeviationBps: 10_000,
            minInterval: 0,
            deadline: type(uint40).max,
            maxLtv: 0.7e18
        });
        _badOrder(r);
    }

    function test_SK04_orderToleranceCapped() public {
        ChunkParams memory r = _rest();
        r.maxOracleDeviationBps = 501;
        _badOrder(r);
        r.maxOracleDeviationBps = 500;
        factory.checkOrder(mp(), FIRST_IN, r);
    }

    /* SK-09: no action can spend a live order's reserve */

    function test_SK09_reduceCantSpendTheReserve() public {
        _place();
        // Repay all ~20k of debt but sell only ~900 USDG of NVDA: Morpho would pull the rest from the reserve. The
        // sale's proceeds don't cover the repayment, so it reverts before anything else looks at the reserve.
        SkateAccount.ReduceParams memory p = SkateAccount.ReduceParams({
            market: mp(),
            repayShares: type(uint256).max,
            collateralToSell: 5e18,
            minLoanOut: 0,
            maxOracleDeviationBps: DEV_BPS,
            withdrawRest: false,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            swap: urSwap(address(nvda()))
        });
        vm.prank(user);
        vm.expectPartialRevert(SkateAccountCore.TooLittleReceived.selector);
        account().reduce(p);
        assertEq(usdg().balanceOf(acct), 30_000e6);
    }

    /* ACL-2: authorizeSuccessor ends every order, and can be taken back */

    function test_ACL2_successorEndsEveryOrder() public {
        factory.setKeeper(keeper);
        deal(address(d.usdg), user, 80_000e6);
        (SkateAccount.OpenParams memory f1, ChunkParams memory r1) = _orderOn(NVDA, 40_000e6, 2, 0.72e18);
        (SkateAccount.OpenParams memory f2, ChunkParams memory r2) = _orderOn(MSTR, 40_000e6, 1, 0.55e18);
        r1.deadline = r2.deadline = uint40(vm.getBlockTimestamp() + 7 days);
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (f1, r1)));
        vm.prank(user);
        account().openChunked(f2, r2);
        (Id[] memory ids,) = account().liveOrders();
        assertEq(ids.length, 2);

        vm.warp(vm.getBlockTimestamp() + 30 days);
        // A delisted market's order ends too.
        factory.setMarket(market(MSTR).params, false, FEE_BPS);
        SkateAccountFactory next =
            new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 0, 0, d.uniswap.poolManager, movesModule(d.morpho));
        factory.setSuccessor(address(next));
        address b = next.createAccount(user);

        uint256 bal = usdg().balanceOf(user);
        uint256 fees = usdg().balanceOf(treasury);
        vm.prank(user);
        account().authorizeSuccessor(b);

        assertEq(usdg().balanceOf(treasury), fees, "authorizing charges nothing");
        assertEq(pos(NVDA, acct).collateral > 0 && pos(MSTR, acct).collateral > 0, true);
        (ids,) = account().liveOrders();
        assertEq(ids.length, 0, "every order ended");
        assertEq(account().reserved(address(d.usdg)), 0);
        assertEq(usdg().balanceOf(acct), 0);
        assertEq(usdg().balanceOf(user) - bal, 60_000e6, "both reserves back");
        assertEq(factory.ordersCount(), 0);
        assertEq(account().successor(), b);
        assertTrue(d.morpho.isAuthorized(acct, b));

        // Again: a no-op, not a revert.
        vm.prank(user);
        account().authorizeSuccessor(b);
        assertTrue(d.morpho.isAuthorized(acct, b));
    }

    function test_ACL2_revokeByOwnerOrSuccessor() public {
        openFirst(10e18, 30_000);
        (SkateAccountFactory next, address b) = _nextVersion();
        (SkateAccountFactory next2, address b2) = _nextVersion();
        factory.setSuccessor(address(next2));
        vm.prank(user);
        account().authorizeSuccessor(b2);
        // Switching to another named successor drops the first one's permission.
        factory.setSuccessor(address(next));
        vm.prank(user);
        account().authorizeSuccessor(b);
        assertFalse(d.morpho.isAuthorized(acct, b2));
        assertTrue(d.morpho.isAuthorized(acct, b));

        vm.prank(attacker);
        vm.expectRevert(SkateAccountCore.NotOwner.selector);
        account().revokeSuccessor();
        vm.prank(b2);
        vm.expectRevert(SkateAccountCore.NotOwner.selector);
        account().revokeSuccessor();

        vm.prank(user);
        account().revokeSuccessor();
        assertEq(account().successor(), address(0));
        assertFalse(d.morpho.isAuthorized(acct, b));
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.NothingToDo.selector);
        account().revokeSuccessor();

        vm.prank(user);
        account().authorizeSuccessor(b);
        vm.prank(b);
        account().revokeSuccessor();
        assertEq(account().successor(), address(0));
        assertFalse(d.morpho.isAuthorized(acct, b));
    }

    function test_ACL2_successorNeedsTheDelay() public {
        SkateAccountFactory slow =
            new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 7 days, 0, d.uniswap.poolManager, movesModule(d.morpho));
        SkateAccount a = SkateAccount(slow.createAccount(user));
        (SkateAccountFactory next, address b) = _nextVersion();
        slow.setSuccessor(address(next));
        assertEq(slow.successorFrom(), vm.getBlockTimestamp() + 7 days);

        vm.prank(user);
        vm.expectRevert(SkateAccountCore.NotSuccessor.selector);
        a.authorizeSuccessor(b);
        vm.warp(vm.getBlockTimestamp() + 7 days - 1);
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.NotSuccessor.selector);
        a.authorizeSuccessor(b);

        vm.warp(vm.getBlockTimestamp() + 1);
        // Someone else's account on the next version never qualifies.
        address theirs = next.createAccount(attacker);
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.NotSuccessor.selector);
        a.authorizeSuccessor(theirs);
        vm.prank(user);
        a.authorizeSuccessor(b);
        assertEq(a.successor(), b);
        assertTrue(d.morpho.isAuthorized(address(a), b));

        // Naming it again restarts the clock.
        slow.setSuccessor(address(next));
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.NotSuccessor.selector);
        a.authorizeSuccessor(b);
    }

    /* ACL-3: migrate only takes positions from the owner's wallet or a recognized older account */

    function test_ACL3_migrateFromFakeSourceRefused() public {
        openFirst(10e18, 30_000);
        Position memory before = pos(NVDA, acct);
        // An older factory the admin did list as a predecessor, and a contract that claims it.
        SkateAccountFactory old =
            new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 0, 0, d.uniswap.poolManager, movesModule(d.morpho));
        factory.setPredecessor(address(old), true);
        FakeSource src = new FakeSource(user, address(old));
        // Someone gives the fake source a position: collateral, and a borrow taken out to themselves.
        address eve = makeAddr("eve");
        vm.startPrank(eve);
        market(NVDA).token.faucet();
        market(NVDA).token.approve(address(d.morpho), type(uint256).max);
        d.morpho.supplyCollateral(mp(), 10e18, address(src), "");
        vm.stopPrank();
        src.auth(d.morpho, eve);
        uint256 lent = value(NVDA, 7e18);
        vm.prank(eve);
        d.morpho.borrow(mp(), lent, 0, address(src), eve);
        src.auth(d.morpho, acct);

        vm.prank(user);
        vm.expectRevert(SkateAccountCore.NotOwner.selector);
        SkateAccountMoves(acct).migrate(mp(), address(src), _empty(), _empty(), 100);

        // Nor does a factory nobody listed vouch for it.
        FakeSource src2 = new FakeSource(user, address(new FakeFactory()));
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.NotOwner.selector);
        SkateAccountMoves(acct).migrate(mp(), address(src2), _empty(), _empty(), 100);

        assertEq(pos(NVDA, acct).collateral, before.collateral);
        assertEq(pos(NVDA, acct).borrowShares, before.borrowShares);
    }

    function test_ACL3_migrateFromOlderFactoryNeedsPredecessor() public {
        openFirst(10e18, 30_000);
        Position memory before = pos(NVDA, acct);
        uint256 debt = owed();
        (SkateAccountFactory next, address b) = _nextVersion();
        factory.setSuccessor(address(next));
        vm.prank(user);
        account().authorizeSuccessor(b);

        vm.prank(user);
        vm.expectRevert(SkateAccountCore.NotOwner.selector);
        SkateAccountMoves(b).migrate(mp(), acct, _empty(), _empty(), 100);

        next.setPredecessor(address(factory), true);
        // Only onto a market the new version lists.
        next.setMarket(mp(), false, FEE_BPS);
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.MarketNotListed.selector);
        SkateAccountMoves(b).migrate(mp(), acct, _empty(), _empty(), 100);
        next.setGuard(mp(), testGuard(mp(), 1e6), market(NVDA).poolKey);
        next.setMarket(mp(), true, FEE_BPS);

        vm.prank(user);
        SkateAccountMoves(b).migrate(mp(), acct, _empty(), _empty(), 100);
        assertEq(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertEq(pos(NVDA, b).collateral, before.collateral);
        assertApproxEqAbs(d.morpho.expectedBorrowAssets(mp(), b), debt, 2);
    }

    /* SK-13: a front-run allow signature doesn't break the move */

    function test_SK13_migrateAfterAllowFrontRun() public {
        (address w, uint256 pk) = _legacyWallet();
        Position memory before = pos(NVDA, w);
        address a = factory.accountOf(w);
        uint256 nonce = d.morpho.nonce(w);
        SignedAuthorization memory allow = _signed(pk, w, a, true, nonce);
        SignedAuthorization memory revoke = _signed(pk, w, a, false, nonce + 1);

        // Someone lifts the allow signature from the mempool and submits it straight to Morpho.
        vm.prank(attacker);
        d.morpho.setAuthorizationWithSig(allow.authorization, allow.signature);
        assertTrue(d.morpho.isAuthorized(w, a));

        vm.prank(w);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 100)));
        assertEq(pos(NVDA, w).collateral, 0);
        assertEq(pos(NVDA, w).borrowShares, 0);
        assertEq(pos(NVDA, a).collateral, afterFee(before.collateral));
        assertFalse(d.morpho.isAuthorized(w, a), "revoked in the same transaction");
    }

    /* SK-12: no account for address zero; accounts page in creation order */

    function test_SK12_noZeroAccount_andPaging() public {
        vm.expectRevert(SkateAccountFactory.ZeroAddress.selector);
        factory.createAccount(address(0));

        address[] memory made = new address[](5);
        for (uint256 i; i < 5; ++i) {
            made[i] = factory.createAccount(address(uint160(0x1000 + i)));
        }
        factory.createAccount(address(0x1000)); // already there: no new entry
        assertEq(factory.accountCount(), 5);

        address[] memory page = factory.accountsPage(0, 2);
        assertEq(page.length, 2);
        assertEq(page[0], made[0]);
        assertEq(page[1], made[1]);
        page = factory.accountsPage(1, 3);
        assertEq(page.length, 3);
        assertEq(page[0], made[1]);
        assertEq(page[2], made[3]);
        page = factory.accountsPage(4, 10);
        assertEq(page.length, 1);
        assertEq(page[0], made[4]);
        assertEq(factory.accountsPage(5, 1).length, 0);
        assertEq(factory.accountsPage(100, 1).length, 0);
    }

    /* SK-08: anyone can pull a delisted trimmer's permission */

    function test_SK08_syncTrimsRevokesDelistedTrimmer() public {
        address pl = _listTrims();
        openFirst(10e18, 30_000);
        assertTrue(d.morpho.isAuthorized(acct, pl));

        factory.setPreLiquidation(mp(), address(0));
        assertTrue(d.morpho.isAuthorized(acct, pl), "an idle account keeps it until synced");
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.TrimsSet(_id(), address(0));
        vm.prank(attacker);
        account().syncTrims(mp());
        assertFalse(d.morpho.isAuthorized(acct, pl));
        assertEq(account().trimmer(_id()), address(0));

        // Relisted, a sync turns it back on, but never past the owner's own off switch.
        factory.setPreLiquidation(mp(), pl);
        vm.prank(attacker);
        account().syncTrims(mp());
        assertTrue(d.morpho.isAuthorized(acct, pl));
        vm.prank(user);
        account().setTrims(mp(), false);
        vm.prank(attacker);
        account().syncTrims(mp());
        assertFalse(d.morpho.isAuthorized(acct, pl));
    }
}
