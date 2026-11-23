// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {
    IMorpho,
    MarketParams,
    Position,
    Authorization,
    Signature
} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";
import {Call} from "../lib/bundler3/src/interfaces/IBundler3.sol";
import {SkateAccount, Swap, SignedAuthorization, PreLiquidationParams} from "../src/SkateAccount.sol";
import {SkateAccountCore} from "../src/SkateAccountCore.sol";
import {SkateAccountMoves} from "../src/SkateAccountMoves.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";
import {SkateBundles} from "./SkateBundles.sol";
import {IPreLiquidationFactory} from "./SkateLeverage.t.sol";
import {SkateAccountBase, MockAggregator, MockThief, IPreLiquidate} from "./SkateAccountBase.sol";

contract SkateAccountMovesTest is SkateAccountBase {
    using MorphoBalancesLib for IMorpho;

    /* MOVING IN */

    bytes32 internal constant AUTHORIZATION_TYPEHASH = keccak256(
        "Authorization(address authorizer,address authorized,bool isAuthorized,uint256 nonce,uint256 deadline)"
    );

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
            abi.encodePacked("\x19\x01", d.morpho.DOMAIN_SEPARATOR(), keccak256(abi.encode(AUTHORIZATION_TYPEHASH, a)))
        );
        (uint8 v, bytes32 r, bytes32 s_) = vm.sign(pk, digest);
        return SignedAuthorization({authorization: a, signature: Signature({v: v, r: r, s: s_})});
    }

    /// @dev A wallet with a 3x NVDA position opened the old way: the wallet itself is the Morpho borrower.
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

    function test_migrate_walletPositionInOneTransaction() public {
        (address w, uint256 pk) = _legacyWallet();
        Position memory before = pos(NVDA, w);
        uint256 debt = d.morpho.expectedBorrowAssets(mp(), w);
        address a = factory.accountOf(w);
        uint256 nonce = d.morpho.nonce(w);

        SignedAuthorization memory allow = _signed(pk, w, a, true, nonce);
        SignedAuthorization memory revoke = _signed(pk, w, a, false, nonce + 1);
        vm.prank(w);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 100)));

        assertEq(pos(NVDA, w).collateral, 0, "wallet emptied");
        assertEq(pos(NVDA, w).borrowShares, 0);
        // No swap; skate9's fee comes out of the collateral, as if the position had been opened here.
        assertEq(pos(NVDA, a).collateral, afterFee(before.collateral), "same collateral less the fee");
        assertEq(market(NVDA).token.balanceOf(treasury), before.collateral - afterFee(before.collateral));
        assertApproxEqAbs(d.morpho.expectedBorrowAssets(mp(), a), debt, 2, "same debt");
        assertFalse(d.morpho.isAuthorized(w, a), "permission switched off in the same transaction");
        assertEq(d.usdg.balanceOf(a), 0);
        // Interest accrued later isn't charged: the fee is on trades only.
        assertEq(d.usdg.balanceOf(treasury), 0);
        vm.warp(block.timestamp + 30 days);
        assertGt(d.morpho.expectedBorrowAssets(mp(), a), debt + 2);
        vm.prank(w);
        market(NVDA).token.approve(a, 1);
        SkateAccount.OpenParams memory p;
        p.market = mp();
        p.depositCollateral = 1;
        p.deadline = type(uint256).max;
        vm.prank(w);
        SkateAccount(a).open(p);
        assertEq(d.usdg.balanceOf(treasury), 0);
    }

    function test_migrate_onlyFromTheOwnersOwnWallet() public {
        (address w,) = _legacyWallet();
        // The user can't pull someone else's position, even one that exists.
        vm.prank(user);
        vm.expectRevert();
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, _empty(), _empty(), 100)));
    }

    function test_migrate_needsTheWalletsPermission() public {
        (address w,) = _legacyWallet();
        vm.prank(w);
        // v9 stops before touching Morpho, with an error the app can act on (sign again).
        vm.expectRevert(SkateAccountCore.NotAuthorized.selector);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, _empty(), _empty(), 100)));
    }

    function _empty() internal pure returns (SignedAuthorization memory e) {}

    function test_successor_takesOverInOneTransaction() public {
        openFirst(10e18, 30_000);
        Position memory before = pos(NVDA, acct);
        uint256 debt = owed();

        SkateAccountFactory next =
            new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 0, 0, d.uniswap.poolManager, movesModule(d.morpho));
        next.setGuard(mp(), testGuard(mp(), 1e6), market(NVDA).poolKey);
        next.setMarket(mp(), true, FEE_BPS);
        next.setPredecessor(address(factory), true);
        address b = next.accountOf(user);

        vm.prank(user);
        vm.expectRevert(SkateAccountCore.NotSuccessor.selector);
        account().authorizeSuccessor(b);

        factory.setSuccessor(address(next));
        vm.prank(user);
        next.createAccount(user);
        vm.prank(user);
        account().authorizeSuccessor(b);
        vm.prank(user);
        next.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), acct, _empty(), _empty(), 100)));

        assertEq(pos(NVDA, acct).collateral, 0);
        assertEq(pos(NVDA, b).collateral, before.collateral);
        assertApproxEqAbs(d.morpho.expectedBorrowAssets(mp(), b), debt, 2);

        // The new account's address may give the permission back (no account version's code does: after a move the
        // owner revokes it, 2026-10-29 final F-17).
        vm.prank(b);
        account().revokeSuccessor();
        assertFalse(d.morpho.isAuthorized(acct, b));
        assertEq(account().successor(), address(0));
    }

    /* GENTLE TRIMS */

    function _listTrims(uint256 lif2) internal returns (address pl) {
        PreLiquidationParams memory t = trimParams(mp());
        t.preLIF2 = lif2;
        pl = IPreLiquidationFactory(plFactory).createPreLiquidation(market(NVDA).id, t);
        factory.setPreLiquidation(mp(), pl);
    }

    function test_trims_onByDefault_andTrimAGentleSlice() public {
        address pl = _listTrims(1.02e18);
        openFirst(10e18, 30_000);
        assertEq(account().trimmer(market(NVDA).id), pl);
        assertTrue(d.morpho.isAuthorized(acct, pl));

        // NVDA slides from 180 to 159: LTV ~75.5%, past the 74% trim line but short of 77% liquidation.
        market(NVDA).feed.setAnswer(159e8, block.timestamp);
        Position memory before = pos(NVDA, acct);
        address trimmer = makeAddr("trimmer");
        deal(address(d.usdg), trimmer, 1_000_000e6);
        vm.startPrank(trimmer);
        d.usdg.approve(pl, type(uint256).max);
        IPreLiquidate(pl).preLiquidate(acct, 0, uint256(before.borrowShares) / 20, ""); // 5% of the debt
        vm.stopPrank();

        Position memory after_ = pos(NVDA, acct);
        assertLt(after_.borrowShares, before.borrowShares);
        uint256 seized = before.collateral - after_.collateral;
        // About 5% of ~3,600 USDG of debt plus a ~1.5% fee, at 159: ~1.15 NVDA. A liquidation would take 7.4% more.
        assertApproxEqRel(seized, 1.15e18, 0.05e18);
        assertGt(market(NVDA).token.balanceOf(trimmer), 0);
    }

    function test_trims_refuseAHarmfulTrimmer() public {
        // A 5% fee, past the trim bounds: the factory won't list it, and no account authorizes it.
        PreLiquidationParams memory t = trimParams(mp());
        t.preLIF2 = 1.05e18;
        address pl = IPreLiquidationFactory(plFactory).createPreLiquidation(market(NVDA).id, t);
        vm.expectRevert(SkateAccountFactory.NotPreLiquidation.selector);
        factory.setPreLiquidation(mp(), pl);
        openFirst(10e18, 30_000);
        assertEq(account().trimmer(market(NVDA).id), address(0));
    }

    function test_trims_ownerCanSwitchThemOff() public {
        address pl = _listTrims(1.02e18);
        openFirst(10e18, 30_000);
        vm.prank(user);
        account().setTrims(mp(), false);
        assertFalse(d.morpho.isAuthorized(acct, pl));
        assertEq(account().trimmer(market(NVDA).id), address(0));
        // Staying off through later actions.
        poke();
        assertFalse(d.morpho.isAuthorized(acct, pl));
    }
}
