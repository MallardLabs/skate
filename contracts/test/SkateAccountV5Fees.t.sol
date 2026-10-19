// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IMorpho, Id, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";

import {SkateAccount, ChunkParams} from "../src/SkateAccount.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";
import {SkateAccountV5Base} from "./SkateAccountV5.t.sol";

/// @dev v5 regression tests for the fee, the oracle and the price guard.
contract SkateAccountV5FeesTest is SkateAccountV5Base {
    using MorphoBalancesLib for IMorpho;

    /* LEND-4: a fee pending on a liquidated position never becomes new debt */

    /// @dev 4x: ~75% LTV, over the fee's 73% borrowing headroom, so 180 days of fee stays pending.
    function _pendingAfterIdle() internal returns (uint256 pending) {
        openFirst(10e18, 40_000);
        vm.warp(vm.getBlockTimestamp() + 180 days);
        poke();
        pending = account().pendingFee(_id());
        assertGt(pending, 0);
    }

    function test_LEND4_feeAfterLiquidationTakenInCollateral() public {
        uint256 pending = _pendingAfterIdle();
        // NVDA falls to 150 and a liquidator repays every share, leaving a sliver of collateral.
        market(NVDA).feed.setAnswer(150e8, vm.getBlockTimestamp());
        _liquidate(0, pos(NVDA, acct).borrowShares);
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertGt(pos(NVDA, acct).collateral, 0);

        // The owner's next action doesn't borrow the old fee onto the debt-free position.
        poke();
        assertEq(pos(NVDA, acct).borrowShares, 0, "no new debt");
        assertEq(account().pendingFee(_id()), pending);

        // At the close it's taken in collateral at the oracle price.
        uint256 coll = pos(NVDA, acct).collateral;
        uint256 val = coll * IOracle(mp().oracle).price() / 1e36;
        uint256 take = (coll * pending + val - 1) / val;
        uint256 before = nvda().balanceOf(user);
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccount.FeeChargedInCollateral(_id(), pending, take);
        _withdrawAll();
        assertEq(nvda().balanceOf(treasury), take);
        assertEq(nvda().balanceOf(user) - before, coll - take);
        assertEq(account().pendingFee(_id()), 0);
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertEq(usdg().balanceOf(treasury), 0);
    }

    function test_LEND4_feeWaivedWhenNothingLeft() public {
        uint256 pending = _pendingAfterIdle();
        // NVDA crashes to 120 and a liquidator seizes everything; Morpho writes off the rest of the debt.
        market(NVDA).feed.setAnswer(120e8, vm.getBlockTimestamp());
        _liquidate(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertEq(pos(NVDA, acct).collateral, 0);

        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccount.FeeWaived(_id(), pending);
        _withdrawAll();
        assertEq(account().pendingFee(_id()), 0);
        assertEq(pos(NVDA, acct).borrowShares, 0, "no new debt");
        assertEq(usdg().balanceOf(treasury), 0);
        assertEq(nvda().balanceOf(treasury), 0);
    }

    function test_LEND4_wipedOutFeeNotChargedOnTheNextPosition() public {
        uint256 pending = _pendingAfterIdle();
        assertGt(pending, 0);
        // Liquidated down to nothing, bad debt written off: the interest behind the pending fee was never paid.
        market(NVDA).feed.setAnswer(120e8, vm.getBlockTimestamp());
        _liquidate(pos(NVDA, acct).collateral, 0);
        market(NVDA).feed.setAnswer(180e8, vm.getBlockTimestamp());
        d.marketMaker.alignAll();

        // The owner opens again: the old fee is waived, not borrowed onto the new position.
        SkateAccount.OpenParams memory o = openArgs(5e18, 20_000, urSwap(address(d.usdg)));
        uint256 t0 = usdg().balanceOf(treasury);
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccount.FeeWaived(_id(), pending);
        vm.prank(user);
        account().open(o);
        assertEq(usdg().balanceOf(treasury), t0, "nothing charged on the reopen");
        assertEq(account().pendingFee(_id()), 0);
    }

    /* LEND-5 / GEN-1: a fee recipient that can't receive never blocks an action */

    /// @dev An issuer freeze on the treasury: any transfer of `token` to it reverts.
    function _freeze(address token) internal {
        vm.mockCallRevert(token, abi.encodeWithSelector(IERC20.transfer.selector, treasury), "frozen");
    }

    function test_LEND5_frozenRecipientDoesNotBlockActions() public {
        openFirst(10e18, 30_000);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        _freeze(address(d.usdg));

        // Adding collateral still works; the fee it would borrow to the treasury stays pending.
        poke();
        uint256 pending = account().pendingFee(_id());
        assertGt(pending, 0, "stays pending");
        assertEq(usdg().balanceOf(treasury), 0);

        uint256 snap = vm.snapshotState();
        // Swap close: the proceeds can't reach the treasury, so the fee is taken in NVDA at the close instead.
        SkateAccount.ReduceParams memory c = closeArgs(true);
        vm.expectEmit(true, false, false, false, acct);
        emit SkateAccount.FeeChargedInCollateral(_id(), pending, 0);
        vm.prank(user);
        account().reduce(c);
        assertEq(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertEq(account().pendingFee(_id()), 0);
        assertGt(nvda().balanceOf(treasury), 0);

        vm.revertToState(snap);
        _freeze(address(d.usdg));
        // Wallet close: same.
        uint256 debt = owed();
        deal(address(d.usdg), user, debt + 10e6);
        vm.expectEmit(true, false, false, false, acct);
        emit SkateAccount.FeeChargedInCollateral(_id(), pending, 0);
        _closeFromWallet(debt + 10e6);
        assertEq(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertEq(usdg().balanceOf(user), 10e6, "the unused pull back");
        assertGt(nvda().balanceOf(treasury), 0);
    }

    function test_LEND5_feeWaivedWhenNeitherTokenReachesRecipient() public {
        openFirst(10e18, 30_000);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        _freeze(address(d.usdg));
        _freeze(address(nvda()));
        uint256 debt = owed();
        uint256 fee = _feeDue();
        deal(address(d.usdg), user, debt + 10e6);
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccount.FeeWaived(_id(), fee);
        _closeFromWallet(debt + 10e6);
        assertEq(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertEq(account().pendingFee(_id()), 0);
        assertEq(usdg().balanceOf(user), 10e6);
    }

    /* MATH-1 / LEND-6: a fee change only applies from each account's next action */

    function test_MATH1_feeRaiseNotRetroactive() public {
        _busyMarket();
        openFirst(10e18, 30_000);
        uint256 debt0 = owed();
        vm.warp(vm.getBlockTimestamp() + 180 days);
        uint256 interest = owed() - debt0;

        factory.setMarket(mp(), true, 2_500); // 10% -> 25% just before the owner's next action
        poke();
        uint256 charged = usdg().balanceOf(treasury);
        assertApproxEqAbs(charged, interest * 1_000 / 10_000, 2, "the idle period at the old 10%");
        assertLt(charged, interest * 2_500 / 10_000 * 9 / 10, "not at 25%");
        assertEq(account().feeRate(_id()), 2_500);

        // From here on the new rate applies.
        uint256 debt1 = owed();
        vm.warp(vm.getBlockTimestamp() + 180 days);
        uint256 interest2 = owed() - debt1;
        poke();
        assertApproxEqAbs(usdg().balanceOf(treasury) - charged, interest2 * 2_500 / 10_000, 3);
    }

    /* MATH-2 / LEND-7: accounts only authorize trims that start above the fee's borrowing headroom */

    function test_MATH2_trimmerUnderFeeHeadroomRefused() public {
        // 67% starts within MAX_TRIM_EARLY of NVDA's 77%, but under the 73.15% (95% of LLTV) the fee may borrow to.
        address early = _trimmer(0.67e18);
        factory.setPreLiquidation(mp(), early);
        assertEq(factory.trimmerFor(mp()), address(0));
        openFirst(10e18, 30_000);
        assertEq(account().trimmer(_id()), address(0));
        assertFalse(d.morpho.isAuthorized(acct, early));

        // LEND-2: exactly at the headroom (73.15%) is refused too; the line must clear it by 10 bps of LLTV (73.227%),
        // so a fee borrow's rounding can't land the position over it.
        address under = _trimmer(0.7315e18);
        factory.setPreLiquidation(mp(), under);
        assertEq(factory.trimmerFor(mp()), address(0));
        address at = _trimmer(0.73227e18);
        factory.setPreLiquidation(mp(), at);
        assertEq(factory.trimmerFor(mp()), at);
        account().syncTrims(mp());
        assertTrue(d.morpho.isAuthorized(acct, at));
    }

    /* SK-04: tolerance caps */

    function test_SK04_buyToleranceCapped() public {
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        p.maxOracleDeviationBps = 501;
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.BadDeviation.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        p.maxOracleDeviationBps = 500;
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        assertGt(pos(NVDA, acct).collateral, 30e18);
    }

    function test_SK04_sellToleranceCapped() public {
        openFirst(10e18, 30_000);
        SkateAccount.ReduceParams memory p = closeArgs(true);
        p.maxOracleDeviationBps = 2_001;
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.BadDeviation.selector);
        account().reduce(p);
        p.maxOracleDeviationBps = 2_000;
        vm.prank(user);
        account().reduce(p);
        assertEq(pos(NVDA, acct).collateral, 0);
    }

    /* SK-10 / TOK-2: the fee is settled before the repay, on the debt the account held */

    function test_SK10_feeBorrowedBeforeTheRepay() public {
        _busyMarket();
        openFirst(10e18, 30_000);
        vm.warp(vm.getBlockTimestamp() + 14 days);
        uint256 debt = owed();
        uint256 fee = _feeDue();
        assertGt(fee, 0);
        assertLt(fee, debt * 5 / 10_000, "fits the 5 bps buffer");
        // The app's wallet close: the debt plus 5 bps, no separate fee budget.
        uint256 pull = debt * 10_005 / 10_000;
        deal(address(d.usdg), user, pull);
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccount.FeeCharged(_id(), fee, true);
        _closeFromWallet(pull);
        assertEq(usdg().balanceOf(treasury), fee);
        assertEq(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertApproxEqAbs(usdg().balanceOf(user), pull - debt - fee, 2, "the rest of the buffer back");
    }

    function test_SK10_repayCloseMustCoverTheFee() public {
        _busyMarket();
        openFirst(10e18, 30_000);
        vm.warp(vm.getBlockTimestamp() + 365 days);
        uint256 debt = owed();
        uint256 fee = _feeDue();
        assertGt(fee, debt * 5 / 10_000, "over the 5 bps buffer");
        // The fee joins the debt first, so a pull sized to the debt alone can't repay every share.
        uint256 pull = debt * 10_005 / 10_000;
        deal(address(d.usdg), user, pull);
        vm.prank(user);
        vm.expectRevert(bytes("transferFrom reverted"));
        account()
            .repay(
                SkateAccount.RepayParams({
                    market: mp(), pull: pull, repayShares: type(uint256).max, withdrawCollateral: type(uint256).max
                })
            );
        // Budgeted, it closes and the treasury gets the fee.
        deal(address(d.usdg), user, debt + fee + 10);
        _closeFromWallet(debt + fee + 10);
        assertEq(usdg().balanceOf(treasury), fee);
        assertEq(pos(NVDA, acct).collateral, 0);
    }

    function test_TOK2_directRepayStillPaysFeeOnHeldDebt() public {
        _busyMarket();
        openFirst(10e18, 30_000);
        Position memory held = pos(NVDA, acct);
        vm.warp(vm.getBlockTimestamp() + 90 days);

        // The owner repays the account's whole debt straight on Morpho.
        deal(address(d.usdg), user, 1_000_000e6);
        vm.startPrank(user);
        d.usdg.approve(address(d.morpho), type(uint256).max);
        d.morpho.repay(mp(), 0, held.borrowShares, acct, "");
        vm.stopPrank();

        // The account charges on the debt it last held; with no debt left to borrow against, in collateral.
        uint256 price = factory.borrowSharePrice(_id());
        uint256 fee = uint256(held.borrowShares) * (price - account().feeCheckpoint(_id())) / 1e36 * FEE_BPS / 10_000;
        assertGt(fee, 0);
        uint256 val = uint256(held.collateral) * IOracle(mp().oracle).price() / 1e36;
        uint256 take = (uint256(held.collateral) * fee + val - 1) / val;
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccount.FeeChargedInCollateral(_id(), fee, take);
        _withdrawAll();
        assertEq(nvda().balanceOf(treasury), take);
        assertEq(pos(NVDA, acct).collateral, 0);
    }

    /* FEE CHECKPOINT: anyone (skate9's keeper) can stop the fee counting debt repaid outside the account */

    function test_checkpoint_stopsTheFeeOnDebtRepaidOutside() public {
        _busyMarket();
        openFirst(10e18, 30_000);
        Position memory held = pos(NVDA, acct);
        vm.warp(vm.getBlockTimestamp() + 30 days);

        deal(address(d.usdg), user, 1_000_000e6);
        vm.startPrank(user);
        d.usdg.approve(address(d.morpho), type(uint256).max);
        d.morpho.repay(mp(), 0, held.borrowShares, acct, "");
        vm.stopPrank();

        // The keeper notices and checkpoints right away: the fee covers the 30 days the debt was held.
        uint256 grown = factory.borrowSharePrice(_id()) - account().feeCheckpoint(_id());
        uint256 fee = uint256(held.borrowShares) * grown / 1e36 * FEE_BPS / 10_000;
        vm.prank(attacker); // anyone
        account().checkpoint(mp());
        assertEq(account().pendingFee(_id()), fee);

        // Months later the owner comes back: nothing more has accrued on the repaid debt.
        vm.warp(vm.getBlockTimestamp() + 180 days);
        uint256 val = uint256(held.collateral) * IOracle(mp().oracle).price() / 1e36;
        uint256 take = (uint256(held.collateral) * fee + val - 1) / val;
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccount.FeeChargedInCollateral(_id(), fee, take);
        _withdrawAll();
    }

    function test_checkpoint_onlyOnMarketsTheAccountUsed() public {
        openFirst(10e18, 30_000);
        // A market the account never touched can't be added (it would grow the list authorizeSuccessor walks).
        vm.prank(attacker);
        vm.expectRevert(SkateAccount.NothingToDo.selector);
        account().checkpoint(market(MSTR).params);
        assertEq(account().markets().length, 1);
        // On a market it uses, a checkpoint changes nothing but the fee's bookkeeping.
        Position memory before = pos(NVDA, acct);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        vm.prank(attacker);
        account().checkpoint(mp());
        assertEq(pos(NVDA, acct).collateral, before.collateral);
        assertEq(pos(NVDA, acct).borrowShares, before.borrowShares);
        assertEq(usdg().balanceOf(treasury), 0);
    }

    function test_TOK2_trimChargesOnlyTheDebtLeft() public {
        _busyMarket();
        address pl = _listTrims();
        openFirst(10e18, 30_000);
        Position memory held = pos(NVDA, acct);
        vm.warp(vm.getBlockTimestamp() + 90 days);

        // NVDA slides into the trim band and a trimmer takes a slice (collateral goes too).
        _priceAtLtv(0.755e18);
        _trim(pl, held.borrowShares / 20);
        Position memory left = pos(NVDA, acct);
        assertLt(left.collateral, held.collateral);
        assertLt(left.borrowShares, held.borrowShares);

        uint256 grown = factory.borrowSharePrice(_id()) - account().feeCheckpoint(_id());
        uint256 fee = uint256(left.borrowShares) * grown / 1e36 * FEE_BPS / 10_000;
        uint256 onHeld = uint256(held.borrowShares) * grown / 1e36 * FEE_BPS / 10_000;
        assertLt(fee, onHeld);
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccount.FeeAccrued(_id(), fee);
        poke();
    }

    /* ORA-1: a reverting oracle blocks buys, never exits */

    function _oracleDown() internal {
        vm.mockCallRevert(mp().oracle, abi.encodeWithSelector(IOracle.price.selector), "feed down");
    }

    function test_ORA1_exitsWorkWithOracleDown() public {
        openFirst(10e18, 30_000);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        uint256 debt = owed();
        SkateAccount.ReduceParams memory c = closeArgs(true);
        c.maxOracleDeviationBps = 2_000;
        SkateAccount.OpenParams memory o = openArgs(1e18, 20_000, urSwap(address(d.usdg)));
        _oracleDown();

        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.OracleUnavailable.selector);
        account().open(o);

        uint256 snap = vm.snapshotState();
        // Swap close: just the caller's minimum applies; the fee comes out of the proceeds.
        vm.prank(user);
        account().reduce(c);
        assertEq(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertGt(usdg().balanceOf(treasury), 0);
        assertEq(account().pendingFee(_id()), 0);

        vm.revertToState(snap);
        _oracleDown();
        // Selling everything.
        c.collateralToSell = type(uint256).max;
        vm.prank(user);
        account().reduce(c);
        assertEq(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, acct).borrowShares, 0);

        vm.revertToState(snap);
        _oracleDown();
        // Wallet close with exactly the debt: nothing in hand for the fee and no price to take it in collateral.
        deal(address(d.usdg), user, debt);
        uint256 coll = pos(NVDA, acct).collateral;
        uint256 before = nvda().balanceOf(user);
        vm.expectEmit(true, false, false, false, acct);
        emit SkateAccount.FeeWaived(_id(), 0);
        _closeFromWallet(debt);
        assertEq(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertEq(nvda().balanceOf(user) - before, coll, "all the collateral out");
    }

    function test_ORA1_fillsNeedAPrice() public {
        _place();
        vm.warp(vm.getBlockTimestamp() + 61);
        _oracleDown();
        vm.prank(keeper);
        vm.expectRevert(SkateAccountFactory.OracleUnavailable.selector);
        account().fillChunk(_id(), 1, urSwap(address(d.usdg)));
        // The owner can still end it.
        vm.prank(user);
        account().cancelOrder(_id());
        assertEq(account().reserved(address(d.usdg)), 0);
    }

    /* ORA-3: a paused collateral price blocks buys */

    function test_ORA3_pausedCollateralBlocksBuys() public {
        openFirst(10e18, 30_000);
        address token = address(nvda());
        // The mock token has no oraclePaused(): ignored. One that answers false: fine.
        factory.checkOpen(mp());
        vm.mockCall(token, abi.encodeWithSignature("oraclePaused()"), abi.encode(false));
        factory.checkOpen(mp());

        vm.mockCall(token, abi.encodeWithSignature("oraclePaused()"), abi.encode(true));
        vm.expectRevert(SkateAccountFactory.PricePaused.selector);
        factory.checkOpen(mp());
        SkateAccount.OpenParams memory o = openArgs(1e18, 20_000, urSwap(address(d.usdg)));
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.PricePaused.selector);
        account().open(o);

        // Adding collateral and exits still work.
        poke();
        SkateAccount.ReduceParams memory c = closeArgs(true);
        vm.prank(user);
        account().reduce(c);
        assertEq(pos(NVDA, acct).collateral, 0);
    }

    /* ORA-5: a buy filling far above the oracle means the price is behind */

    function test_ORA5_buyFarAboveOracleRefused() public {
        SkateAccountFactory.Guard memory g;
        g.maxPremiumBps = 300;
        factory.setGuard(mp(), g);
        // The pool trades ~8% under the oracle (a stale-high price).
        poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        vm.prank(user);
        vm.expectPartialRevert(SkateAccount.PriceBehind.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));

        // Without the guard the same buy goes through.
        g.maxPremiumBps = 0;
        factory.setGuard(mp(), g);
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        assertGt(value(NVDA, pos(NVDA, acct).collateral - 10e18), p.borrowAssets * 103 / 100);

        g.maxPremiumBps = 1_001;
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(mp(), g);
    }

    /* SK-02 / ORA-2: per-feed max ages, checked on buys only */

    function _ages(uint32 a0, uint32 a1, uint32 a2, uint32 a3)
        internal
        pure
        returns (SkateAccountFactory.Guard memory g)
    {
        g.maxAge = [a0, a1, a2, a3];
    }

    function test_SK02_staleFeedBlocksBuysNotExits() public {
        // NVDA's oracle reads NVDA / USD (BASE_FEED_1) and USDG / USD (QUOTE_FEED_1).
        factory.setGuard(mp(), _ages(2 hours, 0, 26 hours, 0));
        openFirst(10e18, 30_000);

        vm.warp(vm.getBlockTimestamp() + 2 hours + 1);
        SkateAccount.OpenParams memory o = openArgs(1e18, 20_000, urSwap(address(d.usdg)));
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(SkateAccountFactory.StalePrice.selector, address(market(NVDA).feed)));
        account().open(o);
        market(NVDA).feed.setAnswer(180e8, vm.getBlockTimestamp());
        vm.prank(user);
        account().open(o);

        // USDG / USD has a day's heartbeat and 26 hours of grace.
        vm.warp(vm.getBlockTimestamp() + 26 hours);
        market(NVDA).feed.setAnswer(180e8, vm.getBlockTimestamp());
        o = openArgs(1e18, 20_000, urSwap(address(d.usdg)));
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(SkateAccountFactory.StalePrice.selector, address(d.usdgFeed)));
        account().open(o);

        // Exits never check.
        vm.warp(vm.getBlockTimestamp() + 10 days);
        SkateAccount.ReduceParams memory c = closeArgs(true);
        vm.prank(user);
        account().reduce(c);
        assertEq(pos(NVDA, acct).collateral, 0);
    }

    function test_SK02_setGuardRejectsBadAges() public {
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(mp(), _ages(59 minutes, 0, 26 hours, 0)); // under an hour
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(mp(), _ages(5 days + 1, 0, 26 hours, 0)); // over 5 days
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(mp(), _ages(2 hours, 2 hours, 26 hours, 0)); // a feed the oracle doesn't use
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(mp(), _ages(2 hours, 0, 0, 0)); // a feed it uses, left unchecked
        factory.setGuard(mp(), _ages(1 hours, 0, 5 days, 0)); // bounds inclusive
        factory.setGuard(mp(), _ages(0, 0, 0, 0)); // all off
    }
}
