// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IMorpho, MarketParams, Id, Position} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MarketParamsLib} from "../../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";
import {MorphoBalancesLib} from "../../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";

import {SkateAccount} from "../../src/SkateAccount.sol";
import {SkateAccountCore, Swap, SignedAuthorization, ChunkParams} from "../../src/SkateAccountCore.sol";
import {SkateAccountMoves, MigrateParams} from "../../src/SkateAccountMoves.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {SkateBundles} from "../SkateBundles.sol";
import {IPreLiquidationFactory} from "../SkateLeverage.t.sol";
import {MockAggregator} from "../SkateAccountBase.sol";
import {SkateAccountV5Base} from "../SkateAccountV5.t.sol";

/// @dev A route that calls `target` with `call` while the account's sale runs, and bubbles the inner revert. If the
/// inner call goes through it reverts "reentered", so a test expecting the inner error can't pass by accident.
contract V12ReenterRoute {
    function reenter(address target, bytes calldata call) external {
        (bool ok, bytes memory ret) = target.call(call);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
        revert("reentered");
    }
}

/// @dev A prefunded sale route that first puts 1 wei of the collateral it was sent into the account's position on
/// `mp` (anyone may supply collateral for anyone on Morpho), then sells the rest on UniversalRouter to the account.
contract V12PokeRoute {
    function sell(IMorpho morpho, MarketParams calldata mp, address acct, address router, PoolKey calldata pool)
        external
    {
        IERC20 c = IERC20(mp.collateralToken);
        c.approve(address(morpho), 1);
        morpho.supplyCollateral(mp, 1, acct, "");
        c.transfer(router, c.balanceOf(address(this)));
        (bool ok, bytes memory ret) = router.call(
            SkateBundles.swapCalldata(pool, address(c), SkateBundles.Bounds(0, 0), acct, block.timestamp)
        );
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}

/// @dev Shared setup for the v12 move tests: next to NVDA's 77% market, two more NVDA/USDG markets with the same
/// oracle, IRM and pool, mirroring Robinhood mainnet's Galaxy (62.5%) and Thesis (38.5%) markets, each listed with a
/// fee of its own and funded with USDG.
abstract contract V12Base is SkateAccountV5Base {
    using MorphoBalancesLib for IMorpho;
    using MarketParamsLib for MarketParams;

    uint256 internal GALAXY;
    uint256 internal THESIS;
    uint16 internal constant GALAXY_FEE = 20;
    uint16 internal constant THESIS_FEE = 8;
    uint256 internal constant LIQUIDITY = 2_000_000e6;

    /// @dev MarketMigrated's data, decoded.
    struct Moved {
        uint256 collateral;
        uint256 debt;
        uint256 sold;
        uint256 received;
        uint256 pulledLoan;
        uint256 pulledCollateral;
        uint256 borrowed;
    }

    function setUp() public virtual override {
        super.setUp();
        GALAXY = _addMarket(0.625e18, GALAXY_FEE);
        THESIS = _addMarket(0.385e18, THESIS_FEE);
        deal(address(d.usdg), user, 100_000e6);
        factory.setKeeper(keeper);
    }

    /* MARKETS */

    /// @dev A new NVDA/USDG market at `lltv` (same oracle, IRM and pool as NVDA's), funded, guarded and listed at
    /// `fee`. Returns its index in d.markets.
    function _addMarket(uint256 lltv, uint16 fee) internal returns (uint256 i) {
        MarketDeployment memory m = d.markets[NVDA];
        if (!d.morpho.isLltvEnabled(lltv)) d.morpho.enableLltv(lltv);
        m.params.lltv = lltv;
        m.id = m.params.id();
        d.morpho.createMarket(m.params);
        deal(address(d.usdg), address(this), LIQUIDITY);
        d.usdg.approve(address(d.morpho), LIQUIDITY);
        d.morpho.supply(m.params, LIQUIDITY, 0, address(this), "");
        factory.setGuard(m.params, testGuard(m.params, 1e6), m.poolKey);
        factory.setMarket(m.params, true, fee);
        d.markets.push(m);
        i = d.markets.length - 1;
    }

    /// @dev The NVDA/USDG market at `lltv`, made if there isn't one.
    function _marketAt(uint256 lltv) internal returns (uint256) {
        for (uint256 i; i < d.markets.length; ++i) {
            if (d.markets[i].params.collateralToken == address(nvda()) && d.markets[i].params.lltv == lltv) return i;
        }
        return _addMarket(lltv, 10);
    }

    function _mp(uint256 i) internal view returns (MarketParams memory) {
        return market(i).params;
    }

    /* POSITIONS */

    /// @dev Open `equity` NVDA at `leverageBps` on market `i` in the user's account (deploying it if needed).
    function _openOn(uint256 i, uint256 equity, uint256 leverageBps) internal {
        uint256 minOut = equity * (leverageBps - 10_000) / 10_000;
        uint256 borrowAssets = quoteIn(i, address(d.usdg), minOut) * 10_050 / 10_000;
        // Field by field: a struct literal this wide runs the IR out of stack.
        SkateAccount.OpenParams memory p;
        p.market = _mp(i);
        p.depositCollateral = equity;
        p.borrowAssets = borrowAssets;
        p.minCollateralOut = minOut;
        p.maxOracleDeviationBps = DEV_BPS;
        p.deadline = vm.getBlockTimestamp() + DEADLINE;
        p.maxFeeBps = 100;
        p.maxLtv = 1e18;
        p.swap = urSwap(address(d.usdg));
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    /// @dev Put `amount` NVDA in the user's account on market `i`, with no debt.
    function _depositOn(uint256 i, uint256 amount) internal {
        SkateAccount.OpenParams memory p;
        p.market = _mp(i);
        p.depositCollateral = amount;
        p.deadline = type(uint256).max;
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    function _debt(uint256 i, address who) internal view returns (uint256) {
        return d.morpho.expectedBorrowAssets(_mp(i), who);
    }

    /// @dev `who`'s LTV on market `i` (WAD), interest brought up to date.
    function _ltv(uint256 i, address who) internal returns (uint256) {
        d.morpho.accrueInterest(_mp(i));
        (uint256 debt, uint256 val) = factory.health(_mp(i), who);
        if (debt == 0) return 0;
        return val == 0 ? type(uint256).max : debt * 1e18 / val;
    }

    function _price() internal view returns (uint256) {
        return IOracle(market(NVDA).oracle).price();
    }

    /// @dev Oracle value of `amount` NVDA, in USDG.
    function _worth(uint256 amount) internal view returns (uint256) {
        return amount * _price() / 1e36;
    }

    /// @dev Make transfers of `token` to the fee recipient fail, as a frozen (blocklisted) address would.
    function _freeze(address token) internal {
        vm.mockCallRevert(token, abi.encodeWithSelector(IERC20.transfer.selector, treasury), "frozen");
    }

    function _feeOf(uint256 amount, uint256 bps) internal pure returns (uint256) {
        return (amount * bps + 9_999) / 10_000;
    }

    /* MOVES */

    /// @dev A move of the account's own position from market `from` to `to`, with nothing added and no ceiling.
    function _params(uint256 from, uint256 to) internal view returns (MigrateParams memory p) {
        p.from = _mp(from);
        p.to = _mp(to);
        p.source = acct;
        p.maxFeeBps = 100;
        p.maxOracleDeviationBps = DEV_BPS;
        p.maxLtv = 1e18;
        p.deadline = vm.getBlockTimestamp() + DEADLINE;
    }

    /// @dev Run `p` as the user (through createAndCall, so a fresh account works too) and decode its MarketMigrated.
    function _move(MigrateParams memory p) internal returns (Moved memory) {
        return _moveAs(user, p);
    }

    function _moveAs(address who, MigrateParams memory p) internal returns (Moved memory) {
        vm.recordLogs();
        vm.prank(who);
        factory.createAndCall(abi.encodeCall(SkateAccountMoves.migrateMarket, (p)));
        return _moved();
    }

    function _moved() internal returns (Moved memory m) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics.length > 0 && logs[i].topics[0] == SkateAccountCore.MarketMigrated.selector) {
                // MarketMigrated's data is seven words, which is how Moved encodes.
                m = abi.decode(logs[i].data, (Moved));
                return m;
            }
        }
        revert("no MarketMigrated");
    }

    /// @dev What every move must leave: `source` gone from `from`, the account `a` at or under `maxLtv` on `to`, and
    /// nothing in the account but what live orders reserve, with no approval left to Morpho.
    function _assertMoved(address a, uint256 from, uint256 to, address source, uint256 maxLtv) internal {
        assertEq(pos(from, source).collateral, 0, "from: no collateral left");
        assertEq(pos(from, source).borrowShares, 0, "from: no debt left");
        assertLe(_ltv(to, a), maxLtv, "to: at or under maxLtv");
        assertEq(usdg().balanceOf(a), SkateAccount(a).reserved(address(d.usdg)), "only reserved USDG stays");
        assertEq(nvda().balanceOf(a), SkateAccount(a).reserved(address(nvda())), "no NVDA stays");
        assertEq(usdg().allowance(a, address(d.morpho)), 0, "no USDG approval left");
        assertEq(nvda().allowance(a, address(d.morpho)), 0, "no NVDA approval left");
    }

    /* ROUTES */

    /// @dev UniversalRouter sale of everything the account prefunds, to the account.
    function _urSell() internal view returns (Swap memory) {
        return urSwap(address(nvda()));
    }

    /// @dev Aggregator-style sale of exactly `amountIn` NVDA (approved, pulled), to the account.
    function _aggSell(uint256 amountIn) internal view returns (Swap memory) {
        return Swap({
            target: address(aggregator),
            spender: address(aggregator),
            prefund: false,
            data: abi.encodeCall(
                MockAggregator.swap,
                (d.uniswap.universalRouter, market(NVDA).poolKey, address(nvda()), amountIn, acct)
            )
        });
    }

    /// @dev A UniversalRouter swap of the router's whole `tokenIn` balance, paid to `recipient`.
    function _urSwapTo(address tokenIn, address recipient) internal view returns (Swap memory) {
        return Swap({
            target: d.uniswap.universalRouter,
            spender: address(0),
            prefund: true,
            data: SkateBundles.swapCalldata(
                market(NVDA).poolKey, tokenIn, SkateBundles.Bounds(0, 0), recipient, vm.getBlockTimestamp()
            )
        });
    }

    /* SOURCES */

    function _sigs(address w, uint256 pk, address a)
        internal
        view
        returns (SignedAuthorization memory allow, SignedAuthorization memory revoke)
    {
        uint256 n = d.morpho.nonce(w);
        allow = _signed(pk, w, a, true, n);
        revoke = _signed(pk, w, a, false, n + 1);
    }

    /// @dev An older skate9 factory (same code, listed as this factory's predecessor) with the user's account there
    /// holding a 2x NVDA position on NVDA's 77% market.
    function _olderAccount() internal returns (SkateAccountFactory old, address o) {
        (old, o) = _olderAccountOf(user);
        factory.setPredecessor(address(old), true);
    }

    function _olderAccountOf(address who) internal returns (SkateAccountFactory old, address o) {
        old = new SkateAccountFactory(d.morpho, address(this), treasury, plFactory, 0, 0, d.uniswap.poolManager, movesImpl);
        old.setGuard(mp(), testGuard(mp(), 1e6), market(NVDA).poolKey);
        old.setMarket(mp(), true, FEE_BPS);
        old.setRouter(d.uniswap.universalRouter, true);
        o = old.accountOf(who);
        if (nvda().balanceOf(who) < 10e18) deal(address(nvda()), who, 10e18);
        vm.prank(who);
        nvda().approve(o, type(uint256).max);
        SkateAccount.OpenParams memory p = openArgs(10e18, 20_000, _urSwapTo(address(d.usdg), o));
        vm.prank(who);
        old.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    /// @dev Let the user's account here take positions from the older account `o`.
    function _handOver(SkateAccountFactory old, address o) internal {
        old.setSuccessor(address(factory));
        factory.createAccount(user);
        vm.prank(user);
        SkateAccount(o).authorizeSuccessor(acct);
    }

    /* ORDERS */

    /// @dev Place a 4-chunk USDG order of `equity` at 2x on market `i` (3/4 of it reserved for the later chunks).
    function _placeOn(uint256 i, uint256 equity, uint64 maxLtv) internal {
        (SkateAccount.OpenParams memory first, ChunkParams memory rest) = _orderOn(i, equity, 1, maxLtv);
        _place(first, rest);
    }
}
