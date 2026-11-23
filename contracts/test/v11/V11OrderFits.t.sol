// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IIrm} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IIrm.sol";
import {IOracle} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";

import {SkateAccount, Swap, ChunkParams} from "../../src/SkateAccount.sol";
import {SkateAccountCore} from "../../src/SkateAccountCore.sol";
import {SkateAccountV5Base} from "../SkateAccountV5.t.sol";

/// @dev A route that takes the approved input and pays exactly `out` collateral: the least a fill's floor lets through.
contract V11FloorRoute {
    function pay(IERC20 tokenIn, uint256 amountIn, IERC20 tokenOut, uint256 out, address to) external {
        tokenIn.transferFrom(msg.sender, address(this), amountIn);
        tokenOut.transfer(to, out);
    }
}

/// @notice The dossier's open item (2026-10-29, raw/dossier-leads.md "Leads"): checkOrderFits allows for each chunk's
/// rounding with a fixed slack. With interest at zero, the oracle still and every chunk bought at exactly its floor,
/// an order placed at the lowest LTV ceiling checkOrderFits accepts must fill to the end without one fill failing
/// checkLtv.
contract V11OrderFitsTest is SkateAccountV5Base {
    uint256 internal constant BPS = 10_000;
    uint256 internal constant WAD = 1e18;

    V11FloorRoute internal route;

    function _setUpRoute() internal {
        factory.setKeeper(keeper);
        route = new V11FloorRoute();
        factory.setRouter(address(route), true);
        factory.setSpender(address(route), true);
        deal(address(nvda()), address(route), 1e30);
        vm.mockCall(mp().irm, abi.encodeWithSelector(IIrm.borrowRate.selector), abi.encode(uint256(0)));
    }

    /// @dev The route for a buy of `total` loan token at `tolerance`: exactly the floor on what it swaps, all the
    /// account sends (from 2026-10-29 final F-22 checkBuy's own minimum is on the least a route may swap, at the cap).
    function _floor(uint256 total, uint16 tolerance, uint16 feeCap, uint256 order) internal view returns (Swap memory) {
        (, uint256 fee) = factory.checkBuy(mp(), total, tolerance, 1, feeCap, order);
        (, uint256 minimum) = factory.swapBounds(mp(), total - fee, false, tolerance, 1);
        return Swap({
            target: address(route),
            spender: address(route),
            prefund: false,
            data: abi.encodeCall(V11FloorRoute.pay, (usdg(), total - fee, nvda(), minimum, acct))
        });
    }

    /// @dev The lowest ceiling checkOrderFits takes for `rest` on the account's position now, as it computes it.
    function _lowestCeiling(ChunkParams memory rest) internal view returns (uint256 line) {
        (uint256 debt, uint256 value) = factory.health(mp(), acct);
        uint256 spend = rest.depositLoan + rest.borrowAssets;
        uint256 slack = uint256(rest.chunks) * (2 * IOracle(mp().oracle).price() / 1e36 + 3);
        uint256 bought = (spend - (spend * FEE_BPS + BPS - 1) / BPS) * (BPS - rest.maxOracleDeviationBps) / BPS;
        bought = bought > slack ? bought - slack : 0;
        line = (debt * WAD + value - 1) / value;
        uint256 after_ = ((debt + rest.borrowAssets) * WAD + value + bought - 1) / (value + bought);
        if (after_ > line) line = after_;
    }

    /// forge-config: default.fuzz.runs = 256
    function testFuzz_orderAtItsLowestCeilingFillsToTheEnd(
        uint256 equity,
        uint256 borrowBps,
        uint256 chunks,
        uint256 tolerance
    ) public {
        _setUpRoute();
        equity = bound(equity, 1_000e6, 40_000e6);
        borrowBps = bound(borrowBps, 0, 20_000);
        chunks = bound(chunks, 1, 40);
        uint16 tol = uint16(bound(tolerance, 10, 500));
        deal(address(d.usdg), user, equity);

        uint256 dep = equity / 4;
        uint256 borrow = dep * borrowBps / BPS;
        SkateAccount.OpenParams memory first = SkateAccount.OpenParams({
            market: mp(),
            depositCollateral: 0,
            depositLoan: dep,
            borrowAssets: borrow,
            minCollateralOut: 1,
            maxOracleDeviationBps: tol,
            deadline: vm.getBlockTimestamp() + DEADLINE,
            maxFeeBps: 100,
            maxLtv: 1e18,
            swap: _floor(dep + borrow, tol, 100, 0)
        });
        ChunkParams memory rest = ChunkParams({
            depositLoan: equity - dep,
            borrowAssets: borrow * 3,
            chunks: uint16(chunks),
            maxOracleDeviationBps: tol,
            minInterval: 60,
            deadline: uint40(vm.getBlockTimestamp() + 1 days),
            maxLtv: uint64(mp().lltv - 1)
        });

        // Place it once under the loosest ceiling to read the position after the first chunk, then again at the
        // lowest ceiling that position allows.
        uint256 snap = vm.snapshotState();
        _place(first, rest);
        uint256 line = _lowestCeiling(rest);
        vm.revertToState(snap);
        if (line == 0 || line >= mp().lltv) return;
        rest.maxLtv = uint64(line);
        _place(first, rest);

        SkateAccountCore.ChunkOrder memory o = orderOf(_id());
        while (o.chunksLeft != 0) {
            vm.warp(vm.getBlockTimestamp() + 60);
            (uint256 loanIn, uint256 borrowIn) = _next();
            Swap memory s = _floor(loanIn + borrowIn, o.maxOracleDeviationBps, o.feeBps, o.guard);
            vm.prank(keeper, keeper);
            account().fillChunk(_id(), 1, s);
            o = orderOf(_id());
        }
        (uint256 debt, uint256 value) = factory.health(mp(), acct);
        assertLe(debt * WAD, value * line, "under the ceiling");
    }
}
