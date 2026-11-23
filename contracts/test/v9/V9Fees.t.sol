// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {IMorpho, MarketParams, Id} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IV4Router} from "@uniswap/v4-periphery/src/interfaces/IV4Router.sol";
import {Actions} from "@uniswap/v4-periphery/src/libraries/Actions.sol";
import {ActionConstants} from "@uniswap/v4-periphery/src/libraries/ActionConstants.sol";
import {Commands} from "../../lib/universal-router/contracts/libraries/Commands.sol";

import {SkateAccount, ISkateAccountFactory, Swap} from "../../src/SkateAccount.sol";
import {SkateAccountCore} from "../../src/SkateAccountCore.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {MockAggregator} from "../SkateAccountBase.sol";
import {SkateAccountV5Base} from "../SkateAccountV5.t.sol";

/* B:L-26 HARNESS AND TOKENS */

/// @dev Exposes v9's SkateAccount._tryTransfer as is.
contract V9TryTransferHarness is SkateAccountCore {
    // v12: _tryTransfer lives in SkateAccountCore, which SkateAccount and its moves module share.
    constructor() SkateAccountCore(IMorpho(address(0x1111))) {}

    function _factory() internal pure override returns (ISkateAccountFactory) {
        return ISkateAccountFactory(address(0x2222));
    }

    function tryTransfer(IERC20 token, address to, uint256 amount) external returns (bool) {
        return _tryTransfer(token, to, amount);
    }
}

/// @dev Answers a transfer to `blocked` with the word 2 (neither true nor false), anyone else with true.
contract V9OddReturnToken {
    address public blocked;

    constructor(address b) {
        blocked = b;
    }

    fallback() external {
        (, address to,) = abi.decode(abi.encodePacked(bytes28(0), msg.data), (bytes32, address, uint256));
        if (to == blocked) {
            assembly {
                mstore(0, 2)
                return(0, 32)
            }
        }
        assembly {
            mstore(0, 1)
            return(0, 32)
        }
    }
}

/// @dev Returns `size` bytes whose first word is 1: 1..31 bytes is a short, non-ABI answer; 200,000 is a return bomb.
contract V9SizedReturnToken {
    uint256 public size;

    constructor(uint256 s) {
        size = s;
    }

    fallback() external {
        uint256 s = size;
        assembly {
            mstore(0, 1)
            return(0, s)
        }
    }
}

/// @dev A USDT-style token: code, and no return data.
contract V9NoReturnToken {
    fallback() external {}
}

/// @dev AsmVerifyBomb's reference: an OpenZeppelin-style call that copies at most one word of return data.
contract V9BoundedCaller {
    function tryTransfer(IERC20 token, address to, uint256 amount) external returns (bool) {
        bytes memory data = abi.encodeCall(IERC20.transfer, (to, amount));
        bool success;
        uint256 size;
        uint256 value;
        assembly ("memory-safe") {
            success := call(gas(), token, 0, add(data, 0x20), mload(data), 0, 0x20)
            size := returndatasize()
            value := mload(0)
        }
        return success && (size == 0 ? address(token).code.length > 0 : value == 1);
    }
}

/// @dev v9 regression tests for the fee findings of the 2026-10-21 audits (A: claude-opus-5.5, B: ethskills): a
/// market's first fee waits FEE_DELAY (A:F-02), an unpriced sale pays its fee in collateral (A:F-06 / B:I-14), fees
/// round up (B:L-25 / A:H590), fee delays are bounded (B:I-4 / A:H582), _tryTransfer fails closed without reverting
/// (B:L-26), a failed refund reports none (B:L-27), and a scheduled increase reaches a repay only after FEE_DELAY
/// (A:H589, unchanged by design).
contract V9FeesTest is SkateAccountV5Base {
    uint16 internal constant PROD_FEE = 10;
    uint256 internal constant CBBTC = 0;
    uint256 internal constant DEPOSIT = 10e18;

    struct Snap {
        uint256 tUsdg;
        uint256 tNvda;
        uint256 uUsdg;
        uint256 uNvda;
    }

    /* HELPERS */

    function _fee(uint256 amount, uint256 bps) internal pure returns (uint256) {
        return (amount * bps + 9_999) / 10_000;
    }

    /// @dev Switch the tests to a fresh factory with `feeDelay` on which no market is configured yet.
    function _useFactory(uint256 feeDelay) internal returns (SkateAccountFactory f) {
        f = new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 0, feeDelay, d.uniswap.poolManager, movesModule(d.morpho));
        f.setRouter(d.uniswap.universalRouter, true);
        f.setRouter(address(aggregator), true);
        f.setSpender(address(aggregator), true);
        factory = f;
        acct = f.accountOf(user);
        vm.startPrank(user);
        nvda().approve(acct, type(uint256).max);
        usdg().approve(acct, type(uint256).max);
        vm.stopPrank();
    }

    function _collOnly(MarketParams memory m, uint256 amount) internal pure returns (SkateAccount.OpenParams memory p) {
        p.market = m;
        p.depositCollateral = amount;
        p.deadline = type(uint256).max;
    }

    function _withdraw(MarketParams memory m, uint256 amount) internal {
        vm.prank(user);
        account().repay(SkateAccount.RepayParams({market: m, pull: 0, repayShares: 0, withdrawCollateral: amount}));
    }

    /// @dev Anyone puts 1 wei of NVDA in `a`'s Morpho position: supplyCollateral(onBehalf) needs no authorization.
    function _seed(address a) internal {
        address seeder = makeAddr("seeder");
        deal(address(nvda()), seeder, 1);
        vm.startPrank(seeder);
        nvda().approve(address(d.morpho), 1);
        d.morpho.supplyCollateral(mp(), 1, a, "");
        vm.stopPrank();
    }

    function _snap() internal view returns (Snap memory s) {
        s.tUsdg = usdg().balanceOf(treasury);
        s.tNvda = nvda().balanceOf(treasury);
        s.uUsdg = usdg().balanceOf(user);
        s.uNvda = nvda().balanceOf(user);
    }

    /// @dev NVDA at the production 10 bps, a 3x position, and the oracle value of all its collateral.
    function _setupClose() internal returns (uint256 coll, uint256 debt, uint256 fairAll) {
        factory.setMarket(mp(), true, PROD_FEE); // FEE_DELAY 0 on the test factory: in force at once
        assertEq(factory.feeBps(_id()), PROD_FEE);
        openFirst(10e18, 30_000);
        coll = pos(NVDA, acct).collateral;
        debt = owed();
        (fairAll,) = factory.swapBounds(mp(), coll, true, 0, 0);
    }

    /// @dev Just enough NVDA to repay `debt` (plus 1%).
    function _debtPart(uint256 debt) internal returns (uint256) {
        return quoteIn(NVDA, address(nvda()), debt) * 10_100 / 10_000;
    }

    /// @dev The production UniversalRouter route of the PoCs: settle only `amountIn` of the prefunded input into the
    /// v4 swap, take the output to the account, then SWEEP the unsold input to `rest`.
    function _partialUr(address tokenIn, uint256 amountIn, address rest) internal view returns (Swap memory) {
        PoolKey memory pool = market(NVDA).poolKey;
        bool zeroForOne = Currency.unwrap(pool.currency0) == tokenIn;
        Currency cin = zeroForOne ? pool.currency0 : pool.currency1;
        Currency cout = zeroForOne ? pool.currency1 : pool.currency0;
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(cin, amountIn, false);
        params[1] = abi.encode(
            IV4Router.ExactInputSingleParams({
                poolKey: pool,
                zeroForOne: zeroForOne,
                amountIn: ActionConstants.OPEN_DELTA,
                amountOutMinimum: 0,
                minHopPriceX36: 0,
                hookData: ""
            })
        );
        params[2] = abi.encode(cout, acct, uint256(ActionConstants.OPEN_DELTA));
        bytes[] memory inputs = new bytes[](2);
        inputs[0] = abi.encode(
            abi.encodePacked(uint8(Actions.SETTLE), uint8(Actions.SWAP_EXACT_IN_SINGLE), uint8(Actions.TAKE)), params
        );
        inputs[1] = abi.encode(tokenIn, rest, uint256(0));
        return Swap({
            target: d.uniswap.universalRouter,
            spender: address(0),
            prefund: true,
            data: abi.encodeWithSignature(
                "execute(bytes,bytes[],uint256)",
                abi.encodePacked(uint8(Commands.V4_SWAP), uint8(Commands.SWEEP)),
                inputs,
                vm.getBlockTimestamp() + DEADLINE
            )
        });
    }

    /// @dev H05's aggregator-style sale: the account approves all it withdrew, the route pulls only `amountIn`.
    function _aggSell(uint256 amountIn) internal view returns (Swap memory) {
        return Swap({
            target: address(aggregator),
            spender: address(aggregator),
            prefund: false,
            data: abi.encodeCall(
                MockAggregator.swap, (d.uniswap.universalRouter, market(NVDA).poolKey, address(nvda()), amountIn, acct)
            )
        });
    }

    function _fullClose(uint256 minOut, uint16 tol, Swap memory s)
        internal
        view
        returns (SkateAccount.ReduceParams memory)
    {
        return SkateAccount.ReduceParams({
            market: mp(),
            repayShares: type(uint256).max,
            collateralToSell: type(uint256).max,
            minLoanOut: minOut,
            maxOracleDeviationBps: tol,
            withdrawRest: false,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            swap: s
        });
    }

    function _assertClosed() internal view {
        assertEq(pos(NVDA, acct).collateral, 0, "position emptied");
        assertEq(pos(NVDA, acct).borrowShares, 0, "debt repaid");
        assertEq(nvda().balanceOf(acct), 0, "no NVDA left behind");
        assertEq(usdg().balanceOf(acct), 0, "no USDG left behind");
    }

    function _oracleDown() internal {
        vm.mockCallRevert(mp().oracle, abi.encodeWithSelector(IOracle.price.selector), bytes("feed down"));
    }

    function _oracleZero() internal {
        vm.mockCall(mp().oracle, abi.encodeWithSelector(IOracle.price.selector), abi.encode(uint256(0)));
    }

    /* A:F-02: a market's first fee waits FEE_DELAY like any increase */

    // A:F-02 (V01FirstFee A, H01FirstFee, F02FirstFee A): the first setMarket(mp, true, 100) is scheduled, so a
    // Morpho-seeded collateral-only position withdrawn in the same block pays nothing.
    function test_AF02_firstFeeScheduled_seededWithdrawPaysZero() public {
        _useFactory(1 days);
        (,,,, bool known) = factory.marketConfig(_id());
        assertFalse(known, "NVDA never configured here");

        // Control: with no position, a collateral-only open on the unconfigured market is refused.
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.MarketNotListed.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (_collOnly(mp(), DEPOSIT))));

        // A third party's 1-wei seed lets the owner's collateral in (the PoCs' premise, unchanged in v9).
        _seed(acct);
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (_collOnly(mp(), DEPOSIT))));
        assertEq(pos(NVDA, acct).collateral, DEPOSIT + 1);

        // The first configuration at the max fee: scheduled FEE_DELAY ahead, with the notice event.
        factory.setGuard(mp(), testGuard(mp(), 1e6), market(NVDA).poolKey);
        uint256 t = vm.getBlockTimestamp();
        vm.expectEmit(true, false, false, true, address(factory));
        emit SkateAccountFactory.FeeScheduled(_id(), 100, t + 1 days);
        factory.setMarket(mp(), true, 100);
        (, uint16 cFee, uint16 nextFee, uint40 nextFrom, bool knownAfter) = factory.marketConfig(_id());
        assertTrue(knownAfter);
        assertEq(cFee, 0, "not written directly");
        assertEq(nextFee, 100);
        assertEq(uint256(nextFrom), t + 1 days, "scheduled FEE_DELAY ahead");
        assertEq(factory.feeBps(_id()), 0, "not in force in the same block");

        // The owner's full withdrawal in the same block pays nothing.
        Snap memory a = _snap();
        _withdraw(mp(), type(uint256).max);
        Snap memory b = _snap();
        assertEq(b.tNvda - a.tNvda, 0, "no fee inside the notice window");
        assertEq(b.uNvda - a.uNvda, DEPOSIT + 1, "the owner got everything");
        assertEq(pos(NVDA, acct).collateral, 0);
    }

    // A:F-02 (F02FirstFee C): the same first fee is charged once FEE_DELAY has passed, and not a second earlier.
    function test_AF02_firstFeeAppliesAfterDelay() public {
        _useFactory(1 days);
        _seed(acct);
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (_collOnly(mp(), DEPOSIT))));
        factory.setGuard(mp(), testGuard(mp(), 1e6), market(NVDA).poolKey);
        uint256 t = vm.getBlockTimestamp();
        factory.setMarket(mp(), true, 100);

        uint256 t0 = nvda().balanceOf(treasury);
        _withdraw(mp(), 2e18);
        vm.warp(t + 1 days - 1);
        _withdraw(mp(), 2e18);
        assertEq(nvda().balanceOf(treasury), t0, "nothing until the delay is over");

        vm.warp(t + 1 days);
        assertEq(factory.feeBps(_id()), 100);
        uint256 rest = pos(NVDA, acct).collateral;
        uint256 u0 = nvda().balanceOf(user);
        _withdraw(mp(), type(uint256).max);
        assertEq(nvda().balanceOf(treasury) - t0, _fee(rest, 100), "100 bps after FEE_DELAY");
        assertEq(nvda().balanceOf(user) - u0, rest - _fee(rest, 100));
    }

    // A:F-02 (F02FirstFee D, the launch path): configured unlisted at its fee, listed before the delay keeps the date,
    // and once the delay is over an open pays that fee.
    function test_AF02_unlistedThenListedOpensAtFee() public {
        _useFactory(1 days);
        factory.setGuard(mp(), testGuard(mp(), 1e6), market(NVDA).poolKey);
        uint256 t = vm.getBlockTimestamp();
        vm.expectEmit(true, false, false, true, address(factory));
        emit SkateAccountFactory.FeeScheduled(_id(), 100, t + 1 days);
        factory.setMarket(mp(), false, 100);
        assertEq(factory.feeBps(_id()), 0);
        assertFalse(factory.isListed(_id()));

        vm.warp(t + 12 hours);
        factory.setMarket(mp(), true, 100);
        (,,, uint40 nextFrom,) = factory.marketConfig(_id());
        assertEq(uint256(nextFrom), t + 1 days, "listing keeps the date");
        assertEq(factory.feeBps(_id()), 0);

        vm.warp(t + 1 days);
        assertEq(factory.feeBps(_id()), 100);
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        p.minCollateralOut = p.minCollateralOut * 98 / 100; // room for the 1% fee
        uint256 t0 = usdg().balanceOf(treasury);
        vm.expectEmit(true, true, false, true, acct);
        emit SkateAccountCore.FeeCharged(_id(), address(d.usdg), _fee(p.borrowAssets, 100));
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        assertEq(usdg().balanceOf(treasury) - t0, _fee(p.borrowAssets, 100), "opens at its fee");
    }

    /* A:F-06 / B:I-14: an unpriced sale pays its fee in collateral, on all of it, before the route */

    // A:F-06 / B:I-14 (V08FeeOracle outage_oracleReverts, F06FeeOracle unpatched_outageRevert): a UR route that sells
    // part and sweeps the rest back no longer lets the unsold equity out fee-free.
    function test_AF06_oracleReverts_feeInCollateralOnAll() public {
        (uint256 coll, uint256 debt,) = _setupClose();
        uint256 part = _debtPart(debt);
        _oracleDown();
        (uint256 fairNow,) = factory.swapBounds(mp(), coll, true, 0, 0);
        assertEq(fairNow, 0, "the sale can't be priced");
        uint256 cut = _fee(coll, PROD_FEE);
        Snap memory a = _snap();
        vm.expectEmit(true, true, false, true, acct);
        emit SkateAccountCore.FeeCharged(_id(), address(nvda()), cut);
        vm.prank(user);
        account().reduce(_fullClose(debt, 0, _partialUr(address(nvda()), part, acct)));
        Snap memory b = _snap();
        _assertClosed();
        assertEq(b.tNvda - a.tNvda, cut, "feeBps of everything withdrawn, in collateral");
        assertEq(b.tUsdg - a.tUsdg, 0, "no loan-token fee");
        assertEq(b.uNvda - a.uNvda, coll - cut - part, "the unsold rest reaches the owner after the fee");
    }

    // A:F-06 / B:I-14 (V08FeeOracle outage_oracleZero, F06FeeOracle unpatched_outageZero): an oracle pricing 0 is
    // treated the same.
    function test_AF06_oracleZero_feeInCollateralOnAll() public {
        (uint256 coll, uint256 debt,) = _setupClose();
        uint256 part = _debtPart(debt);
        _oracleZero();
        uint256 cut = _fee(coll, PROD_FEE);
        Snap memory a = _snap();
        vm.prank(user);
        account().reduce(_fullClose(debt, 0, _partialUr(address(nvda()), part, acct)));
        Snap memory b = _snap();
        _assertClosed();
        assertEq(b.tNvda - a.tNvda, cut);
        assertEq(b.tUsdg - a.tUsdg, 0);
        assertEq(b.uNvda - a.uNvda, coll - cut - part);
    }

    // A:F-06 (F06FeeOracle patched_outage_sweepStraightToOwner): a route that sweeps the unsold rest straight to the
    // owner, never through the account, still can't skip the fee: it was taken before the route ran.
    function test_AF06_sweepStraightToOwner_feeTakenFirst() public {
        (uint256 coll, uint256 debt,) = _setupClose();
        uint256 part = _debtPart(debt);
        _oracleDown();
        uint256 cut = _fee(coll, PROD_FEE);
        Snap memory a = _snap();
        vm.prank(user);
        account().reduce(_fullClose(debt, 0, _partialUr(address(nvda()), part, user)));
        Snap memory b = _snap();
        _assertClosed();
        assertEq(b.tNvda - a.tNvda, cut);
        assertEq(b.tUsdg - a.tUsdg, 0);
        assertEq(b.uNvda - a.uNvda, coll - cut - part);
    }

    // A:F-06 (H05FeeOracleDown oracleReverts/oracleZero): an aggregator that pulls only what repays the debt leaves the
    // rest in the account, which goes back to the owner after the fee.
    function test_AF06_aggregatorLeavesUnsold_feeOnAll() public {
        (uint256 coll, uint256 debt,) = _setupClose();
        uint256 part = _debtPart(debt);
        _oracleDown();
        uint256 cut = _fee(coll, PROD_FEE);
        Snap memory a = _snap();
        vm.prank(user);
        account().reduce(_fullClose(debt, 0, _aggSell(part)));
        Snap memory b = _snap();
        _assertClosed();
        assertEq(b.tNvda - a.tNvda, cut);
        assertEq(b.tUsdg - a.tUsdg, 0);
        assertEq(b.uNvda - a.uNvda, coll - cut - part);
    }

    // A:F-06 (V08/F06/H05 controls, oracle up): the same partial route still pays max(received, fair) in USDG and
    // nothing in collateral.
    function test_AF06_oracleUp_floorUnchanged() public {
        (uint256 coll,, uint256 fairAll) = _setupClose();
        uint256 part = coll * 85 / 100;
        Snap memory a = _snap();
        vm.recordLogs();
        vm.prank(user);
        account().reduce(_fullClose(0, 2_000, _partialUr(address(nvda()), part, acct)));
        (uint256 sold, uint256 received) = _reducedEvent();
        Snap memory b = _snap();
        _assertClosed();
        assertEq(sold, coll);
        assertGt(fairAll, received, "the floor binds");
        assertEq(b.tUsdg - a.tUsdg, _fee(fairAll, PROD_FEE), "fee on the oracle value of all that left");
        assertEq(b.tNvda - a.tNvda, 0, "no collateral fee while the oracle prices");
        assertEq(b.uNvda - a.uNvda, coll - part, "the unsold collateral back to the owner");
    }

    /// @dev (collateralSold, loanReceived) from the Reduced event in the recorded logs.
    function _reducedEvent() internal returns (uint256 sold, uint256 received) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == acct && logs[i].topics[0] == SkateAccountCore.Reduced.selector) {
                (,, sold, received) = abi.decode(logs[i].data, (uint256, uint256, uint256, uint256));
            }
        }
    }

    // A:F-06 (V08 outage_withdrawRest, H05 withdrawRestStillPays): the honest exit in the same outage, selling what
    // repays and withdrawing the rest, pays feeBps of both parts in collateral and no loan-token fee.
    function test_AF06_outageWithdrawRest_feeOnBothParts() public {
        (uint256 coll, uint256 debt,) = _setupClose();
        uint256 part = _debtPart(debt);
        _oracleDown();
        SkateAccount.ReduceParams memory p = _fullClose(debt, 0, urSwap(address(nvda())));
        p.collateralToSell = part;
        p.withdrawRest = true;
        Snap memory a = _snap();
        vm.prank(user);
        account().reduce(p);
        Snap memory b = _snap();
        _assertClosed();
        uint256 fees = _fee(part, PROD_FEE) + _fee(coll - part, PROD_FEE);
        assertEq(b.tNvda - a.tNvda, fees);
        assertEq(b.tUsdg - a.tUsdg, 0);
        assertEq(b.uNvda - a.uNvda, coll - part - _fee(coll - part, PROD_FEE));
    }

    // A:F-06 (H05 withdrawRestStillPays, re-run on v9): in an outage the route is handed the collateral sold less the
    // fee, so an exact-amount route sized for all of it reverts (fails closed); one sized for the rest goes through.
    function test_AF06_outageRouteGetsSoldLessFee() public {
        (uint256 coll, uint256 debt,) = _setupClose();
        uint256 part = _debtPart(debt);
        uint256 cut = _fee(part, PROD_FEE);
        _oracleDown();
        SkateAccount.ReduceParams memory p = _fullClose(debt, 0, _aggSell(part));
        p.collateralToSell = part;
        p.withdrawRest = true;
        vm.prank(user);
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(aggregator), part - cut, part)
        );
        account().reduce(p);

        p.swap = _aggSell(part - cut);
        Snap memory a = _snap();
        vm.prank(user);
        account().reduce(p);
        Snap memory b = _snap();
        _assertClosed();
        assertEq(b.tNvda - a.tNvda, cut + _fee(coll - part, PROD_FEE), "feeBps of both parts, in collateral");
        assertEq(b.tUsdg - a.tUsdg, 0);
    }

    // A:F-06: a fee recipient that can't receive the collateral (frozen) waives the cut, which goes back to the owner;
    // the close still goes through.
    function test_AF06_frozenRecipientWaivesCutToOwner() public {
        (uint256 coll, uint256 debt,) = _setupClose();
        uint256 part = _debtPart(debt);
        _oracleDown();
        vm.mockCallRevert(address(nvda()), abi.encodeWithSelector(IERC20.transfer.selector, treasury), "frozen");
        uint256 cut = _fee(coll, PROD_FEE);
        Snap memory a = _snap();
        vm.expectEmit(true, true, false, true, acct);
        emit SkateAccountCore.FeeWaived(_id(), address(nvda()), cut);
        vm.prank(user);
        account().reduce(_fullClose(debt, 0, _partialUr(address(nvda()), part, acct)));
        Snap memory b = _snap();
        _assertClosed();
        assertEq(b.tNvda - a.tNvda, 0);
        assertEq(b.tUsdg - a.tUsdg, 0);
        assertEq(b.uNvda - a.uNvda, coll - part, "the waived cut came back with the rest");
    }

    /* B:L-25 / A:H590: fees round up */

    function _cbBtcDeposit(uint256 amount) internal returns (MarketParams memory m, IERC20 btc) {
        m = market(CBBTC).params;
        btc = IERC20(address(market(CBBTC).token));
        factory.setMarket(m, true, PROD_FEE);
        deal(address(btc), user, amount);
        vm.prank(user);
        btc.approve(acct, type(uint256).max);
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (_collOnly(m, amount))));
    }

    // B:L-25 / A:H590 (MathFeeDelayWrap test_fee_rounds_to_zero_under_threshold, VerifyH593ZeroPrice
    // test_L25_dustWithdrawalPaysNoFee): 999 sats of cbBTC at 10 bps pay 1, so splitting a withdrawal into dust no
    // longer dodges the fee.
    function test_BL25_dustWithdrawalPaysOne() public {
        (MarketParams memory m, IERC20 btc) = _cbBtcDeposit(1e6);
        uint256 t0 = btc.balanceOf(treasury);
        uint256 u0 = btc.balanceOf(user);
        for (uint256 i; i < 3; ++i) {
            _withdraw(m, 999);
        }
        assertEq(btc.balanceOf(treasury) - t0, 3, "1 sat on each 999");
        assertEq(btc.balanceOf(user) - u0, 3 * 998);
        _withdraw(m, 1_001);
        assertEq(btc.balanceOf(treasury) - t0, 5, "1,001 sats pay 2");
    }

    // B:L-25: a 1-wei withdraw-only repay still works when the rounded-up fee is all of it (nothing left to send).
    function test_BL25_oneWeiWithdrawStillWorks() public {
        (MarketParams memory m, IERC20 btc) = _cbBtcDeposit(1e6);
        uint256 t0 = btc.balanceOf(treasury);
        uint256 u0 = btc.balanceOf(user);
        vm.expectEmit(true, true, false, true, acct);
        emit SkateAccountCore.FeeCharged(market(CBBTC).id, address(btc), 1);
        _withdraw(m, 1);
        assertEq(btc.balanceOf(treasury) - t0, 1);
        assertEq(btc.balanceOf(user), u0, "the rest after the fee is zero");
        assertEq(pos(CBBTC, acct).collateral, 1e6 - 1);
    }

    // B:L-25: a buy's fee rounds up too (checkBuy): 1,999 units at 5 bps pay 1.
    function test_BL25_buyFeeRoundsUp() public view {
        (, uint256 fee) = factory.checkBuy(mp(), 1_999, DEV_BPS, 0, 100, 0);
        assertEq(fee, 1);
        (, fee) = factory.checkBuy(mp(), 20_000, DEV_BPS, 0, 100, 0);
        assertEq(fee, 10, "exact amounts are unchanged");
    }

    /* B:I-4 / A:H582: fee and successor delays are bounded at construction */

    function _factoryWith(uint256 successorDelay, uint256 feeDelay) internal returns (SkateAccountFactory) {
        return new SkateAccountFactory(
            d.morpho, address(this), treasury, plFactory, successorDelay, feeDelay, d.uniswap.poolManager, movesImpl
        );
    }

    // B:I-4 / A:H582: delays above 30 days are refused, so a scheduled date can't overflow uint40.
    function test_BI4_constructorRefusesDelaysOverThirtyDays() public {
        vm.expectRevert(SkateAccountFactory.BadDelay.selector);
        _factoryWith(0, 30 days + 1);
        vm.expectRevert(SkateAccountFactory.BadDelay.selector);
        _factoryWith(30 days + 1, 0);
        SkateAccountFactory f = _factoryWith(30 days, 30 days);
        assertEq(f.FEE_DELAY(), 30 days);
        assertEq(f.SUCCESSOR_DELAY(), 30 days);
    }

    // B:I-4 / A:H582 (MathFeeDelayWrap test_huge_delay_wraps_and_applies_at_once): the delay that wrapped nextFeeFrom
    // to 1 is refused; the longest one allowed schedules exactly FEE_DELAY ahead.
    function test_BI4_hugeDelayCantWrap() public {
        uint256 wrap = (uint256(1) << 40) - vm.getBlockTimestamp() + 1;
        vm.expectRevert(SkateAccountFactory.BadDelay.selector);
        _factoryWith(1 hours, wrap);

        SkateAccountFactory f = _factoryWith(1 hours, 30 days);
        f.setGuard(mp(), testGuard(mp(), 1e6), market(NVDA).poolKey);
        uint256 t = vm.getBlockTimestamp();
        f.setMarket(mp(), true, 100);
        (,,, uint40 from,) = f.marketConfig(_id());
        assertEq(uint256(from), t + 30 days, "no wrap");
        vm.warp(t + 30 days - 1);
        assertEq(f.feeBps(_id()), 0);
        vm.warp(t + 30 days);
        assertEq(f.feeBps(_id()), 100);
    }

    // B:I-4: on Robinhood Chain mainnet (4663) both delays must be at least 7 days.
    function test_BI4_mainnetNeedsSevenDays() public {
        vm.chainId(4663);
        vm.expectRevert(SkateAccountFactory.BadDelay.selector);
        _factoryWith(0, 0);
        vm.expectRevert(SkateAccountFactory.BadDelay.selector);
        _factoryWith(7 days, 7 days - 1);
        vm.expectRevert(SkateAccountFactory.BadDelay.selector);
        _factoryWith(7 days - 1, 7 days);
        SkateAccountFactory f = _factoryWith(7 days, 7 days);
        assertEq(f.FEE_DELAY(), 7 days);
        // Elsewhere (the testnet's 1 hour) short delays stay allowed.
        vm.chainId(46630);
        _factoryWith(1 hours, 1 hours);
    }

    /* B:L-26: _tryTransfer fails closed without reverting, and copies one word at most */

    function _harness() internal returns (V9TryTransferHarness) {
        return new V9TryTransferHarness();
    }

    // B:L-26 (AsmTryTransfer test_codelessTokenReportsSuccess, AsmVerifyBomb): a token with no code isn't "paid".
    function test_BL26_codelessTokenIsNotPaid() public {
        V9TryTransferHarness h = _harness();
        assertFalse(h.tryTransfer(IERC20(address(0xC0DE)), address(0xBEEF), 1e6));
    }

    // B:L-26 (AsmTryTransfer test_nonBoolWordRevertsInsteadOfFalse, test_shortReturnReverts): a non-bool word or 1..31
    // bytes is a failed transfer, not a revert; true, and no data from a token with code, are success.
    function test_BL26_oddReturnsFailWithoutReverting() public {
        V9TryTransferHarness h = _harness();
        V9OddReturnToken odd = new V9OddReturnToken(address(0xBEEF));
        assertFalse(h.tryTransfer(IERC20(address(odd)), address(0xBEEF), 1e6), "word 2");
        assertTrue(h.tryTransfer(IERC20(address(odd)), address(0xCAFE), 1e6), "word 1");
        assertFalse(h.tryTransfer(IERC20(address(new V9SizedReturnToken(1))), address(0xBEEF), 1), "1 byte");
        assertFalse(h.tryTransfer(IERC20(address(new V9SizedReturnToken(31))), address(0xBEEF), 1), "31 bytes");
        assertTrue(h.tryTransfer(IERC20(address(new V9SizedReturnToken(32))), address(0xBEEF), 1), "true");
        assertTrue(h.tryTransfer(IERC20(address(new V9NoReturnToken())), address(0xBEEF), 1), "no data, has code");
    }

    // B:L-26 (AsmTryTransfer test_returnBombCost, AsmVerifyBomb test_copyShareOfBomb): a 200,000-byte answer costs
    // _tryTransfer no more than a call that copies one word (v8 copied it all: 237,312 gas against 122,577).
    function test_BL26_returnBombNotCopied() public {
        V9TryTransferHarness h = _harness();
        V9BoundedCaller bounded = new V9BoundedCaller();
        V9SizedReturnToken big = new V9SizedReturnToken(200_000);
        uint256 g0 = gasleft();
        h.tryTransfer(IERC20(address(big)), address(0xBEEF), 1);
        uint256 v9Gas = g0 - gasleft();
        g0 = gasleft();
        bounded.tryTransfer(IERC20(address(big)), address(0xBEEF), 1);
        uint256 boundedGas = g0 - gasleft();
        emit log_named_uint("gas, v9 _tryTransfer, 200,000-byte return", v9Gas);
        emit log_named_uint("gas, one-word bounded call", boundedGas);
        assertLe(v9Gas, boundedGas + 5_000, "no copy of the return data");
    }

    // B:L-26 (end to end): an open whose fee transfer answers a non-bool word waives the fee instead of reverting.
    function test_BL26_nonBoolFeeAnswerWaivesFee() public {
        vm.mockCall(
            address(d.usdg), abi.encodeWithSelector(IERC20.transfer.selector, treasury), abi.encode(uint256(2))
        );
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        uint256 fee = _fee(p.borrowAssets, FEE_BPS);
        uint256 u0 = usdg().balanceOf(user);
        vm.expectEmit(true, true, false, true, acct);
        emit SkateAccountCore.FeeWaived(_id(), address(d.usdg), fee);
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        assertEq(usdg().balanceOf(treasury), 0);
        assertEq(usdg().balanceOf(user) - u0, fee, "the waived fee went back to the owner");
        assertGt(pos(NVDA, acct).collateral, 10e18, "opened");
    }

    // B:L-26 (end to end): a 1-byte answer to the fee transfer is waived the same way.
    function test_BL26_shortFeeAnswerWaivesFee() public {
        vm.mockCall(address(d.usdg), abi.encodeWithSelector(IERC20.transfer.selector, treasury), hex"01");
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        uint256 fee = _fee(p.borrowAssets, FEE_BPS);
        vm.expectEmit(true, true, false, true, acct);
        emit SkateAccountCore.FeeWaived(_id(), address(d.usdg), fee);
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        assertEq(usdg().balanceOf(treasury), 0);
        assertGt(pos(NVDA, acct).collateral, 10e18, "opened");
    }

    /* B:L-27: OrderEnded reports what was actually refunded */

    // B:L-27 (ERC20TokenEdges test_ERC20_1): a refund the frozen owner can't receive reports 0, and the deposit, no
    // longer reserved, comes back with a sweep.
    function test_BL27_failedRefundReportsZero() public {
        _place();
        assertEq(account().reserved(address(d.usdg)), 30_000e6);
        uint256 u0 = usdg().balanceOf(user);
        vm.mockCallRevert(address(d.usdg), abi.encodeWithSelector(IERC20.transfer.selector, user), "frozen");
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(_id(), 3, 0);
        vm.prank(user);
        account().cancelOrder(_id());
        assertEq(usdg().balanceOf(user), u0, "the owner got nothing");
        assertEq(usdg().balanceOf(acct), 30_000e6, "the deposit is still here");
        assertEq(account().reserved(address(d.usdg)), 0, "free balance now");

        vm.clearMockedCalls();
        vm.prank(user);
        account().sweep(usdg());
        assertEq(usdg().balanceOf(user) - u0, 30_000e6);
        assertEq(usdg().balanceOf(acct), 0);
    }

    // B:L-27 / B:L-26: a refund answered with `false` (no revert) also reports 0.
    function test_BL27_falseRefundReportsZero() public {
        _place();
        vm.mockCall(address(d.usdg), abi.encodeWithSelector(IERC20.transfer.selector, user), abi.encode(false));
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(_id(), 3, 0);
        vm.prank(user);
        account().cancelOrder(_id());
        assertEq(usdg().balanceOf(acct), 30_000e6);
    }

    // B:L-27 positive control: a delivered refund reports its amount.
    function test_BL27_deliveredRefundReportsAmount() public {
        _place();
        uint256 u0 = usdg().balanceOf(user);
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.OrderEnded(_id(), 3, 30_000e6);
        vm.prank(user);
        account().cancelOrder(_id());
        assertEq(usdg().balanceOf(user) - u0, 30_000e6);
    }

    /* A:H589: exits carry no fee cap; the delay is what protects them (unchanged by design) */

    // A:H589 (VerifyH589RepayFee): a scheduled increase reaches a repay-with-withdrawal only once FEE_DELAY is over;
    // until then it pays the fee in force when it was built.
    function test_AH589_increaseReachesRepayOnlyAfterDelay() public {
        _useFactory(1 hours);
        factory.setGuard(mp(), testGuard(mp(), 1e6), market(NVDA).poolKey);
        factory.setMarket(mp(), true, PROD_FEE);
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        assertEq(factory.feeBps(_id()), PROD_FEE);
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (_collOnly(mp(), DEPOSIT))));

        uint256 t = vm.getBlockTimestamp();
        factory.setMarket(mp(), true, 100);
        uint256 t0 = nvda().balanceOf(treasury);
        _withdraw(mp(), 1e18);
        assertEq(nvda().balanceOf(treasury) - t0, 1e15, "10 bps in the same block");
        vm.warp(t + 1 hours - 1);
        _withdraw(mp(), 1e18);
        assertEq(nvda().balanceOf(treasury) - t0, 2e15, "10 bps a second before the delay ends");
        vm.warp(t + 1 hours);
        _withdraw(mp(), 1e18);
        assertEq(nvda().balanceOf(treasury) - t0, 2e15 + 1e16, "100 bps once it's over");
    }
}
