// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IMorpho, MarketParams, Id, Position} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {MorphoBalancesLib} from "../../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";

import {SkateAccount, ISkateAccountFactory} from "../../src/SkateAccount.sol";
import {SkateAccountCore, Swap, SignedAuthorization} from "../../src/SkateAccountCore.sol";
import {SkateAccountMoves, MigrateParams} from "../../src/SkateAccountMoves.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {IPreLiquidationFactory} from "../SkateLeverage.t.sol";
import {V12Base, V12ReenterRoute, V12PokeRoute} from "./V12Base.sol";

/// @notice The moves module only runs inside an account, only for its owner, never reentered, on the account's own
/// storage; and the legacy same-market `migrate` keeps v11's behavior.
contract V12ModuleSafetyTest is V12Base {
    using MorphoBalancesLib for IMorpho;

    function _moves() internal view returns (address) {
        return account().MOVES();
    }

    /* WIRING */

    function test_wiring() public {
        factory.createAccount(user);
        address m = SkateAccount(factory.IMPLEMENTATION()).MOVES();
        assertEq(m, movesImpl);
        assertEq(account().MOVES(), m, "clones share the implementation's module");
        assertEq(address(SkateAccountMoves(m).MORPHO()), address(d.morpho));
        assertEq(SkateAccountMoves(m).owner(), address(0), "the module itself holds no owner");
    }

    /// An account can't be built on a module for another Morpho, or on an address without the module's code.
    function test_constructorChecksTheModule() public {
        address other = address(new SkateAccountMoves(IMorpho(makeAddr("other morpho"))));
        vm.expectRevert(SkateAccountCore.MarketMismatch.selector);
        new SkateAccount(d.morpho, ISkateAccountFactory(address(factory)), other);
        vm.expectRevert();
        new SkateAccount(d.morpho, ISkateAccountFactory(address(factory)), makeAddr("eoa"));
        vm.expectRevert();
        new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 0, 0, d.uniswap.poolManager, address(0));
    }

    /* THE MODULE ON ITS OWN */

    function test_moduleDirectCallsRevert() public {
        _openOn(NVDA, 10e18, 20_000);
        address m = _moves();
        MigrateParams memory p = _params(NVDA, GALAXY);
        vm.startPrank(user);
        vm.expectRevert(SkateAccountCore.NotDelegated.selector);
        SkateAccountMoves(m).migrateMarket(p);
        vm.expectRevert(SkateAccountCore.NotDelegated.selector);
        SkateAccountMoves(m).migrate(mp(), user, _empty(), _empty(), 100);
        vm.stopPrank();
        vm.prank(address(d.morpho));
        vm.expectRevert(SkateAccountCore.NotDelegated.selector);
        SkateAccountMoves(m).onMorphoFlashLoan(1, "");
    }

    /* THE FLASH-LOAN CALLBACK */

    function test_callbackOnlyFromMorphoInsideAMove() public {
        _openOn(NVDA, 10e18, 20_000);
        vm.prank(attacker);
        vm.expectRevert(SkateAccountCore.NotMorpho.selector);
        SkateAccountMoves(acct).onMorphoFlashLoan(1, "");
        // Morpho itself, outside a move (no flash loan of the account's in flight).
        vm.prank(address(d.morpho));
        vm.expectRevert(SkateAccountCore.UnexpectedCallback.selector);
        SkateAccountMoves(acct).onMorphoFlashLoan(1, "");
        // The account's other callbacks refuse it the same way.
        vm.prank(address(d.morpho));
        vm.expectRevert(SkateAccountCore.UnexpectedCallback.selector);
        account().onMorphoSupplyCollateral(1, "");
    }

    /* UNKNOWN CALLS */

    function test_unknownSelectorsRevert() public {
        factory.createAccount(user);
        (bool ok, bytes memory ret) = acct.call(abi.encodeWithSignature("nope()"));
        assertFalse(ok, "unknown selector");
        assertEq(ret.length, 0);
        (ok,) = acct.call(hex"01");
        assertFalse(ok, "short calldata");
        (ok,) = acct.call("");
        assertFalse(ok, "empty calldata");
        vm.deal(address(this), 1 ether);
        (ok,) = acct.call{value: 1}("");
        assertFalse(ok, "no ETH");
        (ok,) = acct.call{value: 1}(abi.encodeWithSignature("nope()"));
        assertFalse(ok, "no ETH through the fallback");
        assertEq(acct.balance, 0);
    }

    /* REENTRANCY: a route the owner picked (here the owner's own address, allowlisted) calls back in mid-sale */

    function _reenterThrough(address target, bytes memory call) internal returns (MigrateParams memory p) {
        vm.etch(user, address(new V12ReenterRoute()).code);
        factory.setRouter(user, true);
        p = _params(NVDA, THESIS);
        p.sell = 5e18;
        p.minLoanOut = 1;
        p.swap = Swap({
            target: user,
            spender: address(0),
            prefund: true,
            data: abi.encodeCall(V12ReenterRoute.reenter, (target, call))
        });
    }

    function test_reentrancy_migrateMarket() public {
        _openOn(NVDA, 10e18, 20_000);
        MigrateParams memory inner = _params(NVDA, GALAXY);
        MigrateParams memory p =
            _reenterThrough(acct, abi.encodeCall(SkateAccountMoves.migrateMarket, (inner)));
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.Reentrancy.selector);
        SkateAccountMoves(acct).migrateMarket(p);
    }

    function test_reentrancy_open() public {
        _openOn(NVDA, 10e18, 20_000);
        SkateAccount.OpenParams memory op;
        op.market = mp();
        op.depositCollateral = 1;
        op.deadline = type(uint256).max;
        MigrateParams memory p = _reenterThrough(acct, abi.encodeCall(SkateAccount.open, (op)));
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.Reentrancy.selector);
        SkateAccountMoves(acct).migrateMarket(p);
    }

    function test_reentrancy_throughTheFactory() public {
        _openOn(NVDA, 10e18, 20_000);
        SkateAccount.OpenParams memory op;
        op.market = mp();
        op.depositCollateral = 1;
        op.deadline = type(uint256).max;
        MigrateParams memory p = _reenterThrough(
            address(factory), abi.encodeCall(SkateAccountFactory.createAndCall, (abi.encodeCall(SkateAccount.open, (op))))
        );
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.Reentrancy.selector);
        SkateAccountMoves(acct).migrateMarket(p);
    }

    function test_reentrancy_legacyMigrateAndAnyonesCalls() public {
        _openOn(NVDA, 10e18, 20_000);
        bytes[3] memory calls = [
            abi.encodeCall(SkateAccountMoves.migrate, (mp(), user, _empty(), _empty(), 100)),
            abi.encodeCall(SkateAccount.syncTrims, (mp())),
            abi.encodeCall(SkateAccount.expireOrder, (market(NVDA).id))
        ];
        for (uint256 i; i < calls.length; ++i) {
            MigrateParams memory p = _reenterThrough(acct, calls[i]);
            vm.prank(user);
            vm.expectRevert(SkateAccountCore.Reentrancy.selector);
            SkateAccountMoves(acct).migrateMarket(p);
        }
    }

    function test_reentrancy_callbackFromTheRoute() public {
        _openOn(NVDA, 10e18, 20_000);
        MigrateParams memory p =
            _reenterThrough(acct, abi.encodeCall(SkateAccountMoves.onMorphoFlashLoan, (1, "")));
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.NotMorpho.selector);
        SkateAccountMoves(acct).migrateMarket(p);
    }

    /// A sale's route that touches the account's position on `to` (here: adds 1 wei of collateral) reverts.
    function test_routeTouchingToReverts() public {
        _openOn(NVDA, 10e18, 20_000);
        V12PokeRoute route = new V12PokeRoute();
        factory.setRouter(address(route), true);
        MigrateParams memory p = _params(NVDA, THESIS);
        p.sell = 5e18;
        p.minLoanOut = 1;
        p.swap = Swap({
            target: address(route),
            spender: address(0),
            prefund: true,
            data: abi.encodeCall(
                V12PokeRoute.sell, (d.morpho, _mp(THESIS), acct, d.uniswap.universalRouter, market(NVDA).poolKey)
            )
        });
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.PositionMoved.selector);
        SkateAccountMoves(acct).migrateMarket(p);
    }

    /* STORAGE: the account and the module read and write the same slots (SkateAccountCore's layout) */

    uint256 internal constant OWNER_SLOT = 0;
    uint256 internal constant RESERVED_SLOT = 1;
    uint256 internal constant ORDERS_SLOT = 2;
    uint256 internal constant ORDER_IDS_SLOT = 3;
    uint256 internal constant TRIMMER_SLOT = 4;
    uint256 internal constant TRIMS_OFF_SLOT = 5;
    uint256 internal constant SUCCESSOR_SLOT = 6;

    function _at(bytes32 slot) internal view returns (uint256) {
        return uint256(vm.load(acct, slot));
    }

    function _mapSlot(bytes32 key, uint256 slot) internal pure returns (bytes32) {
        return keccak256(abi.encode(key, slot));
    }

    function test_layout_accountWritesModuleReads_moduleWritesAccountReads() public {
        // Account code writes: owner, two orders (reserved, _orders, _orderIds; NVDA's first chunk opens the position
        // that moves), trims off on NVDA.
        _placeOn(NVDA, 4_000e6, 0.6e18);
        _placeOn(MSTR, 4_000e6, 0.55e18);
        vm.prank(user);
        account().setTrims(mp(), false);
        Id nvdaId = market(NVDA).id;
        Id galaxy = market(GALAXY).id;
        Id mstr = market(MSTR).id;
        SkateAccountCore.ChunkOrder memory mstrOrder = orderOf(mstr);

        assertEq(address(uint160(_at(bytes32(OWNER_SLOT)))), user, "owner");
        assertEq(_at(_mapSlot(bytes32(uint256(uint160(address(d.usdg)))), RESERVED_SLOT)), 6_000e6, "reserved");
        assertEq(_at(bytes32(ORDER_IDS_SLOT)), 2, "_orderIds length");
        assertEq(
            address(uint160(_at(_mapSlot(Id.unwrap(nvdaId), ORDERS_SLOT)))), address(d.usdg), "_orders[NVDA].loanToken"
        );
        assertEq(_at(_mapSlot(Id.unwrap(nvdaId), TRIMS_OFF_SLOT)), 1, "trimsOff[NVDA]");

        // Module code: reads the owner (onlyOwner) and trims off (through the factory), ends NVDA's order (_orders,
        // _orderIds, reserved), keeps MSTR's reserve out of the borrow, and writes trimsOff[galaxy].
        MigrateParams memory p = _params(NVDA, GALAXY);
        p.maxLtv = 0.6e18;
        _move(p);

        assertEq(_at(_mapSlot(bytes32(uint256(uint160(address(d.usdg)))), RESERVED_SLOT)), 3_000e6, "MSTR's reserve");
        assertEq(account().reserved(address(d.usdg)), 3_000e6);
        assertEq(_at(bytes32(ORDER_IDS_SLOT)), 1, "one order left");
        assertEq(_at(_mapSlot(Id.unwrap(nvdaId), ORDERS_SLOT)), 0, "NVDA's order deleted");
        _assertOnlyOrder(mstr, mstrOrder);
        assertEq(_at(_mapSlot(Id.unwrap(galaxy), TRIMS_OFF_SLOT)), 1, "module wrote trimsOff[galaxy]");
        assertTrue(account().trimsOff(galaxy), "account reads it");

        _layoutSecondMove(mstr);
    }

    function _assertOnlyOrder(Id id, SkateAccountCore.ChunkOrder memory want) internal view {
        (Id[] memory ids, SkateAccountCore.ChunkOrder[] memory orders) = account().liveOrders();
        assertEq(ids.length, 1);
        assertEq(Id.unwrap(ids[0]), Id.unwrap(id));
        assertEq(keccak256(abi.encode(orders[0])), keccak256(abi.encode(want)), "the order is untouched");
    }

    function _layoutSecondMove(Id mstr) internal {
        // Module writes trimmer[thesis]; account code reads it. Trims back on at Galaxy so the move carries none off.
        address pl = IPreLiquidationFactory(plFactory).createPreLiquidation(market(THESIS).id, trimParams(_mp(THESIS)));
        factory.setPreLiquidation(_mp(THESIS), pl);
        vm.prank(user);
        account().setTrims(_mp(GALAXY), true);
        MigrateParams memory p = _params(GALAXY, THESIS);
        p.pullLoan = 1_000e6;
        p.maxLtv = 0.3e18;
        _move(p);
        assertEq(address(uint160(_at(_mapSlot(Id.unwrap(market(THESIS).id), TRIMMER_SLOT)))), pl, "trimmer[thesis]");
        assertEq(account().trimmer(market(THESIS).id), pl);
        assertEq(_at(bytes32(SUCCESSOR_SLOT)), 0, "successor untouched");
        assertEq(address(uint160(_at(bytes32(OWNER_SLOT)))), user, "owner untouched");

        // Account code still works on what the module left: MSTR's order fills.
        vm.warp(vm.getBlockTimestamp() + 61);
        SkateAccountCore.ChunkOrder memory o = orderOf(mstr);
        uint256 loanIn = o.loanLeft / o.chunksLeft;
        vm.prank(keeper, keeper);
        assertGt(account().fillChunk(mstr, 1, _buyOn(MSTR)), 0);
        assertEq(account().reserved(address(d.usdg)), 3_000e6 - loanIn);
    }

    /// Both contracts inherit SkateAccountCore and declare no storage of their own: the module, run on its own
    /// storage, has nothing set anywhere the account keeps state.
    function test_layout_moduleHasNoStateOfItsOwn() public view {
        address m = movesImpl;
        for (uint256 i; i < 10; ++i) {
            assertEq(vm.load(m, bytes32(i)), bytes32(0));
        }
    }

    /* LEGACY migrate: same-market, as v11 */

    function test_legacy_migrate_emitsMigratedNotMarketMigrated() public {
        (address w, uint256 pk) = _legacyWallet();
        address a = factory.accountOf(w);
        (SignedAuthorization memory allow, SignedAuthorization memory revoke) = _sigs(w, pk, a);
        Position memory before = pos(NVDA, w);
        uint256 debt = d.morpho.expectedBorrowAssets(mp(), w);
        vm.expectEmit(true, true, false, true, a);
        emit SkateAccountCore.Migrated(market(NVDA).id, w, before.collateral, debt);
        vm.recordLogs();
        vm.prank(w);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 100)));
        _assertNoMarketMigrated();
        assertEq(pos(NVDA, a).collateral, afterFee(before.collateral));
        assertApproxEqAbs(d.morpho.expectedBorrowAssets(mp(), a), debt, 2);
    }

    function _assertNoMarketMigrated() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(
                logs[i].topics.length == 0 || logs[i].topics[0] != SkateAccountCore.MarketMigrated.selector,
                "no MarketMigrated from the legacy path"
            );
        }
    }

    /// v11's migrate refused the account itself as a source (the factory: NotOwner); v12's factory accepts the
    /// calling account for cross-market moves, so a same-market move from itself now stops at NothingToDo.
    function test_legacy_migrate_selfSourceIsNothing() public {
        _openOn(NVDA, 10e18, 20_000);
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.NothingToDo.selector);
        SkateAccountMoves(acct).migrate(mp(), acct, _empty(), _empty(), 100);
    }

    function test_legacy_migrate_unlistedReverts() public {
        (address w, uint256 pk) = _legacyWallet();
        address a = factory.accountOf(w);
        (SignedAuthorization memory allow, SignedAuthorization memory revoke) = _sigs(w, pk, a);
        factory.delist(mp());
        vm.prank(w);
        vm.expectRevert(SkateAccountFactory.MarketNotListed.selector);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (mp(), w, allow, revoke, 100)));
    }

    /// v12 difference: loan token already free in the account (here a donation; or a refund a frozen owner couldn't
    /// take) now pays toward the moved debt instead of going back to the owner after the move. v11 borrowed the whole
    /// debt and refunded it. Same value to the owner either way.
    function test_legacy_migrate_freeLoanTokenPaysTheDebtDown() public {
        (address w, uint256 pk) = _legacyWallet();
        address a = factory.createAccount(w);
        (SignedAuthorization memory allow, SignedAuthorization memory revoke) = _sigs(w, pk, a);
        uint256 debt = d.morpho.expectedBorrowAssets(mp(), w);
        deal(address(d.usdg), a, 100e6);
        uint256 walletUsdg = usdg().balanceOf(w);
        vm.prank(w);
        SkateAccountMoves(a).migrate(mp(), w, allow, revoke, 100);
        assertApproxEqAbs(d.morpho.expectedBorrowAssets(mp(), a), debt - 100e6, 2);
        assertEq(usdg().balanceOf(w), walletUsdg, "no refund");
        assertEq(usdg().balanceOf(a), 0);
    }

    /* FUZZ */

    /// forge-config: default.fuzz.runs = 96
    function testFuzz_moveLands(
        uint256 equity,
        uint256 leverageBps,
        uint256 toLltv,
        uint256 priceBps,
        uint256 addCollateral,
        uint256 sellBps
    ) public {
        toLltv = bound(toLltv, 0.2e18, 0.9e18) / 1e15 * 1e15;
        uint256 to = _marketAt(toLltv);
        vm.assume(to != NVDA);
        _openOn(NVDA, bound(equity, 1e18, 12e18), bound(leverageBps, 10_500, 30_000));
        // Move the price (the pool follows it, so a sale still clears the oracle check).
        vm.warp(vm.getBlockTimestamp() + 1);
        market(NVDA).feed.setAnswer(int256(180e8 * bound(priceBps, 9_200, 12_000) / 10_000), vm.getBlockTimestamp());
        d.marketMaker.align(market(NVDA).poolIndex);
        _runFuzzMove(to, _fuzzParams(to, toLltv, addCollateral, sellBps));
    }

    /// @dev Pull, add and sell enough that the position lands 2 points under a ceiling 3 points under `to`'s LLTV,
    /// pricing the sale at 95% of the oracle (it does better, so it lands lower).
    function _fuzzParams(uint256 to, uint256 toLltv, uint256 addCollateral, uint256 sellBps)
        internal
        returns (MigrateParams memory p)
    {
        uint256 collateral = pos(NVDA, acct).collateral;
        uint256 debt = _debt(NVDA, acct);
        uint256 have = nvda().balanceOf(user);
        p = _params(NVDA, to);
        p.pullCollateral = bound(addCollateral, 0, have < 10e18 ? have : 10e18);
        p.sell = collateral * bound(sellBps, 0, 2_000) / 10_000;
        p.maxLtv = uint64(toLltv - 0.03e18);
        uint256 room = _worth(collateral + p.pullCollateral - p.sell) * (p.maxLtv - 0.02e18) / 1e18
            + _worth(p.sell) * 95 / 100;
        p.pullLoan = debt > room ? debt - room + 1e6 : 0;
        deal(address(d.usdg), user, p.pullLoan + 1_000e6);
        p.minLoanOut = p.sell == 0 ? 0 : 1;
        p.maxOracleDeviationBps = 500;
        p.swap = _urSell();
    }

    function _runFuzzMove(uint256 to, MigrateParams memory p) internal {
        uint256 debt = _debt(NVDA, acct);
        uint256 left = pos(NVDA, acct).collateral + p.pullCollateral - p.sell;
        uint256 userUsdg = usdg().balanceOf(user);
        uint256 userNvda = nvda().balanceOf(user);
        uint256 tUsdg = usdg().balanceOf(treasury);
        Moved memory m = _move(p);
        uint256 paid = p.pullLoan + m.received - (usdg().balanceOf(treasury) - tUsdg);

        _assertMoved(acct, NVDA, to, acct, p.maxLtv);
        assertEq(pos(to, acct).collateral, left, "collateral: moved + added - sold");
        assertEq(userNvda - nvda().balanceOf(user), p.pullCollateral, "no NVDA comes back or goes missing");
        assertApproxEqAbs(_debt(to, acct), debt > paid ? debt - paid : 0, 2, "debt: moved - paid down");
        // The owner gets back whatever paid down more than the debt.
        assertEq(
            usdg().balanceOf(user) + p.pullLoan, userUsdg + (paid > debt ? paid - debt : 0), "leftovers to the owner"
        );
        assertEq(m.debt, debt);
    }
}
