// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IMorpho, MarketParams, Id, Position} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";

import {SkateAccount} from "../../src/SkateAccount.sol";
import {SkateAccountCore, Swap, SignedAuthorization, ChunkParams} from "../../src/SkateAccountCore.sol";
import {SkateAccountMoves, MigrateParams} from "../../src/SkateAccountMoves.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {IPreLiquidationFactory} from "../SkateLeverage.t.sol";
import {V12Base} from "./V12Base.sol";

/// @notice v12's cross-market move (migrateMarket): sources, pay-downs, fees, listing, orders and trims.
contract V12MigrateMarketTest is V12Base {
    using MorphoBalancesLib for IMorpho;

    /* SELF: A -> B */

    function test_self_noExtras() public {
        _openOn(NVDA, 10e18, 20_000);
        Position memory before = pos(NVDA, acct);
        uint256 debt = _debt(NVDA, acct);
        uint256 tUsdg = usdg().balanceOf(treasury);
        uint256 tNvda = nvda().balanceOf(treasury);
        uint256 userUsdg = usdg().balanceOf(user);

        MigrateParams memory p = _params(NVDA, GALAXY);
        p.maxLtv = 0.55e18;
        p.maxFeeBps = 0; // the account's own position moves free
        Moved memory m = _move(p);

        _assertMoved(acct, NVDA, GALAXY, acct, p.maxLtv);
        assertEq(pos(GALAXY, acct).collateral, before.collateral, "all the collateral moved");
        assertApproxEqAbs(_debt(GALAXY, acct), debt, 2, "same debt");
        assertEq(m.collateral, before.collateral);
        assertEq(m.debt, debt, "the flash loan was the whole debt");
        assertEq(m.borrowed, debt, "borrowed back all of it");
        assertEq(m.sold + m.received + m.pulledLoan + m.pulledCollateral, 0);
        assertEq(usdg().balanceOf(treasury), tUsdg, "no fee");
        assertEq(nvda().balanceOf(treasury), tNvda, "no fee");
        assertEq(usdg().balanceOf(user), userUsdg, "nothing pulled or refunded");
    }

    function test_self_pullLoan_toThesis() public {
        _openOn(NVDA, 10e18, 20_000);
        uint256 debt = _debt(NVDA, acct);
        uint256 userUsdg = usdg().balanceOf(user);

        MigrateParams memory p = _params(NVDA, THESIS);
        p.pullLoan = 600e6;
        p.maxLtv = 0.35e18;
        Moved memory m = _move(p);

        _assertMoved(acct, NVDA, THESIS, acct, p.maxLtv);
        assertApproxEqAbs(_debt(THESIS, acct), debt - 600e6, 2, "paid down by the pull");
        assertEq(userUsdg - usdg().balanceOf(user), 600e6);
        assertEq(m.pulledLoan, 600e6);
        assertEq(m.borrowed, debt - 600e6);
    }

    function test_self_pullLoanAboveTheDebt_refundsTheRest() public {
        _openOn(NVDA, 10e18, 20_000);
        uint256 debt = _debt(NVDA, acct);
        uint256 userUsdg = usdg().balanceOf(user);

        MigrateParams memory p = _params(NVDA, THESIS);
        p.pullLoan = debt + 250e6;
        p.maxLtv = 0.01e18;
        Moved memory m = _move(p);

        _assertMoved(acct, NVDA, THESIS, acct, p.maxLtv);
        assertEq(pos(THESIS, acct).borrowShares, 0, "debt-free on Thesis");
        assertEq(m.borrowed, 0);
        assertEq(userUsdg - usdg().balanceOf(user), debt, "paid exactly the debt; the rest came back");
    }

    function test_self_pullCollateral_toThesis() public {
        _openOn(NVDA, 10e18, 20_000);
        Position memory before = pos(NVDA, acct);
        uint256 debt = _debt(NVDA, acct);
        uint256 userNvda = nvda().balanceOf(user);

        MigrateParams memory p = _params(NVDA, THESIS);
        p.pullCollateral = 10e18;
        p.maxLtv = 0.36e18;
        Moved memory m = _move(p);

        _assertMoved(acct, NVDA, THESIS, acct, p.maxLtv);
        assertEq(pos(THESIS, acct).collateral, before.collateral + 10e18);
        assertApproxEqAbs(_debt(THESIS, acct), debt, 2);
        assertEq(userNvda - nvda().balanceOf(user), 10e18);
        assertEq(m.pulledCollateral, 10e18);
    }

    function _sellCase(Swap memory s) internal {
        _openOn(NVDA, 10e18, 20_000);
        Position memory before = pos(NVDA, acct);
        uint256 debt = _debt(NVDA, acct);
        uint256 sell = 5e18;
        (uint256 fair,) = factory.saleTerms(_mp(THESIS), sell);
        uint256 tUsdg = usdg().balanceOf(treasury);
        uint256 userUsdg = usdg().balanceOf(user);

        MigrateParams memory p = _params(NVDA, THESIS);
        p.sell = sell;
        p.minLoanOut = _worth(sell) * 97 / 100;
        p.swap = s;
        p.maxLtv = 0.36e18;
        Moved memory m = _move(p);

        _assertMoved(acct, NVDA, THESIS, acct, p.maxLtv);
        uint256 fee = _feeOf(m.received > fair ? m.received : fair, THESIS_FEE);
        assertEq(usdg().balanceOf(treasury) - tUsdg, fee, "a sale pays the fee in USDG, on to's rate");
        assertEq(pos(THESIS, acct).collateral, before.collateral - sell);
        assertEq(m.sold, sell);
        assertGe(m.received, p.minLoanOut);
        assertApproxEqAbs(_debt(THESIS, acct), debt - (m.received - fee), 2, "the proceeds less the fee paid down");
        assertEq(usdg().balanceOf(user), userUsdg, "nothing pulled, nothing over");
    }

    function test_self_sell_universalRouter() public {
        _sellCase(_urSell());
    }

    function test_self_sell_aggregator() public {
        _sellCase(_aggSell(5e18));
    }

    function test_self_allThree() public {
        _openOn(NVDA, 10e18, 20_000);
        Position memory before = pos(NVDA, acct);
        uint256 debt = _debt(NVDA, acct);
        uint256 tUsdg = usdg().balanceOf(treasury);

        MigrateParams memory p = _params(NVDA, THESIS);
        p.pullLoan = 200e6;
        p.pullCollateral = 3e18;
        p.sell = 2e18;
        p.minLoanOut = 1;
        p.swap = _aggSell(2e18);
        p.maxLtv = 0.37e18;
        Moved memory m = _move(p);

        _assertMoved(acct, NVDA, THESIS, acct, p.maxLtv);
        uint256 fee = usdg().balanceOf(treasury) - tUsdg;
        assertGt(fee, 0);
        assertEq(pos(THESIS, acct).collateral, before.collateral + 3e18 - 2e18);
        assertApproxEqAbs(_debt(THESIS, acct), debt - 200e6 - (m.received - fee), 2);
    }

    /// The 2x position (~50% LTV) doesn't fit Thesis's 38.5% as is: Morpho refuses the borrow. Paying ~600 USDG down
    /// fits it, and an owner's lower ceiling still holds.
    function test_self_fitsOnlyThanksToThePayDown() public {
        _openOn(NVDA, 10e18, 20_000);
        MigrateParams memory p = _params(NVDA, THESIS);
        vm.prank(user);
        vm.expectRevert(bytes("insufficient collateral"));
        SkateAccountMoves(acct).migrateMarket(p);

        // Short of the owner's ceiling: LtvTooHigh after the move lands.
        p.pullLoan = 500e6;
        p.maxLtv = 0.3e18;
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.LtvTooHigh.selector);
        SkateAccountMoves(acct).migrateMarket(p);

        p.maxLtv = 0.38e18;
        _move(p);
        _assertMoved(acct, NVDA, THESIS, acct, p.maxLtv);
    }

    function test_self_onToAnExistingPosition() public {
        _openOn(GALAXY, 10e18, 15_000);
        _openOn(NVDA, 10e18, 20_000);
        uint256 collateral = pos(NVDA, acct).collateral + pos(GALAXY, acct).collateral;
        uint256 debt = _debt(NVDA, acct) + _debt(GALAXY, acct);
        MigrateParams memory p = _params(NVDA, GALAXY);
        p.maxLtv = 0.5e18;
        _move(p);
        _assertMoved(acct, NVDA, GALAXY, acct, p.maxLtv);
        assertEq(pos(GALAXY, acct).collateral, collateral);
        assertApproxEqAbs(_debt(GALAXY, acct), debt, 3);
    }

    /* WALLET */

    function _walletParams(address w, uint256 pk, uint256 to) internal returns (MigrateParams memory p, address a) {
        a = factory.accountOf(w);
        p = _params(NVDA, to);
        p.source = w;
        (p.allow, p.revoke) = _sigs(w, pk, a);
        deal(address(d.usdg), w, 5_000e6);
        vm.startPrank(w);
        usdg().approve(a, type(uint256).max);
        nvda().approve(a, type(uint256).max);
        vm.stopPrank();
    }

    /// A fresh account (createAndCall) takes the wallet's 3x position (~67% LTV) to Galaxy (62.5%), paying 1,000 USDG
    /// down from the wallet, and pays Galaxy's fee (not NVDA's) on the collateral, in NVDA.
    function test_wallet_toGalaxy_payDownAndToFee() public {
        (address w, uint256 pk) = _legacyWallet();
        Position memory before = pos(NVDA, w);
        uint256 debt = d.morpho.expectedBorrowAssets(mp(), w);
        (MigrateParams memory p, address a) = _walletParams(w, pk, GALAXY);
        p.pullLoan = 1_000e6;
        p.maxLtv = 0.55e18;
        assertEq(a.code.length, 0, "no account yet");
        uint256 tNvda = nvda().balanceOf(treasury);

        Moved memory m = _moveAs(w, p);

        _assertMoved(a, NVDA, GALAXY, w, p.maxLtv);
        uint256 fee = _feeOf(before.collateral, GALAXY_FEE);
        assertEq(nvda().balanceOf(treasury) - tNvda, fee, "Galaxy's fee, on the collateral, in NVDA");
        assertEq(pos(GALAXY, a).collateral, before.collateral - fee);
        assertApproxEqAbs(d.morpho.expectedBorrowAssets(_mp(GALAXY), a), debt - 1_000e6, 2);
        assertFalse(d.morpho.isAuthorized(w, a), "permission revoked in the same transaction");
        assertEq(m.collateral, before.collateral);
        assertEq(SkateAccount(a).owner(), w);
    }

    function test_wallet_missingRevokeReverts() public {
        (address w, uint256 pk) = _legacyWallet();
        (MigrateParams memory p,) = _walletParams(w, pk, GALAXY);
        p.pullLoan = 1_000e6;
        p.revoke = _empty();
        vm.prank(w);
        vm.expectRevert(SkateAccountCore.RevokeFailed.selector);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrateMarket, (p)));
    }

    function test_wallet_needsPermission() public {
        (address w, uint256 pk) = _legacyWallet();
        (MigrateParams memory p,) = _walletParams(w, pk, GALAXY);
        p.allow = _empty();
        vm.prank(w);
        vm.expectRevert(SkateAccountCore.NotAuthorized.selector);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrateMarket, (p)));
    }

    /// A contract wallet (no key) authorizes the account itself and revokes in its own batch: no RevokeFailed.
    function test_wallet_contractWalletRevokesItself() public {
        (address w,) = _legacyWallet();
        vm.etch(w, hex"00");
        address a = factory.accountOf(w);
        MigrateParams memory p = _params(NVDA, GALAXY);
        p.source = w;
        p.pullLoan = 1_000e6;
        deal(address(d.usdg), w, 5_000e6);
        vm.startPrank(w);
        usdg().approve(a, type(uint256).max);
        d.morpho.setAuthorization(a, true);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrateMarket, (p)));
        d.morpho.setAuthorization(a, false);
        vm.stopPrank();
        _assertMoved(a, NVDA, GALAXY, w, 0.625e18);
    }

    function test_wallet_feeAboveMaxReverts() public {
        (address w, uint256 pk) = _legacyWallet();
        (MigrateParams memory p,) = _walletParams(w, pk, GALAXY);
        p.pullLoan = 1_000e6;
        p.maxFeeBps = GALAXY_FEE - 1;
        vm.prank(w);
        vm.expectRevert(abi.encodeWithSelector(SkateAccountCore.FeeAboveMax.selector, GALAXY_FEE, GALAXY_FEE - 1));
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrateMarket, (p)));
    }

    function test_wallet_frozenRecipientWaivesAndRefunds() public {
        (address w, uint256 pk) = _legacyWallet();
        Position memory before = pos(NVDA, w);
        (MigrateParams memory p, address a) = _walletParams(w, pk, GALAXY);
        p.pullLoan = 1_000e6;
        uint256 fee = _feeOf(before.collateral, GALAXY_FEE);
        uint256 held = nvda().balanceOf(w);
        _freeze(address(nvda()));
        vm.expectEmit(true, true, false, true, a);
        emit SkateAccountCore.FeeWaived(market(GALAXY).id, address(nvda()), fee);
        _moveAs(w, p);
        assertEq(pos(GALAXY, a).collateral, before.collateral - fee, "the fee still left the position");
        assertEq(nvda().balanceOf(w) - held, fee, "and went back to the owner");
        assertEq(nvda().balanceOf(treasury), 0);
    }

    /// The wallet's move doesn't touch the account's own order on the same market: only a self move ends `from`'s.
    function test_wallet_keepsTheAccountsOrderOnFrom() public {
        (address w, uint256 pk) = makeAddrAndKey("user");
        assertEq(w, user);
        openPosition(NVDA, 10e18, 20_000); // the user's wallet borrows on NVDA's market directly
        _placeOn(NVDA, 4_000e6, 0.6e18);
        uint256 reserve = account().reserved(address(d.usdg));
        assertGt(reserve, 0);
        (MigrateParams memory p,) = _walletParams(w, pk, GALAXY);
        p.maxLtv = 0.6e18;
        _move(p);
        _assertMoved(acct, NVDA, GALAXY, w, p.maxLtv);
        assertEq(orderOf(market(NVDA).id).chunksLeft, 3, "the order on from stays");
        assertEq(account().reserved(address(d.usdg)), reserve);
    }

    /* OLDER SKATE9 ACCOUNT */

    function test_olderAccount_movesFreeAndKeepsTrimsOff() public {
        (SkateAccountFactory old, address o) = _olderAccount();
        vm.prank(user);
        SkateAccount(o).setTrims(mp(), false);
        address pl = _listTrimsOn(GALAXY);
        Position memory before = pos(NVDA, o);
        uint256 debt = d.morpho.expectedBorrowAssets(mp(), o);
        _handOver(old, o);
        uint256 tNvda = nvda().balanceOf(treasury);

        MigrateParams memory p = _params(NVDA, GALAXY);
        p.source = o;
        p.maxFeeBps = 0;
        p.maxLtv = 0.55e18;
        _move(p);

        _assertMoved(acct, NVDA, GALAXY, o, p.maxLtv);
        assertEq(pos(GALAXY, acct).collateral, before.collateral, "free");
        assertEq(nvda().balanceOf(treasury), tNvda);
        assertApproxEqAbs(_debt(GALAXY, acct), debt, 2);
        assertTrue(account().trimsOff(market(GALAXY).id), "trims off on from stay off on to");
        assertEq(account().trimmer(market(GALAXY).id), address(0));
        assertFalse(d.morpho.isAuthorized(acct, pl));
    }

    function test_olderAccount_ofSomeoneElseReverts() public {
        (SkateAccountFactory old, address o) = _olderAccountOf(attacker);
        factory.setPredecessor(address(old), true);
        factory.createAccount(user);
        MigrateParams memory p = _params(NVDA, GALAXY);
        p.source = o;
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        SkateAccountMoves(acct).migrateMarket(p);
    }

    function test_olderAccount_needsTheHandOver() public {
        (, address o) = _olderAccount();
        factory.createAccount(user);
        MigrateParams memory p = _params(NVDA, GALAXY);
        p.source = o;
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.NotAuthorized.selector);
        SkateAccountMoves(acct).migrateMarket(p);
    }

    /* SALE FEES */

    /// Pool under the oracle: the sale returns less than the oracle value, and pays the fee on the oracle value.
    function test_saleFee_onOracleValueWhenProceedsAreLess() public {
        _openOn(NVDA, 10e18, 20_000);
        poolSwap(attacker, NVDA, address(nvda()), 300e18);
        uint256 sell = 5e18;
        (uint256 fair,) = factory.saleTerms(_mp(THESIS), sell);
        uint256 tUsdg = usdg().balanceOf(treasury);
        MigrateParams memory p = _params(NVDA, THESIS);
        p.sell = sell;
        p.minLoanOut = 1;
        p.swap = _urSell();
        p.maxOracleDeviationBps = 500;
        p.maxLtv = 0.37e18;
        Moved memory m = _move(p);
        assertLt(m.received, fair, "sold under the oracle");
        assertEq(usdg().balanceOf(treasury) - tUsdg, _feeOf(fair, THESIS_FEE));
    }

    /// Pool over the oracle: the fee is on what the sale returned.
    function test_saleFee_onProceedsWhenTheyAreMore() public {
        _openOn(NVDA, 10e18, 20_000);
        poolSwap(attacker, NVDA, address(d.usdg), 60_000e6);
        uint256 sell = 5e18;
        (uint256 fair,) = factory.saleTerms(_mp(THESIS), sell);
        uint256 tUsdg = usdg().balanceOf(treasury);
        MigrateParams memory p = _params(NVDA, THESIS);
        p.sell = sell;
        p.minLoanOut = 1;
        p.swap = _urSell();
        p.maxLtv = 0.37e18;
        Moved memory m = _move(p);
        assertGt(m.received, fair, "sold over the oracle");
        assertEq(usdg().balanceOf(treasury) - tUsdg, _feeOf(m.received, THESIS_FEE));
    }

    /// No debt, so no borrow needs the oracle: with the oracle down, the sale's fee comes out of the collateral first
    /// and the proceeds go back to the owner.
    function test_saleFee_inCollateralWhenTheOracleCantPrice() public {
        _depositOn(NVDA, 10e18);
        vm.mockCallRevert(market(NVDA).oracle, abi.encodeWithSelector(IOracle.price.selector), "down");
        uint256 sell = 2e18;
        uint256 fee = _feeOf(sell, THESIS_FEE);
        uint256 tNvda = nvda().balanceOf(treasury);
        uint256 tUsdg = usdg().balanceOf(treasury);
        uint256 userUsdg = usdg().balanceOf(user);
        MigrateParams memory p = _params(NVDA, THESIS);
        p.sell = sell;
        p.minLoanOut = 1;
        p.swap = _urSell();
        vm.expectEmit(true, true, false, true, acct);
        emit SkateAccountCore.FeeCharged(market(THESIS).id, address(nvda()), fee);
        Moved memory m = _move(p);
        assertEq(nvda().balanceOf(treasury) - tNvda, fee, "fee in NVDA");
        assertEq(usdg().balanceOf(treasury), tUsdg, "none in USDG");
        assertEq(pos(THESIS, acct).collateral, 10e18 - sell);
        assertEq(usdg().balanceOf(user) - userUsdg, m.received, "the proceeds went to the owner");
        assertGt(m.received, 0);
        assertEq(pos(NVDA, acct).collateral, 0);
    }

    function test_saleFee_aboveMaxReverts() public {
        _openOn(NVDA, 10e18, 20_000);
        MigrateParams memory p = _params(NVDA, THESIS);
        p.sell = 5e18;
        p.minLoanOut = 1;
        p.swap = _urSell();
        p.maxFeeBps = THESIS_FEE - 1;
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(SkateAccountCore.FeeAboveMax.selector, THESIS_FEE, THESIS_FEE - 1));
        SkateAccountMoves(acct).migrateMarket(p);
    }

    /// A frozen recipient: the sale's fee is waived, stays in the account and pays the debt down with the proceeds.
    function test_saleFee_frozenRecipientWaived() public {
        _openOn(NVDA, 10e18, 20_000);
        uint256 debt = _debt(NVDA, acct);
        uint256 tUsdg = usdg().balanceOf(treasury); // the open's fee
        _freeze(address(d.usdg));
        MigrateParams memory p = _params(NVDA, THESIS);
        p.sell = 5e18;
        p.minLoanOut = 1;
        p.swap = _urSell();
        p.maxLtv = 0.37e18;
        Moved memory m = _move(p);
        assertEq(usdg().balanceOf(treasury), tUsdg, "nothing reached the recipient");
        assertApproxEqAbs(_debt(THESIS, acct), debt - m.received, 2, "the whole proceeds paid down");
        _assertMoved(acct, NVDA, THESIS, acct, p.maxLtv);
    }

    function test_sale_heldToMinLoanOut() public {
        _openOn(NVDA, 10e18, 20_000);
        MigrateParams memory p = _params(NVDA, THESIS);
        p.sell = 5e18;
        p.minLoanOut = _worth(5e18) * 2;
        p.swap = _urSell();
        vm.prank(user);
        vm.expectPartialRevert(SkateAccountCore.TooLittleReceived.selector);
        SkateAccountMoves(acct).migrateMarket(p);
    }

    function test_sale_toleranceCappedAtTwentyPercent() public {
        _openOn(NVDA, 10e18, 20_000);
        MigrateParams memory p = _params(NVDA, THESIS);
        p.sell = 5e18;
        p.minLoanOut = 1;
        p.swap = _urSell();
        p.maxOracleDeviationBps = 2_001;
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.BadDeviation.selector);
        SkateAccountMoves(acct).migrateMarket(p);
    }

    function test_sale_unlistedRouterReverts() public {
        _openOn(NVDA, 10e18, 20_000);
        factory.setRouter(d.uniswap.universalRouter, false);
        MigrateParams memory p = _params(NVDA, THESIS);
        p.sell = 5e18;
        p.minLoanOut = 1;
        p.swap = _urSell();
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.RouterNotAllowed.selector);
        SkateAccountMoves(acct).migrateMarket(p);
    }

    /* LISTING AND INPUTS */

    function test_fromDelistedStillMoves() public {
        _openOn(NVDA, 10e18, 20_000);
        factory.delist(mp());
        MigrateParams memory p = _params(NVDA, GALAXY);
        p.maxLtv = 0.55e18;
        _move(p);
        _assertMoved(acct, NVDA, GALAXY, acct, p.maxLtv);
    }

    function test_toUnlistedReverts() public {
        _openOn(NVDA, 10e18, 20_000);
        factory.delist(_mp(GALAXY));
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.MarketNotListed.selector);
        SkateAccountMoves(acct).migrateMarket(_params(NVDA, GALAXY));
    }

    function test_mismatchedTokensRevert() public {
        _openOn(NVDA, 10e18, 20_000);
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.MarketMismatch.selector);
        SkateAccountMoves(acct).migrateMarket(_params(NVDA, MSTR));

        MigrateParams memory p = _params(NVDA, GALAXY);
        p.to.loanToken = address(market(MSTR).token);
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.MarketMismatch.selector);
        SkateAccountMoves(acct).migrateMarket(p);
    }

    function test_deadline() public {
        _openOn(NVDA, 10e18, 20_000);
        MigrateParams memory p = _params(NVDA, GALAXY);
        p.deadline = vm.getBlockTimestamp() - 1;
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.Expired.selector);
        SkateAccountMoves(acct).migrateMarket(p);
        p.deadline = vm.getBlockTimestamp();
        _move(p);
    }

    function test_selfToTheSameMarketIsNothing() public {
        _openOn(NVDA, 10e18, 20_000);
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.NothingToDo.selector);
        SkateAccountMoves(acct).migrateMarket(_params(NVDA, NVDA));
    }

    function test_noPositionIsNothing() public {
        factory.createAccount(user);
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.NothingToDo.selector);
        SkateAccountMoves(acct).migrateMarket(_params(NVDA, GALAXY));
    }

    function test_zeroDebt_noFlashLoan() public {
        _depositOn(NVDA, 10e18);
        vm.expectCall(address(d.morpho), abi.encodeWithSelector(bytes4(keccak256("flashLoan(address,uint256,bytes)"))), 0);
        Moved memory m = _move(_params(NVDA, THESIS));
        assertEq(pos(THESIS, acct).collateral, 10e18);
        assertEq(pos(THESIS, acct).borrowShares, 0);
        assertEq(m.debt, 0);
        assertEq(m.borrowed, 0);
        _assertMoved(acct, NVDA, THESIS, acct, 0);
    }

    /// With no debt, loan token pulled for a pay-down has nothing to pay and comes straight back.
    function test_zeroDebt_pullLoanComesBack() public {
        _depositOn(NVDA, 10e18);
        uint256 userUsdg = usdg().balanceOf(user);
        MigrateParams memory p = _params(NVDA, THESIS);
        p.pullLoan = 100e6;
        _move(p);
        assertEq(usdg().balanceOf(user), userUsdg);
        _assertMoved(acct, NVDA, THESIS, acct, 0);
    }

    function test_onlyTheOwner() public {
        _openOn(NVDA, 10e18, 20_000);
        MigrateParams memory p = _params(NVDA, GALAXY);
        vm.prank(attacker);
        vm.expectRevert(SkateAccountCore.NotOwner.selector);
        SkateAccountMoves(acct).migrateMarket(p);
        vm.prank(keeper);
        vm.expectRevert(SkateAccountCore.NotOwner.selector);
        SkateAccountMoves(acct).migrateMarket(p);
        // The attacker's createAndCall only ever reaches the attacker's own account, which can't name the user's.
        vm.prank(attacker);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrateMarket, (p)));
    }

    /// Someone else's wallet can't be named as the source, even one that authorized the account.
    function test_someoneElsesWalletReverts() public {
        (address w,) = _legacyWallet();
        factory.createAccount(user);
        vm.prank(w);
        d.morpho.setAuthorization(acct, true);
        MigrateParams memory p = _params(NVDA, GALAXY);
        p.source = w;
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.NotOwner.selector);
        SkateAccountMoves(acct).migrateMarket(p);
    }

    /* CHUNK ORDERS */

    function test_order_onToEnds() public {
        _placeOn(GALAXY, 4_000e6, 0.6e18);
        assertEq(orderOf(market(GALAXY).id).chunksLeft, 3);
        _openOn(NVDA, 10e18, 20_000);
        uint256 userUsdg = usdg().balanceOf(user);
        MigrateParams memory p = _params(NVDA, GALAXY);
        p.maxLtv = 0.6e18;
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(market(GALAXY).id, 3, 3_000e6);
        _move(p);
        assertEq(orderOf(market(GALAXY).id).chunksLeft, 0);
        assertEq(account().reserved(address(d.usdg)), 0);
        assertEq(usdg().balanceOf(user) - userUsdg, 3_000e6, "the deposit came back");
        assertEq(factory.ordersCount(), 0);
        _assertMoved(acct, NVDA, GALAXY, acct, p.maxLtv);
    }

    function test_order_onFromEndsForASelfMove() public {
        _placeOn(NVDA, 4_000e6, 0.6e18);
        MigrateParams memory p = _params(NVDA, GALAXY);
        p.maxLtv = 0.6e18;
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(market(NVDA).id, 3, 3_000e6);
        _move(p);
        assertEq(orderOf(market(NVDA).id).chunksLeft, 0);
        assertEq(account().reserved(address(d.usdg)), 0);
        _assertMoved(acct, NVDA, GALAXY, acct, p.maxLtv);
    }

    /// An order on a third market that borrows the same loan token keeps its reserved deposit through the move: the
    /// borrow on `to` covers the flash loan without it.
    function test_order_onAThirdMarketKeepsItsDeposit() public {
        _placeOn(MSTR, 4_000e6, 0.55e18);
        SkateAccountCore.ChunkOrder memory o = orderOf(market(MSTR).id);
        uint256 reserve = account().reserved(address(d.usdg));
        assertEq(reserve, 3_000e6);
        _openOn(NVDA, 10e18, 20_000);
        uint256 debt = _debt(NVDA, acct);

        MigrateParams memory p = _params(NVDA, THESIS);
        p.pullLoan = 600e6;
        p.maxLtv = 0.36e18;
        Moved memory m = _move(p);

        assertEq(account().reserved(address(d.usdg)), reserve, "reserved untouched");
        assertEq(usdg().balanceOf(acct), reserve, "and still held");
        SkateAccountCore.ChunkOrder memory o2 = orderOf(market(MSTR).id);
        assertEq(o2.chunksLeft, o.chunksLeft, "the order lives on");
        assertEq(o2.loanLeft, o.loanLeft);
        assertEq(m.borrowed, debt - 600e6, "the deposit didn't pay the flash loan");
        assertApproxEqAbs(_debt(THESIS, acct), debt - 600e6, 2);
        _assertMoved(acct, NVDA, THESIS, acct, p.maxLtv);
    }

    function test_order_onAThirdMarketKeepsItsDeposit_withASaleAndAnOverpay() public {
        _placeOn(MSTR, 4_000e6, 0.55e18);
        uint256 reserve = account().reserved(address(d.usdg));
        _openOn(NVDA, 10e18, 20_000);
        uint256 debt = _debt(NVDA, acct);
        uint256 userUsdg = usdg().balanceOf(user);
        uint256 tUsdg = usdg().balanceOf(treasury);

        MigrateParams memory p = _params(NVDA, THESIS);
        p.sell = 3e18;
        p.minLoanOut = 1;
        p.swap = _urSell();
        p.pullLoan = debt; // more than needed with the sale
        p.maxLtv = 0.1e18;
        Moved memory m = _move(p);

        uint256 fee = usdg().balanceOf(treasury) - tUsdg;
        assertEq(m.borrowed, 0);
        assertEq(account().reserved(address(d.usdg)), reserve, "reserved untouched");
        assertEq(usdg().balanceOf(acct), reserve);
        assertEq(
            usdg().balanceOf(user) + debt, userUsdg + m.received - fee, "the owner paid the debt less the net proceeds"
        );
        _assertMoved(acct, NVDA, THESIS, acct, p.maxLtv);
    }

    /* TRIMS */

    function _listTrimsOn(uint256 i) internal returns (address pl) {
        pl = IPreLiquidationFactory(plFactory).createPreLiquidation(market(i).id, trimParams(_mp(i)));
        factory.setPreLiquidation(_mp(i), pl);
    }

    function test_trims_syncedOnTo() public {
        address pl = _listTrimsOn(GALAXY);
        _openOn(NVDA, 10e18, 20_000);
        MigrateParams memory p = _params(NVDA, GALAXY);
        p.maxLtv = 0.55e18;
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.TrimsSet(market(GALAXY).id, pl);
        _move(p);
        assertEq(account().trimmer(market(GALAXY).id), pl);
        assertTrue(d.morpho.isAuthorized(acct, pl));
        assertFalse(account().trimsOff(market(GALAXY).id));
    }

    function test_trims_offOnFromCarryToTo() public {
        address pl = _listTrimsOn(GALAXY);
        _openOn(NVDA, 10e18, 20_000);
        vm.prank(user);
        account().setTrims(mp(), false);
        MigrateParams memory p = _params(NVDA, GALAXY);
        p.maxLtv = 0.55e18;
        _move(p);
        assertTrue(account().trimsOff(market(GALAXY).id));
        assertEq(account().trimmer(market(GALAXY).id), address(0));
        assertFalse(d.morpho.isAuthorized(acct, pl));
    }

    /// Landing at ~60.5% on Galaxy: under its 62.5% LLTV, but over the trim line (59.5% start less the 0.5% margin),
    /// so it reverts even with no ceiling of the owner's. With trims off it lands, under any ceiling above it.
    function test_trims_lineCapsMaxLtv() public {
        _listTrimsOn(GALAXY);
        _openOn(NVDA, 10e18, 20_000);
        _priceAtLtv(0.605e18);
        MigrateParams memory p = _params(NVDA, GALAXY);
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.LtvTooHigh.selector);
        SkateAccountMoves(acct).migrateMarket(p);

        vm.prank(user);
        account().setTrims(mp(), false);
        p.maxLtv = 0.6e18;
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.LtvTooHigh.selector);
        SkateAccountMoves(acct).migrateMarket(p);
        p.maxLtv = 0.61e18;
        _move(p);
        _assertMoved(acct, NVDA, GALAXY, acct, p.maxLtv);
    }

    /// v12 (lead's change): trims switched off on `from` don't override the owner's choice on a market where the
    /// account already holds a position.
    function test_trims_offOnFromDontOverrideAPositionOnTo() public {
        address pl = _listTrimsOn(GALAXY);
        _openOn(GALAXY, 10e18, 15_000);
        assertEq(account().trimmer(market(GALAXY).id), pl);
        _openOn(NVDA, 10e18, 20_000);
        vm.prank(user);
        account().setTrims(mp(), false);
        MigrateParams memory p = _params(NVDA, GALAXY);
        p.maxLtv = 0.55e18;
        _move(p);
        assertFalse(account().trimsOff(market(GALAXY).id), "Galaxy's trims stay on");
        assertEq(account().trimmer(market(GALAXY).id), pl);
        assertTrue(d.morpho.isAuthorized(acct, pl));
    }

    /* PAY-DOWN BEYOND THE MOVED DEBT */

    /// What a migrateMarket brings beyond the moved debt pays down the account's existing debt on `to` first.
    function test_overpay_paysDownExistingDebtOnTo() public {
        _openOn(GALAXY, 10e18, 15_000);
        uint256 galaxyDebt = _debt(GALAXY, acct);
        _openOn(NVDA, 10e18, 20_000);
        uint256 debt = _debt(NVDA, acct);
        uint256 userUsdg = usdg().balanceOf(user);
        MigrateParams memory p = _params(NVDA, GALAXY);
        p.pullLoan = debt + 300e6;
        p.maxLtv = 0.3e18;
        Moved memory m = _move(p);
        assertEq(m.borrowed, 0);
        assertApproxEqAbs(_debt(GALAXY, acct), galaxyDebt - 300e6, 2, "the extra paid Galaxy's own debt down");
        assertEq(userUsdg - usdg().balanceOf(user), debt + 300e6, "nothing came back");
        _assertMoved(acct, NVDA, GALAXY, acct, p.maxLtv);
    }

    /// More than both debts: both are repaid in full (by shares, no dust) and the rest goes back to the owner.
    function test_overpay_beyondBothDebtsRefundsTheRest() public {
        _openOn(GALAXY, 10e18, 15_000);
        uint256 galaxyDebt = _debt(GALAXY, acct);
        _openOn(NVDA, 10e18, 20_000);
        uint256 debt = _debt(NVDA, acct);
        uint256 userUsdg = usdg().balanceOf(user);
        MigrateParams memory p = _params(NVDA, GALAXY);
        p.pullLoan = debt + galaxyDebt + 500e6;
        p.maxLtv = 0;
        _move(p);
        assertEq(pos(GALAXY, acct).borrowShares, 0, "no debt left, not even dust");
        assertEq(userUsdg - usdg().balanceOf(user), debt + galaxyDebt, "paid exactly both debts");
        _assertMoved(acct, NVDA, GALAXY, acct, 0);
    }

    /* GAS */

    function test_gas_typicalMoves() public {
        _openOn(NVDA, 10e18, 20_000);
        MigrateParams memory p = _params(NVDA, GALAXY);
        p.maxLtv = 0.55e18;
        vm.prank(user);
        uint256 g = gasleft();
        SkateAccountMoves(acct).migrateMarket(p);
        emit log_named_uint("gas: self move, no extras", g - gasleft());

        p = _params(GALAXY, THESIS);
        p.pullLoan = 300e6;
        p.sell = 2e18;
        p.minLoanOut = 1;
        p.swap = _urSell();
        p.maxLtv = 0.37e18;
        vm.prank(user);
        g = gasleft();
        SkateAccountMoves(acct).migrateMarket(p);
        emit log_named_uint("gas: self move, pull + UniversalRouter sale", g - gasleft());
    }
}
