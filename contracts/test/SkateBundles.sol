// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Call} from "../lib/bundler3/src/interfaces/IBundler3.sol";
import {GeneralAdapter1} from "../lib/bundler3/src/adapters/GeneralAdapter1.sol";
import {CoreAdapter} from "../lib/bundler3/src/adapters/CoreAdapter.sol";
import {MarketParams} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IV4Router} from "@uniswap/v4-periphery/src/interfaces/IV4Router.sol";
import {Actions} from "@uniswap/v4-periphery/src/libraries/Actions.sol";
import {ActionConstants} from "@uniswap/v4-periphery/src/libraries/ActionConstants.sol";
import {Commands} from "../lib/universal-router/contracts/libraries/Commands.sol";

/// @notice Solidity reference for the bundles the Skate SDK builds. The TypeScript SDK must encode identically.
library SkateBundles {
    struct Ctx {
        address adapter; // GeneralAdapter1
        address router; // Uniswap UniversalRouter
        PoolKey pool;
        MarketParams market;
        address user;
        uint256 deadline;
    }

    /// @notice Swap bounds the SDK derives at planning time.
    struct Bounds {
        uint256 minOut; // absolute minimum output
        uint256 minPriceX36; // minimum output per unit of input (raw units, 1e36), the oracle floor; 0 = none
    }

    function call(address to, bytes memory data) internal pure returns (Call memory) {
        return Call({to: to, data: data, value: 0, skipRevert: false, callbackHash: bytes32(0)});
    }

    /// @dev A call whose target will call back into Bundler3.reenter with `inner`.
    function callWithCallback(address to, bytes memory data, Call[] memory inner)
        internal
        pure
        returns (Call memory)
    {
        return Call({to: to, data: data, value: 0, skipRevert: false, callbackHash: keccak256(abi.encode(inner))});
    }

    /// @notice UniversalRouter calldata as the SDK's encodeRouterSwap builds it (packages/sdk/src/swap.ts, 2026-10-29
    /// S-01 and final F-02): sell exactly `amountIn` of `tokenIn` in the market's pool, send the output to `recipient`,
    /// then sweep the `tokenIn` the router still holds to `refundTo`: V4_SWAP [SETTLE(amountIn),
    /// SWAP_EXACT_IN_SINGLE(open delta), TAKE(open delta)], SWEEP(tokenIn, refundTo, 0). A buy's shape and a sale's
    /// whose amount is fixed when it lands (saleCalldata): a donation parked in the router is neither sold into it
    /// (where it could push a buy past its premium or drag a sale under its per-hop floor) nor left behind.
    /// type(uint256).max sells the router's whole balance instead, with no sweep: only a whole account close, whose
    /// amount the account decides when it lands. Reverts unless the output clears both bounds and the deadline hasn't
    /// passed.
    function swapCalldata(
        PoolKey memory pool,
        address tokenIn,
        uint256 amountIn,
        Bounds memory b,
        address recipient,
        uint256 deadline,
        address refundTo
    ) internal pure returns (bytes memory) {
        bool whole = amountIn == type(uint256).max;
        bool zeroForOne = Currency.unwrap(pool.currency0) == tokenIn;
        Currency currencyIn = zeroForOne ? pool.currency0 : pool.currency1;
        Currency currencyOut = zeroForOne ? pool.currency1 : pool.currency0;

        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(currencyIn, whole ? ActionConstants.CONTRACT_BALANCE : amountIn, false);
        params[1] = abi.encode(
            IV4Router.ExactInputSingleParams({
                poolKey: pool,
                zeroForOne: zeroForOne,
                amountIn: ActionConstants.OPEN_DELTA,
                amountOutMinimum: uint128(b.minOut),
                minHopPriceX36: b.minPriceX36,
                hookData: ""
            })
        );
        params[2] = abi.encode(currencyOut, recipient, uint256(ActionConstants.OPEN_DELTA));

        bytes[] memory inputs = new bytes[](whole ? 1 : 2);
        inputs[0] = abi.encode(
            abi.encodePacked(uint8(Actions.SETTLE), uint8(Actions.SWAP_EXACT_IN_SINGLE), uint8(Actions.TAKE)), params
        );
        if (whole) {
            return abi.encodeWithSignature(
                "execute(bytes,bytes[],uint256)", abi.encodePacked(uint8(Commands.V4_SWAP)), inputs, deadline
            );
        }
        inputs[1] = abi.encode(tokenIn, refundTo, uint256(0));
        return abi.encodeWithSignature(
            "execute(bytes,bytes[],uint256)",
            abi.encodePacked(uint8(Commands.V4_SWAP), uint8(Commands.SWEEP)),
            inputs,
            deadline
        );
    }

    /// @notice As above, the leftover swept to `recipient` (an account's own buy).
    function swapCalldata(
        PoolKey memory pool,
        address tokenIn,
        uint256 amountIn,
        Bounds memory b,
        address recipient,
        uint256 deadline
    ) internal pure returns (bytes memory) {
        return swapCalldata(pool, tokenIn, amountIn, b, recipient, deadline, recipient);
    }

    /// @notice An account's sale of exactly `amountIn` of `tokenIn` (a partial sale), as the SDK builds it since
    /// 2026-10-29 final F-02: the proceeds to `payer`, then any `tokenIn` still in the router (someone's donation)
    /// swept back to `payer` too, which the account refunds to its owner. A wallet bundle's sale pays the adapter and
    /// sweeps to the wallet (deleverage with `routeIn`).
    function saleCalldata(
        PoolKey memory pool,
        address tokenIn,
        uint256 amountIn,
        Bounds memory b,
        address payer,
        uint256 deadline
    ) internal pure returns (bytes memory) {
        return swapCalldata(pool, tokenIn, amountIn, b, payer, deadline, payer);
    }

    /// @notice As above, selling the router's whole balance of `tokenIn` (the SDK's whole-close shape, the sale shape
    /// of every sale before 2026-10-29 final F-02, and what the tests' own pool trades and routes that don't know their
    /// input use).
    function swapCalldata(PoolKey memory pool, address tokenIn, Bounds memory b, address recipient, uint256 deadline)
        internal
        pure
        returns (bytes memory)
    {
        return swapCalldata(pool, tokenIn, type(uint256).max, b, recipient, deadline, recipient);
    }

    /// @notice Open or increase a leveraged position.
    /// @param equity Collateral pulled from the user's wallet (0 to only add leverage to an existing position).
    /// @param borrowAssets USDG borrowed and sold for collateral.
    /// @param b Swap bounds; `b.minOut` is also the collateral supplied on top of `equity`.
    function open(Ctx memory c, uint256 equity, uint256 borrowAssets, Bounds memory b)
        internal
        pure
        returns (Call[] memory bundle)
    {
        Call[] memory inner = new Call[](2);
        inner[0] = call(
            c.adapter, abi.encodeCall(GeneralAdapter1.morphoBorrow, (c.market, borrowAssets, 0, 0, c.router))
        );
        // As the SDK: exactly the borrow, any USDG left in the router swept to the user, not the adapter.
        inner[1] = call(
            c.router, swapCalldata(c.pool, c.market.loanToken, borrowAssets, b, c.adapter, c.deadline, c.user)
        );

        uint256 n = equity > 0 ? 4 : 3;
        bundle = new Call[](n);
        uint256 i;
        if (equity > 0) {
            bundle[i++] = call(
                c.adapter,
                abi.encodeCall(GeneralAdapter1.erc20TransferFrom, (c.market.collateralToken, c.adapter, equity))
            );
        }
        bundle[i++] = callWithCallback(
            c.adapter,
            abi.encodeCall(
                GeneralAdapter1.morphoSupplyCollateral, (c.market, equity + b.minOut, c.user, abi.encode(inner))
            ),
            inner
        );
        // Swap output above the minimum is added to the position; skipped (reverts on zero) when there is none.
        Call memory resupply = call(
            c.adapter,
            abi.encodeCall(GeneralAdapter1.morphoSupplyCollateral, (c.market, type(uint256).max, c.user, ""))
        );
        resupply.skipRevert = true;
        bundle[i++] = resupply;
        // Anything left (normally nothing) goes back to the user's wallet.
        bundle[i++] = call(
            c.adapter,
            abi.encodeCall(CoreAdapter.erc20Transfer, (c.market.collateralToken, c.user, type(uint256).max))
        );
    }

    /// @notice Repay debt by selling collateral.
    /// @param repayShares Borrow shares to burn (pass the user's full share balance to close).
    /// @param collateralToSell Collateral withdrawn and sold for USDG. type(uint256).max sells all of it.
    /// @param b Swap bounds; `b.minOut` must cover the repaid assets.
    /// @param withdrawRest Also withdraw all remaining collateral to the user's wallet.
    function deleverage(
        Ctx memory c,
        uint256 repayShares,
        uint256 collateralToSell,
        Bounds memory b,
        bool withdrawRest
    ) internal pure returns (Call[] memory bundle) {
        return deleverage(c, repayShares, collateralToSell, type(uint256).max, b, withdrawRest);
    }

    /// @notice As above, the swap settling exactly `routeIn` (what the plan sells: `collateralToSell`, or the whole
    /// position as planned) and sweeping any collateral left in the router to the user's wallet, as the SDK's
    /// buildDeleverageBundle does since 2026-10-29 final F-02. type(uint256).max settles the router's balance with no
    /// sweep (the shape before it).
    function deleverage(
        Ctx memory c,
        uint256 repayShares,
        uint256 collateralToSell,
        uint256 routeIn,
        Bounds memory b,
        bool withdrawRest
    ) internal pure returns (Call[] memory bundle) {
        Call[] memory inner = new Call[](2);
        inner[0] = call(
            c.adapter, abi.encodeCall(GeneralAdapter1.morphoWithdrawCollateral, (c.market, collateralToSell, c.router))
        );
        inner[1] = call(
            c.router, swapCalldata(c.pool, c.market.collateralToken, routeIn, b, c.adapter, c.deadline, c.user)
        );

        bundle = new Call[](withdrawRest ? 3 : 2);
        uint256 i;
        bundle[i++] = callWithCallback(
            c.adapter,
            abi.encodeCall(
                GeneralAdapter1.morphoRepay, (c.market, 0, repayShares, type(uint256).max, c.user, abi.encode(inner))
            ),
            inner
        );
        if (withdrawRest) {
            bundle[i++] = call(
                c.adapter,
                abi.encodeCall(GeneralAdapter1.morphoWithdrawCollateral, (c.market, type(uint256).max, c.user))
            );
        }
        // Swap proceeds above the repaid amount go back to the user.
        bundle[i++] = call(
            c.adapter, abi.encodeCall(CoreAdapter.erc20Transfer, (c.market.loanToken, c.user, type(uint256).max))
        );
    }
}
