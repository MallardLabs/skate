// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @dev The testnet USDG: SkateMockToken, which lets its minters mint.
interface IMintable {
    function mint(address to, uint256 amount) external;
}

/// @title SkateMockSparkVault
/// @notice TESTNET ONLY. Stand-in for Spark Savings USDG (spUSDG, SparkVault V2 on Robinhood Chain): an ERC-4626
/// vault over testnet USDG whose shares grow at a per-second savings rate, `vsr`. It mirrors the parts of SparkVault
/// V2 skate9 uses: `chi` / `rho` / `vsr` / `nowChi` / `drip`, the ERC-4626 functions with Spark's rounding (deposit
/// and redeem round down, mint and withdraw round up), and `setVsr` within `[minVsr, maxVsr]` by a setter.
/// @dev Deposits stay in the vault. The yield has no Spark Liquidity Layer behind it, so the vault must be a minter of
/// the testnet USDG and, by default, mints whatever a withdrawal needs beyond what it holds. With `strictLiquidity`
/// on it behaves as Spark's does instead: it pays out only the USDG it holds idle, and previews, redeems and
/// withdrawals past that revert "SparkVault/insufficient-liquidity" (the owner's `take` moves idle USDG out, as the
/// Spark Liquidity Layer deploys it). No deposit cap, roles, permit or referral deposits. `faucet` hands out shares
/// backed by freshly minted USDG.
contract SkateMockSparkVault is ERC20, Ownable {
    using SafeERC20 for IERC20;

    uint256 public constant RAY = 1e27;
    /// @notice The highest rate a setter may set: 6% a year, Spark's cap on Robinhood (`maxVsr` there).
    uint256 public constant MAX_VSR = 1.000000001847694957439350562e27;

    address public immutable asset;
    uint256 public immutable faucetAmount;
    uint8 private immutable _decimals;

    /// @notice USDG per share, scaled 1e27, as of `rho`.
    uint192 public chi;
    /// @notice When `chi` was last brought up to date.
    uint64 public rho;
    /// @notice The savings rate: chi's growth per second, scaled 1e27 (1e27 = 0%).
    uint256 public vsr;
    uint256 public constant minVsr = RAY;
    uint256 public constant maxVsr = MAX_VSR;

    mapping(address => bool) public isSetter;
    /// @notice Pay out only idle USDG, as Spark's vault does (off: mint any shortfall).
    bool public strictLiquidity;

    event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares);
    event Withdraw(
        address indexed sender, address indexed receiver, address indexed owner, uint256 assets, uint256 shares
    );
    event Drip(uint256 chi, uint256 diff);
    event VsrSet(address indexed sender, uint256 oldVsr, uint256 newVsr);
    event SetterSet(address indexed setter, bool enabled);
    event StrictLiquiditySet(bool on);
    event Take(address indexed to, uint256 value);

    error NotSetter();
    error VsrOutOfBounds();
    error InvalidReceiver();
    error ZeroShares();

    constructor(
        address asset_,
        string memory name_,
        string memory symbol_,
        uint256 vsr_,
        uint256 faucetAmount_,
        address owner_
    ) ERC20(name_, symbol_) Ownable(owner_) {
        if (vsr_ < RAY || vsr_ > MAX_VSR) revert VsrOutOfBounds();
        asset = asset_;
        _decimals = ERC20(asset_).decimals();
        faucetAmount = faucetAmount_;
        chi = uint192(RAY);
        rho = uint64(block.timestamp);
        vsr = vsr_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    /* RATE */

    function setSetter(address setter, bool enabled) external onlyOwner {
        isSetter[setter] = enabled;
        emit SetterSet(setter, enabled);
    }

    function setStrictLiquidity(bool on) external onlyOwner {
        strictLiquidity = on;
        emit StrictLiquiditySet(on);
    }

    /// @notice Spark's `take`: move idle USDG out of the vault.
    function take(uint256 value) external onlyOwner {
        _requireLiquidity(value);
        IERC20(asset).safeTransfer(msg.sender, value);
        emit Take(msg.sender, value);
    }

    /// @notice Change the savings rate from now on (what accrued so far is kept).
    function setVsr(uint256 newVsr) external {
        if (!isSetter[msg.sender] && msg.sender != owner()) revert NotSetter();
        if (newVsr < RAY || newVsr > MAX_VSR) revert VsrOutOfBounds();
        drip();
        emit VsrSet(msg.sender, vsr, newVsr);
        vsr = newVsr;
    }

    /// @notice Bring `chi` up to date.
    function drip() public returns (uint256 nChi) {
        (uint256 chi_, uint256 rho_) = (chi, rho);
        if (block.timestamp <= rho_) return chi_;
        nChi = _rpow(vsr, block.timestamp - rho_) * chi_ / RAY;
        uint256 supply = totalSupply();
        emit Drip(nChi, supply * nChi / RAY - supply * chi_ / RAY);
        chi = uint192(nChi);
        rho = uint64(block.timestamp);
    }

    /// @notice `chi` as of now.
    function nowChi() public view returns (uint256) {
        return block.timestamp > rho ? _rpow(vsr, block.timestamp - rho) * chi / RAY : chi;
    }

    /* ERC-4626 */

    function totalAssets() public view returns (uint256) {
        return convertToAssets(totalSupply());
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return shares * nowChi() / RAY;
    }

    function convertToShares(uint256 assets) public view returns (uint256) {
        return assets * RAY / nowChi();
    }

    function maxDeposit(address) external pure returns (uint256) {
        return type(uint256).max;
    }

    function maxMint(address) external pure returns (uint256) {
        return type(uint256).max;
    }

    function maxWithdraw(address owner_) external view returns (uint256) {
        uint256 assets = convertToAssets(balanceOf(owner_));
        uint256 idle = IERC20(asset).balanceOf(address(this));
        return strictLiquidity && idle < assets ? idle : assets;
    }

    function maxRedeem(address owner_) external view returns (uint256) {
        uint256 shares = balanceOf(owner_);
        if (!strictLiquidity) return shares;
        uint256 idleShares = IERC20(asset).balanceOf(address(this)) * RAY / nowChi();
        return idleShares < shares ? idleShares : shares;
    }

    function previewDeposit(uint256 assets) external view returns (uint256) {
        return convertToShares(assets);
    }

    function previewMint(uint256 shares) external view returns (uint256) {
        return _divUp(shares * nowChi(), RAY);
    }

    function previewRedeem(uint256 shares) external view returns (uint256 assets) {
        assets = convertToAssets(shares);
        _requireLiquidity(assets);
    }

    function previewWithdraw(uint256 assets) external view returns (uint256) {
        _requireLiquidity(assets);
        return _divUp(assets * RAY, nowChi());
    }

    function deposit(uint256 assets, address receiver) external returns (uint256 shares) {
        shares = assets * RAY / drip();
        _enter(assets, shares, receiver);
    }

    function mint(uint256 shares, address receiver) external returns (uint256 assets) {
        assets = _divUp(shares * drip(), RAY);
        _enter(assets, shares, receiver);
    }

    function redeem(uint256 shares, address receiver, address owner_) external returns (uint256 assets) {
        assets = shares * drip() / RAY;
        _exit(assets, shares, receiver, owner_);
    }

    function withdraw(uint256 assets, address receiver, address owner_) external returns (uint256 shares) {
        shares = _divUp(assets * RAY, drip());
        _exit(assets, shares, receiver, owner_);
    }

    /// @notice USDG `owner_`'s shares are worth now.
    function assetsOf(address owner_) external view returns (uint256) {
        return convertToAssets(balanceOf(owner_));
    }

    /// @notice Testnet faucet: shares for `faucetAmount` of freshly minted USDG.
    function faucet() external returns (uint256 shares) {
        shares = faucetAmount * RAY / drip();
        if (shares == 0) revert ZeroShares();
        IMintable(asset).mint(address(this), faucetAmount);
        _mint(msg.sender, shares);
        emit Deposit(msg.sender, msg.sender, faucetAmount, shares);
    }

    /* INTERNAL */

    function _enter(uint256 assets, uint256 shares, address receiver) internal {
        if (receiver == address(0) || receiver == address(this)) revert InvalidReceiver();
        IERC20(asset).safeTransferFrom(msg.sender, address(this), assets);
        _mint(receiver, shares);
        emit Deposit(msg.sender, receiver, assets, shares);
    }

    function _exit(uint256 assets, uint256 shares, address receiver, address owner_) internal {
        if (msg.sender != owner_) _spendAllowance(owner_, msg.sender, shares);
        _burn(owner_, shares);
        // The yield isn't backed by anything on testnet: mint what the vault is short, unless it is acting as Spark's.
        _requireLiquidity(assets);
        uint256 held = IERC20(asset).balanceOf(address(this));
        if (held < assets) IMintable(asset).mint(address(this), assets - held);
        IERC20(asset).safeTransfer(receiver, assets);
        emit Withdraw(msg.sender, receiver, owner_, assets, shares);
    }

    function _requireLiquidity(uint256 assets) internal view {
        if (strictLiquidity) {
            require(IERC20(asset).balanceOf(address(this)) >= assets, "SparkVault/insufficient-liquidity");
        }
    }

    function _divUp(uint256 x, uint256 y) internal pure returns (uint256) {
        return x == 0 ? 0 : (x - 1) / y + 1;
    }

    /// @dev x^n for a ray `x`, rounding each step to nearest (as Spark and MakerDAO's rpow do).
    function _rpow(uint256 x, uint256 n) internal pure returns (uint256 z) {
        z = n % 2 == 1 ? x : RAY;
        for (n /= 2; n != 0; n /= 2) {
            x = (x * x + RAY / 2) / RAY;
            if (n % 2 == 1) z = (z * x + RAY / 2) / RAY;
        }
    }
}
