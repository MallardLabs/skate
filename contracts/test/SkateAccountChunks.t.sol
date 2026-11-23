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
import {SkateAccount, Swap, SignedAuthorization, PreLiquidationParams, ChunkParams} from "../src/SkateAccount.sol";
import {SkateAccountCore} from "../src/SkateAccountCore.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";
import {SkateBundles} from "./SkateBundles.sol";
import {IPreLiquidationFactory} from "./SkateLeverage.t.sol";
import {SkateAccountBase, MockAggregator, MockThief, IPreLiquidate} from "./SkateAccountBase.sol";

contract SkateAccountChunksTest is SkateAccountBase {
    using MorphoBalancesLib for IMorpho;

    /* CHUNK ORDERS */

    address internal keeper = makeAddr("keeper");

    function _chunkSetup() internal returns (SkateAccount.OpenParams memory first, ChunkParams memory rest) {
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
            maxFeeBps: 100,
            maxLtv: 1e18,
            swap: urSwap(address(d.usdg))
        });
        rest = ChunkParams({
            depositLoan: equity - dep,
            borrowAssets: borrow * 3,
            chunks: 3,
            maxOracleDeviationBps: 100,
            minInterval: 60,
            deadline: uint40(block.timestamp + 1 hours),
            maxLtv: 0.72e18 // 3x is ~67%; NVDA liquidates at 77%
        });
    }

    function _fill() internal returns (uint256) {
        SkateAccountCore.ChunkOrder memory o = orderOf(market(NVDA).id);
        uint256 loanIn = o.chunksLeft == 1 ? o.loanLeft : o.loanLeft / o.chunksLeft;
        uint256 borrow = o.chunksLeft == 1 ? o.borrowLeft : o.borrowLeft / o.chunksLeft;
        uint256 minOut = quote(NVDA, address(d.usdg), loanIn + borrow) * 995 / 1000;
        Swap memory s = urBuy(fillIn(loanIn + borrow, o.feeBps));
        vm.prank(keeper, keeper);
        return account().fillChunk(market(NVDA).id, minOut, s);
    }

    function test_chunks_fillToTheSamePosition() public {
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));

        // The first chunk is in; the rest of the deposit waits in the account, reserved.
        assertEq(account().reserved(address(d.usdg)), 30_000e6);
        assertEq(d.usdg.balanceOf(acct), 30_000e6);
        assertEq(factory.ordersCount(), 1);
        assertGt(pos(NVDA, acct).collateral, 0);

        for (uint256 i; i < 3; ++i) {
            // Between chunks the pool is pulled back to the oracle (on testnet, by the market maker every minute).
            d.marketMaker.alignAll();
            vm.warp(block.timestamp + 61);
            _fill();
        }
        assertEq(orderOf(market(NVDA).id).chunksLeft, 0);
        assertEq(account().reserved(address(d.usdg)), 0);
        assertEq(d.usdg.balanceOf(acct), 0);
        assertEq(factory.ordersCount(), 0);
        // 120k USDG of NVDA at 180, less pool fees and impact: about 3x the 40k deposit.
        assertApproxEqRel(value(NVDA, pos(NVDA, acct).collateral), 120_000e6, 0.01e18);
        assertApproxEqRel(owed(), 80_000e6, 0.001e18);
    }

    function test_chunks_onlyTheKeeperFills_andNotTooSoon() public {
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));

        vm.prank(attacker);
        vm.expectRevert(SkateAccountCore.NotKeeper.selector);
        account().fillChunk(market(NVDA).id, 0, urSwap(address(d.usdg)));

        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountCore.TooSoon.selector);
        account().fillChunk(market(NVDA).id, 0, urSwap(address(d.usdg)));
    }

    function test_chunks_keeperRouteCheckedAgainstOracle() public {
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        vm.warp(block.timestamp + 61);
        // The pool is pushed ~3% up. The keeper's loose minimum doesn't save the fill; the order's 1% tolerance does.
        poolSwap(attacker, NVDA, address(d.usdg), 900_000e6);
        // A minimum low enough to pass on its own, but still high enough to back the chunk's borrow.
        vm.prank(keeper, keeper);
        vm.expectPartialRevert(SkateAccountCore.TooLittleReceived.selector);
        account().fillChunk(market(NVDA).id, 150e18, urSwap(address(d.usdg)));
    }

    function test_chunks_cancelReturnsTheRest() public {
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        vm.warp(block.timestamp + 61);
        _fill();
        uint256 before = d.usdg.balanceOf(user);
        vm.prank(user);
        account().cancelOrder(market(NVDA).id);
        assertEq(d.usdg.balanceOf(user) - before, 20_000e6, "two chunks of deposit back");
        assertEq(account().reserved(address(d.usdg)), 0);
        assertEq(factory.ordersCount(), 0);
    }

    function test_chunks_expireAfterDeadline() public {
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        vm.expectRevert(SkateAccountCore.NotExpired.selector);
        account().expireOrder(market(NVDA).id);
        vm.warp(block.timestamp + 2 hours);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountCore.Expired.selector);
        account().fillChunk(market(NVDA).id, 0, urSwap(address(d.usdg)));
        account().expireOrder(market(NVDA).id); // anyone
        assertEq(d.usdg.balanceOf(acct), 0);
    }

    function test_chunks_reservedDepositSurvivesOtherActions() public {
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        vm.prank(user);
        account().sweep(IERC20(address(d.usdg)));
        assertEq(d.usdg.balanceOf(acct), 30_000e6, "sweep leaves the reserve");
        vm.prank(user);
        vm.expectRevert(SkateAccountCore.OrderExists.selector);
        account().openChunked(first, rest);
    }

    function test_chunks_closingEndsTheOrder() public {
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.openChunked, (first, rest)));
        uint256 before = d.usdg.balanceOf(user);
        SkateAccount.ReduceParams memory p = closeArgs(true);
        vm.prank(user);
        account().reduce(p);
        assertEq(orderOf(market(NVDA).id).chunksLeft, 0);
        assertGe(d.usdg.balanceOf(user) - before, 30_000e6, "reserve returned on close");
        assertEq(d.usdg.balanceOf(acct), 0);
    }
}
