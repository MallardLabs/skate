// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {LiquidityAmounts} from "@uniswap/v4-periphery/src/libraries/LiquidityAmounts.sol";

interface IMorphoOracle {
    function price() external view returns (uint256);
}

interface IMintBurnToken {
    function mint(address to, uint256 amount) external;
    function burn(uint256 amount) external;
}

/// @title SkateMarketMaker
/// @notice TESTNET ONLY. Stands in for the liquidity providers and arbitrageurs behind Robinhood Chain's mainnet
/// Uniswap pools, so Skate's testnet swaps go through real Uniswap v4 pools (same PoolManager, UniversalRouter and
/// quoter as mainnet) instead of an oracle-priced venue.
/// @dev Creates USDG/collateral pools on the official v4 PoolManager and seeds them with full-range liquidity, minting
/// the mock tokens it deposits. `align` plays the arbitrageur: it swaps a pool back to its market's Morpho oracle
/// price, minting what it sells and burning what it buys. Anyone may call it, and it only ever moves a pool toward the
/// oracle, so it can't be used to push a price anywhere an attacker wants.
contract SkateMarketMaker is Ownable, IUnlockCallback {
    using StateLibrary for IPoolManager;

    uint256 internal constant BPS = 10_000;
    uint256 internal constant ORACLE_PRICE_SCALE = 1e36;
    uint256 internal constant Q192 = 1 << 192;

    IPoolManager public immutable poolManager;

    struct Pool {
        PoolKey key;
        /// @dev Morpho oracle for the market: loan-token raw units per collateral raw unit, scaled 1e36.
        IMorphoOracle oracle;
        /// @dev Whether the collateral is currency0 (then the pool price is the oracle price; else its inverse).
        bool collateralIsCurrency0;
    }

    Pool[] internal _pools;

    /// @notice A pool is re-aligned once its price is further than this from the oracle.
    uint16 public alignThresholdBps;

    event PoolCreated(PoolId indexed id, address indexed collateral, address indexed loan, uint24 fee, int24 tickSpacing);
    event LiquidityAdded(PoolId indexed id, uint128 liquidity, uint256 loanAmount, uint256 collateralAmount);
    event Aligned(PoolId indexed id, uint160 sqrtPriceBefore, uint160 sqrtPriceAfter);
    event AlignThresholdSet(uint16 bps);

    error NotPoolManager();
    error UnknownPool(uint256 index);
    error ThresholdTooHigh();

    enum Op {
        AddLiquidity,
        Align
    }

    constructor(address owner_, IPoolManager poolManager_, uint16 alignThresholdBps_) Ownable(owner_) {
        poolManager = poolManager_;
        _setThreshold(alignThresholdBps_);
    }

    /* ADMIN */

    /// @notice Creates (or adopts, if already initialized) the collateral/loan pool at the oracle price.
    /// @return index Position in `pools()`.
    function createPool(address collateral, address loan, uint24 fee, int24 tickSpacing, IMorphoOracle oracle)
        external
        onlyOwner
        returns (uint256 index)
    {
        bool c0 = collateral < loan;
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(c0 ? collateral : loan),
            currency1: Currency.wrap(c0 ? loan : collateral),
            fee: fee,
            tickSpacing: tickSpacing,
            hooks: IHooks(address(0))
        });
        _pools.push(Pool({key: key, oracle: oracle, collateralIsCurrency0: c0}));
        index = _pools.length - 1;

        (uint160 sqrtPriceX96,,,) = poolManager.getSlot0(key.toId());
        if (sqrtPriceX96 == 0) poolManager.initialize(key, oracleSqrtPriceX96(index));
        emit PoolCreated(key.toId(), collateral, loan, fee, tickSpacing);
    }

    /// @notice Adds full-range liquidity worth `loanAmount` of the loan token on each side, minted fresh.
    function addLiquidity(uint256 index, uint256 loanAmount) external onlyOwner {
        poolManager.unlock(abi.encode(Op.AddLiquidity, index, loanAmount));
    }

    function setAlignThreshold(uint16 bps) external onlyOwner {
        _setThreshold(bps);
    }

    /* ARBITRAGE */

    /// @notice Swaps every pool that has drifted more than `alignThresholdBps` back to its oracle price.
    function alignAll() external {
        for (uint256 i; i < _pools.length; ++i) {
            if (deviationBps(i) > alignThresholdBps) _align(i);
        }
    }

    /// @notice Swaps one pool back to its oracle price, whatever the deviation.
    function align(uint256 index) external {
        _align(index);
    }

    /* VIEWS */

    function poolCount() external view returns (uint256) {
        return _pools.length;
    }

    function pool(uint256 index) external view returns (Pool memory) {
        return _get(index);
    }

    /// @notice The pool's sqrtPriceX96 if it traded exactly at the market's Morpho oracle price.
    function oracleSqrtPriceX96(uint256 index) public view returns (uint160) {
        Pool memory p = _get(index);
        uint256 price = p.oracle.price();
        // Pool price = token1 per token0 in raw units. ratioX192 = price * 2^192 (or its inverse), then sqrt.
        uint256 ratioX192 = p.collateralIsCurrency0
            ? FullMath.mulDiv(price, Q192, ORACLE_PRICE_SCALE)
            : FullMath.mulDiv(ORACLE_PRICE_SCALE, Q192, price);
        return uint160(Math.sqrt(ratioX192));
    }

    /// @notice How far the pool's collateral price is from the oracle price, in bps of the oracle price.
    function deviationBps(uint256 index) public view returns (uint256) {
        Pool memory p = _get(index);
        (uint160 current,,,) = poolManager.getSlot0(p.key.toId());
        uint256 target = oracleSqrtPriceX96(index);
        // Pool price ∝ sqrtPrice², and is the collateral price only when collateral is currency0 (else its inverse).
        (uint256 a, uint256 b) = p.collateralIsCurrency0 ? (current, target) : (target, uint256(current));
        uint256 ratio = FullMath.mulDiv(FullMath.mulDiv(a, BPS * 1e18, b), a, b);
        uint256 one = BPS * 1e18;
        return (ratio > one ? ratio - one : one - ratio) / 1e18;
    }

    /// @notice Indices of pools that `alignAll` would swap right now.
    function misaligned() external view returns (uint256[] memory out) {
        uint256 n;
        uint256[] memory tmp = new uint256[](_pools.length);
        for (uint256 i; i < _pools.length; ++i) {
            if (deviationBps(i) > alignThresholdBps) tmp[n++] = i;
        }
        out = new uint256[](n);
        for (uint256 i; i < n; ++i) out[i] = tmp[i];
    }

    /* POOL MANAGER CALLBACK */

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        (Op op, uint256 index, uint256 amount) = abi.decode(data, (Op, uint256, uint256));
        Pool memory p = _get(index);
        if (op == Op.AddLiquidity) _addLiquidity(p, amount);
        else _swapToOracle(p, oracleSqrtPriceX96(index));
        return "";
    }

    /* INTERNAL */

    function _align(uint256 index) internal {
        Pool memory p = _get(index);
        (uint160 before,,,) = poolManager.getSlot0(p.key.toId());
        poolManager.unlock(abi.encode(Op.Align, index, uint256(0)));
        (uint160 after_,,,) = poolManager.getSlot0(p.key.toId());
        emit Aligned(p.key.toId(), before, after_);
    }

    function _addLiquidity(Pool memory p, uint256 loanAmount) internal {
        (uint160 sqrtPriceX96,,,) = poolManager.getSlot0(p.key.toId());
        int24 lower = TickMath.minUsableTick(p.key.tickSpacing);
        int24 upper = TickMath.maxUsableTick(p.key.tickSpacing);
        uint256 collateralAmount = FullMath.mulDiv(loanAmount, ORACLE_PRICE_SCALE, p.oracle.price());
        (uint256 amount0, uint256 amount1) =
            p.collateralIsCurrency0 ? (collateralAmount, loanAmount) : (loanAmount, collateralAmount);
        uint128 liquidity = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPriceX96, TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), amount0, amount1
        );
        (BalanceDelta delta,) = poolManager.modifyLiquidity(
            p.key,
            ModifyLiquidityParams({
                tickLower: lower, tickUpper: upper, liquidityDelta: int256(uint256(liquidity)), salt: bytes32(0)
            }),
            ""
        );
        _settle(p.key, delta);
        emit LiquidityAdded(p.key.toId(), liquidity, loanAmount, collateralAmount);
    }

    function _swapToOracle(Pool memory p, uint160 target) internal {
        (uint160 current,,,) = poolManager.getSlot0(p.key.toId());
        if (current == target) return;
        // Selling token0 lowers the price. An unbounded exact-input swap stops at the price limit.
        bool zeroForOne = target < current;
        BalanceDelta delta = poolManager.swap(
            p.key, SwapParams({zeroForOne: zeroForOne, amountSpecified: type(int128).min, sqrtPriceLimitX96: target}), ""
        );
        _settle(p.key, delta);
    }

    /// @dev Pays what this contract owes the pool by minting it, and burns whatever the pool owes back.
    function _settle(PoolKey memory key, BalanceDelta delta) internal {
        _settleCurrency(key.currency0, delta.amount0());
        _settleCurrency(key.currency1, delta.amount1());
    }

    function _settleCurrency(Currency currency, int128 amount) internal {
        address token = Currency.unwrap(currency);
        if (amount < 0) {
            poolManager.sync(currency);
            IMintBurnToken(token).mint(address(poolManager), uint256(uint128(-amount)));
            poolManager.settle();
        } else if (amount > 0) {
            poolManager.take(currency, address(this), uint256(uint128(amount)));
            IMintBurnToken(token).burn(uint256(uint128(amount)));
        }
    }

    function _get(uint256 index) internal view returns (Pool memory) {
        if (index >= _pools.length) revert UnknownPool(index);
        return _pools[index];
    }

    function _setThreshold(uint16 bps) internal {
        if (bps >= BPS) revert ThresholdTooHigh();
        alignThresholdBps = bps;
        emit AlignThresholdSet(bps);
    }
}
