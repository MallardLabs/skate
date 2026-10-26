// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @dev A token this router may mint: a B20 token that granted it MINT_ROLE, or a SkateMockToken it is a minter of.
interface IMirrorMintable {
    function mint(address to, uint256 amount) external;
}

/// @title SkateMirrorRouter
/// @notice TESTNET ONLY. Stands in for a DEX aggregator on a mirror deployment (BaseMirror.sol): it fills a swap
/// between a market's collateral and the loan token at the price mainnet's aggregators quote now, which the keeper
/// copies every few minutes. That is mainnet's market price, not the oracle's: it keeps moving while the stock feeds
/// are frozen (weekends), as mainnet's DEX pools do. A trade's cost grows with its size, as mainnet's depth makes it.
/// @dev Aggregator style: the caller approves exactly what it sells, the router pulls it and keeps it, then mints what
/// it pays out (it needs mint rights on both tokens). A quote prices each side as the mid, less a spread at zero size,
/// less a slope per dollar of size (fitted by the keeper from mainnet's quotes at two sizes), capped at MAX_COST.
contract SkateMirrorRouter {
    using SafeERC20 for IERC20;

    uint256 internal constant WAD = 1e18;
    uint256 internal constant PRICE_SCALE = 1e36;
    /// @notice The most a trade can lose to its spread and size (50%): past it the quote is refused, not filled. Below
    /// it a bigger trade always gets more out (the cost's slope, at most (1 + spread) / 2, is where that turns), so
    /// quoteIn's search is sound.
    uint256 public constant MAX_COST = 0.5e18;
    /// @notice The most a setter may set as a spread at zero size (10%).
    uint64 public constant MAX_SPREAD = 0.1e18;
    /// @notice A quote older than this is refused: the keeper has stopped copying mainnet.
    uint256 public constant MAX_AGE = 1 hours;

    /// @notice One collateral's market against the loan token, as mainnet's aggregators priced it at `updatedAt`.
    struct Quote {
        /// Loan-token units per collateral unit, scaled 1e36 (as Morpho oracles price).
        uint256 mid;
        /// WAD: what a buy (loan token in) or a sale (collateral in) loses at zero size.
        uint64 buySpread;
        uint64 sellSpread;
        /// WAD per whole loan token (1e6 units for USDC) of size: what each more dollar of size costs.
        uint64 buySlope;
        uint64 sellSlope;
        uint40 updatedAt;
    }

    address public immutable LOAN;
    /// The loan token's whole unit (1e6 for USDC): slopes are per whole unit.
    uint256 internal immutable LOAN_UNIT;
    address public owner;
    mapping(address => bool) public isSetter;
    mapping(address collateral => Quote) internal _quotes;

    event QuoteSet(address indexed collateral, Quote quote);
    event Swapped(address indexed sender, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut);
    event SetterSet(address indexed setter, bool enabled);
    event OwnerSet(address indexed owner);

    error NotOwner();
    error NotSetter();
    error BadQuote();
    error UnknownPair();
    error StaleQuote();
    error TooBig();
    error Expired();
    error TooLittleReceived(uint256 out, uint256 minimum);

    constructor(address loan, uint8 loanDecimals, address owner_) {
        LOAN = loan;
        LOAN_UNIT = 10 ** loanDecimals;
        owner = owner_;
        isSetter[owner_] = true;
        emit OwnerSet(owner_);
        emit SetterSet(owner_, true);
    }

    function setOwner(address newOwner) external {
        if (msg.sender != owner || newOwner == address(0)) revert NotOwner();
        isSetter[msg.sender] = false;
        emit SetterSet(msg.sender, false);
        owner = newOwner;
        isSetter[newOwner] = true;
        emit SetterSet(newOwner, true);
        emit OwnerSet(newOwner);
    }

    function setSetter(address setter, bool enabled) external {
        if (msg.sender != owner) revert NotOwner();
        isSetter[setter] = enabled;
        emit SetterSet(setter, enabled);
    }

    /// @notice Set each collateral's quote (its `updatedAt` is ignored: the block's time is stored). A zero mid delists it.
    function setQuotes(address[] calldata collaterals, Quote[] calldata quotes) external {
        if (!isSetter[msg.sender]) revert NotSetter();
        if (collaterals.length != quotes.length) revert BadQuote();
        for (uint256 i; i < collaterals.length; ++i) {
            Quote memory q = quotes[i];
            if (q.buySpread > MAX_SPREAD || q.sellSpread > MAX_SPREAD) revert BadQuote();
            q.updatedAt = uint40(block.timestamp);
            _quotes[collaterals[i]] = q;
            emit QuoteSet(collaterals[i], q);
        }
    }

    function quoteOf(address collateral) external view returns (Quote memory) {
        return _quotes[collateral];
    }

    /// @notice What `amountIn` of `tokenIn` buys of `tokenOut` now. Reverts on an unknown pair, a stale quote, or a size
    /// past MAX_COST.
    function quote(address tokenIn, address tokenOut, uint256 amountIn) public view returns (uint256 out) {
        (Quote memory q, bool buying) = _pair(tokenIn, tokenOut);
        if (buying) {
            // Loan token in: pay the collateral its value at the mid, less the cost.
            uint256 cost = _cost(q.buySpread, q.buySlope, amountIn);
            out = amountIn * (WAD - cost) / WAD * PRICE_SCALE / q.mid;
        } else {
            uint256 value = amountIn * q.mid / PRICE_SCALE;
            uint256 cost = _cost(q.sellSpread, q.sellSlope, value);
            out = value * (WAD - cost) / WAD;
        }
    }

    /// @notice The least of `tokenIn` that buys at least `amountOut` of `tokenOut` now (a binary search over quote).
    /// Reverts when no size can, because the cost caps out first, and on an unknown pair or a stale quote.
    function quoteIn(address tokenIn, address tokenOut, uint256 amountOut) external view returns (uint256 amountIn) {
        if (amountOut == 0) return 0;
        (Quote memory q, bool buying) = _pair(tokenIn, tokenOut);
        // The input at the mid, with no cost, buys exactly amountOut: the answer is at least that, and at most
        // 1 / (1 - MAX_COST) = 2 times it.
        uint256 lo = buying ? amountOut * q.mid / PRICE_SCALE : amountOut * PRICE_SCALE / q.mid;
        uint256 hi = lo * 2 + 2;
        // The least size that buys enough or is too big to quote (both only grow with size); too big means no size can.
        while (lo < hi) {
            uint256 mid = (lo + hi) / 2;
            if (_quoteOrMax(tokenIn, tokenOut, mid) >= amountOut) hi = mid;
            else lo = mid + 1;
        }
        if (_quoteOrMax(tokenIn, tokenOut, lo) == type(uint256).max) revert TooBig();
        amountIn = lo;
    }

    /// @notice Sell `amountIn` of `tokenIn` (type(uint256).max: all the caller approved) for `tokenOut`, paid to
    /// `recipient`. Refuses less than `minOut`, a worse average price than `minPriceX36` (out per unit in, scaled 1e36,
    /// as UniversalRouter's per-hop floor), or a call past `deadline`.
    function swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minOut,
        uint256 minPriceX36,
        address recipient,
        uint256 deadline
    ) external returns (uint256 out) {
        if (block.timestamp > deadline) revert Expired();
        if (amountIn == type(uint256).max) amountIn = IERC20(tokenIn).allowance(msg.sender, address(this));
        out = quote(tokenIn, tokenOut, amountIn);
        if (out < minOut || (amountIn > 0 && out * PRICE_SCALE / amountIn < minPriceX36)) {
            revert TooLittleReceived(out, minOut);
        }
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        IMirrorMintable(tokenOut).mint(recipient, out);
        emit Swapped(msg.sender, tokenIn, tokenOut, amountIn, out);
    }

    /// @dev The pair's quote and whether it buys the collateral (loan token in).
    function _pair(address tokenIn, address tokenOut) internal view returns (Quote memory q, bool buying) {
        buying = tokenIn == LOAN;
        if (!buying && tokenOut != LOAN) revert UnknownPair();
        q = _quotes[buying ? tokenOut : tokenIn];
        if (q.mid == 0) revert UnknownPair();
        if (block.timestamp > q.updatedAt + MAX_AGE) revert StaleQuote();
    }

    /// @dev A trade's cost: the spread plus the slope per whole loan token of `value`. Reverts past MAX_COST.
    function _cost(uint256 spread, uint256 slope, uint256 value) internal view returns (uint256 cost) {
        cost = spread + slope * value / LOAN_UNIT;
        if (cost > MAX_COST) revert TooBig();
    }

    /// @dev quote, or type(uint256).max where the size is past MAX_COST (for the search).
    function _quoteOrMax(address tokenIn, address tokenOut, uint256 amountIn) internal view returns (uint256) {
        try this.quote(tokenIn, tokenOut, amountIn) returns (uint256 out) {
            return out;
        } catch {
            return type(uint256).max;
        }
    }
}
