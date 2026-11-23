// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MarketParams} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";

import {SkateAccount, Swap} from "../../src/SkateAccount.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {SkateBundles} from "../SkateBundles.sol";
import {V9PoolGuardBase} from "../v9/V9PoolGuard.t.sol";

/// @dev Models an OZ TimelockController whose EXECUTOR_ROLE is open (granted to address(0)) and that holds one ready
/// operation: anyone may execute it, including code a route reaches (a v4 hook, an aggregator call-out).
contract DQOpenTimelock {
    address internal target;
    bytes internal op;

    /// Test only: stands for an operation scheduled long ago whose delay has passed.
    function ready(address t, bytes calldata data) external {
        target = t;
        op = data;
    }

    function execute() external {
        bytes memory data = op;
        if (data.length == 0) return;
        delete op;
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}

/// @dev A router whose route runs third-party code mid-route (as a v4 hook or an aggregator call-out would): it
/// executes the timelock's ready op, buys with the prefunded input through UniversalRouter for the account, then
/// optionally sells its own collateral into the pool until it trades `pushToBps` under the oracle.
contract DQCallOutRouter {
    struct Plan {
        address timelock;
        address ur;
        address factory;
        MarketParams market;
        PoolKey pool;
        bytes32 poolId;
        address account;
        uint256 pushToBps;
        uint256 step;
    }

    function run(Plan calldata p) external {
        DQOpenTimelock(p.timelock).execute();
        _sell(p, p.market.loanToken, IERC20(p.market.loanToken).balanceOf(address(this)), p.account);
        if (p.pushToBps > 0) {
            while (_gap(p) <= p.pushToBps) {
                _sell(p, p.market.collateralToken, p.step, address(this));
            }
        }
    }

    function _gap(Plan calldata p) internal view returns (uint256) {
        uint256 pp = SkateAccountFactory(p.factory).poolPrice(p.market, p.poolId);
        uint256 o = IOracle(p.market.oracle).price();
        return pp >= o ? 0 : 10_000 - pp * 10_000 / o;
    }

    function _sell(Plan calldata p, address tokenIn, uint256 amountIn, address to) internal {
        IERC20(tokenIn).transfer(p.ur, amountIn);
        (bool ok, bytes memory ret) =
            p.ur.call(SkateBundles.swapCalldata(p.pool, tokenIn, SkateBundles.Bounds(0, 0), to, block.timestamp));
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}

/// @notice Audit 2026-10-29 final, dossier open questions (prefix DQ): D-3 / O-01.3 / O-06.2 (an order placed under a
/// guard with no pool) and O-06.1 (a ready owner operation executed by code inside a fill's route).
contract DQFinalLeadsTest is V9PoolGuardBase {
    /* helpers (as V11Fixes / HOOrders) */

    function _thinPool() internal returns (PoolKey memory thin) {
        PoolKey memory main = _key();
        thin = PoolKey({
            currency0: main.currency0, currency1: main.currency1, fee: 3000, tickSpacing: 60, hooks: IHooks(address(0))
        });
        (uint160 sqrtP,,,) = StateLibrary.getSlot0(d.uniswap.poolManager, PoolIdLibrary.toId(main));
        d.uniswap.poolManager.initialize(thin, sqrtP);
    }

    function _poolGuard(PoolKey memory key, uint16 premium) internal view returns (SkateAccountFactory.Guard memory g) {
        g = testGuard(mp(), 1e6);
        g.maxPremiumBps = premium;
        g.poolId = PoolId.unwrap(PoolIdLibrary.toId(key));
    }

    /// @dev Swap 1 wei through `key` to its lowest collateral price: free on an empty pool.
    function _pushToLimit(PoolKey memory key) internal {
        bool collateralIs0 = Currency.unwrap(key.currency0) == address(nvda());
        PoolSwapTest swapper = new PoolSwapTest(d.uniswap.poolManager);
        uint256 before = nvda().balanceOf(attacker) + usdg().balanceOf(attacker);
        vm.prank(attacker);
        swapper.swap(
            key,
            SwapParams({
                zeroForOne: collateralIs0,
                amountSpecified: -1,
                sqrtPriceLimitX96: collateralIs0 ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
        assertEq(nvda().balanceOf(attacker) + usdg().balanceOf(attacker), before, "cost nothing");
    }

    function _live() internal returns (bool live) {
        uint256 guard = orderOf(_id()).guard;
        vm.prank(keeper, keeper);
        live = factory.checkFill(_id(), keeper, guard);
    }

    function _timelockOwner() internal returns (DQOpenTimelock tl) {
        tl = new DQOpenTimelock();
        factory.transferOwnership(address(tl));
        tl.ready(address(factory), abi.encodeCall(SkateAccountFactory.acceptOwnership, ()));
        tl.execute();
        assertEq(factory.owner(), address(tl));
    }

    function _callOutSwap(DQCallOutRouter r, DQOpenTimelock tl, uint256 pushToBps) internal view returns (Swap memory) {
        DQCallOutRouter.Plan memory p = DQCallOutRouter.Plan({
            timelock: address(tl),
            ur: d.uniswap.universalRouter,
            factory: address(factory),
            market: mp(),
            pool: _key(),
            poolId: _poolId(),
            account: acct,
            pushToBps: pushToBps,
            step: 100e18
        });
        return Swap({target: address(r), spender: address(0), prefund: true, data: abi.encodeCall(DQCallOutRouter.run, (p))});
    }

    /* D-3 / O-01.3 / O-06.2: an order placed under a guard with no pool */

    /// none -> A -> (A emptied, pushed for free) -> B -> none. The order stays live throughout. While A is the pool in
    /// force its fills (and every owner open) are held to it, so a free push of an empty A stops them, as it stops any
    /// buy on the market. The owner repairs that the way it repairs any pool in force, by naming B: the order then reads
    /// only B, never A again. Dropping the pool (possible off the test chains only on a feed-less market, F:782) leaves
    /// no pool check, which is all the placement guard had. No sequence binds the order to a replaced pool (S-02), and
    /// no sequence skips the placement guard (B:M-4): it had no pool to skip.
    function test_DQ_noPoolOrder_newPoolBindsUntilReplaced() public {
        assertEq(factory.guardOf(_id()).poolId, bytes32(0), "placement guard has no pool");
        _place();
        uint256 reserve = account().reserved(address(d.usdg));

        PoolKey memory a = _thinPool();
        factory.setGuard(mp(), _poolGuard(a, 300), a);
        assertTrue(_live(), "none -> A: live (F:403, placed == 0)");

        _pushToLimit(a);
        vm.warp(vm.getBlockTimestamp() + 61);
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.PoolBelowOracle.selector));
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        factory.checkOpen(mp());
        assertEq(orderOf(_id()).chunksLeft, 3, "kept, not ended");
        assertEq(account().reserved(address(d.usdg)), reserve, "reserve intact");

        factory.setGuard(mp(), _poolGuard(_key(), 300), _key());
        assertTrue(_live(), "none -> A -> B: live");
        assertGt(_fill(), 0, "A (pushed, replaced) is never read");
        assertEq(orderOf(_id()).chunksLeft, 2);

        PoolKey memory none;
        factory.setGuard(mp(), testGuard(mp(), 1e6), none);
        assertTrue(_live(), "-> none: live");
        // Two 30k fills moved the deep pool over 1% above the oracle: bring it back so the order's 1% oracle floor
        // (unrelated to the pool guard) passes. The thin pool A is not one of the market maker's pools.
        d.marketMaker.alignAll();
        vm.warp(vm.getBlockTimestamp() + 61);
        assertGt(_fill(), 0);
        assertEq(orderOf(_id()).chunksLeft, 1);
    }

    /* O-06.1: a ready timelock operation executed by code inside a fill's route */

    /// The owner is a timelock anyone may execute, holding a ready op that loosens the market's guard (highest
    /// premium, same pool). A route runs it mid-fill, then pushes the pool 6% under the oracle: the guard in force (10%)
    /// passes after the route, the order's placement guard (3%) doesn't (F:380-381). The same holds when the op lands
    /// before the fill, and a route that leaves the pool alone fills. Executing a ready op mid-route reaches nothing
    /// that executing it in its own transaction doesn't.
    function test_DQ_readyOpLoosenedMidRouteDoesntReachTheOrder() public {
        factory.setGuard(mp(), _poolGuard(_key(), 300), _key());
        _place();
        DQCallOutRouter r = new DQCallOutRouter();
        factory.setRouter(address(r), true);
        DQOpenTimelock tl = _timelockOwner();
        deal(address(nvda()), address(r), 1_000_000e18);
        tl.ready(address(factory), abi.encodeCall(SkateAccountFactory.setGuard, (mp(), _loosestOnPool(), _key())));
        vm.warp(vm.getBlockTimestamp() + 61);

        // Mid-route: the op runs, the pool ends 6% under.
        Swap memory push = _callOutSwap(r, tl, 600);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        account().fillChunk(_id(), 1, push);
        assertEq(factory.guardOf(_id()).maxPremiumBps, 300, "the revert undid the op too");

        // The op in its own transaction first: the same.
        tl.execute();
        assertEq(factory.guardOf(_id()).maxPremiumBps, factory.MAX_PREMIUM_BPS());
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        account().fillChunk(_id(), 1, push);

        // A route that leaves the pool in line fills under both guards.
        Swap memory plain = _callOutSwap(r, tl, 0);
        vm.prank(keeper, keeper);
        assertGt(account().fillChunk(_id(), 1, plain), 0);
        assertEq(orderOf(_id()).chunksLeft, 2);
    }

    /// A ready op that moves the market to another pool, executed mid-fill: the fill in flight completes, checked
    /// after the route against the new guard and the placement guard (F:379-381), and the order ends at its next fill
    /// with its deposit back (F:403), exactly as if the op had landed right after the fill.
    function test_DQ_readyPoolMoveMidRouteEndsTheOrderAtItsNextFill() public {
        factory.setGuard(mp(), _poolGuard(_key(), 300), _key());
        _place();
        PoolKey memory thin = _thinPool();
        DQCallOutRouter r = new DQCallOutRouter();
        factory.setRouter(address(r), true);
        DQOpenTimelock tl = _timelockOwner();
        tl.ready(address(factory), abi.encodeCall(SkateAccountFactory.setGuard, (mp(), _poolGuard(thin, 300), thin)));
        vm.warp(vm.getBlockTimestamp() + 61);

        Swap memory s = _callOutSwap(r, tl, 0);
        vm.prank(keeper, keeper);
        assertGt(account().fillChunk(_id(), 1, s), 0, "the fill in flight completes");
        assertEq(factory.guardOf(_id()).poolId, PoolId.unwrap(PoolIdLibrary.toId(thin)), "op ran mid-route");
        assertEq(orderOf(_id()).chunksLeft, 2);
        assertFalse(_live(), "the next fill ends it");

        uint256 reserve = account().reserved(address(d.usdg));
        uint256 wallet = usdg().balanceOf(user);
        vm.warp(vm.getBlockTimestamp() + 61);
        assertEq(_fill(), 0, "ended");
        assertEq(orderOf(_id()).chunksLeft, 0);
        assertEq(usdg().balanceOf(user) - wallet, reserve, "deposit back");
    }
}
