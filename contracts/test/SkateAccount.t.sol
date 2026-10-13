// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IMorpho, MarketParams, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";

import {SkateAccount, Swap} from "../src/SkateAccount.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";
import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";
import {SkateTestBase} from "./SkateLeverage.t.sol";
import {SkateBundles} from "./SkateBundles.sol";

/// @dev An aggregator-style router: pulls the input with transferFrom (the account approves it), routes it through
/// UniversalRouter, and pays the output to the recipient named in the calldata.
contract MockAggregator {
    function swap(address router, PoolKey calldata pool, address tokenIn, uint256 amountIn, address recipient)
        external
    {
        IERC20(tokenIn).transferFrom(msg.sender, router, amountIn);
        (bool ok, bytes memory ret) =
            router.call(SkateBundles.swapCalldata(pool, tokenIn, SkateBundles.Bounds(0, 0), recipient, block.timestamp));
        if (!ok) {
            assembly { revert(add(ret, 32), mload(ret)) }
        }
    }
}

/// @dev A router that takes the approved input and pays nothing back.
contract MockThief {
    function swap(address tokenIn, uint256 amountIn, address to) external {
        IERC20(tokenIn).transferFrom(msg.sender, to, amountIn);
    }
}

contract SkateAccountTest is SkateTestBase {
    using MorphoBalancesLib for IMorpho;

    SkateAccountFactory internal factory;
    address internal treasury = makeAddr("treasury");
    address internal acct;
    MockAggregator internal aggregator;

    uint16 internal constant FEE_BPS = 1_000;
    uint16 internal constant DEV_BPS = 150;

    function setUp() public {
        vm.warp(1_790_000_000);
        _deploy();
        factory = new SkateAccountFactory(d.morpho, address(this), treasury);
        for (uint256 i; i < d.markets.length; ++i) {
            factory.setMarket(market(i).params, true, FEE_BPS);
        }
        factory.setRouter(d.uniswap.universalRouter, true);
        aggregator = new MockAggregator();
        factory.setRouter(address(aggregator), true);
        factory.setSpender(address(aggregator), true);

        acct = factory.accountOf(user);
        vm.startPrank(user);
        market(NVDA).token.approve(acct, type(uint256).max);
        d.usdg.approve(acct, type(uint256).max);
        vm.stopPrank();
    }

    /* HELPERS */

    function mp() internal view returns (MarketParams memory) {
        return market(NVDA).params;
    }

    function urSwap(address tokenIn) internal view returns (Swap memory) {
        return Swap({
            target: d.uniswap.universalRouter,
            spender: address(0),
            prefund: true,
            data: SkateBundles.swapCalldata(
                market(NVDA).poolKey, tokenIn, SkateBundles.Bounds(0, 0), acct, block.timestamp
            )
        });
    }

    function openArgs(uint256 equity, uint256 leverageBps, Swap memory s)
        internal
        returns (SkateAccount.OpenParams memory p)
    {
        uint256 minOut = equity * (leverageBps - 10_000) / 10_000;
        uint256 borrowAssets = quoteIn(NVDA, address(d.usdg), minOut) * 10_050 / 10_000;
        p = SkateAccount.OpenParams({
            market: mp(),
            depositCollateral: equity,
            depositLoan: 0,
            borrowAssets: borrowAssets,
            minCollateralOut: minOut,
            maxOracleDeviationBps: DEV_BPS,
            deadline: block.timestamp + DEADLINE,
            swap: s
        });
    }

    /// @dev First trade: deploy the account and open in one transaction.
    function openFirst(uint256 equity, uint256 leverageBps) internal {
        SkateAccount.OpenParams memory p = openArgs(equity, leverageBps, urSwap(address(d.usdg)));
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    function owed() internal view returns (uint256) {
        return d.morpho.expectedBorrowAssets(mp(), acct);
    }

    function closeArgs(bool withdrawRest) internal returns (SkateAccount.ReduceParams memory p) {
        uint256 debt = owed();
        uint256 sell = quoteIn(NVDA, address(market(NVDA).token), debt) * 10_050 / 10_000;
        p = SkateAccount.ReduceParams({
            market: mp(),
            repayShares: type(uint256).max,
            collateralToSell: sell,
            minLoanOut: debt,
            maxOracleDeviationBps: DEV_BPS,
            withdrawRest: withdrawRest,
            deadline: block.timestamp + DEADLINE,
            swap: urSwap(address(market(NVDA).token))
        });
    }

    function account() internal view returns (SkateAccount) {
        return SkateAccount(acct);
    }

    /* OPEN AND CLOSE */

    function test_firstTrade_deploysAccountAndOpens3x() public {
        assertEq(acct.code.length, 0);
        openFirst(10e18, 30_000);

        assertEq(account().owner(), user);
        Position memory p = pos(NVDA, acct);
        assertGt(p.collateral, 30e18, "collateral >= 3x equity");
        assertLt(p.collateral, 30.2e18);
        assertEq(pos(NVDA, user).collateral, 0, "the wallet is not the borrower");
        assertEq(market(NVDA).token.balanceOf(user), 40e18);
        // Nothing stays in the account or the router.
        assertEq(market(NVDA).token.balanceOf(acct), 0);
        assertEq(d.usdg.balanceOf(acct), 0);
        assertEq(d.usdg.balanceOf(d.uniswap.universalRouter), 0);
        assertApproxEqRel(owed() * 1e18 / value(NVDA, p.collateral), 0.667e18, 0.01e18);
    }

    function test_close_sellsDebtAndReturnsTheRest() public {
        openFirst(10e18, 30_000);
        uint256 usdgBefore = d.usdg.balanceOf(user);
        uint256 nvdaBefore = market(NVDA).token.balanceOf(user);

        SkateAccount.ReduceParams memory p = closeArgs(true);
        vm.prank(user);
        account().reduce(p);

        Position memory after_ = pos(NVDA, acct);
        assertEq(after_.borrowShares, 0);
        assertEq(after_.collateral, 0);
        // The equity comes back as NVDA plus the sale's USDG surplus, less pool fees and impact.
        uint256 back =
            value(NVDA, market(NVDA).token.balanceOf(user) - nvdaBefore) + d.usdg.balanceOf(user) - usdgBefore;
        assertApproxEqRel(back, value(NVDA, 10e18), 0.01e18);
        assertGt(d.usdg.balanceOf(user), usdgBefore);
        assertEq(market(NVDA).token.balanceOf(acct), 0);
        assertEq(d.usdg.balanceOf(acct), 0);
    }

    function test_partialReduce_keepsPosition() public {
        openFirst(10e18, 30_000);
        uint256 half = d.morpho.position(market(NVDA).id, acct).borrowShares / 2;
        uint256 debtHalf = owed() / 2;
        SkateAccount.ReduceParams memory p = closeArgs(false);
        p.repayShares = half;
        p.collateralToSell = quoteIn(NVDA, address(market(NVDA).token), debtHalf) * 10_050 / 10_000;
        p.minLoanOut = debtHalf + 1;
        vm.prank(user);
        account().reduce(p);
        assertApproxEqRel(owed(), debtHalf, 0.001e18);
        assertGt(pos(NVDA, acct).collateral, 19e18);
    }

    function test_repayFromWallet_andWithdrawAll() public {
        openFirst(10e18, 30_000);
        uint256 debt = owed();
        deal(address(d.usdg), user, debt + 100e6);
        vm.prank(user);
        account()
            .repay(
                SkateAccount.RepayParams({
                    market: mp(),
                    pull: debt + 100e6,
                    repayShares: type(uint256).max,
                    withdrawCollateral: type(uint256).max
                })
            );
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertEq(pos(NVDA, acct).collateral, 0);
        assertGt(market(NVDA).token.balanceOf(user), 70e18);
    }

    /* AGGREGATOR-STYLE ROUTES */

    function test_open_throughApprovingRouter() public {
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        p.swap = Swap({
            target: address(aggregator),
            spender: address(aggregator),
            prefund: false,
            data: abi.encodeCall(
                MockAggregator.swap,
                (d.uniswap.universalRouter, market(NVDA).poolKey, address(d.usdg), p.borrowAssets, acct)
            )
        });
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        assertGt(pos(NVDA, acct).collateral, 30e18);
        assertEq(d.usdg.allowance(acct, address(aggregator)), 0, "approval reset after the swap");
    }

    function test_routeThatPaysSomeoneElse_reverts() public {
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        // A valid UniversalRouter swap, but its output goes to the attacker.
        p.swap.data = SkateBundles.swapCalldata(
            market(NVDA).poolKey, address(d.usdg), SkateBundles.Bounds(0, 0), attacker, block.timestamp
        );
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(SkateAccount.TooLittleReceived.selector, 0, p.minCollateralOut));
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    function test_unlistedRouter_reverts() public {
        MockThief thief = new MockThief();
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        p.swap = Swap({
            target: address(thief),
            spender: address(thief),
            prefund: false,
            data: abi.encodeCall(MockThief.swap, (address(d.usdg), p.borrowAssets, attacker))
        });
        vm.prank(user);
        vm.expectRevert(SkateAccount.RouterNotAllowed.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    function test_listedThief_stillCaughtByBalanceCheck() public {
        MockThief thief = new MockThief();
        factory.setRouter(address(thief), true);
        factory.setSpender(address(thief), true);
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        p.swap = Swap({
            target: address(thief),
            spender: address(thief),
            prefund: false,
            data: abi.encodeCall(MockThief.swap, (address(d.usdg), p.borrowAssets, attacker))
        });
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(SkateAccount.TooLittleReceived.selector, 0, p.minCollateralOut));
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    function test_unlistedSpender_reverts() public {
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        p.swap = Swap({
            target: address(aggregator),
            spender: makeAddr("someone"),
            prefund: false,
            data: abi.encodeCall(
                MockAggregator.swap,
                (d.uniswap.universalRouter, market(NVDA).poolKey, address(d.usdg), p.borrowAssets, acct)
            )
        });
        vm.prank(user);
        vm.expectRevert(SkateAccount.RouterNotAllowed.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    function test_tokenAsRouter_refusedEvenIfListed() public {
        factory.setRouter(address(d.usdg), true);
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        p.swap = Swap({
            target: address(d.usdg),
            spender: address(0),
            prefund: true,
            data: abi.encodeCall(IERC20.transfer, (attacker, 1))
        });
        vm.prank(user);
        vm.expectRevert(SkateAccount.RouterNotAllowed.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    function test_expiredAction_reverts() public {
        SkateAccount.OpenParams memory p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        vm.warp(p.deadline + 1);
        vm.prank(user);
        vm.expectRevert(SkateAccount.Expired.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    /* ORACLE FLOOR */

    function test_oracleFloor_catchesALooseMinimum() public {
        // The pool is pushed 5% above the oracle, and the caller's own minimum is far too loose.
        poolSwap(attacker, NVDA, address(d.usdg), 1_500_000e6);
        // 1.5x, so the deposit alone backs the borrow and only the floor stands in the way.
        SkateAccount.OpenParams memory p = openArgs(10e18, 15_000, urSwap(address(d.usdg)));
        p.borrowAssets = 5e18 * IOracle(market(NVDA).oracle).price() / 1e36; // oracle value of 5 NVDA
        p.minCollateralOut = 1;
        vm.prank(user);
        vm.expectPartialRevert(SkateAccount.TooLittleReceived.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    function test_oracleFloor_closeIntoACrashedPool_reverts() public {
        openFirst(10e18, 30_000);
        poolSwap(attacker, NVDA, address(market(NVDA).token), 8_000e18);
        SkateAccount.ReduceParams memory p = closeArgs(true);
        p.collateralToSell = type(uint256).max;
        p.minLoanOut = 0;
        vm.prank(user);
        vm.expectPartialRevert(SkateAccount.TooLittleReceived.selector);
        account().reduce(p);
    }

    /* FEE */

    function test_fee_isTenPercentOfInterest() public {
        openFirst(10e18, 30_000);
        uint256 debt0 = owed();
        vm.warp(block.timestamp + 30 days);
        uint256 interest = owed() - debt0;
        assertGt(interest, 0);

        account().chargeFee(mp()); // anyone, e.g. the keeper
        assertApproxEqAbs(d.usdg.balanceOf(treasury), interest * FEE_BPS / 10_000, 2);
        assertEq(account().pendingFee(market(NVDA).id), 0);
        // Collected as debt: the position now owes the interest plus the fee.
        assertApproxEqAbs(owed(), debt0 + interest + interest / 10, 3);
    }

    function test_fee_paidFromProceedsOnClose() public {
        openFirst(10e18, 30_000);
        uint256 debt0 = owed();
        vm.warp(block.timestamp + 90 days);
        uint256 interest = owed() - debt0;

        SkateAccount.ReduceParams memory p = closeArgs(true);
        vm.prank(user);
        account().reduce(p);
        assertApproxEqAbs(d.usdg.balanceOf(treasury), interest / 10, 2);
    }

    function test_fee_neverChargedTwice() public {
        openFirst(10e18, 30_000);
        vm.warp(block.timestamp + 30 days);
        account().chargeFee(mp());
        uint256 first = d.usdg.balanceOf(treasury);
        account().chargeFee(mp());
        assertEq(d.usdg.balanceOf(treasury), first);
    }

    function test_fee_earnRateIsLower() public {
        factory.setMarket(mp(), true, 100); // 1%
        openFirst(10e18, 30_000);
        uint256 debt0 = owed();
        vm.warp(block.timestamp + 30 days);
        uint256 interest = owed() - debt0;
        account().chargeFee(mp());
        assertApproxEqAbs(d.usdg.balanceOf(treasury), interest / 100, 2);
    }

    function test_fee_notBorrowedWithoutHeadroom() public {
        openFirst(10e18, 42_000); // 4.2x: debt is ~99% of the max borrow
        vm.warp(block.timestamp + 30 days);
        account().chargeFee(mp());
        assertEq(d.usdg.balanceOf(treasury), 0, "stays pending");
        assertGt(account().pendingFee(market(NVDA).id), 0);

        SkateAccount.ReduceParams memory p = closeArgs(true);
        vm.prank(user);
        account().reduce(p);
        assertGt(d.usdg.balanceOf(treasury), 0, "paid at close");
        assertEq(account().pendingFee(market(NVDA).id), 0);
    }

    function test_feeCap() public {
        vm.expectRevert(SkateAccountFactory.FeeTooHigh.selector);
        factory.setMarket(mp(), true, 2_501);
    }

    /* ACCESS */

    function test_onlyOwnerActs() public {
        openFirst(10e18, 30_000);
        SkateAccount.ReduceParams memory p = closeArgs(true);
        vm.prank(attacker);
        vm.expectRevert(SkateAccount.NotOwner.selector);
        account().reduce(p);
        vm.prank(attacker);
        vm.expectRevert(SkateAccount.NotOwner.selector);
        account().sweep(IERC20(address(d.usdg)));
    }

    function test_createAndCall_onlyReachesCallersAccount() public {
        openFirst(10e18, 30_000);
        // The attacker's createAndCall lands in the attacker's own (empty) account.
        SkateAccount.ReduceParams memory p = closeArgs(true);
        vm.prank(attacker);
        vm.expectRevert();
        factory.createAndCall(abi.encodeCall(SkateAccount.reduce, (p)));
        assertGt(pos(NVDA, acct).collateral, 30e18);
    }

    function test_callbacks_onlyFromMorphoDuringAnAction() public {
        openFirst(10e18, 30_000);
        vm.expectRevert(SkateAccount.NotMorpho.selector);
        account().onMorphoRepay(0, "");
        vm.prank(address(d.morpho));
        vm.expectRevert(SkateAccount.UnexpectedCallback.selector);
        account().onMorphoSupplyCollateral(0, "");
    }

    function test_initializeOnlyOnce() public {
        openFirst(10e18, 30_000);
        vm.prank(address(factory));
        vm.expectRevert(SkateAccount.AlreadyInitialized.selector);
        account().initialize(attacker);
        SkateAccount impl = SkateAccount(factory.IMPLEMENTATION());
        vm.prank(address(factory));
        vm.expectRevert(SkateAccount.AlreadyInitialized.selector);
        impl.initialize(attacker);
    }

    function test_delistedMarket_stillExits() public {
        openFirst(10e18, 30_000);
        factory.setMarket(mp(), false, FEE_BPS);
        SkateAccount.OpenParams memory o = openArgs(1e18, 20_000, urSwap(address(d.usdg)));
        vm.prank(user);
        vm.expectRevert(SkateAccount.MarketNotListed.selector);
        account().open(o);

        SkateAccount.ReduceParams memory p = closeArgs(true);
        vm.prank(user);
        account().reduce(p);
        assertEq(pos(NVDA, acct).collateral, 0);
    }

    /* CHUNK ORDERS */

    address internal keeper = makeAddr("keeper");

    function _chunkSetup()
        internal
        returns (SkateAccount.OpenParams memory first, SkateAccount.ChunkParams memory rest)
    {
        factory.setKeeper(keeper);
        uint256 equity = 40_000e6; // USDG, opened at 3x in 4 chunks
        deal(address(d.usdg), user, equity);
        uint256 dep = equity / 4;
        uint256 borrow = dep * 2;
        uint256 out = quote(NVDA, address(d.usdg), dep + borrow);
        first = SkateAccount.OpenParams({
            market: mp(),
            depositCollateral: 0,
            depositLoan: dep,
            borrowAssets: borrow,
            minCollateralOut: out * 995 / 1000,
            maxOracleDeviationBps: DEV_BPS,
            deadline: block.timestamp + DEADLINE,
            swap: urSwap(address(d.usdg))
        });
        rest = SkateAccount.ChunkParams({
            depositLoan: equity - dep,
            borrowAssets: borrow * 3,
            chunks: 3,
            maxOracleDeviationBps: 100,
            minInterval: 60,
            deadline: uint40(block.timestamp + 1 hours)
        });
    }

    function _fill() internal returns (uint256) {
        SkateAccount.ChunkOrder memory o = account().orderOf(market(NVDA).id);
        uint256 loanIn = o.chunksLeft == 1 ? o.loanLeft : o.loanLeft / o.chunksLeft;
        uint256 borrow = o.chunksLeft == 1 ? o.borrowLeft : o.borrowLeft / o.chunksLeft;
        uint256 minOut = quote(NVDA, address(d.usdg), loanIn + borrow) * 995 / 1000;
        vm.prank(keeper);
        return account().fillChunk(market(NVDA).id, minOut, urSwap(address(d.usdg)));
    }

    function test_chunks_fillToTheSamePosition() public {
        (SkateAccount.OpenParams memory first, SkateAccount.ChunkParams memory rest) = _chunkSetup();
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));

        // The first chunk is in; the rest of the deposit waits in the account, reserved.
        assertEq(account().reserved(address(d.usdg)), 30_000e6);
        assertEq(d.usdg.balanceOf(acct), 30_000e6);
        assertEq(factory.accountsWithOrders().length, 1);
        assertGt(pos(NVDA, acct).collateral, 0);

        for (uint256 i; i < 3; ++i) {
            // Between chunks the pool is pulled back to the oracle (on testnet, by the market maker every minute).
            d.marketMaker.alignAll();
            vm.warp(block.timestamp + 61);
            _fill();
        }
        assertEq(account().orderOf(market(NVDA).id).chunksLeft, 0);
        assertEq(account().reserved(address(d.usdg)), 0);
        assertEq(d.usdg.balanceOf(acct), 0);
        assertEq(factory.accountsWithOrders().length, 0);
        // 120k USDG of NVDA at 180, less pool fees and impact: about 3x the 40k deposit.
        assertApproxEqRel(value(NVDA, pos(NVDA, acct).collateral), 120_000e6, 0.01e18);
        assertApproxEqRel(owed(), 80_000e6, 0.001e18);
    }

    function test_chunks_onlyTheKeeperFills_andNotTooSoon() public {
        (SkateAccount.OpenParams memory first, SkateAccount.ChunkParams memory rest) = _chunkSetup();
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));

        vm.prank(attacker);
        vm.expectRevert(SkateAccount.NotKeeper.selector);
        account().fillChunk(market(NVDA).id, 0, urSwap(address(d.usdg)));

        vm.prank(keeper);
        vm.expectRevert(SkateAccount.TooSoon.selector);
        account().fillChunk(market(NVDA).id, 0, urSwap(address(d.usdg)));
    }

    function test_chunks_keeperRouteCheckedAgainstOracle() public {
        (SkateAccount.OpenParams memory first, SkateAccount.ChunkParams memory rest) = _chunkSetup();
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        vm.warp(block.timestamp + 61);
        // The pool is pushed ~3% up. The keeper's loose minimum doesn't save the fill; the order's 1% tolerance does.
        poolSwap(attacker, NVDA, address(d.usdg), 900_000e6);
        // A minimum low enough to pass on its own, but still high enough to back the chunk's borrow.
        vm.prank(keeper);
        vm.expectPartialRevert(SkateAccount.TooLittleReceived.selector);
        account().fillChunk(market(NVDA).id, 150e18, urSwap(address(d.usdg)));
    }

    function test_chunks_cancelReturnsTheRest() public {
        (SkateAccount.OpenParams memory first, SkateAccount.ChunkParams memory rest) = _chunkSetup();
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        vm.warp(block.timestamp + 61);
        _fill();
        uint256 before = d.usdg.balanceOf(user);
        vm.prank(user);
        account().cancelOrder(market(NVDA).id);
        assertEq(d.usdg.balanceOf(user) - before, 20_000e6, "two chunks of deposit back");
        assertEq(account().reserved(address(d.usdg)), 0);
        assertEq(factory.accountsWithOrders().length, 0);
    }

    function test_chunks_expireAfterDeadline() public {
        (SkateAccount.OpenParams memory first, SkateAccount.ChunkParams memory rest) = _chunkSetup();
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        vm.expectRevert(SkateAccount.NotExpired.selector);
        account().expireOrder(market(NVDA).id);
        vm.warp(block.timestamp + 2 hours);
        vm.prank(keeper);
        vm.expectRevert(SkateAccount.Expired.selector);
        account().fillChunk(market(NVDA).id, 0, urSwap(address(d.usdg)));
        account().expireOrder(market(NVDA).id); // anyone
        assertEq(d.usdg.balanceOf(acct), 0);
    }

    function test_chunks_reservedDepositSurvivesOtherActions() public {
        (SkateAccount.OpenParams memory first, SkateAccount.ChunkParams memory rest) = _chunkSetup();
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        vm.prank(user);
        account().sweep(IERC20(address(d.usdg)));
        assertEq(d.usdg.balanceOf(acct), 30_000e6, "sweep leaves the reserve");
        vm.prank(user);
        vm.expectRevert(SkateAccount.OrderExists.selector);
        account().openChunked(first, rest);
    }

    function test_chunks_closingEndsTheOrder() public {
        (SkateAccount.OpenParams memory first, SkateAccount.ChunkParams memory rest) = _chunkSetup();
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        uint256 before = d.usdg.balanceOf(user);
        SkateAccount.ReduceParams memory p = closeArgs(true);
        vm.prank(user);
        account().reduce(p);
        assertEq(account().orderOf(market(NVDA).id).chunksLeft, 0);
        assertGe(d.usdg.balanceOf(user) - before, 30_000e6, "reserve returned on close");
        assertEq(d.usdg.balanceOf(acct), 0);
    }

    function test_accountAddressIsPredictable() public {
        address predicted = factory.accountOf(user);
        assertEq(factory.createAccount(user), predicted);
        assertEq(factory.createAccount(user), predicted, "idempotent");
    }
}
