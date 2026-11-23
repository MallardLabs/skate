// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IMorpho, MarketParams, Id, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";
import {SkateAccount, Swap, SignedAuthorization, ChunkParams} from "../src/SkateAccount.sol";
import {SkateAccountCore} from "../src/SkateAccountCore.sol";
import {SkateAccountMoves} from "../src/SkateAccountMoves.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";
import {SkateAccountV5Base} from "./SkateAccountV5.t.sol";

/// @dev v8: fee increases wait FEE_DELAY and trades name the most they'll pay; chunk orders that can't finish are
/// refused or ended (DOS-1); a frozen fee recipient never blocks a trade, a fill or a move (DOS-5); a wallet move always
/// ends revoked (SIG-1); and a guardian that can only stop new risk (audits/2026-10-19-gemini-4-argon).
contract SkateAccountV8Test is SkateAccountV5Base {
    using MorphoBalancesLib for IMorpho;

    address internal guardian = makeAddr("guardian");

    /* HELPERS */

    function _fee(uint256 amount, uint256 bps) internal pure returns (uint256) {
        return (amount * bps + 9_999) / 10_000;
    }

    /// @dev A factory with a day's fee delay and NVDA listed at FEE_BPS: configured unlisted, then listed once the
    /// first fee is in force a day later (v9: a market's first fee waits FEE_DELAY too).
    function _delayed() internal returns (SkateAccountFactory f) {
        f = new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 0, 1 days, d.uniswap.poolManager, movesModule(d.morpho));
        f.setGuard(mp(), testGuard(mp(), 1e6), market(NVDA).poolKey);
        f.setMarket(mp(), false, FEE_BPS);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        f.setMarket(mp(), true, FEE_BPS);
    }

    /// @dev Make transfers of `token` to the fee recipient fail, as a frozen (blocklisted) address would.
    function _freeze(address token) internal {
        vm.mockCallRevert(token, abi.encodeWithSelector(IERC20.transfer.selector, treasury), "frozen");
    }

    function _walletSigs(address w, uint256 pk)
        internal
        view
        returns (SignedAuthorization memory allow, SignedAuthorization memory revoke)
    {
        address a = factory.accountOf(w);
        uint256 n = d.morpho.nonce(w);
        allow = _signed(pk, w, a, true, n);
        revoke = _signed(pk, w, a, false, n + 1);
    }

    /* FEE INCREASES WAIT; DECREASES DON'T */

    function test_fee_firstListingWaitsTooV9() public {
        SkateAccountFactory f =
            new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 0, 1 days, d.uniswap.poolManager, movesModule(d.morpho));
        f.setGuard(mp(), testGuard(mp(), 1e6), market(NVDA).poolKey);
        uint256 t = vm.getBlockTimestamp();
        f.setMarket(mp(), true, FEE_BPS);
        assertEq(f.feeBps(_id()), 0, "a market's first fee waits FEE_DELAY like any increase");
        vm.warp(t + 1 days);
        assertEq(f.feeBps(_id()), FEE_BPS);
    }

    function test_fee_increaseWaitsForTheDelay() public {
        SkateAccountFactory f = _delayed();
        uint256 t = vm.getBlockTimestamp();
        vm.expectEmit(true, false, false, true, address(f));
        emit SkateAccountFactory.FeeScheduled(_id(), 50, t + 1 days);
        f.setMarket(mp(), true, 50);
        assertEq(f.feeBps(_id()), FEE_BPS, "the old fee stays in force");
        (, uint256 fee) = f.checkBuy(mp(), 10_000e6, 100, 0, 100, 0);
        assertEq(fee, _fee(10_000e6, FEE_BPS), "and is what a buy pays");

        vm.warp(t + 1 days - 1);
        assertEq(f.feeBps(_id()), FEE_BPS);
        vm.warp(t + 1 days);
        assertEq(f.feeBps(_id()), 50);
        (, fee) = f.checkBuy(mp(), 10_000e6, 100, 0, 100, 0);
        assertEq(fee, _fee(10_000e6, 50));
    }

    function test_fee_decreaseAppliesAtOnceAndReplacesAnIncrease() public {
        SkateAccountFactory f = _delayed();
        f.setMarket(mp(), true, 50);
        f.setMarket(mp(), true, 2);
        assertEq(f.feeBps(_id()), 2);
        vm.warp(vm.getBlockTimestamp() + 2 days);
        assertEq(f.feeBps(_id()), 2, "the scheduled increase is gone");
    }

    function test_fee_raisingAgainRestartsTheDelay() public {
        SkateAccountFactory f = _delayed();
        uint256 t = vm.getBlockTimestamp();
        f.setMarket(mp(), true, 50);
        vm.warp(t + 12 hours);
        f.setMarket(mp(), true, 60);
        vm.warp(t + 1 days);
        assertEq(f.feeBps(_id()), FEE_BPS, "the first increase didn't sneak in");
        vm.warp(t + 12 hours + 1 days);
        assertEq(f.feeBps(_id()), 60);
    }

    function test_fee_raisingAfterAnIncreaseAppliedKeepsIt() public {
        SkateAccountFactory f = _delayed();
        uint256 t = vm.getBlockTimestamp();
        f.setMarket(mp(), true, 50);
        vm.warp(t + 1 days);
        f.setMarket(mp(), true, 80);
        assertEq(f.feeBps(_id()), 50, "the increase in force stays until the next one");
        vm.warp(t + 2 days);
        assertEq(f.feeBps(_id()), 80);
    }

    function test_fee_relistingKeepsAScheduledIncreasesDate() public {
        SkateAccountFactory f = _delayed();
        f.setGuardian(guardian);
        uint256 t = vm.getBlockTimestamp();
        f.setMarket(mp(), true, 50);
        vm.warp(t + 12 hours);
        vm.prank(guardian);
        vm.expectEmit(true, false, false, true, address(f));
        emit SkateAccountFactory.MarketSet(_id(), false, FEE_BPS);
        f.delist(mp());
        // The owner relists with the increase already scheduled: it keeps its date, not a fresh delay.
        f.setMarket(mp(), true, 50);
        vm.warp(t + 1 days);
        assertEq(f.feeBps(_id()), 50);
        // Once in force, delisting reports the fee in force.
        vm.prank(guardian);
        vm.expectEmit(true, false, false, true, address(f));
        emit SkateAccountFactory.MarketSet(_id(), false, 50);
        f.delist(mp());
    }

    function test_fee_delistingAndRelistingCantSkipTheDelay() public {
        SkateAccountFactory f = _delayed();
        f.setMarket(mp(), false, FEE_BPS);
        f.setMarket(mp(), true, 100);
        assertEq(f.feeBps(_id()), FEE_BPS);
        f.delist(mp());
        assertEq(f.feeBps(_id()), FEE_BPS);
    }

    /* MAX FEE: an open or a move in reverts above the fee it names */

    function test_maxFee_openAboveItReverts() public {
        factory.setMarket(mp(), true, 10); // this factory has no fee delay: in force at once
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        p.maxFeeBps = 9;
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(SkateAccountCore.FeeAboveMax.selector, 10, 9));
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));

        p.maxFeeBps = 10;
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        assertEq(usdg().balanceOf(treasury), _fee(p.borrowAssets, 10));
    }

    function test_maxFee_addingCollateralNeedsNoCap() public {
        openFirst(10e18, 30_000);
        uint256 before = pos(NVDA, acct).collateral;
        poke(); // maxFeeBps 0, nothing bought
        assertEq(pos(NVDA, acct).collateral, before + 1);
    }

    function test_maxFee_walletMoveAboveItReverts() public {
        (address w, uint256 pk) = _legacyWallet();
        (SignedAuthorization memory allow, SignedAuthorization memory revoke) = _walletSigs(w, pk);
        vm.prank(w);
        vm.expectRevert(abi.encodeWithSelector(SkateAccountCore.FeeAboveMax.selector, FEE_BPS, FEE_BPS - 1));
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, FEE_BPS - 1)));

        vm.prank(w);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, FEE_BPS)));
        assertEq(pos(NVDA, w).collateral, 0, "moved");
    }

    function test_maxFee_movingFromAnOlderAccountIsFreeWhateverTheCap() public {
        openFirst(10e18, 30_000);
        Position memory before = pos(NVDA, acct);
        SkateAccountFactory next =
            new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 0, 0, d.uniswap.poolManager, movesModule(d.morpho));
        next.setGuard(mp(), testGuard(mp(), 1e6), market(NVDA).poolKey);
        next.setMarket(mp(), true, FEE_BPS);
        next.setPredecessor(address(factory), true);
        factory.setSuccessor(address(next));
        address b = next.createAccount(user);
        vm.prank(user);
        account().authorizeSuccessor(b);

        vm.prank(user);
        next.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), acct, _empty(), _empty(), 0)));
        assertEq(pos(NVDA, b).collateral, before.collateral);
    }

    /* A CHUNK ORDER'S FILLS PAY NO MORE THAN ITS FIRST CHUNK */

    function test_orderFee_fillsNeverPayMoreThanTheFirstChunk() public {
        _place();
        assertEq(orderOf(_id()).feeBps, FEE_BPS, "the order keeps the fee it was placed at");
        factory.setMarket(mp(), true, 50);

        vm.warp(vm.getBlockTimestamp() + 61);
        (uint256 loanIn, uint256 borrow) = _next();
        uint256 t0 = usdg().balanceOf(treasury);
        _fill();
        assertEq(usdg().balanceOf(treasury) - t0, _fee(loanIn + borrow, FEE_BPS), "not the raised fee");

        // A lower fee does apply. (The market maker realigns the pool between fills, as the keeper does.)
        factory.setMarket(mp(), true, 2);
        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
        (loanIn, borrow) = _next();
        t0 = usdg().balanceOf(treasury);
        _fill();
        assertEq(usdg().balanceOf(treasury) - t0, _fee(loanIn + borrow, 2));
    }

    /* DOS-1: an order that can't finish is refused, and reducing ends it */

    function test_DOS1_borrowOnlyOrderThatCantFinishIsRefused() public {
        // The audit's proof of concept: 100 USDG in the first chunk, then 119 borrow-only chunks, ceiling 1 wei of LTV.
        factory.setKeeper(keeper);
        deal(address(d.usdg), user, 100e6);
        SkateAccount.OpenParams memory first = SkateAccount.OpenParams({
            market: mp(),
            depositCollateral: 0,
            depositLoan: 100e6,
            borrowAssets: 0,
            minCollateralOut: 0,
            maxOracleDeviationBps: DEV_BPS,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            maxFeeBps: 100,
            maxLtv: 1e18,
            swap: urSwap(address(d.usdg))
        });
        ChunkParams memory rest = ChunkParams({
            depositLoan: 0,
            borrowAssets: 11_900e6,
            chunks: 119,
            maxOracleDeviationBps: 0,
            minInterval: 30,
            deadline: uint40(vm.getBlockTimestamp() + 7 days),
            maxLtv: 1
        });
        // Its fills held to the oracle price itself (tolerance 0) could never pass through a pool: refused.
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.BadOrder.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        rest.maxOracleDeviationBps = 100;
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.LtvTooHigh.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));

        // A sane ceiling, but far more borrow than 100 USDG of collateral can ever back.

        rest.maxLtv = 0.72e18;
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.LtvTooHigh.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        assertEq(factory.ordersCount(), 0);
    }

    function test_DOS1_orderAlreadyOverItsCeilingIsRefused() public {
        factory.setKeeper(keeper);
        deal(address(d.usdg), user, 40_000e6);
        // 3x lands near 67% LTV: a 60% ceiling can't hold even the first chunk.
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _orderOn(NVDA, 40_000e6, 2, 0.6e18);
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.LtvTooHigh.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
    }

    function test_DOS1_orderNeedsAMarketMinimum() public {
        factory.setGuard(
            mp(),
            testGuard(mp(), 0),
            market(NVDA).poolKey
        );
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.BadOrder.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
    }

    function test_DOS1_takingCollateralOutEndsTheOrder() public {
        _place();
        uint256 coll = pos(NVDA, acct).collateral;
        uint256 before = usdg().balanceOf(user);
        // The audit's step 3: everything but a sliver withdrawn by amount.
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(_id(), 3, 30_000e6);
        vm.prank(user);
        account()
            .repay(SkateAccount.RepayParams({market: mp(), pull: 0, repayShares: 0, withdrawCollateral: coll / 100}));
        assertEq(orderOf(_id()).chunksLeft, 0);
        assertEq(usdg().balanceOf(user) - before, 30_000e6, "the reserved deposit came back");
        assertEq(account().reserved(address(d.usdg)), 0);
        assertEq(factory.ordersCount(), 0);
    }

    function test_DOS1_reducingEndsTheOrder() public {
        _place();
        SkateAccount.ReduceParams memory p = closeArgs(false);
        // Sell a tenth, repaying a tenth of the debt.
        p.repayShares = pos(NVDA, acct).borrowShares / 10;
        p.collateralToSell = p.collateralToSell / 10;
        p.minLoanOut = p.minLoanOut / 10;
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(_id(), 3, 30_000e6);
        vm.prank(user);
        account().reduce(p);
        assertEq(orderOf(_id()).chunksLeft, 0);
        assertEq(factory.ordersCount(), 0);
    }

    function test_DOS1_anOpenThatBuysEndsTheOrder() public {
        // The fees review's path A: an order, then a hand-made open on the same market that would have left every later
        // fill over the order's ceiling. The open replaces the order instead.
        _place();
        d.marketMaker.alignAll();
        // 1 NVDA more, borrowed up to 3x on it.
        SkateAccount.OpenParams memory p = openArgs(1e18, 30_000, urSwap(address(d.usdg)));
        uint256 before = usdg().balanceOf(user);

        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(_id(), 3, 30_000e6);
        vm.prank(user);
        account().open(p);
        assertEq(orderOf(_id()).chunksLeft, 0);
        assertEq(usdg().balanceOf(user) - before, 30_000e6, "the reserved deposit came back");
        assertEq(factory.ordersCount(), 0);
    }

    function test_DOS1_addingCollateralKeepsTheOrder() public {
        _place();
        poke();
        assertEq(orderOf(_id()).chunksLeft, 3, "more collateral only makes the order safer");
    }

    function test_DOS1_freshCollateralOnlyPositionNeedsAListedMarket() public {
        // The fees review's L2: a market's first fee applies at once, so no position may start where none was listed.
        factory.delist(mp());
        SkateAccount.OpenParams memory p;
        p.market = mp();
        p.depositCollateral = 1e18;
        p.deadline = type(uint256).max;
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.MarketNotListed.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));

        // An existing position takes more collateral on a delisted market: it only lowers risk.
        factory.setMarket(mp(), true, FEE_BPS);
        openFirst(10e18, 30_000);
        factory.delist(mp());
        uint256 c0 = pos(NVDA, acct).collateral;
        vm.prank(user);
        account().open(p);
        assertEq(pos(NVDA, acct).collateral, c0 + 1e18);
    }

    function test_DOS1_repayingAloneKeepsTheOrder() public {
        _place();
        deal(address(d.usdg), user, 1_000e6);
        uint256 shares = pos(NVDA, acct).borrowShares / 20;
        vm.prank(user);
        account().repay(SkateAccount.RepayParams({market: mp(), pull: 1_000e6, repayShares: shares, withdrawCollateral: 0}));
        assertEq(orderOf(_id()).chunksLeft, 3, "less debt only makes the order safer");
        vm.warp(vm.getBlockTimestamp() + 61);
        _fill();
        assertEq(orderOf(_id()).chunksLeft, 2);
    }

    /* DOS-5: a frozen fee recipient waives the fee instead of blocking */

    function test_DOS5_frozenRecipientDoesntStopAFill() public {
        _place();
        _freeze(address(d.usdg));
        vm.warp(vm.getBlockTimestamp() + 61);
        (uint256 loanIn, uint256 borrow) = _next();
        uint256 fee = _fee(loanIn + borrow, FEE_BPS);
        uint256 before = usdg().balanceOf(user);
        vm.expectEmit(true, true, false, true, acct);
        emit SkateAccountCore.FeeWaived(_id(), address(d.usdg), fee);
        _fill();
        assertEq(orderOf(_id()).chunksLeft, 2, "filled");
        assertEq(usdg().balanceOf(user) - before, fee, "the waived fee went back to the owner");
        assertEq(usdg().balanceOf(acct), account().reserved(address(d.usdg)), "nothing else left behind");
    }

    function test_DOS5_frozenRecipientDoesntStopAnOpen() public {
        _freeze(address(d.usdg));
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        vm.expectEmit(true, true, false, true, acct);
        emit SkateAccountCore.FeeWaived(_id(), address(d.usdg), _fee(p.borrowAssets, FEE_BPS));
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        assertEq(usdg().balanceOf(treasury), 0);
        assertGt(pos(NVDA, acct).collateral, 10e18);
    }

    function test_DOS5_frozenRecipientDoesntStopAWalletMove() public {
        (address w, uint256 pk) = _legacyWallet();
        Position memory before = pos(NVDA, w);
        (SignedAuthorization memory allow, SignedAuthorization memory revoke) = _walletSigs(w, pk);
        _freeze(address(nvda()));
        uint256 fee = _fee(before.collateral, FEE_BPS);
        uint256 held = nvda().balanceOf(w);
        address a = factory.accountOf(w);
        vm.expectEmit(true, true, false, true, a);
        emit SkateAccountCore.FeeWaived(_id(), address(nvda()), fee);
        vm.prank(w);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 100)));
        assertEq(pos(NVDA, a).collateral, before.collateral - fee, "the fee still left the position");
        assertEq(nvda().balanceOf(w) - held, fee, "and went back to the owner");
        assertEq(nvda().balanceOf(treasury), 0);
    }

    /* SIG-1: a wallet move always ends with the account revoked */

    function test_SIG1_walletMoveWithoutARevokeReverts() public {
        (address w, uint256 pk) = _legacyWallet();
        (SignedAuthorization memory allow,) = _walletSigs(w, pk);
        vm.prank(w);
        vm.expectRevert(SkateAccountCore.RevokeFailed.selector);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, _empty(), 100)));

        // Nor with the wallet's own on-chain authorization and no revoke.
        address a = factory.accountOf(w);
        vm.prank(w);
        d.morpho.setAuthorization(a, true);
        vm.prank(w);
        vm.expectRevert(SkateAccountCore.RevokeFailed.selector);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, _empty(), _empty(), 100)));
    }

    function test_SIG1_contractWalletMovesAndRevokesInItsOwnBatch() public {
        // A contract wallet (or an EIP-7702 one) can't sign Morpho authorizations, so it authorizes the account on-chain
        // and takes the permission back after the move, in its own batch.
        (address w,) = _legacyWallet();
        vm.etch(w, hex"00");
        address a = factory.accountOf(w);
        vm.startPrank(w);
        d.morpho.setAuthorization(a, true);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, _empty(), _empty(), 100)));
        d.morpho.setAuthorization(a, false);
        vm.stopPrank();
        assertEq(pos(NVDA, w).collateral, 0, "moved");
        assertGt(pos(NVDA, a).collateral, 0);
    }

    function test_SIG1_aDelegatedWalletStillNeedsTheRevoke() public {
        // An EIP-7702 wallet has code (0xef0100 ++ its delegate) but its key still signs: it is held to the revoke.
        (address w,) = _legacyWallet();
        vm.etch(w, abi.encodePacked(hex"ef0100", makeAddr("delegate")));
        address a = factory.accountOf(w);
        vm.startPrank(w);
        d.morpho.setAuthorization(a, true);
        vm.expectRevert(SkateAccountCore.RevokeFailed.selector);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, _empty(), _empty(), 100)));
        vm.stopPrank();
    }

    function test_SIG1_walletMoveEndsRevoked() public {


        (address w, uint256 pk) = _legacyWallet();
        (SignedAuthorization memory allow, SignedAuthorization memory revoke) = _walletSigs(w, pk);
        vm.prank(w);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 100)));
        assertFalse(d.morpho.isAuthorized(w, factory.accountOf(w)));
    }

    /* GUARDIAN: stops new risk at once; never adds or raises anything, or touches what positions rely on */

    function test_guardian_canStopNewRisk() public {
        factory.setGuardian(guardian);
        factory.setKeeper(keeper);
        address old = makeAddr("old factory");
        factory.setPredecessor(old, true);
        factory.setSuccessor(makeAddr("next factory"));

        vm.startPrank(guardian);
        factory.delist(mp());
        factory.setKeeper(address(0));
        factory.setSuccessor(address(0));
        factory.setPredecessor(old, false);
        vm.stopPrank();

        assertFalse(factory.isListed(_id()));
        assertEq(factory.feeBps(_id()), FEE_BPS, "delisting keeps the fee");
        assertEq(factory.keeper(), address(0));
        assertEq(factory.successorFactory(), address(0));
        assertFalse(factory.isPredecessor(old));
    }

    function test_guardian_cantTouchWhatPositionsRelyOn() public {
        // Exits sell through routers and trims keep a falling position from full liquidation: dropping either must be
        // no quicker than restoring it, so only the (timelocked) owner can.
        factory.setGuardian(guardian);
        _listTrims();
        vm.startPrank(guardian);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.setRouter(d.uniswap.universalRouter, false);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.setSpender(address(aggregator), false);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.setPreLiquidation(mp(), address(0));
        vm.stopPrank();
        assertTrue(factory.isRouter(d.uniswap.universalRouter));
    }

    function test_guardian_cantAddOrRaiseAnything() public {
        factory.setGuardian(guardian);
        address pl = _trimmer(trimParams(mp()).preLltv);
        SkateAccountFactory.Guard memory g =
            testGuard(mp(), 1e6);
        address x = makeAddr("x");

        vm.startPrank(guardian);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.setMarket(mp(), true, FEE_BPS);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.setKeeper(guardian);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.setRouter(x, true);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.setSpender(x, true);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.setPreLiquidation(mp(), pl);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.setSuccessor(x);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.setPredecessor(x, true);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.setGuard(mp(), g, market(NVDA).poolKey);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.setFeeRecipient(guardian);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.setGuardian(x);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.transferOwnership(guardian);
        vm.stopPrank();
    }

    function test_guardian_noneMeansNobody() public {
        assertEq(factory.guardian(), address(0));
        vm.prank(address(0));
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.delist(mp());
        vm.prank(makeAddr("stranger"));
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.setKeeper(address(0));
    }

    function test_guardian_delistStopsOpensNotExits() public {
        openFirst(10e18, 30_000);
        factory.setGuardian(guardian);
        vm.prank(guardian);
        factory.delist(mp());

        SkateAccount.OpenParams memory p = openArgs(1e18, 20_000, urSwap(address(d.usdg)));
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.MarketNotListed.selector);
        account().open(p);

        // Closing still works.
        SkateAccount.ReduceParams memory close = closeArgs(true);
        vm.prank(user);
        account().reduce(close);

        assertEq(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, acct).borrowShares, 0);
    }
}
