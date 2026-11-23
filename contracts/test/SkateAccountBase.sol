// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {
    IMorpho,
    MarketParams,
    Id,
    Position,
    Authorization,
    Signature
} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {Call} from "../lib/bundler3/src/interfaces/IBundler3.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";

import {SkateAccount, Swap, SignedAuthorization} from "../src/SkateAccount.sol";
import {SkateAccountCore} from "../src/SkateAccountCore.sol";
import {SkateAccountFactory, IChainlinkOracleLike} from "../src/SkateAccountFactory.sol";
import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";
import {PreLiquidationParams} from "../src/SkateAccount.sol";
import {SkateTestBase, IPreLiquidationFactory} from "./SkateLeverage.t.sol";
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

/// @dev Morpho PreLiquidation's entry point, for trimming in tests.
interface IPreLiquidate {
    function preLiquidate(address borrower, uint256 seizedAssets, uint256 repaidShares, bytes calldata data)
        external
        returns (uint256, uint256);
}

/// @dev Shared setup for the account tests: a factory with UniversalRouter and a mock aggregator allowed, every
/// market listed at a 5 bps trade fee, and the test user's approvals to its (not yet deployed) account.
abstract contract SkateAccountBase is SkateTestBase {
    using MorphoBalancesLib for IMorpho;

    SkateAccountFactory internal factory;
    address internal plFactory;
    address internal treasury = makeAddr("treasury");
    address internal acct;
    MockAggregator internal aggregator;
    /// @dev The accounts' moves module (v12), deployed once in setUp: a factory built after a vm.expectRevert must
    /// not deploy it (or call it) first, or the expected revert would land on that call instead.
    address internal movesImpl;

    uint16 internal constant FEE_BPS = 5;
    uint16 internal constant DEV_BPS = 150;

    function setUp() public virtual {
        vm.warp(1_790_000_000);
        _deploy();
        plFactory = deployCode("PreLiquidationFactory.sol:PreLiquidationFactory", abi.encode(address(d.morpho)));
        movesImpl = movesModule(d.morpho);
        factory = new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 0, 0, d.uniswap.poolManager, movesImpl);
        for (uint256 i; i < d.markets.length; ++i) {
            // Chunk orders need a market minimum (v8): 1 USDG, so the tests' orders all clear it. A market lists only
            // once it has a guard (v9).
            factory.setGuard(market(i).params, testGuard(market(i).params, 1e6), market(i).poolKey);
            factory.setMarket(market(i).params, true, FEE_BPS);
        }
        factory.setClosures(_withCalendar(new SkateAccountFactory.Closure[](0)));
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

    /// @dev `list` and a one-second closure as far ahead as the factory takes (v11: MAX_CALENDAR_AHEAD), so the closure
    /// calendar doesn't run out under the tests: from v10 keeper fills on session markets stop once it does
    /// (calendarEnd).
    function _withCalendar(SkateAccountFactory.Closure[] memory list)
        internal
        view
        returns (SkateAccountFactory.Closure[] memory out)
    {
        out = new SkateAccountFactory.Closure[](list.length + 1);
        for (uint256 i; i < list.length; ++i) {
            out[i] = list[i];
        }
        uint256 end = vm.getBlockTimestamp() + 730 days;
        out[list.length] = SkateAccountFactory.Closure({from: uint40(end - 1), until: uint40(end)});
    }

    /// @dev A guard the factory accepts on `m` (v9 refuses all-zero ages on an oracle with feeds): the longest age
    /// allowed for every feed the oracle uses, so only the tests that set a guard of their own check prices.
    function testGuard(MarketParams memory m, uint128 minChunk_)
        internal
        view
        returns (SkateAccountFactory.Guard memory g)
    {
        IChainlinkOracleLike o = IChainlinkOracleLike(m.oracle);
        uint32 age = factory.MAX_PRICE_AGE();
        if (o.BASE_FEED_1() != address(0)) g.maxAge[0] = age;
        if (o.BASE_FEED_2() != address(0)) g.maxAge[1] = age;
        if (o.QUOTE_FEED_1() != address(0)) g.maxAge[2] = age;
        if (o.QUOTE_FEED_2() != address(0)) g.maxAge[3] = age;
        g.minChunk = minChunk_;
    }

    function mp() internal view returns (MarketParams memory) {
        return market(NVDA).params;
    }

    /// @dev A UniversalRouter buy of NVDA with exactly `amountIn` USDG, as the SDK and keeper build it (2026-10-29
    /// S-01): SETTLE(amountIn) and a SWEEP of the router's USDG back to the account. urSwap sells the router's whole
    /// balance, the SDK's sale shape, which tests that tweak a buy's amounts after building it keep using.
    function urBuy(uint256 amountIn) internal view returns (Swap memory) {
        return Swap({
            target: d.uniswap.universalRouter,
            spender: address(0),
            prefund: true,
            data: SkateBundles.swapCalldata(
                market(NVDA).poolKey, address(d.usdg), amountIn, SkateBundles.Bounds(0, 0), acct, block.timestamp
            )
        });
    }

    /// @dev What a chunk fill of `amount` loan token on NVDA swaps: skate9's fee is the lower of the one in force and
    /// the order's (checkBuy), rounded up.
    function fillIn(uint256 amount, uint16 orderFee) internal view returns (uint256) {
        uint256 bps = factory.feeBps(market(NVDA).id);
        if (orderFee < bps) bps = orderFee;
        return amount - (amount * bps + 9_999) / 10_000;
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
            maxFeeBps: 100,
            maxLtv: 1e18,
            swap: s
        });
    }

    /// @dev First trade: deploy the account and open in one transaction.
    function openFirst(uint256 equity, uint256 leverageBps) internal {
        SkateAccount.OpenParams memory p = openArgs(equity, leverageBps, urSwap(address(d.usdg)));
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    /// @dev What's left of `amount` after skate9's fee: what a buy swaps, and what a withdrawal sends the owner.
    function afterFee(uint256 amount) internal pure returns (uint256) {
        // v9 rounds every fee up.
        return amount - (amount * FEE_BPS + 9_999) / 10_000;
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

    /// @dev The smallest owner action: add 1 wei of collateral (free: nothing is bought).
    function poke() internal {
        SkateAccount.OpenParams memory p;
        p.market = mp();
        p.depositCollateral = 1;
        p.deadline = type(uint256).max;
        vm.prank(user);
        account().open(p);
    }

    function account() internal view returns (SkateAccount) {
        return SkateAccount(acct);
    }

    /// @dev The account's live order on market `id` (empty when there is none).
    function orderOf(Id id) internal view returns (SkateAccountCore.ChunkOrder memory o) {
        (Id[] memory ids, SkateAccountCore.ChunkOrder[] memory orders) = account().liveOrders();
        for (uint256 i; i < ids.length; ++i) {
            if (Id.unwrap(ids[i]) == Id.unwrap(id)) return orders[i];
        }
    }
}
