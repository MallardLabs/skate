// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

/// @title SkateVaultRouter
/// @notice Enters and exits ERC-4626 vaults for skate9 accounts, the way the account pays any allowlisted router up
/// front (`prefund`, like UniversalRouter's SETTLE): the caller transfers the input here, then calls `deposit` or
/// `redeem` in the same transaction, which spends this router's whole balance of it and sends the output to
/// `receiver`. That lets a market whose collateral is a vault on its loan token (Spark's spUSDG on USDG) buy and sell
/// at the vault's own rate, with no pool.
/// @dev Stateless and ownerless; it holds nothing between calls. Each call:
///  - measures the output as the change in `receiver`'s balance, so a vault that reports more than it delivers
///    can't pass the minimum;
///  - approves the vault for exactly the deposit and resets the approval to zero;
///  - reverts if any input is left here (a vault that took less than asked), so nothing can be stranded;
///  - is non-reentrant.
/// The router trusts nothing about the vault it is given: callers pass the vault, and a bad one can only fail the
/// minimum. skate9 accounts check what arrives against the oracle themselves. Tokens sent here outside a call can be
/// taken by the next caller, as with any prefunded router.
contract SkateVaultRouter is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    event Deposited(address indexed vault, address indexed receiver, uint256 assets, uint256 shares);
    event Redeemed(address indexed vault, address indexed receiver, uint256 shares, uint256 assets);

    error InvalidReceiver();
    error NoMinimum();
    error NothingToDo();
    error TooLittleReceived(uint256 received, uint256 minimum);
    error LeftoverBalance(address token, uint256 amount);

    /// @notice Deposit this router's whole balance of `vault.asset()` into `vault`, for shares to `receiver`.
    /// @param minShares The fewest shares `receiver` must get; zero is refused.
    /// @return shares The shares `receiver` got.
    function deposit(IERC4626 vault, address receiver, uint256 minShares)
        external
        nonReentrant
        returns (uint256 shares)
    {
        _checkCall(receiver, minShares);
        IERC20 asset = IERC20(vault.asset());
        IERC20 share = IERC20(address(vault));
        uint256 assets = asset.balanceOf(address(this));
        if (assets == 0) revert NothingToDo();

        uint256 before = share.balanceOf(receiver);
        asset.forceApprove(address(vault), assets);
        vault.deposit(assets, receiver);
        asset.forceApprove(address(vault), 0);
        shares = share.balanceOf(receiver) - before;

        if (shares < minShares) revert TooLittleReceived(shares, minShares);
        _checkEmpty(asset);
        emit Deposited(address(vault), receiver, assets, shares);
    }

    /// @notice Redeem this router's whole balance of `vault`'s shares, for its asset to `receiver`.
    /// @param minAssets The least of the asset `receiver` must get; zero is refused.
    /// @return assets The asset `receiver` got.
    function redeem(IERC4626 vault, address receiver, uint256 minAssets)
        external
        nonReentrant
        returns (uint256 assets)
    {
        _checkCall(receiver, minAssets);
        IERC20 asset = IERC20(vault.asset());
        IERC20 share = IERC20(address(vault));
        uint256 shares = share.balanceOf(address(this));
        if (shares == 0) revert NothingToDo();

        uint256 before = asset.balanceOf(receiver);
        vault.redeem(shares, receiver, address(this));
        assets = asset.balanceOf(receiver) - before;

        if (assets < minAssets) revert TooLittleReceived(assets, minAssets);
        _checkEmpty(share);
        emit Redeemed(address(vault), receiver, shares, assets);
    }

    function _checkCall(address receiver, uint256 minimum) internal view {
        if (receiver == address(0) || receiver == address(this)) revert InvalidReceiver();
        if (minimum == 0) revert NoMinimum();
    }

    function _checkEmpty(IERC20 token) internal view {
        uint256 left = token.balanceOf(address(this));
        if (left != 0) revert LeftoverBalance(address(token), left);
    }
}
