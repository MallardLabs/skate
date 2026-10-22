// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

/// @title SkateVaultRouter
/// @notice Enters and exits ERC-4626 vaults for skate9 accounts, the way the account pays any allowlisted router up
/// front (`prefund`, like UniversalRouter's SETTLE): the caller transfers the input here, then calls `deposit` or
/// `redeem` in the same transaction for exactly that amount, and the output goes to `receiver`. That lets a market
/// whose collateral is a vault on its loan token (Spark's spUSDG on USDG) buy and sell at the vault's own rate, with no
/// pool.
/// @dev Stateless and ownerless; it holds nothing between calls. Each call:
///  - spends exactly the amount it is given, and sends anything else it holds of the input back to the caller, so
///    tokens sent here outside a call can't change what a call buys (a skate9 account refunds them to its owner).
///    On a redeem, type(uint256).max spends all of it instead: the caller pays in its whole balance (a full close,
///    whose size can change between signing and landing, e.g. when a trim lands first) and the call takes what
///    arrived. A deposit refuses it: whatever sat here (anyone's donation) would join the buy and could trip the
///    buyer's premium check;
///  - measures the output as the change in `receiver`'s balance, so a vault that reports more than it delivers
///    can't pass the minimum;
///  - approves the vault for exactly the deposit and resets the approval to zero;
///  - reverts if any of the input is left here afterwards (a vault that took less than asked);
///  - refuses a zero minimum, and is non-reentrant.
/// The router trusts nothing about the vault it is given: callers pass the vault, and a bad one can only fail the
/// minimum. skate9 accounts check what arrives against the oracle themselves.
contract SkateVaultRouter is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    event Deposited(address indexed vault, address indexed receiver, uint256 assets, uint256 shares);
    event Redeemed(address indexed vault, address indexed receiver, uint256 shares, uint256 assets);

    error InvalidReceiver();
    error NoMinimum();
    error NothingToDo();
    error NotPaid(uint256 held, uint256 needed);
    error TooLittleReceived(uint256 received, uint256 minimum);
    error LeftoverBalance(address token, uint256 amount);
    error WholeBalanceOnRedeemOnly();

    /// @notice Deposit `assets` of `vault.asset()`, paid to this router beforehand, into `vault` for shares to
    /// `receiver`. Any more of the asset held here goes back to the caller.
    /// @param minShares The fewest shares `receiver` must get; zero is refused.
    /// @return shares The shares `receiver` got.
    function deposit(IERC4626 vault, address receiver, uint256 assets, uint256 minShares)
        external
        nonReentrant
        returns (uint256 shares)
    {
        if (assets == type(uint256).max) revert WholeBalanceOnRedeemOnly();
        IERC20 asset = IERC20(vault.asset());
        IERC20 share = IERC20(address(vault));
        assets = _take(asset, assets, receiver, minShares);

        uint256 before = share.balanceOf(receiver);
        asset.forceApprove(address(vault), assets);
        vault.deposit(assets, receiver);
        asset.forceApprove(address(vault), 0);
        shares = share.balanceOf(receiver) - before;

        if (shares < minShares) revert TooLittleReceived(shares, minShares);
        _checkEmpty(asset);
        emit Deposited(address(vault), receiver, assets, shares);
    }

    /// @notice Redeem `shares` of `vault`, paid to this router beforehand, for its asset to `receiver`. Any more of the
    /// shares held here go back to the caller; type(uint256).max redeems all of them.
    /// @param minAssets The least of the asset `receiver` must get; zero is refused.
    /// @return assets The asset `receiver` got.
    function redeem(IERC4626 vault, address receiver, uint256 shares, uint256 minAssets)
        external
        nonReentrant
        returns (uint256 assets)
    {
        IERC20 asset = IERC20(vault.asset());
        IERC20 share = IERC20(address(vault));
        shares = _take(share, shares, receiver, minAssets);

        uint256 before = asset.balanceOf(receiver);
        vault.redeem(shares, receiver, address(this));
        assets = asset.balanceOf(receiver) - before;

        if (assets < minAssets) revert TooLittleReceived(assets, minAssets);
        _checkEmpty(share);
        emit Redeemed(address(vault), receiver, shares, assets);
    }

    /// @dev Check the call, and that `amount` of `token` was paid in (type(uint256).max: all that's held); send the
    /// caller any more than that. Returns the amount to spend.
    function _take(IERC20 token, uint256 amount, address receiver, uint256 minimum) internal returns (uint256) {
        if (receiver == address(0) || receiver == address(this)) revert InvalidReceiver();
        if (minimum == 0) revert NoMinimum();
        uint256 held = token.balanceOf(address(this));
        if (amount == type(uint256).max) amount = held;
        if (amount == 0) revert NothingToDo();
        if (held < amount) revert NotPaid(held, amount);
        if (held > amount) token.safeTransfer(msg.sender, held - amount);
        return amount;
    }


    function _checkEmpty(IERC20 token) internal view {
        uint256 left = token.balanceOf(address(this));
        if (left != 0) revert LeftoverBalance(address(token), left);
    }
}
