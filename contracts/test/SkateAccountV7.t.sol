// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IMorpho, MarketParams, Id, Market, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {SharesMathLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/SharesMathLib.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";
import {IExtsload} from "@uniswap/v4-core/src/interfaces/IExtsload.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {SkateAccount, Swap, SignedAuthorization, ChunkParams} from "../src/SkateAccount.sol";
import {SkateAccountCore} from "../src/SkateAccountCore.sol";
import {SkateAccountMoves} from "../src/SkateAccountMoves.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";
import {SkateAccountV5Base} from "./SkateAccountV5.t.sol";
import {DivertRoute} from "./SkateAccountV6.t.sol";

/// @dev v7: skate9's fee on each trade (replacing the share of interest), and the Lows deferred from the 2026-10-18
/// audit's v6 checklist pass (audits/skate-2026-10-18/REMEDIATION-PLAN.md, section 7).
contract SkateAccountV7Test is SkateAccountV5Base {
    using MorphoBalancesLib for IMorpho;
    using SharesMathLib for uint256;

    /* HELPERS */

    function _fee(uint256 amount) internal pure returns (uint256) {
        return (amount * FEE_BPS + 9_999) / 10_000;
    }

    function _treasuryUsdg() internal view returns (uint256) {
        return usdg().balanceOf(treasury);
    }

    function _treasuryNvda() internal view returns (uint256) {
        return nvda().balanceOf(treasury);
    }

    function _open(uint256 equity, uint256 leverageBps) internal returns (SkateAccount.OpenParams memory p) {
        p = openArgs(equity, leverageBps, urSwap(address(d.usdg)));
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    function _poolGuard() internal {
        SkateAccountFactory.Guard memory g = testGuard(mp(), 0);
        g.maxPremiumBps = 300;
        g.poolId = PoolId.unwrap(PoolIdLibrary.toId(market(NVDA).poolKey));
        factory.setGuard(mp(), g, market(NVDA).poolKey);
    }

    /// @dev Make the pool manager report `sqrtPriceX96` for every slot0 read (StateLibrary reads it with extsload).
    function _mockSqrtPrice(uint160 sqrtPriceX96) internal {
        vm.mockCall(
            address(d.uniswap.poolManager),
            abi.encodeWithSelector(bytes4(keccak256("extsload(bytes32)"))),
            abi.encode(bytes32(uint256(sqrtPriceX96)))
        );
    }

    /* THE FEE ON OPENING: off what goes in, in the same transaction */

    function test_fee_openTakesItsShareOfWhatGoesIn() public {
        SkateAccount.OpenParams memory p = _open(10e18, 30_000);
        uint256 fee = _fee(p.borrowAssets);
        assertGt(fee, 0);
        assertEq(_treasuryUsdg(), fee, "fee on the borrow, paid at open");
        // The fee was borrowed with the rest: the debt is the whole borrow, nothing is left owed or in the account.
        assertApproxEqAbs(owed(), p.borrowAssets, 1);
        assertEq(usdg().balanceOf(acct), 0);
        assertGe(pos(NVDA, acct).collateral, 10e18 + p.minCollateralOut);
    }

    function test_fee_atTheLeverageCapStillPaidAtOpen() public {
        // 4.2x on NVDA's 77% LLTV: the debt is ~99% of the max borrow, where v6 left its fee owed.
        SkateAccount.OpenParams memory p = _open(10e18, 42_000);
        assertEq(_treasuryUsdg(), _fee(p.borrowAssets));
        assertGt(owed() * 1e18 / value(NVDA, pos(NVDA, acct).collateral), 0.75e18);
    }

    function test_fee_anOpenTheFeeWouldTipPastLiquidationReverts() public {
        // Find a borrow that only just opens with no fee, then charge 1% on it: with the fee sent to skate9 instead of
        // buying collateral, Morpho refuses the open, rather than the fee being left owed. Morpho checks the borrow
        // against the deposit plus the swap's oracle floor (95% of the fair value at this tolerance).
        uint256 lltv = mp().lltv;
        uint256 borrow = value(NVDA, 10e18) * lltv / (1e18 - lltv * 9_500 / 10_000);
        factory.setMarket(mp(), true, 0);
        bool opened;
        for (uint256 i; i < 40 && !opened; ++i) {
            borrow = borrow * 9_975 / 10_000;
            uint256 s = vm.snapshotState();
            opened = _tryOpen(borrow);
            vm.revertToState(s);
        }
        assertTrue(opened, "found a borrow at the edge");
        factory.setMarket(mp(), true, 100);
        assertFalse(_tryOpen(borrow), "the fee tips it over");
        assertEq(_treasuryUsdg(), 0);
    }

    function _tryOpen(uint256 borrow) internal returns (bool) {
        SkateAccount.OpenParams memory p = openArgs(10e18, 20_000, urSwap(address(d.usdg)));
        p.borrowAssets = borrow;
        p.minCollateralOut = 0;
        p.maxOracleDeviationBps = 500;
        // Signed at the fee in force, as the app signs it: the floor supplied up front is on the borrow less the fee at
        // the open's cap (2026-10-29 final F-22).
        p.maxFeeBps = factory.feeBps(market(NVDA).id);
        vm.prank(user);
        try factory.createAndCall(abi.encodeCall(SkateAccount.open, (p))) {
            return true;
        } catch {
            return false;
        }
    }

    function test_fee_onTheUsdgDepositToo() public {
        deal(address(d.usdg), user, 10_000e6);
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        p.depositCollateral = 0;
        p.depositLoan = 5_000e6;
        p.borrowAssets = 10_000e6;
        p.minCollateralOut = quote(NVDA, address(d.usdg), 15_000e6) * 99 / 100;
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        assertEq(_treasuryUsdg(), _fee(15_000e6));
    }

    function test_fee_chunkFillsPayTheirShare() public {
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        _place(first, rest);
        uint256 afterFirst = _treasuryUsdg();
        assertEq(afterFirst, _fee(first.depositLoan + first.borrowAssets));
        vm.warp(vm.getBlockTimestamp() + 61);
        d.marketMaker.alignAll();
        (uint256 loanIn, uint256 borrow) = _next();
        _fill();
        assertEq(_treasuryUsdg() - afterFirst, _fee(loanIn + borrow));
        assertEq(usdg().balanceOf(acct), account().reserved(address(d.usdg)), "only the reserve stays");
    }

    /* THE FEE ON EXITS: from the sale, and in collateral on what's withdrawn */

    function test_fee_closePaysOnTheSaleAndOnTheAssetKept() public {
        _open(10e18, 30_000);
        uint256 c0 = pos(NVDA, acct).collateral;
        SkateAccount.ReduceParams memory p = closeArgs(true);
        vm.prank(user);
        account().reduce(p);
        uint256 opened = _treasuryUsdg();
        // The open's fee and the sale's (test_fee_saleFeeIsItsShareOfTheProceeds checks it exactly) are in USDG.
        assertEq(pos(NVDA, acct).collateral, 0);
        assertEq(_treasuryNvda(), _fee(c0 - p.collateralToSell), "fee on the NVDA withdrawn, in NVDA");
        assertGt(opened, 0);
        assertEq(usdg().balanceOf(acct), 0);
        assertEq(nvda().balanceOf(acct), 0);
    }

    function test_fee_saleFeeIsItsShareOfTheProceeds() public {
        _open(10e18, 30_000);
        uint256 t0 = _treasuryUsdg();
        SkateAccount.ReduceParams memory p = closeArgs(false);
        p.collateralToSell = type(uint256).max; // sell everything, get USDG back
        uint256 c0 = pos(NVDA, acct).collateral;
        uint256 out = quote(NVDA, address(nvda()), c0);
        // On the proceeds or the oracle value of what was sold, whichever is more.
        (uint256 fair,) = factory.swapBounds(mp(), c0, true, 0, 0);
        vm.prank(user);
        account().reduce(p);
        assertEq(_treasuryUsdg() - t0, _fee(out > fair ? out : fair));
        assertEq(_treasuryNvda(), 0, "nothing withdrawn: no collateral fee");
    }

    function test_fee_waivedWhenTheRecipientCantReceiveIt() public {
        _open(10e18, 30_000);
        uint256 t0 = _treasuryUsdg();
        // The loan token refuses transfers to the fee recipient (a freeze): the close still goes through.
        vm.mockCallRevert(address(d.usdg), abi.encodeWithSelector(IERC20.transfer.selector, treasury), bytes("frozen"));
        SkateAccount.ReduceParams memory p = closeArgs(true);
        vm.expectEmit(true, true, false, false, acct);
        emit SkateAccountCore.FeeWaived(_id(), address(d.usdg), 0);
        vm.prank(user);
        account().reduce(p);
        assertEq(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertEq(_treasuryUsdg(), t0, "sale fee waived");
        assertGt(_treasuryNvda(), 0, "the fee on the NVDA kept still paid");
        assertEq(usdg().balanceOf(acct), 0);
    }

    function test_fee_saleMustCoverRepayAndFee() public {
        _open(10e18, 30_000);
        // Repay exactly what the sale brings in, so nothing is left for the fee: refused.
        uint256 sell = 5e18;
        uint256 out = quote(NVDA, address(nvda()), sell);
        d.morpho.accrueInterest(mp());
        Market memory m = d.morpho.market(_id());
        uint256 shares = out.toSharesDown(m.totalBorrowAssets, m.totalBorrowShares);
        SkateAccount.ReduceParams memory p = SkateAccount.ReduceParams({
            market: mp(),
            repayShares: shares,
            collateralToSell: sell,
            minLoanOut: out,
            maxOracleDeviationBps: DEV_BPS,
            withdrawRest: false,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            swap: urSwap(address(nvda()))
        });
        vm.prank(user);
        vm.expectPartialRevert(SkateAccountCore.TooLittleReceived.selector);
        account().reduce(p);

        // Repaying less leaves room for it.
        p.repayShares = shares * 99 / 100;
        uint256 t0 = _treasuryUsdg();
        vm.prank(user);
        account().reduce(p);
        assertGt(_treasuryUsdg(), t0);
    }

    function test_fee_saleRouteDivertingProceedsStillPaysOnTheOracleValue() public {
        _open(10e18, 30_000);
        DivertRoute route = new DivertRoute();
        factory.setRouter(address(route), true);
        factory.setSpender(address(route), true);
        uint256 sell = 5e18;
        (uint256 fair,) = factory.swapBounds(mp(), sell, true, 0, 0);
        // The route sells 5 NVDA and forwards only 90% of their oracle value, keeping the rest.
        uint256 forward = fair * 90 / 100;
        SkateAccount.ReduceParams memory p = SkateAccount.ReduceParams({
            market: mp(),
            repayShares: pos(NVDA, acct).borrowShares / 10,
            collateralToSell: sell,
            minLoanOut: 0,
            maxOracleDeviationBps: 1_500,
            withdrawRest: false,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            swap: Swap({
                target: address(route),
                spender: address(route),
                prefund: false,
                data: abi.encodeCall(
                    DivertRoute.swap,
                    (
                        d.uniswap.universalRouter,
                        market(NVDA).poolKey,
                        address(nvda()),
                        address(d.usdg),
                        sell,
                        acct,
                        forward
                    )
                )
            })
        });
        uint256 t0 = _treasuryUsdg();
        vm.prank(user);
        account().reduce(p);
        assertGt(usdg().balanceOf(address(route)), 0, "route kept some");
        assertEq(_treasuryUsdg() - t0, _fee(fair), "fee on the oracle value, not on what arrived");
        assertGt(_fee(fair), _fee(forward));
    }

    function test_fee_repayFromTheWalletChargesOnlyWhatsWithdrawn() public {
        _open(10e18, 30_000);
        uint256 t0 = _treasuryUsdg();
        uint256 c0 = pos(NVDA, acct).collateral;
        deal(address(d.usdg), user, owed() * 2);
        _closeFromWallet(owed() + 1e6);
        assertEq(_treasuryUsdg(), t0, "repaying is free");
        assertEq(_treasuryNvda(), _fee(c0));
        assertEq(nvda().balanceOf(acct), 0);
    }

    function test_fee_partialWithdrawalPaysOnWhatLeaves() public {
        _open(10e18, 20_000);
        uint256 nv0 = nvda().balanceOf(user);
        vm.prank(user);
        account().repay(SkateAccount.RepayParams({market: mp(), pull: 0, repayShares: 0, withdrawCollateral: 2e18}));
        assertEq(_treasuryNvda(), _fee(2e18));
        assertEq(nvda().balanceOf(user) - nv0, 2e18 - _fee(2e18));
    }

    /* WHAT STAYS FREE */

    /* MOVING IN: a wallet's position pays the fee once, in collateral; one from an older skate9 account is free */

    function test_fee_walletMovePaysInCollateral() public {
        (address w, uint256 pk) = _legacyWallet();
        Position memory before = pos(NVDA, w);
        uint256 debt = d.morpho.expectedBorrowAssets(mp(), w);
        address a = factory.accountOf(w);
        uint256 n = d.morpho.nonce(w);
        SignedAuthorization memory allow = _signed(pk, w, a, true, n);
        SignedAuthorization memory revoke = _signed(pk, w, a, false, n + 1);
        vm.prank(w);
        vm.expectEmit(true, true, false, true, a);
        emit SkateAccountCore.FeeCharged(_id(), address(nvda()), _fee(before.collateral));
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 100)));
        assertEq(_treasuryNvda(), _fee(before.collateral));
        assertEq(_treasuryUsdg(), 0, "nothing in USDG");
        assertEq(pos(NVDA, a).collateral, before.collateral - _fee(before.collateral));
        assertApproxEqAbs(d.morpho.expectedBorrowAssets(mp(), a), debt, 2, "debt unchanged");
        assertEq(nvda().balanceOf(a), 0);
    }

    function test_free_movingFromAnOlderAccount() public {
        _open(10e18, 30_000);
        Position memory before = pos(NVDA, acct);
        uint256 debt = owed();
        SkateAccountFactory next =
            new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 0, 0, d.uniswap.poolManager, movesModule(d.morpho));
        next.setGuard(mp(), testGuard(mp(), 1e6), market(NVDA).poolKey);
        next.setMarket(mp(), true, FEE_BPS);
        next.setPredecessor(address(factory), true);
        factory.setSuccessor(address(next));
        address b = next.createAccount(user);
        vm.prank(user);
        account().authorizeSuccessor(b);

        uint256 u0 = _treasuryUsdg();
        vm.prank(user);
        next.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), acct, _empty(), _empty(), 100)));
        assertEq(pos(NVDA, b).collateral, before.collateral, "same collateral");
        assertApproxEqAbs(d.morpho.expectedBorrowAssets(mp(), b), debt, 2);
        assertEq(_treasuryUsdg(), u0);
        assertEq(_treasuryNvda(), 0, "already paid when it was opened");
    }

    /* MOVES ONCE INTEREST HAS ACCRUED: the debt read must be up to date, or the flash loan falls short */

    function test_move_fromAnOlderAccountAfterInterestAccrues() public {
        _busyMarket();
        _open(10e18, 30_000);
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

        // The move lands in a later block than the hand-over, as it does in the app: interest has accrued since
        // Morpho last updated the market.
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        uint256 debt = d.morpho.expectedBorrowAssets(mp(), acct);
        assertGt(
            debt,
            uint256(pos(NVDA, acct).borrowShares) * (d.morpho.market(_id()).totalBorrowAssets + 1)
                / (d.morpho.market(_id()).totalBorrowShares + 1e6),
            "stale debt is lower"
        );
        vm.prank(user);
        next.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), acct, _empty(), _empty(), 100)));
        assertEq(pos(NVDA, b).collateral, before.collateral);
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertApproxEqAbs(d.morpho.expectedBorrowAssets(mp(), b), debt, 2);
    }

    function test_move_walletPositionAfterInterestAccrues() public {
        _busyMarket();
        (address w, uint256 pk) = _legacyWallet();
        vm.warp(vm.getBlockTimestamp() + 1 days);
        Position memory before = pos(NVDA, w);
        uint256 debt = d.morpho.expectedBorrowAssets(mp(), w);
        address a = factory.accountOf(w);
        uint256 n = d.morpho.nonce(w);
        SignedAuthorization memory allow = _signed(pk, w, a, true, n);
        SignedAuthorization memory revoke = _signed(pk, w, a, false, n + 1);
        vm.prank(w);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 100)));
        assertEq(pos(NVDA, w).borrowShares, 0);
        assertEq(pos(NVDA, a).collateral, before.collateral - _fee(before.collateral));
        assertApproxEqAbs(d.morpho.expectedBorrowAssets(mp(), a), debt, 2);
    }

    function test_free_addingCollateralAndRepaying() public {
        _open(10e18, 20_000);
        uint256 t0 = _treasuryUsdg();
        poke();
        deal(address(d.usdg), user, 1_000e6);
        vm.prank(user);
        account()
            .repay(SkateAccount.RepayParams({market: mp(), pull: 500e6, repayShares: 1e6 * 1e6, withdrawCollateral: 0}));
        assertEq(_treasuryUsdg(), t0);
        assertEq(_treasuryNvda(), 0);
    }

    function test_free_zeroFeeMarket() public {
        factory.setMarket(mp(), true, 0);
        _open(10e18, 30_000);
        SkateAccount.ReduceParams memory p = closeArgs(true);
        vm.prank(user);
        account().reduce(p);
        assertEq(_treasuryUsdg() + _treasuryNvda(), 0);
    }

    function test_feeCap() public {
        vm.expectRevert(SkateAccountFactory.FeeTooHigh.selector);
        factory.setMarket(mp(), true, 101);
        factory.setMarket(mp(), true, 100);
        assertEq(factory.feeBps(_id()), 100);
    }

    /* L-1: a pool whose price rounds to zero still counts as a pool, far under the oracle */

    function test_L1_poolPriceRoundingToZeroBlocksBuys() public {
        _poolGuard();
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        // NVDA sorts after USDG, so the pool price is 1e36 * 2^192 / sqrtP^2: zero at the largest sqrtP.
        _mockSqrtPrice(type(uint160).max);
        assertEq(factory.poolPrice(mp(), PoolId.unwrap(PoolIdLibrary.toId(market(NVDA).poolKey))), 0);
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    /* I-1: an extreme pool price compares without overflowing */

    function test_I1_extremeHighPoolPriceDoesntOverflow() public {
        _poolGuard();
        // ~1e75 per unit: v6 overflowed multiplying it by BPS + premium.
        _mockSqrtPrice(2_500_000_000);
        uint256 pool = factory.poolPrice(mp(), PoolId.unwrap(PoolIdLibrary.toId(market(NVDA).poolKey)));
        assertGt(pool, type(uint256).max / 10_300);
        factory.checkBuy(mp(), 1_000e6, 100, 0, 100, 0);
        assertEq(factory.checkOpen(mp()), 300);
    }

    /* L-2: a chunk order's first chunk meets the market's minimum too */

    function test_L2_firstChunkBelowTheMinimumRefused() public {
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        SkateAccountFactory.Guard memory g = testGuard(mp(), 0);
        g.minChunk = 100e6;
        factory.setGuard(mp(), g, market(NVDA).poolKey);
        first.depositLoan = 40e6;
        first.borrowAssets = 59e6;
        first.minCollateralOut = 0;
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.BadOrder.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        assertEq(factory.minChunk(_id()), 100e6);
        factory.checkOrder(mp(), 100e6, rest);
    }

    /* I-2: a price guard's pool must be the market's own */

    function test_I2_setGuardChecksThePool() public {
        SkateAccountFactory.Guard memory g = testGuard(mp(), 0);
        g.maxPremiumBps = 300;
        PoolKey memory other = market(MSTR).poolKey;
        // Another market's pool, named consistently, is still refused.
        g.poolId = PoolId.unwrap(PoolIdLibrary.toId(other));
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(mp(), g, other);
        // A pool id that isn't the key's is refused.
        g.poolId = keccak256("elsewhere");
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(mp(), g, market(NVDA).poolKey);
        // NVDA's own pool goes in; so does no pool at all, whatever key comes with it.
        g.poolId = PoolId.unwrap(PoolIdLibrary.toId(market(NVDA).poolKey));
        factory.setGuard(mp(), g, market(NVDA).poolKey);
        g.poolId = bytes32(0);
        factory.setGuard(mp(), g, other);
    }

    /* I-3: a revoke that doesn't land fails the move */

    function test_I3_staleRevokeReverts() public {
        (address w, uint256 pk) = _legacyWallet();
        address a = factory.accountOf(w);
        uint256 n = d.morpho.nonce(w);
        SignedAuthorization memory allow = _signed(pk, w, a, true, n);
        SignedAuthorization memory stale = _signed(pk, w, a, false, n + 5);
        vm.prank(w);
        vm.expectRevert(SkateAccountCore.RevokeFailed.selector);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, stale, 100)));
        assertGt(pos(NVDA, w).collateral, 0, "nothing moved");
    }
}
