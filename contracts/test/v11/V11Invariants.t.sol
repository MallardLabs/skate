// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IMorpho, MarketParams, Id, Position} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IIrm} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IIrm.sol";
import {IOracle} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";

import {SkateAccount, Swap, ChunkParams} from "../../src/SkateAccount.sol";
import {SkateAccountCore} from "../../src/SkateAccountCore.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {SkateBundles} from "../SkateBundles.sol";
import {MockAggregator} from "../SkateAccountBase.sol";
import {SkateAccountV5Base} from "../SkateAccountV5.t.sol";

interface IAlign {
    function alignAll() external;
}

/// @dev Drives one user's account on NVDA through every account action, as the owner, the keeper and anyone, with
/// donations to the account and both routes in between. Reverts are expected (a stale route, an order that doesn't
/// exist yet); the invariants are checked after every call either way.
contract V11Handler is Test {
    uint256 internal constant BPS = 10_000;
    uint256 internal constant WAD = 1e18;
    /// The LTV ceiling every buy names; exits sell about what they repay, so none can raise the LTV past it either.
    uint64 public constant CEILING = 0.7e18;

    SkateAccountFactory public immutable factory;
    IMorpho public immutable morpho;
    IERC20 public immutable usdg;
    IERC20 public immutable nvda;
    address public immutable acct;
    address public immutable user;
    address public immutable keeper;
    address public immutable router;
    MockAggregator public immutable aggregator;
    address public immutable marketMaker;
    MarketParams internal mp;
    PoolKey internal key;
    Id public immutable id;

    /// Actions that went through, so a test can see the handler isn't all reverts.
    mapping(bytes4 => uint256) public landed;

    constructor(
        SkateAccountFactory factory_,
        MarketParams memory mp_,
        PoolKey memory key_,
        address user_,
        address keeper_,
        address router_,
        MockAggregator aggregator_,
        address marketMaker_,
        Id id_
    ) {
        factory = factory_;
        morpho = factory_.MORPHO();
        mp = mp_;
        key = key_;
        id = id_;
        usdg = IERC20(mp_.loanToken);
        nvda = IERC20(mp_.collateralToken);
        user = user_;
        keeper = keeper_;
        router = router_;
        aggregator = aggregator_;
        marketMaker = marketMaker_;
        acct = factory_.accountOf(user_);
    }

    function market() external view returns (MarketParams memory) {
        return mp;
    }

    /* ROUTES */

    function _route(address tokenIn, uint256 amountIn, bool viaAggregator) internal view returns (Swap memory) {
        if (viaAggregator) {
            return Swap({
                target: address(aggregator),
                spender: address(aggregator),
                prefund: false,
                data: abi.encodeCall(MockAggregator.swap, (router, key, tokenIn, amountIn, acct))
            });
        }
        // As the SDK sends them: a buy settles exactly its input and sweeps the router's rest back, a sale sells the
        // router's whole balance (S-01).
        uint256 settle = tokenIn == address(usdg) ? amountIn : type(uint256).max;
        return Swap({
            target: router,
            spender: address(0),
            prefund: true,
            data: SkateBundles.swapCalldata(key, tokenIn, settle, SkateBundles.Bounds(0, 0), acct, block.timestamp)
        });
    }

    /// @dev What a buy of `total` loan token swaps once skate9's fee is out.
    function _afterFee(uint256 total) internal view returns (uint256) {
        return total - (total * factory.feeBps(id) + BPS - 1) / BPS;
    }

    function _fund(IERC20 token, address to, uint256 amount) internal {
        deal(address(token), to, token.balanceOf(to) + amount);
    }

    function _call(bytes4 action, address from, bytes memory data) internal {
        vm.prank(from, from);
        (bool ok,) = (from == user ? address(factory) : acct)
        .call(from == user ? abi.encodeCall(SkateAccountFactory.createAndCall, (data)) : data);
        if (ok) ++landed[action];
    }

    /* OWNER */

    function open(uint256 equity, uint256 borrowBps, bool viaAggregator) external {
        equity = bound(equity, 100e6, 20_000e6);
        uint256 borrow = equity * bound(borrowBps, 0, 15_000) / BPS;
        _fund(usdg, user, equity);
        SkateAccount.OpenParams memory p = SkateAccount.OpenParams({
            market: mp,
            depositCollateral: 0,
            depositLoan: equity,
            borrowAssets: borrow,
            minCollateralOut: 1,
            maxOracleDeviationBps: 150,
            deadline: block.timestamp + 10 minutes,
            maxFeeBps: 100,
            maxLtv: CEILING,
            swap: _route(address(usdg), _afterFee(equity + borrow), viaAggregator)
        });
        _call(this.open.selector, user, abi.encodeCall(SkateAccount.open, (p)));
    }

    function openChunked(uint256 equity, uint256 borrowBps, uint256 chunks, bool viaAggregator) external {
        equity = bound(equity, 1_000e6, 20_000e6);
        chunks = bound(chunks, 1, 5);
        uint256 dep = equity / 4;
        uint256 borrow = dep * bound(borrowBps, 0, 15_000) / BPS;
        _fund(usdg, user, equity);
        SkateAccount.OpenParams memory first = SkateAccount.OpenParams({
            market: mp,
            depositCollateral: 0,
            depositLoan: dep,
            borrowAssets: borrow,
            minCollateralOut: 1,
            maxOracleDeviationBps: 150,
            deadline: block.timestamp + 10 minutes,
            maxFeeBps: 100,
            maxLtv: CEILING,
            swap: _route(address(usdg), _afterFee(dep + borrow), viaAggregator)
        });
        ChunkParams memory rest = ChunkParams({
            depositLoan: equity - dep,
            borrowAssets: borrow * 3,
            chunks: uint16(chunks),
            maxOracleDeviationBps: 150,
            minInterval: 60,
            deadline: uint40(block.timestamp + 1 hours),
            maxLtv: CEILING
        });
        _call(this.openChunked.selector, user, abi.encodeCall(SkateAccount.openChunked, (first, rest)));
    }

    function addCollateral(uint256 amount) external {
        amount = bound(amount, 1, 5e18);
        _fund(nvda, user, amount);
        SkateAccount.OpenParams memory p;
        p.market = mp;
        p.depositCollateral = amount;
        p.deadline = block.timestamp;
        _call(this.addCollateral.selector, user, abi.encodeCall(SkateAccount.open, (p)));
    }

    /// @dev Repay `pct`% of the debt by selling about 3% more collateral than it's worth (or close it all).
    function reduce(uint256 pct, bool viaAggregator, bool withdrawRest) external {
        Position memory p = morpho.position(id, acct);
        if (p.borrowShares == 0) return;
        pct = bound(pct, 1, 100);
        uint256 shares = pct == 100 ? type(uint256).max : uint256(p.borrowShares) * pct / 100;
        (uint256 debt,) = factory.health(mp, acct);
        uint256 sell = debt * pct / 100 * 1e36 / IOracle(mp.oracle).price() * 103 / 100;
        if (sell > p.collateral) sell = p.collateral;
        if (sell == 0) return;
        SkateAccount.ReduceParams memory r = SkateAccount.ReduceParams({
            market: mp,
            repayShares: shares,
            collateralToSell: sell,
            minLoanOut: 1,
            maxOracleDeviationBps: 150,
            withdrawRest: withdrawRest && pct == 100,
            deadline: block.timestamp + 10 minutes,
            swap: _route(address(nvda), sell, viaAggregator)
        });
        _call(this.reduce.selector, user, abi.encodeCall(SkateAccount.reduce, (r)));
    }

    /// @dev Repay `pct`% of the debt from the wallet; at 100%, withdraw everything too.
    function repay(uint256 pct) external {
        Position memory p = morpho.position(id, acct);
        if (p.borrowShares == 0 && p.collateral == 0) return;
        pct = bound(pct, 1, 100);
        (uint256 debt,) = factory.health(mp, acct);
        _fund(usdg, user, debt + 1e6);
        SkateAccount.RepayParams memory r = SkateAccount.RepayParams({
            market: mp,
            pull: debt + 1e6,
            repayShares: pct == 100 ? type(uint256).max : uint256(p.borrowShares) * pct / 100,
            withdrawCollateral: pct == 100 ? type(uint256).max : 0
        });
        if (r.repayShares == 0) return;
        _call(this.repay.selector, user, abi.encodeCall(SkateAccount.repay, (r)));
    }

    function cancel() external {
        _call(this.cancel.selector, user, abi.encodeCall(SkateAccount.cancelOrder, (id)));
    }

    /* KEEPER AND ANYONE */

    function fill(uint256 wait) external {
        vm.warp(block.timestamp + bound(wait, 0, 120));
        (, SkateAccountCore.ChunkOrder[] memory orders) = _live();
        uint256 amountIn = 1;
        if (orders.length != 0) {
            SkateAccountCore.ChunkOrder memory o = orders[0];
            uint256 total = o.chunksLeft == 1
                ? uint256(o.loanLeft) + o.borrowLeft
                : uint256(o.loanLeft) / o.chunksLeft + uint256(o.borrowLeft) / o.chunksLeft;
            uint256 bps = factory.feeBps(id);
            if (o.feeBps < bps) bps = o.feeBps;
            amountIn = total - (total * bps + BPS - 1) / BPS;
        }
        _call(
            this.fill.selector,
            keeper,
            abi.encodeCall(SkateAccount.fillChunk, (id, 1, _route(address(usdg), amountIn, false)))
        );
    }

    function expire(address anyone) external {
        (, SkateAccountCore.ChunkOrder[] memory orders) = _live();
        if (orders.length == 0) return;
        vm.warp(uint256(orders[0].deadline) + 1);
        if (anyone == user) anyone = address(0xbeef);
        _call(this.expire.selector, anyone, abi.encodeCall(SkateAccount.expireOrder, (id)));
    }

    function syncTrims(address anyone) external {
        if (anyone == user) anyone = address(0xbeef);
        _call(this.syncTrims.selector, anyone, abi.encodeCall(SkateAccount.syncTrims, (mp)));
    }

    function donate(uint256 amount, uint8 where, bool loan) external {
        IERC20 token = loan ? usdg : nvda;
        amount = bound(amount, 1, loan ? 2_000e6 : 2e18);
        address to = where % 3 == 0 ? acct : where % 3 == 1 ? router : address(aggregator);
        _fund(token, to, amount);
        ++landed[this.donate.selector];
    }

    /// @dev The market maker brings the pool back to the oracle (anyone may), as it does every minute on the testnet.
    function align() external {
        IAlign(marketMaker).alignAll();
    }

    function _live() internal view returns (Id[] memory ids, SkateAccountCore.ChunkOrder[] memory orders) {
        if (acct.code.length == 0) return (ids, orders);
        return SkateAccount(acct).liveOrders();
    }
}

/// @notice Invariants over the account and its factory (audit 2026-10-29: none existed). With interest at zero and
/// the oracle still, whatever sequence of opens, chunk orders, fills, exits, cancels, expiries and donations runs:
///   1. the loan token reserved for live orders is in the account, and is exactly what those orders have left;
///   2. no order left means nothing reserved, and the factory lists the account with orders only while it has one;
///   3. the account ends every call with no allowance to a router, a spender or Morpho;
///   4. the position stays under the LTV ceiling every buy named (exits here sell about what they repay; an owner may
///      still take collateral out down to Morpho's LLTV by design).
contract V11InvariantsTest is SkateAccountV5Base {
    V11Handler internal handler;

    function _setUpHandler() internal {
        factory.setKeeper(keeper);
        // No interest, so the LTV moves only with an action.
        vm.mockCall(mp().irm, abi.encodeWithSelector(IIrm.borrowRate.selector), abi.encode(uint256(0)));
        handler = new V11Handler(
            factory,
            mp(),
            market(NVDA).poolKey,
            user,
            keeper,
            d.uniswap.universalRouter,
            aggregator,
            address(d.marketMaker),
            _id()
        );
        targetContract(address(handler));
        bytes4[] memory s = new bytes4[](11);
        s[0] = V11Handler.open.selector;
        s[1] = V11Handler.openChunked.selector;
        s[2] = V11Handler.addCollateral.selector;
        s[3] = V11Handler.reduce.selector;
        s[4] = V11Handler.repay.selector;
        s[5] = V11Handler.cancel.selector;
        s[6] = V11Handler.fill.selector;
        s[7] = V11Handler.expire.selector;
        s[8] = V11Handler.syncTrims.selector;
        s[9] = V11Handler.donate.selector;
        s[10] = V11Handler.align.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: s}));
    }

    function setUp() public override {
        super.setUp();
        _setUpHandler();
    }

    // The handler's actions land (so the invariants aren't checked over reverts alone): an open through each route, a
    // chunk order filled to the end, a sale, a wallet close, donations.
    function test_handlerActionsLand() public {
        handler.donate(500e6, 1, true);
        handler.open(5_000e6, 10_000, false);
        handler.open(2_000e6, 5_000, true);
        handler.reduce(30, true, false);
        handler.reduce(20, false, false);
        handler.repay(100);
        handler.openChunked(8_000e6, 10_000, 3, false);
        handler.donate(100e6, 0, true);
        for (uint256 i; i < 3; ++i) {
            handler.fill(61);
        }
        handler.openChunked(8_000e6, 10_000, 3, true);
        handler.cancel();
        handler.openChunked(8_000e6, 10_000, 3, false);
        handler.expire(address(this));
        handler.addCollateral(1e18);
        handler.syncTrims(address(this));
        handler.reduce(100, false, true);
        assertEq(handler.landed(V11Handler.open.selector), 2, "opens");
        assertEq(handler.landed(V11Handler.reduce.selector), 3, "sales");
        assertEq(handler.landed(V11Handler.repay.selector), 1, "wallet close");
        assertEq(handler.landed(V11Handler.openChunked.selector), 3, "orders");
        assertEq(handler.landed(V11Handler.fill.selector), 3, "fills");
        assertEq(handler.landed(V11Handler.cancel.selector), 1);
        assertEq(handler.landed(V11Handler.expire.selector), 1);
        assertEq(handler.landed(V11Handler.addCollateral.selector), 1);
        assertEq(handler.landed(V11Handler.syncTrims.selector), 1);
        invariant_accountRules();
        assertEq(pos(NVDA, acct).collateral, 0, "closed");
    }

    /// forge-config: default.invariant.runs = 24
    /// forge-config: default.invariant.depth = 40
    /// forge-config: default.invariant.fail-on-revert = false
    function invariant_accountRules() public view {
        if (acct.code.length == 0) return;
        SkateAccount a = account();
        (, SkateAccountCore.ChunkOrder[] memory orders) = a.liveOrders();
        uint256 left;
        for (uint256 i; i < orders.length; ++i) {
            left += orders[i].loanLeft;
        }
        uint256 reserved = a.reserved(address(d.usdg));
        assertEq(reserved, left, "reserved is what live orders have left");
        assertLe(reserved, usdg().balanceOf(acct), "reserved is held");
        assertEq(a.reserved(address(nvda())), 0, "collateral is never reserved");
        if (orders.length == 0) assertEq(reserved, 0, "no order, nothing reserved");
        assertEq(factory.ordersCount(), orders.length == 0 ? 0 : 1, "factory's order list");

        address[4] memory spenders =
            [d.uniswap.universalRouter, address(aggregator), address(d.morpho), address(factory)];
        for (uint256 i; i < spenders.length; ++i) {
            assertEq(usdg().allowance(acct, spenders[i]), 0, "loan allowance left");
            assertEq(nvda().allowance(acct, spenders[i]), 0, "collateral allowance left");
        }

        (uint256 debt, uint256 value) = factory.health(mp(), acct);
        assertLe(debt * 1e18, value * handler.CEILING(), "under the LTV ceiling");
    }
}
