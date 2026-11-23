// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IMorpho, Id, Position} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IIrm} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IIrm.sol";
import {MorphoBalancesLib} from "../../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";

import {SkateAccount, SignedAuthorization, PreLiquidationParams} from "../../src/SkateAccount.sol";
import {SkateAccountCore} from "../../src/SkateAccountCore.sol";
import {SkateAccountMoves} from "../../src/SkateAccountMoves.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {IPreLiquidationFactory} from "../SkateLeverage.t.sol";
import {IPreLiquidate} from "../SkateAccountBase.sol";
import {SkateAccountV5Base} from "../SkateAccountV5.t.sol";

/// @dev v9 regression tests for the moves, successor and trim findings of the 2026-10-21 audits (A: claude-opus-5.5,
/// B: ethskills), built from their PoCs and turned around to expect the fix.
contract V9MovesTest is SkateAccountV5Base {
    using MorphoBalancesLib for IMorpho;

    /* HELPERS */

    /// @dev A legacy wallet's move signatures at Morpho's current nonce: allow (n), revoke (n + 1).
    function _pair(address w, uint256 pk)
        internal
        view
        returns (address a, uint256 n, SignedAuthorization memory allow, SignedAuthorization memory revoke)
    {
        a = factory.accountOf(w);
        n = d.morpho.nonce(w);
        allow = _signed(pk, w, a, true, n);
        revoke = _signed(pk, w, a, false, n + 1);
    }

    function _migrateFromWallet(address w, SignedAuthorization memory allow, SignedAuthorization memory revoke)
        internal
    {
        vm.prank(w);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 100)));
    }

    /// @dev Anyone lands both signatures straight on Morpho, as a front-runner who saw the move's calldata would.
    function _frontRunBoth(SignedAuthorization memory allow, SignedAuthorization memory revoke) internal {
        vm.startPrank(makeAddr("griefer"));
        d.morpho.setAuthorizationWithSig(allow.authorization, allow.signature);
        d.morpho.setAuthorizationWithSig(revoke.authorization, revoke.signature);
        vm.stopPrank();
    }

    /// @dev The test user's v9 account and a v9 next version that names it successor and accepts it as predecessor,
    /// with the user's grant to the next account in place.
    function _successorGranted() internal returns (SkateAccountFactory next, address b) {
        (next, b) = _nextVersion();
        next.setPredecessor(address(factory), true);
        factory.setSuccessor(address(next));
        vm.prank(user);
        account().authorizeSuccessor(b);
        assertTrue(d.morpho.isAuthorized(acct, b));
    }

    function _pl(PreLiquidationParams memory p) internal returns (address) {
        return IPreLiquidationFactory(plFactory).createPreLiquidation(_id(), p);
    }

    /* A:F-10 / 10-19:SIG-1 / B:L-16: a wallet move's signatures used by someone else first */

    // A:F-10, 10-19:SIG-1 part 2 (V05SigPair): both signatures front-run now stop the move with NotAuthorized, before
    // any flash loan, and fresh signatures recover.
    function test_AF10_bothSignaturesFrontRun_revertsNotAuthorized() public {
        (address w, uint256 pk) = _legacyWallet();
        Position memory before = pos(NVDA, w);
        assertGt(before.borrowShares, 0, "flash-loan path");
        (address a, uint256 n, SignedAuthorization memory allow, SignedAuthorization memory revoke) = _pair(w, pk);
        _frontRunBoth(allow, revoke);
        assertEq(d.morpho.nonce(w), n + 2);
        assertFalse(d.morpho.isAuthorized(w, a));

        vm.prank(w);
        vm.expectRevert(SkateAccountCore.NotAuthorized.selector);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 100)));
        assertEq(pos(NVDA, w).collateral, before.collateral, "position untouched");
        assertEq(pos(NVDA, w).borrowShares, before.borrowShares);

        // Recovery: fresh signatures at Morpho's new nonce.
        _migrateFromWallet(w, _signed(pk, w, a, true, n + 2), _signed(pk, w, a, false, n + 3));
        assertEq(pos(NVDA, w).collateral, 0, "moved after re-signing");
        assertEq(pos(NVDA, w).borrowShares, 0);
        assertEq(pos(NVDA, a).collateral, afterFee(before.collateral));
        assertFalse(d.morpho.isAuthorized(w, a), "ends revoked");
    }

    // A:F-10 (F09SigPair debt-free path): a wallet with collateral only stops at the same NotAuthorized, before the
    // direct withdrawCollateral.
    function test_AF10_bothSignaturesFrontRun_debtFreeWallet() public {
        (address w, uint256 pk) = makeAddrAndKey("debt-free");
        vm.startPrank(w);
        market(NVDA).token.faucet();
        uint256 amt = market(NVDA).token.balanceOf(w);
        market(NVDA).token.approve(address(d.morpho), amt);
        d.morpho.supplyCollateral(mp(), amt, w, "");
        vm.stopPrank();
        (,, SignedAuthorization memory allow, SignedAuthorization memory revoke) = _pair(w, pk);
        _frontRunBoth(allow, revoke);

        vm.prank(w);
        vm.expectRevert(SkateAccountCore.NotAuthorized.selector);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 100)));
        assertEq(pos(NVDA, w).collateral, amt, "collateral untouched");
    }

    // A:F-10 / 10-19:SIG-1 control (SK-13): front-running the allow alone still lets the move land, ending revoked.
    function test_AF10_allowAloneFrontRun_moveLandsRevoked() public {
        (address w, uint256 pk) = _legacyWallet();
        Position memory before = pos(NVDA, w);
        (address a,, SignedAuthorization memory allow, SignedAuthorization memory revoke) = _pair(w, pk);
        vm.prank(attacker);
        d.morpho.setAuthorizationWithSig(allow.authorization, allow.signature);

        _migrateFromWallet(w, allow, revoke);
        assertEq(pos(NVDA, w).collateral, 0);
        assertEq(pos(NVDA, w).borrowShares, 0);
        assertEq(pos(NVDA, a).collateral, afterFee(before.collateral));
        assertFalse(d.morpho.isAuthorized(w, a), "ends revoked");
    }

    // B:L-16 / 10-19:SIG-1 part 1 (SigLingering SIG2): residual with no contract fix. Morpho's setAuthorizationWithSig
    // doesn't bind the submitter, so once a move's calldata is public (here: the move reverted on chain), anyone can
    // land the allow alone and leave the account authorized over the wallet until the revoke lands or expires. Only the
    // owner can use that grant (migrate is owner-only, into the owner's own account), and a retry with the same pair
    // before the revoke's deadline lands and ends revoked. The web signs short deadlines from chain time.
    function test_BL16_leakedAllowAlone_residualDocumented() public {
        (address w, uint256 pk) = _legacyWallet();
        (address a,, SignedAuthorization memory allow, SignedAuthorization memory revoke) = _pair(w, pk);
        vm.prank(w);
        vm.expectRevert(abi.encodeWithSelector(SkateAccountCore.FeeAboveMax.selector, FEE_BPS, 0));
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 0)));

        vm.prank(attacker);
        d.morpho.setAuthorizationWithSig(allow.authorization, allow.signature);
        assertTrue(d.morpho.isAuthorized(w, a), "the residual: a grant outside any move");

        // Nobody but the owner can act on it.
        factory.createAccount(w);
        vm.prank(attacker);
        vm.expectRevert(SkateAccountCore.NotOwner.selector);
        SkateAccountMoves(a).migrate(mp(), w, allow, revoke, 100);

        // The owner's retry with the same pair, before the revoke's deadline, lands and ends revoked.
        _migrateFromWallet(w, allow, revoke);
        assertEq(pos(NVDA, w).borrowShares, 0);
        assertFalse(d.morpho.isAuthorized(w, a));
    }

    /* A:H597: migrate only applies signatures by the source, for this account */

    // A:H597: an allow signed by another wallet (authorizer != source) is refused, not applied.
    function test_AH597_allowFromAnotherAuthorizerRefused() public {
        (address w, uint256 pk) = _legacyWallet();
        (address x, uint256 pkx) = makeAddrAndKey("other-wallet");
        address a = factory.accountOf(w);
        // The wallet authorizes the account itself, so the move would otherwise go through.
        vm.prank(w);
        d.morpho.setAuthorization(a, true);
        SignedAuthorization memory stray = _signed(pkx, x, a, true, d.morpho.nonce(x));
        SignedAuthorization memory revoke = _signed(pk, w, a, false, d.morpho.nonce(w));

        vm.prank(w);
        vm.expectRevert(SkateAccountCore.NotAuthorized.selector);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, stray, revoke, 100)));
        assertFalse(d.morpho.isAuthorized(x, a), "the stray grant was not applied");
        assertGt(pos(NVDA, w).borrowShares, 0, "nothing moved");
    }

    // A:H597: an allow by the source for another address (authorized != the account) is refused, not applied.
    function test_AH597_allowForAnotherAddressRefused() public {
        (address w, uint256 pk) = _legacyWallet();
        address a = factory.accountOf(w);
        vm.prank(w);
        d.morpho.setAuthorization(a, true);
        uint256 n = d.morpho.nonce(w);
        SignedAuthorization memory stray = _signed(pk, w, attacker, true, n);
        SignedAuthorization memory revoke = _signed(pk, w, a, false, n + 1);

        vm.prank(w);
        vm.expectRevert(SkateAccountCore.NotAuthorized.selector);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, stray, revoke, 100)));
        assertFalse(d.morpho.isAuthorized(w, attacker), "the wallet never authorized the other address");
        assertEq(d.morpho.nonce(w), n);
    }

    // A:H597: a revoke whose authorizer isn't the source, or whose authorized isn't the account, is refused with
    // NotAuthorized.
    function test_AH597_revokeMismatchRefused() public {
        (address w, uint256 pk) = _legacyWallet();
        (address x, uint256 pkx) = makeAddrAndKey("other-wallet");
        (address a, uint256 n, SignedAuthorization memory allow,) = _pair(w, pk);

        SignedAuthorization memory notSource = _signed(pkx, x, a, false, d.morpho.nonce(x));
        vm.prank(w);
        vm.expectRevert(SkateAccountCore.NotAuthorized.selector);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, notSource, 100)));

        SignedAuthorization memory notAccount = _signed(pk, w, attacker, false, n + 1);
        vm.prank(w);
        vm.expectRevert(SkateAccountCore.NotAuthorized.selector);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, notAccount, 100)));

        assertEq(d.morpho.nonce(w), n, "nothing applied");
        assertGt(pos(NVDA, w).borrowShares, 0, "nothing moved");
    }

    // A:H597: v9 doesn't check the signed isAuthorized flag itself, but a pair passed the wrong way round is still
    // caught: a revoke in the allow slot leaves the account unauthorized (NotAuthorized, before the flash loan).
    function test_AH597_revokeInAllowSlotRefused() public {
        (address w, uint256 pk) = _legacyWallet();
        (address a, uint256 n,,) = _pair(w, pk);
        SignedAuthorization memory revokeFirst = _signed(pk, w, a, false, n);
        SignedAuthorization memory allowSecond = _signed(pk, w, a, true, n + 1);
        vm.prank(w);
        vm.expectRevert(SkateAccountCore.NotAuthorized.selector);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, revokeFirst, allowSecond, 100)));
        assertGt(pos(NVDA, w).borrowShares, 0, "nothing moved");
    }

    /* B:L-15 / A:H583 / A:H584: the successor grant once the factory stops naming it */

    // B:L-15, A:H583, A:H584 (ACL2_SuccessorGrantOutlivesCancel, ProxyVersions): the move still leaves the grant, but
    // once the guardian cancels the successor anyone can take it back.
    function test_BL15_AH583_anyoneRevokesAfterGuardianCancel() public {
        address guardian = makeAddr("guardian");
        factory.setGuardian(guardian);
        openFirst(10e18, 30_000);
        (, address b) = _successorGranted();
        vm.prank(user);
        SkateAccountMoves(b).migrate(mp(), acct, _empty(), _empty(), 100);
        assertEq(pos(NVDA, acct).collateral, 0, "moved");
        assertTrue(d.morpho.isAuthorized(acct, b), "the move itself leaves the grant (A:H584: the web revokes after)");

        // While named, outsiders, the guardian and the factory owner can't.
        vm.prank(attacker);
        vm.expectRevert(SkateAccountCore.NotOwner.selector);
        account().revokeSuccessor();
        vm.prank(guardian);
        vm.expectRevert(SkateAccountCore.NotOwner.selector);
        account().revokeSuccessor();
        vm.expectRevert(SkateAccountCore.NotOwner.selector);
        account().revokeSuccessor();

        vm.prank(guardian);
        factory.setSuccessor(address(0));
        assertFalse(factory.namesSuccessor(b));

        vm.expectEmit(true, false, false, false, acct);
        emit SkateAccountCore.SuccessorRevoked(b);
        vm.prank(attacker);
        account().revokeSuccessor();
        assertFalse(d.morpho.isAuthorized(acct, b), "cancel now reaches the grant");
        assertEq(account().successor(), address(0));
        vm.prank(attacker);
        vm.expectRevert(SkateAccountCore.NothingToDo.selector);
        account().revokeSuccessor();
    }

    // B:L-15 control: while the factory names the successor only the owner (directly or through createAndCall) or the
    // successor's address can revoke (no account version's code calls it: the owner does, 2026-10-29 final F-17).
    function test_BL15_whileNamed_onlyOwnerFactoryOrSuccessor() public {
        factory.createAccount(user);
        (, address b) = _successorGranted();
        assertTrue(factory.namesSuccessor(b));
        vm.prank(attacker);
        vm.expectRevert(SkateAccountCore.NotOwner.selector);
        account().revokeSuccessor();

        vm.prank(user);
        account().revokeSuccessor();
        assertFalse(d.morpho.isAuthorized(acct, b));

        vm.prank(user);
        account().authorizeSuccessor(b);
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.revokeSuccessor, ()));
        assertFalse(d.morpho.isAuthorized(acct, b));

        vm.prank(user);
        account().authorizeSuccessor(b);
        vm.prank(b);
        account().revokeSuccessor();
        assertFalse(d.morpho.isAuthorized(acct, b));
        assertEq(account().successor(), address(0));
    }

    // B:L-15 / A:H583: re-naming the same successor (its delay restarts) doesn't open the revoke to anyone; naming a
    // different one does.
    function test_BL15_reNamingSameSuccessorKeepsItClosed() public {
        SkateAccountFactory slow =
            new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 7 days, 0, d.uniswap.poolManager, movesModule(d.morpho));
        SkateAccount a = SkateAccount(slow.createAccount(user));
        (SkateAccountFactory next, address b) = _nextVersion();
        slow.setSuccessor(address(next));
        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.prank(user);
        a.authorizeSuccessor(b);

        slow.setSuccessor(address(next));
        assertFalse(slow.isSuccessorAccount(b, user), "in its delay again");
        assertTrue(slow.namesSuccessor(b), "but still named");
        vm.prank(attacker);
        vm.expectRevert(SkateAccountCore.NotOwner.selector);
        a.revokeSuccessor();
        assertTrue(d.morpho.isAuthorized(address(a), b));

        (SkateAccountFactory other,) = _nextVersion();
        slow.setSuccessor(address(other));
        assertFalse(slow.namesSuccessor(b));
        vm.prank(attacker);
        a.revokeSuccessor();
        assertFalse(d.morpho.isAuthorized(address(a), b));
        assertEq(a.successor(), address(0));
    }

    /* A:H585: a move from an older account keeps trims off */

    // A:H585: trims switched off on the older account stay off in the new one.
    function test_AH585_moveFromOlderAccountKeepsTrimsOff() public {
        address pl = _listTrims();
        openFirst(10e18, 30_000);
        vm.prank(user);
        account().setTrims(mp(), false);
        assertTrue(account().trimsOff(_id()));
        (SkateAccountFactory next, address b) = _successorGranted();
        next.setPreLiquidation(mp(), pl);
        assertEq(next.trimmerFor(mp()), pl, "the new version lists the same trims");

        vm.prank(user);
        SkateAccountMoves(b).migrate(mp(), acct, _empty(), _empty(), 100);
        assertGt(pos(NVDA, b).collateral, 0, "moved");
        assertTrue(SkateAccount(b).trimsOff(_id()), "trims still off");
        assertEq(SkateAccount(b).trimmer(_id()), address(0));
        assertFalse(d.morpho.isAuthorized(b, pl));
    }

    // A:H585 control: with trims on in the older account, the new one gets them.
    function test_AH585_moveFromOlderAccountWithTrimsOn() public {
        address pl = _listTrims();
        openFirst(10e18, 30_000);
        (SkateAccountFactory next, address b) = _successorGranted();
        next.setPreLiquidation(mp(), pl);
        vm.prank(user);
        SkateAccountMoves(b).migrate(mp(), acct, _empty(), _empty(), 100);
        assertFalse(SkateAccount(b).trimsOff(_id()));
        assertEq(SkateAccount(b).trimmer(_id()), pl);
        assertTrue(d.morpho.isAuthorized(b, pl));
    }

    /* B:L-6: the trim regime an admin can switch to at once is the deployed one */

    // B:L-6 (ACL1_InstantTrimRegime): the harsh PreLiquidation (67% on a 77% market, 50% close, 3% bonus) isn't
    // gentle, so the factory won't list it, a same-block syncTrims can't apply it and its trim can't run.
    function test_BL6_harshTrimRegimeNotAccepted() public {
        address gentle = _listTrims();
        openFirst(10e18, 30_000);
        assertTrue(d.morpho.isAuthorized(acct, gentle));
        _priceAtLtv(0.70e18);

        address harsh = _pl(
            PreLiquidationParams({
                preLltv: mp().lltv - 0.1e18,
                preLCF1: 0.5e18,
                preLCF2: 0.5e18,
                preLIF1: 1.03e18,
                preLIF2: 1.03e18,
                preLiquidationOracle: mp().oracle
            })
        );
        vm.expectRevert(SkateAccountFactory.NotPreLiquidation.selector);
        factory.setPreLiquidation(mp(), harsh);
        assertEq(factory.trimmerFor(mp()), gentle, "the gentle trims stay listed");
        vm.prank(attacker);
        account().syncTrims(mp());
        assertFalse(d.morpho.isAuthorized(acct, harsh));
        assertEq(account().trimmer(_id()), gentle);

        Position memory before = pos(NVDA, acct);
        address t = makeAddr("trimmer");
        deal(address(d.usdg), t, 1_000_000e6);
        vm.startPrank(t);
        d.usdg.approve(harsh, type(uint256).max);
        vm.expectRevert(bytes("unauthorized"));
        IPreLiquidate(harsh).preLiquidate(acct, 0, uint256(before.borrowShares) / 2, "");
        vm.stopPrank();
        assertEq(pos(NVDA, acct).collateral, before.collateral, "untouched");
    }

    // B:L-6: the bounds are exactly the deployed regime (3 points early, 20% close, 2% bonus): it lists, and a hair
    // past any bound is refused.
    function test_BL6_trimBoundsAreTheDeployedRegime() public {
        PreLiquidationParams memory p = trimParams(mp());
        assertEq(p.preLltv + factory.MAX_TRIM_EARLY(), mp().lltv);
        assertEq(p.preLCF2, factory.MAX_TRIM_CLOSE());
        assertEq(p.preLIF2, factory.MAX_TRIM_INCENTIVE());
        address gentle = _pl(p);
        factory.setPreLiquidation(mp(), gentle);
        assertEq(factory.trimmerFor(mp()), gentle, "the deployed regime");

        p.preLltv -= 1; // starts earlier
        address x = _pl(p);
        vm.expectRevert(SkateAccountFactory.NotPreLiquidation.selector);
        factory.setPreLiquidation(mp(), x);
        p = trimParams(mp());
        p.preLCF2 += 1; // closes more
        x = _pl(p);
        vm.expectRevert(SkateAccountFactory.NotPreLiquidation.selector);
        factory.setPreLiquidation(mp(), x);
        p = trimParams(mp());
        p.preLIF2 += 1; // pays more
        x = _pl(p);
        vm.expectRevert(SkateAccountFactory.NotPreLiquidation.selector);
        factory.setPreLiquidation(mp(), x);
        assertEq(factory.trimmerFor(mp()), gentle, "still the deployed regime");
    }

    /* A:H598: trim contracts must be for this factory's Morpho */

    /// @dev A factory on this Morpho whose PreLiquidation factory serves another Morpho (with the same market), and a
    /// gentle PreLiquidation that factory made.
    function _otherMorphoPreLiquidation() internal returns (SkateAccountFactory f2, address pl) {
        IMorpho other = IMorpho(deployCode("Morpho.sol:Morpho", abi.encode(address(this))));
        other.enableIrm(mp().irm);
        other.enableLltv(mp().lltv);
        // The market's IRM only answers its own Morpho: stub it while the other Morpho creates the same market.
        vm.mockCall(mp().irm, abi.encodeWithSelector(IIrm.borrowRate.selector), abi.encode(uint256(0)));
        other.createMarket(mp());
        vm.clearMockedCalls();
        address otherPl =
            deployCode("PreLiquidationFactory.sol:PreLiquidationFactory", abi.encode(address(other)));
        pl = IPreLiquidationFactory(otherPl).createPreLiquidation(_id(), trimParams(mp()));
        f2 = new SkateAccountFactory(d.morpho, address(this), treasury, otherPl, 0, 0, d.uniswap.poolManager, movesModule(d.morpho));
        f2.setGuard(mp(), testGuard(mp(), 1e6), market(NVDA).poolKey);
        f2.setMarket(mp(), true, FEE_BPS);
    }

    // A:H598: a PreLiquidation made for another Morpho is refused by setPreLiquidation and by trimmerFor.
    function test_AH598_preLiquidationForAnotherMorphoRefused() public {
        // Control: one made for this Morpho is accepted.
        address good = _listTrims();
        assertEq(factory.trimmerFor(mp()), good);

        (SkateAccountFactory f2, address pl) = _otherMorphoPreLiquidation();
        vm.expectRevert(SkateAccountFactory.NotPreLiquidation.selector);
        f2.setPreLiquidation(mp(), pl);

        // Listed anyway (written to storage): trimmerFor still refuses it, so no account authorizes it.
        vm.record();
        f2.preLiquidationOf(_id());
        (bytes32[] memory reads,) = vm.accesses(address(f2));
        vm.store(address(f2), reads[0], bytes32(uint256(uint160(pl))));
        assertEq(f2.preLiquidationOf(_id()), pl);
        assertEq(f2.trimmerFor(mp()), address(0));
        SkateAccount a2 = SkateAccount(f2.createAccount(user));
        vm.prank(attacker);
        a2.syncTrims(mp());
        assertEq(a2.trimmer(_id()), address(0));
        assertFalse(d.morpho.isAuthorized(address(a2), pl));
    }

    /* No contract change in v9: B:L-7, B:L-24, B:L-23 (B:L-45 is structural: see notes) */

    // B:L-7 (GAP3OraclePause), no contract change: an issuer pause stops opens but not trims (the keeper skips paused
    // markets off-chain).
    function test_BL7_pauseStopsOpensNotTrims_documented() public {
        address pl = _listTrims();
        openFirst(10e18, 30_000);
        _priceAtLtv(0.75e18);
        vm.mockCall(address(nvda()), abi.encodeWithSignature("oraclePaused()"), abi.encode(true));
        vm.expectRevert(SkateAccountFactory.PricePaused.selector);
        factory.checkOpen(mp());
        uint256 coll = pos(NVDA, acct).collateral;
        _trim(pl, uint256(pos(NVDA, acct).borrowShares) / 20);
        assertLt(pos(NVDA, acct).collateral, coll, "trimmed while paused");
    }

    // B:L-24, no contract change: collateral leaving through a trim, the owner's own included, pays no skate9 fee.
    function test_BL24_selfTrimPaysNoFee_documented() public {
        address pl = _listTrims();
        openFirst(10e18, 30_000);
        _priceAtLtv(0.755e18);
        uint256 treasuryNvda = nvda().balanceOf(treasury);
        uint256 userNvda = nvda().balanceOf(user);
        deal(address(d.usdg), user, 1_000_000e6);
        vm.startPrank(user);
        d.usdg.approve(pl, type(uint256).max);
        IPreLiquidate(pl).preLiquidate(acct, 0, uint256(pos(NVDA, acct).borrowShares) / 20, "");
        vm.stopPrank();
        assertGt(nvda().balanceOf(user), userNvda, "the owner took collateral out");
        assertEq(nvda().balanceOf(treasury), treasuryNvda, "no fee");
    }

    // B:L-23 (FlashPoc FLASH2), no contract change: migrate flash-borrows the whole debt, so it needs that much idle
    // loan token in Morpho; the position stays where it is.
    function test_BL23_moveNeedsIdleLiquidityForWholeDebt_documented() public {
        (address w, uint256 pk) = _legacyWallet();
        for (uint256 i; i < d.markets.length; ++i) {
            seedUtilization(d, d.markets[i], address(this), 10_000);
        }
        d.morpho.accrueInterest(mp());
        (uint256 debt,) = factory.health(mp(), w);
        address lender = makeAddr("lender");
        deal(address(d.usdg), lender, debt / 2);
        vm.startPrank(lender);
        d.usdg.approve(address(d.morpho), debt / 2);
        d.morpho.supply(mp(), debt / 2, 0, lender, "");
        vm.stopPrank();
        assertLt(usdg().balanceOf(address(d.morpho)), debt);

        (,, SignedAuthorization memory allow, SignedAuthorization memory revoke) = _pair(w, pk);
        vm.prank(w);
        vm.expectRevert(bytes("transfer reverted"));
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 100)));
        assertGt(pos(NVDA, w).borrowShares, 0, "position stayed in the wallet");
    }
}
