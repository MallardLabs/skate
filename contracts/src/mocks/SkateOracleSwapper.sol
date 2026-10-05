// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

interface IFeed {
    function decimals() external view returns (uint8);
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

interface IMintBurnToken {
    function decimals() external view returns (uint8);
    function balanceOf(address) external view returns (uint256);
    function transferFrom(address, address, uint256) external returns (bool);
    function mint(address, uint256) external;
    function burn(uint256) external;
}

/// @title SkateOracleSwapper
/// @notice TESTNET ONLY. An infinitely deep swap venue that fills at oracle prices minus a fee, standing in for a DEX
/// on Robinhood Chain Testnet where no deep pools exist.
/// @dev Burns the input token and mints the output token, so it never holds inventory. Bundles call it the same way
/// they would call Uniswap's Universal Router with "pay from contract balance": transfer tokens in, then call
/// `swapExactBalance`. When either price is older than `staleAfter`, `staleFeeBps` is added to mimic the thin,
/// wide liquidity of tokenized stocks outside market hours.
contract SkateOracleSwapper is Ownable {
    uint256 internal constant BPS = 10_000;

    struct Asset {
        IFeed feed;
        bool enabled;
    }

    mapping(address token => Asset) public assets;

    uint16 public feeBps;
    uint16 public staleFeeBps;
    uint32 public staleAfter;

    event AssetSet(address indexed token, address indexed feed, bool enabled);
    event FeesSet(uint16 feeBps, uint16 staleFeeBps, uint32 staleAfter);
    event Swap(
        address indexed sender,
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        address receiver
    );

    error UnknownAsset(address token);
    error SameToken();
    error ZeroAmount();
    error Slippage(uint256 amountOut, uint256 minAmountOut);
    error BadPrice(address token);
    error FeeTooHigh();

    constructor(address owner_, uint16 feeBps_, uint16 staleFeeBps_, uint32 staleAfter_) Ownable(owner_) {
        _setFees(feeBps_, staleFeeBps_, staleAfter_);
    }

    /* ADMIN */

    function setAsset(address token, address feed, bool enabled) external onlyOwner {
        assets[token] = Asset(IFeed(feed), enabled);
        emit AssetSet(token, feed, enabled);
    }

    function setFees(uint16 feeBps_, uint16 staleFeeBps_, uint32 staleAfter_) external onlyOwner {
        _setFees(feeBps_, staleFeeBps_, staleAfter_);
    }

    /* SWAPS */

    /// @notice Swaps this contract's entire balance of `tokenIn`. Used inside bundles after a transfer in.
    function swapExactBalance(address tokenIn, address tokenOut, uint256 minAmountOut, address receiver)
        external
        returns (uint256 amountOut)
    {
        uint256 amountIn = IMintBurnToken(tokenIn).balanceOf(address(this));
        amountOut = _swap(tokenIn, tokenOut, amountIn, minAmountOut, receiver);
    }

    /// @notice Pulls `amountIn` from the caller and swaps it. Used directly by wallets.
    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, address receiver)
        external
        returns (uint256 amountOut)
    {
        IMintBurnToken(tokenIn).transferFrom(msg.sender, address(this), amountIn);
        amountOut = _swap(tokenIn, tokenOut, amountIn, minAmountOut, receiver);
    }

    /* VIEWS */

    /// @return amountOut Output for `amountIn`, after fees.
    /// @return appliedFeeBps The fee charged, including the stale surcharge if it applies.
    function quote(address tokenIn, address tokenOut, uint256 amountIn)
        public
        view
        returns (uint256 amountOut, uint256 appliedFeeBps)
    {
        (uint256 num, uint256 den, bool stale) = _rate(tokenIn, tokenOut);
        appliedFeeBps = feeBps + (stale ? staleFeeBps : 0);
        amountOut = Math.mulDiv(Math.mulDiv(amountIn, num, den), BPS - appliedFeeBps, BPS);
    }

    /// @return amountIn Input needed to receive at least `amountOut`, after fees.
    function quoteIn(address tokenIn, address tokenOut, uint256 amountOut) external view returns (uint256 amountIn) {
        (uint256 num, uint256 den, bool stale) = _rate(tokenIn, tokenOut);
        uint256 fee = feeBps + (stale ? staleFeeBps : 0);
        uint256 gross = _divUp(amountOut * BPS, BPS - fee);
        amountIn = Math.mulDiv(gross, den, num, Math.Rounding.Ceil);
    }

    /// @notice Whether `token`'s price is older than `staleAfter`.
    function isStale(address token) external view returns (bool) {
        (,, bool stale) = _price(token);
        return stale;
    }

    /* INTERNAL */

    function _swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, address receiver)
        internal
        returns (uint256 amountOut)
    {
        if (tokenIn == tokenOut) revert SameToken();
        if (amountIn == 0) revert ZeroAmount();

        (amountOut,) = quote(tokenIn, tokenOut, amountIn);
        if (amountOut < minAmountOut) revert Slippage(amountOut, minAmountOut);

        IMintBurnToken(tokenIn).burn(amountIn);
        IMintBurnToken(tokenOut).mint(receiver, amountOut);

        emit Swap(msg.sender, tokenIn, tokenOut, amountIn, amountOut, receiver);
    }

    /// @dev amountOut = amountIn * num / den, before fees. Accounts for token and feed decimals.
    function _rate(address tokenIn, address tokenOut) internal view returns (uint256 num, uint256 den, bool stale) {
        (uint256 pIn, uint8 fdIn, bool staleIn) = _price(tokenIn);
        (uint256 pOut, uint8 fdOut, bool staleOut) = _price(tokenOut);
        uint8 dIn = IMintBurnToken(tokenIn).decimals();
        uint8 dOut = IMintBurnToken(tokenOut).decimals();

        num = pIn * 10 ** (uint256(dOut) + fdOut);
        den = pOut * 10 ** (uint256(dIn) + fdIn);
        stale = staleIn || staleOut;
    }

    function _price(address token) internal view returns (uint256 price, uint8 feedDecimals, bool stale) {
        Asset memory a = assets[token];
        if (!a.enabled) revert UnknownAsset(token);
        (, int256 answer,, uint256 updatedAt,) = a.feed.latestRoundData();
        if (answer <= 0) revert BadPrice(token);
        price = uint256(answer);
        feedDecimals = a.feed.decimals();
        stale = block.timestamp > updatedAt + staleAfter;
    }

    function _setFees(uint16 feeBps_, uint16 staleFeeBps_, uint32 staleAfter_) internal {
        if (uint256(feeBps_) + staleFeeBps_ >= BPS) revert FeeTooHigh();
        feeBps = feeBps_;
        staleFeeBps = staleFeeBps_;
        staleAfter = staleAfter_;
        emit FeesSet(feeBps_, staleFeeBps_, staleAfter_);
    }

    function _divUp(uint256 x, uint256 y) internal pure returns (uint256) {
        return (x + y - 1) / y;
    }
}
