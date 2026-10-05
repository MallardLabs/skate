// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Call} from "../lib/bundler3/src/interfaces/IBundler3.sol";
import {GeneralAdapter1} from "../lib/bundler3/src/adapters/GeneralAdapter1.sol";
import {CoreAdapter} from "../lib/bundler3/src/adapters/CoreAdapter.sol";
import {MarketParams} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {SkateOracleSwapper} from "../src/mocks/SkateOracleSwapper.sol";

/// @notice Solidity reference for the bundles the Skate SDK builds. The TypeScript SDK must encode identically.
library SkateBundles {
    struct Ctx {
        address adapter; // GeneralAdapter1
        address swapper;
        MarketParams market;
        address user;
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

    /// @notice Open or increase a leveraged position.
    /// @param equity Collateral pulled from the user's wallet (0 to only add leverage to an existing position).
    /// @param borrowAssets USDG borrowed and sold for collateral.
    /// @param minCollateralOut Minimum collateral the swap must return; also the amount supplied on top of `equity`.
    function open(Ctx memory c, uint256 equity, uint256 borrowAssets, uint256 minCollateralOut)
        internal
        pure
        returns (Call[] memory bundle)
    {
        Call[] memory inner = new Call[](2);
        inner[0] = call(
            c.adapter, abi.encodeCall(GeneralAdapter1.morphoBorrow, (c.market, borrowAssets, 0, 0, c.swapper))
        );
        inner[1] = call(
            c.swapper,
            abi.encodeCall(
                SkateOracleSwapper.swapExactBalance,
                (c.market.loanToken, c.market.collateralToken, minCollateralOut, c.adapter)
            )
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
                GeneralAdapter1.morphoSupplyCollateral,
                (c.market, equity + minCollateralOut, c.user, abi.encode(inner))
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
    /// @param minLoanOut Minimum USDG the swap must return; must cover the repaid assets.
    /// @param withdrawRest Also withdraw all remaining collateral to the user's wallet.
    function deleverage(
        Ctx memory c,
        uint256 repayShares,
        uint256 collateralToSell,
        uint256 minLoanOut,
        bool withdrawRest
    ) internal pure returns (Call[] memory bundle) {
        Call[] memory inner = new Call[](2);
        inner[0] = call(
            c.adapter,
            abi.encodeCall(GeneralAdapter1.morphoWithdrawCollateral, (c.market, collateralToSell, c.swapper))
        );
        inner[1] = call(
            c.swapper,
            abi.encodeCall(
                SkateOracleSwapper.swapExactBalance,
                (c.market.collateralToken, c.market.loanToken, minLoanOut, c.adapter)
            )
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
