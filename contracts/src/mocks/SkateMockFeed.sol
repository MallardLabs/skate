// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

/// @title SkateMockFeed
/// @notice TESTNET ONLY. A Chainlink AggregatorV3-compatible price feed that an off-chain keeper writes to.
/// @dev The keeper forwards the source's own publish time as `updatedAt`, so staleness is real: when a stock market
/// closes and the source stops publishing, `updatedAt` stops moving even if the keeper keeps pushing.
/// Morpho's audited MorphoChainlinkOracleV2 reads this through `latestRoundData()`, exactly as it would a real feed.
contract SkateMockFeed {
    uint8 public immutable decimals;
    string public description;
    uint256 public constant version = 1;

    address public owner;
    mapping(address => bool) public isUpdater;

    uint80 internal _roundId;
    int256 internal _answer;
    uint256 internal _updatedAt;

    event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt);
    event UpdaterSet(address indexed updater, bool enabled);
    event OwnerSet(address indexed owner);

    error NotOwner();
    error NotUpdater();
    error InvalidAnswer();
    error FutureTimestamp();
    error OlderAnswer();

    constructor(uint8 decimals_, string memory description_, int256 initialAnswer, address owner_) {
        decimals = decimals_;
        description = description_;
        owner = owner_;
        isUpdater[owner_] = true;
        _set(initialAnswer, block.timestamp);
    }

    /// @notice Hand the feed to `newOwner`, who becomes an updater; the old owner stops being one.
    function setOwner(address newOwner) external {
        if (msg.sender != owner) revert NotOwner();
        if (newOwner == address(0)) revert NotOwner();
        isUpdater[msg.sender] = false;
        emit UpdaterSet(msg.sender, false);
        owner = newOwner;
        isUpdater[newOwner] = true;
        emit UpdaterSet(newOwner, true);
        emit OwnerSet(newOwner);
    }

    function setUpdater(address updater, bool enabled) external {
        if (msg.sender != owner) revert NotOwner();
        isUpdater[updater] = enabled;
        emit UpdaterSet(updater, enabled);
    }

    /// @param answer Price scaled by `decimals`.
    /// @param publishedAt When the upstream source published this price. Must not be in the future, nor older than the
    /// round in force: a delayed keeper run can't move the feed back in time.
    function setAnswer(int256 answer, uint256 publishedAt) external {
        if (!isUpdater[msg.sender]) revert NotUpdater();
        if (publishedAt > block.timestamp) revert FutureTimestamp();
        if (publishedAt < _updatedAt) revert OlderAnswer();
        _set(answer, publishedAt);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (_roundId, _answer, _updatedAt, _updatedAt, _roundId);
    }

    /// @dev History is not kept; every round id resolves to the latest round.
    function getRoundData(uint80) external view returns (uint80, int256, uint256, uint256, uint80) {
        return (_roundId, _answer, _updatedAt, _updatedAt, _roundId);
    }

    function latestAnswer() external view returns (int256) {
        return _answer;
    }

    function latestTimestamp() external view returns (uint256) {
        return _updatedAt;
    }

    function _set(int256 answer, uint256 publishedAt) internal {
        if (answer <= 0) revert InvalidAnswer();
        _roundId++;
        _answer = answer;
        _updatedAt = publishedAt;
        emit AnswerUpdated(answer, _roundId, publishedAt);
    }
}
