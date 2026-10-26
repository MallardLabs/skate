// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IIrm} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IIrm.sol";
import {IMorpho, Id, MarketParams, Market} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {MarketParamsLib} from "../../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";

/// @title SkateMirrorIrm
/// @notice TESTNET ONLY. An interest rate model that charges each market whatever borrow rate its setter (the keeper)
/// last copied from the mainnet market it mirrors, whatever the testnet market's own utilization. Morpho's
/// AdaptiveCurveIrm can't be told a rate, and a fresh market's rate at target starts far from an old mainnet market's,
/// so steering utilization alone can never match both mainnet's supply and its rate. This can.
/// @dev Morpho only takes an IRM its owner enabled, so this needs a Morpho the deployer owns (the Base Sepolia mirror
/// deploys its own). Each change first accrues the market's interest at the old rate, so a rate only ever applies
/// from when it was set.
contract SkateMirrorIrm is IIrm {
    using MarketParamsLib for MarketParams;

    /// @notice The highest rate a setter may set: 800% a year, the most AdaptiveCurveIrm can charge (its 200% cap on
    /// the rate at target, times 4 at full utilization), so any mainnet rate fits and a leaked key can't go beyond it.
    uint256 public constant MAX_RATE = uint256(8e18) / 365 days;

    IMorpho public immutable MORPHO;
    address public owner;
    mapping(address => bool) public isSetter;
    /// @notice Each market's borrow rate per second, WAD (zero until first set).
    mapping(Id => uint256) public rateOf;

    event RateSet(Id indexed id, uint256 rate);
    event SetterSet(address indexed setter, bool enabled);
    event OwnerSet(address indexed owner);

    error NotOwner();
    error NotSetter();
    error RateTooHigh();
    error LengthMismatch();

    constructor(IMorpho morpho, address owner_) {
        MORPHO = morpho;
        owner = owner_;
        isSetter[owner_] = true;
        emit OwnerSet(owner_);
        emit SetterSet(owner_, true);
    }

    /// @notice Hand the model to `newOwner`, who becomes a setter; the old owner stops being one.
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

    /// @notice Set the borrow rate per second (WAD) of each market in `mps`. Accrues each market's interest at the old
    /// rate first, so a market must exist before its rate is set.
    function setRates(MarketParams[] calldata mps, uint256[] calldata rates) external {
        if (!isSetter[msg.sender]) revert NotSetter();
        if (mps.length != rates.length) revert LengthMismatch();
        for (uint256 i; i < mps.length; ++i) {
            if (rates[i] > MAX_RATE) revert RateTooHigh();
            MORPHO.accrueInterest(mps[i]);
            Id id = mps[i].id();
            rateOf[id] = rates[i];
            emit RateSet(id, rates[i]);
        }
    }

    function borrowRate(MarketParams memory marketParams, Market memory) external view returns (uint256) {
        return rateOf[marketParams.id()];
    }

    function borrowRateView(MarketParams memory marketParams, Market memory) external view returns (uint256) {
        return rateOf[marketParams.id()];
    }
}
