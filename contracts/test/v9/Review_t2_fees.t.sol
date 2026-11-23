// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {IMorpho, MarketParams, Id} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";

import {SkateAccount, ISkateAccountFactory, Swap} from "../../src/SkateAccount.sol";
import {SkateAccountCore} from "../../src/SkateAccountCore.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {SkateVaultRouter} from "../../src/SkateVaultRouter.sol";
import {SkateMockSparkVault} from "../../src/mocks/SkateMockSparkVault.sol";
import {SkateAccountV5Base} from "../SkateAccountV5.t.sol";
import {SkateTestBase} from "../SkateLeverage.t.sol";

/// @dev v9's _tryTransfer, exposed.
contract V9ReviewTryHarness is SkateAccountCore {
    // v12: _tryTransfer lives in SkateAccountCore, which SkateAccount and its moves module share.
    constructor() SkateAccountCore(IMorpho(address(0x1111))) {}

    function _factory() internal pure override returns (ISkateAccountFactory) {
        return ISkateAccountFactory(address(0x2222));
    }

    function tryTransfer(IERC20 token, address to, uint256 amount) external returns (bool) {
        return _tryTransfer(token, to, amount);
    }
}

/// @dev Reverts with the word 1 (looks like `true` but the call failed).
contract V9ReviewRevertTrueToken {
    fallback() external {
        assembly {
            mstore(0, 1)
            revert(0, 32)
        }
    }
}

/// @dev Returns 64 bytes whose first word is 1 (OpenZeppelin's _callOptionalReturnBool accepts it).
contract V9ReviewLongTrueToken {
    fallback() external {
        assembly {
            mstore(0, 1)
            mstore(32, 7)
            return(0, 64)
        }
    }
}

/// @dev Returns the word 257 (low byte 1, a dirty higher byte).
contract V9ReviewDirtyTrueToken {
    fallback() external {
        assembly {
            mstore(0, 257)
            return(0, 32)
        }
    }
}

/// @dev Adversarial review of the fee items (A:F-02, A:F-06 / B:I-14, B:L-25, B:L-26, B:L-27) on NVDA.
contract V9ReviewFeesTest is SkateAccountV5Base {
    function _noLogFrom(Vm.Log[] memory logs, address who) internal pure returns (bool) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == who) return false;
        }
        return true;
    }

    // B:L-27 (review fix): a sweep to a frozen owner reports the held refund (RefundHeld) instead of dropping it
    // silently; the balance stays for a later sweep.
    function test_review_BL27_failedSweepRefundIsReported() public {
        factory.createAccount(user);
        deal(address(d.usdg), acct, 123e6);
        vm.mockCallRevert(address(d.usdg), abi.encodeWithSelector(IERC20.transfer.selector, user), "frozen");
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.RefundHeld(address(d.usdg), 123e6);
        vm.prank(user);
        account().sweep(usdg());
        assertEq(usdg().balanceOf(acct), 123e6, "still held");
    }

    // B:L-27 (review fix, related event gaps): switching trims off records the choice (TrimsChosen) even where no
    // trimmer is set, and the factory's order listing emits HasOrdersSet.
    function test_review_BL27_trimsChoiceAndOrderListingEmit() public {
        factory.createAccount(user);
        vm.expectEmit(true, false, false, true, acct);
        emit SkateAccountCore.TrimsChosen(_id(), false);
        vm.prank(user);
        account().setTrims(mp(), false);
        assertTrue(account().trimsOff(_id()));

        _place();
        assertEq(factory.ordersCount(), 1);
        vm.expectEmit(true, false, false, true, address(factory));
        emit SkateAccountFactory.HasOrdersSet(acct, false);
        vm.prank(user);
        account().cancelOrder(_id());
        assertEq(factory.ordersCount(), 0);
    }

    // A:F-02 variant: a guardian delist and an owner relist at the same fee keep the first fee's date; a different
    // raise restarts the clock (the replaced 100 never applies); a decrease applies at once and a re-raise waits again.
    function test_review_AF02_delistRelistAndReraiseNeverEarlier() public {
        SkateAccountFactory f =
            new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 0, 1 days, d.uniswap.poolManager, movesModule(d.morpho));
        address guardian = makeAddr("guardian");
        f.setGuardian(guardian);
        f.setGuard(mp(), testGuard(mp(), 1e6), market(NVDA).poolKey);
        Id id = _id();
        uint256 t = vm.getBlockTimestamp();
        f.setMarket(mp(), true, 100);

        vm.warp(t + 1 hours);
        vm.prank(guardian);
        f.delist(mp());
        vm.warp(t + 2 hours);
        f.setMarket(mp(), true, 100);
        (,,, uint40 from,) = f.marketConfig(id);
        assertEq(uint256(from), t + 1 days, "relisting keeps the first date");
        assertEq(f.feeBps(id), 0);

        vm.warp(t + 3 hours);
        f.setMarket(mp(), true, 50);
        (, uint16 cur, uint16 next, uint40 from2,) = f.marketConfig(id);
        assertEq(cur, 0);
        assertEq(next, 50);
        assertEq(uint256(from2), t + 3 hours + 1 days, "a different raise restarts the clock");
        vm.warp(t + 1 days);
        assertEq(f.feeBps(id), 0, "the replaced 100 never applies");
        vm.warp(t + 3 hours + 1 days - 1);
        assertEq(f.feeBps(id), 0);
        vm.warp(t + 3 hours + 1 days);
        assertEq(f.feeBps(id), 50);

        f.setMarket(mp(), true, 20);
        assertEq(f.feeBps(id), 20, "a decrease applies at once");
        f.setMarket(mp(), true, 50);
        assertEq(f.feeBps(id), 20, "raising back waits again");
        vm.warp(vm.getBlockTimestamp() + 1 days);
        assertEq(f.feeBps(id), 50);
    }

    // B:L-26 variants: a revert carrying the word 1 is a failure, a dirty word (257) is a failure, and a 64-byte
    // answer whose first word is 1 is a success, as OpenZeppelin's _callOptionalReturnBool judges them.
    function test_review_BL26_revertedTrueFailsLongTruePasses() public {
        V9ReviewTryHarness h = new V9ReviewTryHarness();
        assertFalse(h.tryTransfer(IERC20(address(new V9ReviewRevertTrueToken())), address(0xBEEF), 1), "reverted true");
        assertFalse(h.tryTransfer(IERC20(address(new V9ReviewDirtyTrueToken())), address(0xBEEF), 1), "word 257");
        assertTrue(h.tryTransfer(IERC20(address(new V9ReviewLongTrueToken())), address(0xBEEF), 1), "64-byte true");
    }
}

/// @dev Review on the spUSDG vault market (Earn, 1 bp), where routes go through SkateVaultRouter with an exact amount.
contract V9ReviewVaultFeeSizingTest is SkateTestBase {
    using MorphoBalancesLib for IMorpho;

    SkateMockSparkVault internal vault;
    SkateVaultRouter internal router;
    uint256 internal sp;
    address internal acct;

    function setUp() public {
        vm.warp(1_790_000_000);
        _deploy();
        Deployment memory dm = d;
        addMarkets(dm, address(this), address(this), addedCollaterals());
        for (uint256 i = d.markets.length; i < dm.markets.length; ++i) {
            d.markets.push(dm.markets[i]);
        }
        sp = d.markets.length - 1;
        vault = SkateMockSparkVault(address(market(sp).token));
        assertEq(vault.symbol(), "spUSDG");
        router = dm.vaultRouter;
        acct = d.accountFactory.accountOf(user);

        vm.startPrank(user);
        d.usdg.faucet();
        d.usdg.faucet(); // 20,000 USDG
        d.usdg.approve(acct, type(uint256).max);
        vm.stopPrank();

        // The test deployment's FEE_DELAY (1 hour): let Earn's first fee come into force.
        vm.warp(vm.getBlockTimestamp() + d.accountFactory.FEE_DELAY());
        assertEq(d.accountFactory.feeBps(market(sp).id), EARN_FEE_BPS);
    }

    function _openCall(uint256 depositLoan, uint256 borrow, uint256 routeIn) internal view returns (bytes memory) {
        SkateAccount.OpenParams memory p = SkateAccount.OpenParams({
            market: market(sp).params,
            depositCollateral: 0,
            depositLoan: depositLoan,
            borrowAssets: borrow,
            minCollateralOut: vault.previewDeposit(routeIn) * 999 / 1000,
            maxOracleDeviationBps: 10,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            maxFeeBps: 100,
            maxLtv: 1e18,
            swap: Swap({
                target: address(router),
                spender: address(0),
                prefund: true,
                data: abi.encodeCall(SkateVaultRouter.deposit, (IERC4626(address(vault)), acct, routeIn, 1))
            })
        });
        return abi.encodeCall(SkateAccount.open, (p));
    }

    // B:L-25 (fix incomplete, SDK): the SDK and keeper still size a buy's route with the fee rounded down
    // (packages/sdk/src/plan.ts:46 tradeFee; routeIn = amountIn - tradeFee at plan.ts:287/307, chunks.ts:202/246,
    // nextChunkSwapIn chunks.ts:422), but v9's account rounds it up and prefunds one unit less. SkateVaultRouter needs
    // exactly routeIn, so every Earn open (and first chunk and fill) whose amount isn't a multiple of 10,000 units
    // reverts NotPaid. The control sized with the ceil goes through.
    function test_review_BL25_sdkFloorSizedVaultRouteReverts() public {
        uint256 depositLoan = 2_000e6 + 1;
        uint256 borrow = 8_000e6 + 2;
        uint256 amountIn = depositLoan + borrow;
        uint256 sdkRouteIn = amountIn - amountIn * EARN_FEE_BPS / 10_000; // the SDK's tradeFee (floor)
        uint256 sent = amountIn - (amountIn * EARN_FEE_BPS + 9_999) / 10_000; // what v9 prefunds (ceil)
        assertEq(sdkRouteIn, sent + 1);

        bytes memory call = _openCall(depositLoan, borrow, sdkRouteIn);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(SkateVaultRouter.NotPaid.selector, sent, sdkRouteIn));
        d.accountFactory.createAndCall(call);

        call = _openCall(depositLoan, borrow, sent);
        vm.prank(user);
        d.accountFactory.createAndCall(call);
        assertGt(pos(sp, acct).collateral, 0, "opened with the route sized on the ceil");
    }

    // A:F-06 variant (another route): in an outage, a vault-router close that redeems the whole balance it was sent
    // (type(uint256).max, as the SDK's accountReduceTx does for a full close) pays feeBps of all the shares in shares
    // and no USDG fee; one that names the shares withdrawn reverts NotPaid (fails closed).
    function test_review_AF06_vaultOutageClose() public {
        uint256 amountIn = 10_000e6;
        uint256 sent = amountIn - (amountIn * EARN_FEE_BPS + 9_999) / 10_000;
        bytes memory call = _openCall(2_000e6, 8_000e6, sent);
        vm.prank(user);
        d.accountFactory.createAndCall(call);
        uint256 shares = pos(sp, acct).collateral;
        uint256 debt = d.morpho.expectedBorrowAssets(market(sp).params, acct);

        vm.mockCallRevert(market(sp).params.oracle, abi.encodeWithSelector(IOracle.price.selector), bytes("down"));
        uint256 cut = (shares * EARN_FEE_BPS + 9_999) / 10_000;
        SkateAccount.ReduceParams memory r = SkateAccount.ReduceParams({
            market: market(sp).params,
            repayShares: type(uint256).max,
            collateralToSell: type(uint256).max,
            minLoanOut: debt,
            maxOracleDeviationBps: 10,
            withdrawRest: false,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            swap: Swap({
                target: address(router),
                spender: address(0),
                prefund: true,
                data: abi.encodeCall(SkateVaultRouter.redeem, (IERC4626(address(vault)), acct, shares, debt))
            })
        });
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(SkateVaultRouter.NotPaid.selector, shares - cut, shares));
        SkateAccount(acct).reduce(r);

        r.swap.data = abi.encodeCall(SkateVaultRouter.redeem, (IERC4626(address(vault)), acct, type(uint256).max, debt));
        address fr = d.accountFactory.feeRecipient();
        uint256 fs0 = vault.balanceOf(fr);
        uint256 fu0 = d.usdg.balanceOf(fr);
        vm.prank(user);
        SkateAccount(acct).reduce(r);
        assertEq(pos(sp, acct).collateral, 0);
        assertEq(pos(sp, acct).borrowShares, 0);
        assertEq(vault.balanceOf(fr) - fs0, cut, "feeBps of every share withdrawn, in shares");
        assertEq(d.usdg.balanceOf(fr) - fu0, 0, "no USDG fee");
        assertEq(vault.balanceOf(acct), 0);
        assertEq(d.usdg.balanceOf(acct), 0);
    }
}
