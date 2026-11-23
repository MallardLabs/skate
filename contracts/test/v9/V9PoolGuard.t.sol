// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Id, MarketParams, Position} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {IV4Router} from "@uniswap/v4-periphery/src/interfaces/IV4Router.sol";
import {Actions} from "@uniswap/v4-periphery/src/libraries/Actions.sol";
import {ActionConstants} from "@uniswap/v4-periphery/src/libraries/ActionConstants.sol";
import {Commands} from "../../lib/universal-router/contracts/libraries/Commands.sol";

import {MarketParamsLib} from "../../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";
import {SkateMockSparkVault} from "../../src/mocks/SkateMockSparkVault.sol";
import {SkateAccount, Swap, ChunkParams} from "../../src/SkateAccount.sol";
import {SkateAccountFactory, IChainlinkOracleLike} from "../../src/SkateAccountFactory.sol";
import {SkateBundles} from "../SkateBundles.sol";
import {SkateAccountV5Base} from "../SkateAccountV5.t.sol";

interface IV9FlashLender {
    function flashLoan(address token, uint256 assets, bytes calldata data) external;
}

/// @dev Audit A's V06SpotPushBatch: code a keeper EOA runs under an EIP-7702 delegation (vm.etch here, so every call
/// it makes has msg.sender == keeper). One transaction: Morpho flash loan -> push the guarded pool -> fillChunk through
/// a split route -> sell everything back -> repay.
contract V9SpotPushBatch {
    struct Plan {
        address lender;
        address router;
        address loanToken;
        address collateral;
        PoolKey pool;
        address account;
        Id id;
        uint256 push;
        Swap fill;
    }

    function run(Plan calldata p) external {
        require(msg.sender == address(this), "self only");
        IV9FlashLender(p.lender).flashLoan(p.loanToken, p.push, abi.encode(p));
    }

    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external {
        Plan memory p = abi.decode(data, (Plan));
        require(msg.sender == p.lender, "lender only");
        _trade(p, p.loanToken, assets);
        SkateAccount(p.account).fillChunk(p.id, 1, p.fill);
        _trade(p, p.collateral, IERC20(p.collateral).balanceOf(address(this)));
        IERC20(p.loanToken).approve(p.lender, assets);
    }

    function _trade(Plan memory p, address tokenIn, uint256 amountIn) internal {
        IERC20(tokenIn).transfer(p.router, amountIn);
        (bool ok, bytes memory ret) = p.router.call(
            SkateBundles.swapCalldata(p.pool, tokenIn, SkateBundles.Bounds(0, 0), address(this), block.timestamp)
        );
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}

/// @dev Shared helpers for the v9 pool-guard regression tests: the week clock, the production stock guard, and the
/// audits' keeper routes (A's split route, B's unwind-inside-the-route, GAP4's diverting route).
abstract contract V9PoolGuardBase is SkateAccountV5Base {
    uint256 internal constant PUSH = 300_000e6;

    // Seconds past Monday 00:00 UTC. setUp starts at 1_790_000_000, a Monday 14:13 UTC (in session).
    uint256 internal constant MON = 0;
    uint256 internal constant TUE = 1 days;
    uint256 internal constant WED = 2 days;
    uint256 internal constant FRI = 4 days;
    uint256 internal constant SAT = 5 days;

    function _weekTime() internal view returns (uint256) {
        return (vm.getBlockTimestamp() + 3 days) % 7 days;
    }

    /// @dev Warp forward to the next time `at` seconds past Monday 00:00 UTC.
    function _warpTo(uint256 at) internal {
        uint256 w = _weekTime();
        vm.warp(vm.getBlockTimestamp() + (at > w ? at - w : 7 days - w + at));
    }

    /// @dev A new round on NVDA / USD and USDG / USD at their current answers.
    function _fresh() internal {
        market(NVDA).feed.setAnswer(market(NVDA).feed.latestAnswer(), vm.getBlockTimestamp());
        d.usdgFeed.setAnswer(d.usdgFeed.latestAnswer(), vm.getBlockTimestamp());
    }

    function _nvdaFeed() internal view returns (address) {
        return IChainlinkOracleLike(mp().oracle).BASE_FEED_1();
    }

    /// @dev Make the stock feed answer `answer`, published at `at`, even before the round in force: the mock feed
    /// refuses an older answer since A:H635, so the read is mocked (vm.clearMockedCalls() undoes it).
    function _stampNvda(int256 answer, uint256 at) internal {
        vm.mockCall(
            _nvdaFeed(), abi.encodeWithSignature("latestRoundData()"), abi.encode(uint80(1), answer, at, at, uint80(1))
        );
    }

    function _key() internal view returns (PoolKey memory) {
        return market(NVDA).poolKey;
    }

    function _poolId() internal view returns (bytes32) {
        return PoolId.unwrap(PoolIdLibrary.toId(market(NVDA).poolKey));
    }

    function _pool() internal view returns (uint256) {
        return factory.poolPrice(mp(), _poolId());
    }

    function _oracle() internal view returns (uint256) {
        return IOracle(mp().oracle).price();
    }

    function _gapBps() internal view returns (uint256) {
        uint256 p = _pool();
        uint256 o = _oracle();
        return p >= o ? 0 : 10_000 - p * 10_000 / o;
    }

    /// @dev NVDA's guard as SkateSystem.accountGuard sets it for a stock: 100h on the stock feed, 26h on USDG / USD,
    /// 3% premium, the pool registered, the 24/5 session.
    function _prodGuard() internal {
        factory.setGuard(mp(), accountGuard(market(NVDA)), _key());
    }

    /// @dev The loosest guard v9 accepts on NVDA: every feed at MAX_PRICE_AGE, no premium, no pool, no session. From
    /// v11 a guard that drops the pool a live order was placed under ends that order at its next fill.
    function _loosest() internal view returns (SkateAccountFactory.Guard memory) {
        return testGuard(mp(), 1e6);
    }

    /// @dev The loosest guard that keeps NVDA's pool (v11: one that keeps live orders): every feed at MAX_PRICE_AGE,
    /// the highest premium, no session.
    function _loosestOnPool() internal view returns (SkateAccountFactory.Guard memory g) {
        g = testGuard(mp(), 1e6);
        g.maxPremiumBps = uint16(factory.MAX_PREMIUM_BPS());
        g.poolId = _poolId();
    }

    /// @dev The production guard, then 40k USDG at 3x in 4 chunks (3 left to the keeper at a 1% tolerance).
    function _placeProd(uint256 lifetime) internal {
        _prodGuard();
        SkateAccountFactory.Guard memory g = factory.guardOf(_id());
        assertTrue(g.session, "stock session");
        assertEq(uint256(g.maxAge[0]), 100 hours, "the guard's own stock age");
        assertEq(uint256(g.maxPremiumBps), 300);
        assertEq(g.poolId, _poolId());
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        rest.deadline = uint40(vm.getBlockTimestamp() + lifetime);
        _place(first, rest);
        assertEq(orderOf(_id()).chunksLeft, 3, "order live");
    }

    /// @dev What the next fill spends, and the oracle value and floor of what it swaps at the order's tolerance.
    function _bounds() internal returns (uint256 spent, uint256 accountIn, uint256 fair, uint256 floor) {
        (uint256 loanIn, uint256 borrow) = _next();
        spent = loanIn + borrow;
        accountIn = afterFee(spent);
        (fair, floor) = factory.swapBounds(mp(), accountIn, false, orderOf(_id()).maxOracleDeviationBps, 1);
    }

    /// @dev `who` sells `amountIn` of its own `tokenIn` in NVDA's pool through UniversalRouter (no balance reset).
    function _trade(address who, address tokenIn, uint256 amountIn) internal {
        vm.startPrank(who);
        IERC20(tokenIn).transfer(d.uniswap.universalRouter, amountIn);
        (bool ok, bytes memory ret) = d.uniswap.universalRouter.call(
            SkateBundles.swapCalldata(_key(), tokenIn, SkateBundles.Bounds(0, 0), who, vm.getBlockTimestamp())
        );
        vm.stopPrank();
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    function _ur(bytes memory actions, bytes[] memory params) internal view returns (Swap memory) {
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(actions, params);
        return Swap({
            target: d.uniswap.universalRouter,
            spender: address(0),
            prefund: true,
            data: abi.encodeWithSignature(
                "execute(bytes,bytes[],uint256)",
                abi.encodePacked(uint8(Commands.V4_SWAP)),
                inputs,
                vm.getBlockTimestamp()
            )
        });
    }

    /// @dev A's split route (V06/H02): swap all the prefunded USDG, TAKE `toAccount` NVDA to the account and the rest
    /// of the output to `rest`.
    function _split(uint256 toAccount, address rest) internal view returns (Swap memory) {
        PoolKey memory k = _key();
        bool zeroForOne = Currency.unwrap(k.currency0) == address(d.usdg);
        Currency cIn = zeroForOne ? k.currency0 : k.currency1;
        Currency cOut = zeroForOne ? k.currency1 : k.currency0;
        bytes[] memory params = new bytes[](4);
        params[0] = abi.encode(cIn, ActionConstants.CONTRACT_BALANCE, false);
        params[1] = abi.encode(
            IV4Router.ExactInputSingleParams({
                poolKey: k,
                zeroForOne: zeroForOne,
                amountIn: ActionConstants.OPEN_DELTA,
                amountOutMinimum: 0,
                minHopPriceX36: 0,
                hookData: ""
            })
        );
        params[2] = abi.encode(cOut, acct, toAccount);
        params[3] = abi.encode(cOut, rest, uint256(ActionConstants.OPEN_DELTA));
        return _ur(
            abi.encodePacked(
                uint8(Actions.SETTLE), uint8(Actions.SWAP_EXACT_IN_SINGLE), uint8(Actions.TAKE), uint8(Actions.TAKE)
            ),
            params
        );
    }

    /// @dev B's AmmPoolGuard route: sell the NVDA parked at the router (the keeper's lift, unwound), then buy NVDA
    /// with exactly the account's `accountIn` USDG at the real price, pay the account `forward` and `keeper_` the rest.
    function _unwindAndDivert(uint256 accountIn, uint256 forward, address keeper_)
        internal
        view
        returns (Swap memory)
    {
        PoolKey memory k = _key();
        Currency coll = Currency.wrap(address(nvda()));
        Currency loan = Currency.wrap(address(usdg()));
        bool collIs0 = Currency.unwrap(k.currency0) == address(nvda());
        bytes[] memory params = new bytes[](7);
        params[0] = abi.encode(coll, ActionConstants.CONTRACT_BALANCE, false);
        params[1] = abi.encode(
            IV4Router.ExactInputSingleParams({
                poolKey: k,
                zeroForOne: collIs0,
                amountIn: ActionConstants.OPEN_DELTA,
                amountOutMinimum: 0,
                minHopPriceX36: 0,
                hookData: ""
            })
        );
        params[2] = abi.encode(loan, ActionConstants.CONTRACT_BALANCE, false);
        params[3] = abi.encode(
            IV4Router.ExactInputSingleParams({
                poolKey: k,
                zeroForOne: !collIs0,
                amountIn: uint128(accountIn),
                amountOutMinimum: 0,
                minHopPriceX36: 0,
                hookData: ""
            })
        );
        params[4] = abi.encode(coll, acct, forward);
        params[5] = abi.encode(coll, keeper_, ActionConstants.OPEN_DELTA);
        params[6] = abi.encode(loan, keeper_, ActionConstants.OPEN_DELTA);
        return _ur(
            abi.encodePacked(
                uint8(Actions.SETTLE),
                uint8(Actions.SWAP_EXACT_IN_SINGLE),
                uint8(Actions.SETTLE),
                uint8(Actions.SWAP_EXACT_IN_SINGLE),
                uint8(Actions.TAKE),
                uint8(Actions.TAKE),
                uint8(Actions.TAKE)
            ),
            params
        );
    }

    /// @dev GAP4's diverting route: buy NVDA with exactly the account's USDG at the pool price, pay the account
    /// `forward` and `to` the rest.
    function _divert(uint256 accountIn, uint256 forward, address to) internal view returns (Swap memory) {
        PoolKey memory k = _key();
        Currency coll = Currency.wrap(address(nvda()));
        Currency loan = Currency.wrap(address(usdg()));
        bool collIs0 = Currency.unwrap(k.currency0) == address(nvda());
        bytes[] memory params = new bytes[](4);
        params[0] = abi.encode(loan, ActionConstants.CONTRACT_BALANCE, false);
        params[1] = abi.encode(
            IV4Router.ExactInputSingleParams({
                poolKey: k,
                zeroForOne: !collIs0,
                amountIn: uint128(accountIn),
                amountOutMinimum: 0,
                minHopPriceX36: 0,
                hookData: ""
            })
        );
        params[2] = abi.encode(coll, acct, forward);
        params[3] = abi.encode(coll, to, ActionConstants.OPEN_DELTA);
        return _ur(
            abi.encodePacked(
                uint8(Actions.SETTLE), uint8(Actions.SWAP_EXACT_IN_SINGLE), uint8(Actions.TAKE), uint8(Actions.TAKE)
            ),
            params
        );
    }

    function _honestFillReverts(address filler, bytes memory err) internal {
        vm.prank(filler, filler);
        vm.expectRevert(err);
        account().fillChunk(_id(), 1, urSwap(address(d.usdg)));
    }
}

/// @notice A:F-01 / B:M-1 (the keeper against the pool guard) and 10-18:ORACLE-2 / B:I-6 / A:H596 (fills after a
/// closed weekend).
contract V9KeeperPoolGuardTest is V9PoolGuardBase {
    // A:F-01 / B:M-1: A's V06 sequential push + split fill, on a Saturday: every price check v8 had passes (the stock
    // price within the guard's 100h, the pushed pool within the premium), and the closed session refuses the fill.
    function test_AF01_weekendFillRefused() public {
        _warpTo(FRI + 18 hours);
        _fresh();
        _placeProd(4 days);

        // Saturday 12:00 UTC: the stock feed froze at Friday's last round, USDG / USD keeps its heartbeat, and the pool
        // falls ~8% under the frozen price.
        _warpTo(SAT + 12 hours);
        d.usdgFeed.setAnswer(1e8, vm.getBlockTimestamp());
        assertTrue(factory.sessionClosed(), "Saturday");
        poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        assertGt(_gapBps(), 300, "pool past the premium under the oracle");
        (,,, uint256 floor) = _bounds();
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.SessionClosed.selector));

        // The keeper pushes the pool back within the premium with its own capital.
        deal(address(d.usdg), keeper, PUSH);
        _trade(keeper, address(d.usdg), PUSH);
        assertLt(_gapBps(), 300, "push brings spot within the premium");
        // Everything v8's checkBuy read now passes: the owner's own check accepts the frozen price and the pool.
        assertEq(uint256(factory.checkOpen(mp())), 300, "out of session the guard's 100h applies to the owner");

        Position memory before = pos(NVDA, acct);
        Swap memory split = _split(floor, keeper);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.SessionClosed.selector);
        account().fillChunk(_id(), 1, split);
        assertEq(orderOf(_id()).chunksLeft, 3, "nothing filled");
        assertEq(pos(NVDA, acct).collateral, before.collateral);
        assertEq(pos(NVDA, acct).borrowShares, before.borrowShares);
    }

    // A:F-01: A's atomic V06 batch (keeper code under an EIP-7702 delegation, a Morpho flash loan, push, split fill,
    // unwind, one transaction): a keeper address with code is refused, in session too.
    function test_AF01_etchedKeeperRefused() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _placeProd(3 days);
        vm.warp(vm.getBlockTimestamp() + 61);
        poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        assertFalse(factory.sessionClosed(), "in session");
        (,,, uint256 floor) = _bounds();
        assertGe(usdg().balanceOf(address(d.morpho)), PUSH, "Morpho can lend the push");

        vm.etch(keeper, address(new V9SpotPushBatch()).code);
        V9SpotPushBatch.Plan memory p = V9SpotPushBatch.Plan({
            lender: address(d.morpho),
            router: d.uniswap.universalRouter,
            loanToken: address(d.usdg),
            collateral: address(nvda()),
            pool: _key(),
            account: acct,
            id: _id(),
            push: PUSH,
            fill: _split(floor, keeper)
        });
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.NotKeeper.selector);
        V9SpotPushBatch(keeper).run(p);
        assertEq(orderOf(_id()).chunksLeft, 3, "nothing filled");

        // A bare delegation designator is code too, even on an honest route at an aligned pool.
        d.marketMaker.alignAll();
        vm.etch(keeper, abi.encodePacked(hex"ef0100", address(0xBEEF)));
        assertEq(keeper.code.length, 23);
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.NotKeeper.selector));

        // The same address with no code fills.
        vm.etch(keeper, "");
        assertGt(_fill(), 0);
        assertEq(orderOf(_id()).chunksLeft, 2);
    }

    // B:M-1: B's AmmPoolGuard (lift the pool, park the NVDA at the router, unwind it inside the fill's own route): in
    // session with a fresh oracle the check before the route passes, and the pool check after the route refuses it.
    function test_BM1_unwindInsideRouteRefusedAfterRoute() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _placeProd(3 days);
        uint256 got = poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        assertGt(_gapBps(), 300, "pool past the premium under the oracle");
        vm.warp(vm.getBlockTimestamp() + 61);
        _fresh();
        // Control: the honest fill is refused before its route.
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.PoolBelowOracle.selector));

        // (a) lift the pool with the keeper's USDG, (b) park the NVDA it bought at the router.
        uint256 lifted = poolSwap(keeper, NVDA, address(usdg()), got);
        assertLt(_gapBps(), 300, "lifted: the check before the route passes");
        vm.prank(keeper, keeper);
        nvda().transfer(d.uniswap.universalRouter, lifted);
        // (c) the fill route unwinds the lift before buying for the account, which gets exactly the oracle value.
        (, uint256 accountIn, uint256 fair,) = _bounds();
        Swap memory s = _unwindAndDivert(accountIn, fair, keeper);
        Position memory before = pos(NVDA, acct);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        account().fillChunk(_id(), 1, s);
        assertEq(orderOf(_id()).chunksLeft, 3, "nothing filled");
        assertEq(pos(NVDA, acct).collateral, before.collateral);
    }

    // A:F-01 / B:M-1 control: an honest keeper (no code, a plain route) fills in session at an aligned pool, under
    // the production stock guard.
    function test_AF01_honestInSessionFillWorks() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _placeProd(3 days);
        vm.warp(vm.getBlockTimestamp() + 61);
        d.marketMaker.alignAll();
        (,,, uint256 floor) = _bounds();
        uint256 bought = _fill();
        assertGe(bought, floor);
        assertEq(orderOf(_id()).chunksLeft, 2);
    }

    // A:F-01 control: the session binds only markets whose guard says so; a non-session guard fills on a Saturday.
    function test_AF01_nonSessionMarketFillsOnWeekend() public {
        _warpTo(FRI + 18 hours);
        _fresh();
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        rest.deadline = uint40(vm.getBlockTimestamp() + 4 days);
        _place(first, rest); // setUp's guard: every feed aged, no session
        assertFalse(factory.guardOf(_id()).session);
        _warpTo(SAT + 12 hours);
        _fresh();
        d.marketMaker.alignAll();
        assertTrue(factory.sessionClosed());
        assertGt(_fill(), 0);
        assertEq(orderOf(_id()).chunksLeft, 2);
    }

    // A:F-01: Monday 02:00 UTC reopens keeper fills: refused on Saturday (fresh feeds, aligned pool), through on Monday.
    function test_AF01_mondayTwoUtcReopensFills() public {
        _warpTo(FRI + 18 hours);
        _fresh();
        _placeProd(4 days);
        _warpTo(SAT + 12 hours);
        _fresh();
        d.marketMaker.alignAll();
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.SessionClosed.selector));

        _warpTo(MON + 2 hours);
        _fresh();
        d.marketMaker.alignAll();
        assertFalse(factory.sessionClosed());
        assertGt(_fill(), 0);
        assertEq(orderOf(_id()).chunksLeft, 2);
    }

    // A:F-01 / B:M-1 residual, documented (passes on v8 too): in session the stock feed is fresh, so it tracks the
    // market, and so does the floor every fill is held to. A's sequential push, split fill and unwind (separate calls,
    // a codeless keeper, its own capital) still fills, and the account still gets at least the oracle value less the
    // order's 1% tolerance: that is v9's bound. Only the pool is moved here (8% under a fresh oracle, which a live feed
    // wouldn't leave in place); what the keeper keeps is that pool's gap, not the account's value at the oracle.
    function test_AF01_inSessionResidual_freshOracleFloorHolds() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _placeProd(3 days);
        vm.warp(vm.getBlockTimestamp() + 61);
        _fresh(); // the oracle's feeds updated this block
        poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        assertGt(_gapBps(), 300);
        (uint256 spent,, uint256 fair, uint256 floor) = _bounds();

        deal(address(d.usdg), keeper, PUSH);
        _trade(keeper, address(d.usdg), PUSH);
        assertLt(_gapBps(), 300);
        Swap memory split = _split(floor, keeper);
        vm.prank(keeper, keeper);
        uint256 bought = account().fillChunk(_id(), 1, split);
        _trade(keeper, address(nvda()), nvda().balanceOf(keeper));

        assertEq(orderOf(_id()).chunksLeft, 2, "the fill went through");
        assertEq(bought, floor, "the account got exactly the order's floor");
        assertGe(bought, fair * 9_900 / 10_000, "at least the oracle value less the order's tolerance");
        assertLe(
            vm.getBlockTimestamp() - market(NVDA).feed.latestTimestamp(),
            factory.SESSION_PRICE_AGE(),
            "in session the stock price is at most 26h old"
        );
        emit log_named_uint("chunk USDG spent", spent);
        emit log_named_uint("NVDA to the account (oracle floor)", bought);
        emit log_named_int("keeper USDG net of its push", int256(usdg().balanceOf(keeper)) - int256(PUSH));
    }

    // 10-18:ORACLE-2 / B:I-6 / A:H596: Robinhood Chain has no sequencer uptime feed, so nothing on-chain sees a
    // restart. The on-chain part of the mitigation is the session: after a closed weekend the keeper can't fill a stock
    // market before Monday 02:00 UTC, and then only once the week's first stock round is in (in session the feed may
    // be at most SESSION_PRICE_AGE old). The worker's hold after a sequencer resume is the off-chain part.
    function test_ORACLE2_fillsWaitForMondayTwoUtc() public {
        _warpTo(FRI + 18 hours);
        _fresh();
        _placeProd(4 days);
        uint256 friday = vm.getBlockTimestamp();
        int256 answer = market(NVDA).feed.latestAnswer();

        _warpTo(SAT + 12 hours);
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.SessionClosed.selector));

        // Monday 01:59:59 UTC: closed, whatever the feeds say.
        _warpTo(MON + 2 hours - 1);
        d.usdgFeed.setAnswer(1e8, vm.getBlockTimestamp());
        d.marketMaker.alignAll();
        assertTrue(factory.sessionClosed());
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.SessionClosed.selector));
        market(NVDA).feed.setAnswer(answer, vm.getBlockTimestamp());
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.SessionClosed.selector));

        // Monday 02:00:00 UTC with the stock feed still at Friday's round: refused by the session age.
        vm.warp(vm.getBlockTimestamp() + 1);
        _stampNvda(answer, friday);
        assertFalse(factory.sessionClosed());
        assertGt(vm.getBlockTimestamp() - friday, factory.SESSION_PRICE_AGE());
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.StalePrice.selector, _nvdaFeed()));

        // The week's first round lands: the fill goes through.
        vm.clearMockedCalls();
        market(NVDA).feed.setAnswer(answer, vm.getBlockTimestamp());
        assertGt(_fill(), 0);
        assertEq(orderOf(_id()).chunksLeft, 2);
    }

    // 10-18:ORACLE-2 / A:F-01: the closed window is Saturday 00:00 to Monday 02:00 UTC.
    function test_ORACLE2_sessionBoundaries() public {
        _warpTo(FRI + 1 days - 1);
        assertFalse(factory.sessionClosed(), "Friday 23:59:59");
        vm.warp(vm.getBlockTimestamp() + 1);
        assertTrue(factory.sessionClosed(), "Saturday 00:00:00");
        _warpTo(MON + 2 hours - 1);
        assertTrue(factory.sessionClosed(), "Monday 01:59:59");
        vm.warp(vm.getBlockTimestamp() + 1);
        assertFalse(factory.sessionClosed(), "Monday 02:00:00");
    }
}

/// @notice B:M-4 / A:H581: the owner loosening the guard (and naming a keeper) under a live chunk order.
contract V9GuardSnapshotTest is V9PoolGuardBase {
    // B:M-4 / A:H581: GAP4: in the block the keeper fills, the owner names a fresh keeper and drops the pool guard;
    // the order keeps the guard it was placed under, so the diverting fill is still refused.
    function test_BM4_loosenedGuardDoesntReachLiveOrder() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _placeProd(3 days);
        uint256 placedUnder = factory.guardCount(_id());
        assertEq(uint256(orderOf(_id()).guard), placedUnder + 1, "the order names its guard");

        // The market falls ~15% under the oracle.
        poolSwap(attacker, NVDA, address(nvda()), 5_000e18);
        assertGt(_gapBps(), 300);
        vm.warp(vm.getBlockTimestamp() + 61);
        _fresh();
        (,uint256 accountIn,, uint256 floor) = _bounds();
        Swap memory s = _divert(accountIn, floor, keeper);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        account().fillChunk(_id(), 1, s);

        // GAP4's all-off guard is refused outright (B:I-5)...
        SkateAccountFactory.Guard memory off;
        off.minChunk = 1e6;
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(mp(), off, _key());
        // ...so the owner names a rogue keeper and sets the loosest guard v9 takes, in the same block.
        address rogue = makeAddr("rogue");
        factory.setKeeper(rogue);
        factory.setGuard(mp(), _loosest(), _key());
        assertEq(factory.guardCount(_id()), placedUnder + 1, "guards are logged");
        assertEq(factory.guardOf(_id()).poolId, bytes32(0));
        assertEq(uint256(factory.guardOf(_id()).maxPremiumBps), 0);
        assertEq(factory.guardAt(_id(), placedUnder - 1).poolId, _poolId(), "the placement guard is kept");
        // The guard in force alone would pass the owner's own buy...
        assertEq(uint256(factory.checkOpen(mp())), 0);
        // ...but the live order never fills under it: dropping the pool the order was placed under ends the order at
        // the rogue keeper's diverting fill (v11; v9 and v10 held the fill to the placement pool and reverted), and
        // its deposit goes back to the owner.
        uint256 reserve = account().reserved(address(d.usdg));
        uint256 wallet = usdg().balanceOf(user);
        uint256 held = pos(NVDA, acct).collateral;
        s = _divert(accountIn, floor, rogue);
        vm.prank(rogue, rogue);
        assertEq(account().fillChunk(_id(), 1, s), 0, "nothing filled");
        assertEq(pos(NVDA, acct).collateral, held);
        assertEq(orderOf(_id()).chunksLeft, 0, "order ended");
        assertEq(usdg().balanceOf(user) - wallet, reserve, "deposit back");
    }

    // B:M-4: GAP4's second case: the ages an order was placed under can't be widened under it.
    function test_BM4_loosenedAgesDontReachLiveOrder() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        SkateAccountFactory.Guard memory g = testGuard(mp(), 1e6);
        for (uint256 i; i < 4; ++i) {
            if (g.maxAge[i] != 0) g.maxAge[i] = 1 hours;
        }
        factory.setGuard(mp(), g, _key());
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        rest.deadline = uint40(vm.getBlockTimestamp() + 7 days);
        _place(first, rest);

        // The feeds stop; two days pass: past the order's 1h, within the 5 days any guard may allow.
        vm.warp(vm.getBlockTimestamp() + 2 days);
        bytes memory stale = abi.encodeWithSelector(SkateAccountFactory.StalePrice.selector, _nvdaFeed());
        _honestFillReverts(keeper, stale);

        // No ages at all is refused outright (B:I-5); the longest ages go in at once.
        SkateAccountFactory.Guard memory none;
        none.minChunk = 1e6;
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(mp(), none, _key());
        factory.setGuard(mp(), _loosest(), _key());
        assertEq(uint256(factory.checkOpen(mp())), 0, "the owner's own buys follow the new guard");
        // The live order keeps its 1h ages.
        _honestFillReverts(keeper, stale);
        assertEq(orderOf(_id()).chunksLeft, 3);
    }

    // B:M-4 / A:F-01: the session an order was placed under can't be switched off under it: a Saturday loosening to
    // a non-session guard still leaves its fills closed.
    function test_BM4_sessionKeptWhenGuardLoosened() public {
        _warpTo(FRI + 18 hours);
        _fresh();
        _placeProd(4 days);
        _warpTo(SAT + 12 hours);
        _fresh();
        d.marketMaker.alignAll();
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.SessionClosed.selector));
        factory.setGuard(mp(), _loosestOnPool(), _key());
        assertFalse(factory.guardOf(_id()).session);
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.SessionClosed.selector));
        assertEq(orderOf(_id()).chunksLeft, 3);
    }

    // B:M-4 / B:M-1: the pool check after the route reads the placement guard too: with the guard loosened under the
    // order to the highest premium on the same pool (v11: dropping the pool ends the order), B's lift-park-unwind route
    // still fails after its route.
    function test_BM4_postRouteCheckKeepsPlacementGuard() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _placeProd(3 days);
        uint256 got = poolSwap(attacker, NVDA, address(nvda()), 2_500e18);
        vm.warp(vm.getBlockTimestamp() + 61);
        _fresh();
        factory.setGuard(mp(), _loosestOnPool(), _key());
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.PoolBelowOracle.selector));

        uint256 lifted = poolSwap(keeper, NVDA, address(usdg()), got);
        assertLt(_gapBps(), 300, "lifted: both guards pass before the route");
        vm.prank(keeper, keeper);
        nvda().transfer(d.uniswap.universalRouter, lifted);
        (, uint256 accountIn, uint256 fair,) = _bounds();
        Swap memory s = _unwindAndDivert(accountIn, fair, keeper);
        vm.prank(keeper, keeper);
        vm.expectRevert(SkateAccountFactory.PoolBelowOracle.selector);
        account().fillChunk(_id(), 1, s);
        assertEq(orderOf(_id()).chunksLeft, 3);
    }

    // B:M-4: a new order placed after the loosening follows the new guard; tightening reaches live orders at once
    // (a fill passes both the guard it was placed under and the one in force).
    function test_BM4_newOrderFollowsNewGuard() public {
        _warpTo(TUE + 15 hours);
        _fresh();
        _placeProd(3 days);
        poolSwap(attacker, NVDA, address(nvda()), 5_000e18);
        vm.warp(vm.getBlockTimestamp() + 61);
        _fresh();
        factory.setGuard(mp(), _loosest(), _key());
        // Dropping the pool ends the order at its next fill (v11; v9 and v10 refused the fill PoolBelowOracle).
        assertEq(_fill(), 0);
        assertEq(orderOf(_id()).chunksLeft, 0);

        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _chunkSetup();
        rest.deadline = uint40(vm.getBlockTimestamp() + 3 days);
        _place(first, rest);
        assertEq(uint256(orderOf(_id()).guard), factory.guardCount(_id()) + 1, "placed under the loosened guard");
        vm.warp(vm.getBlockTimestamp() + 61);
        assertGt(_fill(), 0, "fills under the guard it was placed under");
        assertEq(orderOf(_id()).chunksLeft, 2);

        // The production guard back in force: the same order's next fill is refused at once.
        _prodGuard();
        assertGt(_gapBps(), 300);
        vm.warp(vm.getBlockTimestamp() + 61);
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.PoolBelowOracle.selector));
    }
}

/// @notice B:L-11, B:I-20, B:I-12, B:I-5 and A:H593: what a guard accepts and what it checks.
contract V9GuardConfigTest is V9PoolGuardBase {
    function _openParams() internal returns (SkateAccount.OpenParams memory p) {
        p = openArgs(5e18, 20_000, urSwap(address(d.usdg)));
        p.deadline = vm.getBlockTimestamp() + DEADLINE;
        p.maxLtv = 0.7e18;
    }

    function _openReverts(bytes memory err) internal {
        SkateAccount.OpenParams memory p = _openParams();
        vm.prank(user);
        vm.expectRevert(err);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    function _opens() internal {
        SkateAccount.OpenParams memory p = _openParams();
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    /* B:L-11 */

    // B:L-11: in session a stock market's feed may be at most SESSION_PRICE_AGE (26h) old whatever the guard's own
    // 100h: a feed dead mid-week stops opens and fills after a day, not four.
    function test_BL11_sessionCapsStockFeedAgeAt26h() public {
        _warpTo(WED + 12 hours);
        _fresh();
        _placeProd(3 days);
        vm.warp(vm.getBlockTimestamp() + 61);
        _fresh();
        d.marketMaker.alignAll();
        assertFalse(factory.sessionClosed());
        uint256 t = vm.getBlockTimestamp();
        int256 answer = market(NVDA).feed.latestAnswer();
        bytes memory stale = abi.encodeWithSelector(SkateAccountFactory.StalePrice.selector, _nvdaFeed());

        _stampNvda(answer, t - 26 hours - 1);
        vm.expectRevert(stale);
        factory.checkOpen(mp());
        _openReverts(stale);
        _honestFillReverts(keeper, stale);

        // Exactly 26h old: opens and fills go through.
        _stampNvda(answer, t - 26 hours);
        assertEq(uint256(factory.checkOpen(mp())), 300);
        assertGt(_fill(), 0);
        assertEq(orderOf(_id()).chunksLeft, 2);
    }

    // B:L-11: out of session the guard's own age applies to the owner (100h covers a long weekend); keeper fills wait
    // for the session.
    function test_BL11_outOfSessionFeedMustHaveBeenFreshAtClose() public {
        _warpTo(FRI + 18 hours);
        _fresh();
        _placeProd(4 days);
        _warpTo(SAT + 12 hours);
        d.usdgFeed.setAnswer(1e8, vm.getBlockTimestamp());
        d.marketMaker.alignAll();
        uint256 t = vm.getBlockTimestamp();
        int256 answer = market(NVDA).feed.latestAnswer();

        // Saturday 12:00 UTC, 12h into the closed session: a price that was at most 26h old at the close passes the
        // owner's check (38h old now); the keeper is refused whatever the price.
        _stampNvda(answer, t - 38 hours);
        assertEq(uint256(factory.checkOpen(mp())), 300, "fresh at the close");
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.SessionClosed.selector));
        _opens();

        // A second older: it was already stale when the session closed (B:L-11: a feed that died mid-week stays
        // refused over the weekend).
        _stampNvda(answer, t - 38 hours - 1);
        bytes memory stale = abi.encodeWithSelector(SkateAccountFactory.StalePrice.selector, _nvdaFeed());
        vm.expectRevert(stale);
        factory.checkOpen(mp());
        _openReverts(stale);
    }

    // A:F-01 (holiday closures): on a Monday holiday the owner's check still takes Friday's last price, judged from the
    // weekend's start, while the keeper is refused. v9 needed the closure to start with the weekend, Saturday 00:00 UTC
    // (one from the Monday itself judged that price from Monday and refused the owner too); v10 walks back through the
    // weekend either way.
    function test_AF01_mondayHolidayClosureStartsWithTheWeekend() public {
        _warpTo(FRI + 23 hours);
        _fresh();
        _placeProd(4 days);
        uint256 lastRound = vm.getBlockTimestamp();
        int256 answer = market(NVDA).feed.latestAnswer();
        _warpTo(SAT);
        uint256 sat = vm.getBlockTimestamp();
        _warpTo(MON + 12 hours);
        d.usdgFeed.setAnswer(1e8, vm.getBlockTimestamp());
        d.marketMaker.alignAll();
        _stampNvda(answer, lastRound);
        assertFalse(factory.sessionClosed(), "a normal Monday is open");

        SkateAccountFactory.Closure[] memory list = new SkateAccountFactory.Closure[](1);
        list[0] = SkateAccountFactory.Closure({from: uint40(sat + 2 days), until: uint40(sat + 3 days + 2 hours)});
        factory.setClosures(_withCalendar(list));
        assertTrue(factory.sessionClosed());
        assertEq(uint256(factory.checkOpen(mp())), 300, "a Monday closure runs on from the weekend");

        list[0].from = uint40(sat);
        factory.setClosures(_withCalendar(list));
        assertEq(uint256(factory.checkOpen(mp())), 300, "Friday's last price, judged from the weekend");
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.SessionClosed.selector));
        vm.clearMockedCalls();
    }

    /* B:I-20 */

    function _probe(bool on) internal {
        SkateAccountFactory.Guard memory g = testGuard(mp(), 1e6);
        g.pauseProbe = on;
        factory.setGuard(mp(), g, _key());
    }

    function _paused(bytes memory answer) internal {
        vm.mockCall(address(nvda()), abi.encodeWithSignature("oraclePaused()"), answer);
        vm.expectRevert(SkateAccountFactory.PricePaused.selector);
        factory.checkOpen(mp());
        vm.clearMockedCalls();
    }

    function _notPaused(bytes memory answer) internal {
        vm.mockCall(address(nvda()), abi.encodeWithSignature("oraclePaused()"), answer);
        factory.checkOpen(mp());
        vm.clearMockedCalls();
    }

    // B:I-20: with guard.pauseProbe, a collateral that doesn't answer oraclePaused() (or answers anything but a clean
    // false) counts as paused: opens and fills stop. A clean false passes.
    function test_BI20_probeMissingOrMalformedCountsAsPaused() public {
        _place();
        _probe(true);
        // A token without oraclePaused() (the mock answers it since the audits, so take it away).
        vm.mockCallRevert(address(nvda()), abi.encodeWithSignature("oraclePaused()"), "");
        vm.expectRevert(SkateAccountFactory.PricePaused.selector);
        factory.checkOpen(mp());
        _openReverts(abi.encodeWithSelector(SkateAccountFactory.PricePaused.selector));
        vm.warp(vm.getBlockTimestamp() + 61);
        d.marketMaker.alignAll();
        _honestFillReverts(keeper, abi.encodeWithSelector(SkateAccountFactory.PricePaused.selector));

        _paused(abi.encode(true, true)); // two words
        _paused(abi.encode(uint256(2))); // a word that isn't a bool
        _paused(hex"01"); // short
        _paused(""); // nothing
        _paused(abi.encode(true));
        vm.mockCallRevert(address(nvda()), abi.encodeWithSignature("oraclePaused()"), "gone");
        vm.expectRevert(SkateAccountFactory.PricePaused.selector);
        factory.checkOpen(mp());
        vm.clearMockedCalls();

        vm.mockCall(address(nvda()), abi.encodeWithSignature("oraclePaused()"), abi.encode(false));
        factory.checkOpen(mp());
        assertGt(_fill(), 0, "a clean false lets the fill through");
        _opens();
    }

    // B:I-20: without the probe (crypto, the yield tokens, the testnet mocks) a missing or malformed answer is no
    // pause; a clean true still is.
    function test_BI20_noProbeMissingIsFine() public {
        assertFalse(factory.guardOf(_id()).pauseProbe);
        factory.checkOpen(mp());
        _notPaused(abi.encode(true, true));
        _paused(abi.encode(uint256(2))); // any word but false is a pause, probe or not
        _notPaused(hex"01");
        _notPaused(abi.encode(false));
        _paused(abi.encode(true));
        _opens();
    }

    /* B:I-12 */

    // B:I-12: setGuard refuses a pool with hooks (a hook could steer the price the guard reads), even a live one of
    // the market's two tokens.
    function test_BI12_hookedPoolRefused() public {
        PoolKey memory k = _key();
        k.fee = 0x800000; // a dynamic fee lets a hook with no flags initialize
        k.hooks = IHooks(address(uint160(0xC0DE) << 16));
        (uint160 sqrtP,,,) = StateLibrary.getSlot0(d.uniswap.poolManager, PoolIdLibrary.toId(_key()));
        d.uniswap.poolManager.initialize(k, sqrtP);
        (uint160 hooked,,,) = StateLibrary.getSlot0(d.uniswap.poolManager, PoolIdLibrary.toId(k));
        assertGt(hooked, 0, "the hooked pool is live");

        SkateAccountFactory.Guard memory g = testGuard(mp(), 1e6);
        g.maxPremiumBps = 300;
        g.poolId = PoolId.unwrap(PoolIdLibrary.toId(k));
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(mp(), g, k);

        g.poolId = _poolId();
        factory.setGuard(mp(), g, _key());
        assertEq(factory.guardOf(_id()).poolId, _poolId());
    }

    // B:I-12: setGuard refuses a pool that was never initialized (the guard would read it as no pool at all).
    function test_BI12_uninitializedPoolRefused() public {
        PoolKey memory k = _key();
        k.fee = 1_234;
        (uint160 sqrtP,,,) = StateLibrary.getSlot0(d.uniswap.poolManager, PoolIdLibrary.toId(k));
        assertEq(sqrtP, 0, "never initialized");
        SkateAccountFactory.Guard memory g = testGuard(mp(), 1e6);
        g.maxPremiumBps = 300;
        g.poolId = PoolId.unwrap(PoolIdLibrary.toId(k));
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(mp(), g, k);
    }

    /* B:I-5 */

    // B:I-5: an oracle that reads feeds needs an age on each: all-zero ages (no age check) are refused there.
    function test_BI5_zeroAgesRefusedOnFeedOracle() public {
        assertTrue(_nvdaFeed() != address(0));
        SkateAccountFactory.Guard memory g;
        g.maxPremiumBps = 300;
        g.minChunk = 1e6;
        g.poolId = _poolId();
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(mp(), g, _key());

        // Nor may one feed it uses go without.
        g = testGuard(mp(), 1e6);
        assertTrue(IChainlinkOracleLike(mp().oracle).QUOTE_FEED_1() != address(0));
        g.maxAge[2] = 0;
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(mp(), g, _key());

        factory.setGuard(mp(), testGuard(mp(), 1e6), _key());
    }

    // B:I-5: an oracle with no feeds (a vault's) takes no ages, and none may be set.
    function test_BI5_vaultOracleTakesNoAges() public {
        // spUSDG's oracle as SkateSystem deploys it: a MorphoChainlinkOracleV2 reading the vault, no feeds.
        SkateMockSparkVault vault =
            new SkateMockSparkVault(address(d.usdg), "Spark USDG", "spUSDG", SPUSDG_VSR, 0, address(this));
        address o = d.oracleFactory
            .createMorphoChainlinkOracleV2(
                address(vault), 1e8, address(0), address(0), 6, address(0), 1, address(0), address(0), 6, "v9"
            );
        MarketParams memory v = MarketParams({
            loanToken: address(d.usdg), collateralToken: address(vault), oracle: o, irm: d.irm, lltv: 0.915e18
        });
        assertEq(IChainlinkOracleLike(o).BASE_FEED_1(), address(0));
        assertEq(IChainlinkOracleLike(o).QUOTE_FEED_1(), address(0));
        PoolKey memory none;
        SkateAccountFactory.Guard memory g;
        g.maxPremiumBps = 50;
        g.minChunk = 1e6;
        factory.setGuard(v, g, none);
        assertEq(factory.guardCount(MarketParamsLib.id(v)), 1);
        g.maxAge[0] = 1 hours;
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        factory.setGuard(v, g, none);
    }

    // B:I-5: a market can't be listed before it has a guard (it would trade with none in between).
    function test_BI5_listingNeedsAGuard() public {
        SkateAccountFactory f =
            new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 0, 0, d.uniswap.poolManager, movesModule(d.morpho));
        assertEq(f.guardCount(_id()), 0);
        vm.expectRevert(SkateAccountFactory.BadGuard.selector);
        f.setMarket(mp(), true, FEE_BPS);
        // Configuring it unlisted is fine.
        f.setMarket(mp(), false, FEE_BPS);
        assertFalse(f.isListed(_id()));
        vm.expectRevert(SkateAccountFactory.MarketNotListed.selector);
        f.checkOpen(mp());
        f.setGuard(mp(), testGuard(mp(), 1e6), _key());
        f.setMarket(mp(), true, FEE_BPS);
        assertTrue(f.isListed(_id()));
        f.checkOpen(mp());
    }

    /* A:H593 */

    function _price(uint256 p) internal {
        vm.mockCall(mp().oracle, abi.encodeWithSelector(IOracle.price.selector), abi.encode(p));
    }

    // A:H593: a buy with the oracle pricing 0 reverts OracleUnavailable (v8: Panic 0x12, a division by zero inside
    // the try's success block), from swapBounds, checkBuy and the owner's open alike.
    function test_AH593_buyAtZeroPriceIsOracleUnavailable() public {
        _price(0);
        vm.expectRevert(SkateAccountFactory.OracleUnavailable.selector);
        factory.swapBounds(mp(), 1e6, false, 0, 0);
        vm.expectRevert(SkateAccountFactory.OracleUnavailable.selector);
        factory.checkBuy(mp(), 1_000e6, 150, 0, 100, 0);

        deal(address(d.usdg), user, 1_000e6);
        SkateAccount.OpenParams memory p;
        p.market = mp();
        p.depositLoan = 1_000e6;
        p.maxOracleDeviationBps = 150;
        p.deadline = vm.getBlockTimestamp() + DEADLINE;
        p.maxFeeBps = 100;
        p.maxLtv = 0.7e18;
        p.swap = urSwap(address(d.usdg));
        vm.prank(user);
        vm.expectRevert(SkateAccountFactory.OracleUnavailable.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    // A:H593: a sale the oracle prices at 0 gets fair 0 and just its own minimum (as when the oracle reverts).
    function test_AH593_saleAtZeroPriceGetsFairZero() public {
        _price(0);
        (uint256 fair, uint256 minimum) = factory.swapBounds(mp(), 1e18, true, 2_000, 7);
        assertEq(fair, 0);
        assertEq(minimum, 7);
        uint256 bps;
        (fair, bps) = factory.saleTerms(mp(), 1e18);
        assertEq(fair, 0);
        assertEq(bps, FEE_BPS);

        vm.clearMockedCalls();
        vm.mockCallRevert(mp().oracle, abi.encodeWithSelector(IOracle.price.selector), "down");
        vm.expectRevert(SkateAccountFactory.OracleUnavailable.selector);
        factory.swapBounds(mp(), 1e6, false, 0, 0);
        (fair, minimum) = factory.swapBounds(mp(), 1e18, true, 2_000, 7);
        assertEq(fair, 0);
        assertEq(minimum, 7);
    }
}
