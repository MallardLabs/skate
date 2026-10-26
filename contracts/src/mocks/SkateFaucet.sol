// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

/// @dev A token this faucet may mint: a B20 token that granted it MINT_ROLE, or a SkateMockToken it is a minter of.
interface IFaucetMintable {
    function mint(address to, uint256 amount) external;
}

/// @title SkateFaucet
/// @notice TESTNET ONLY. Hands out a fixed amount of each token it lists, as SkateMockToken's own faucet() does for
/// the mocks. It exists for tokens with no faucet of their own: the B20 stock tokens on Base Sepolia, which mint
/// through their MINT_ROLE like Coinbase's do on mainnet.
contract SkateFaucet {
    address public owner;
    /// @notice What one call to faucet(token) mints (zero: not listed).
    mapping(address => uint256) public amountOf;

    event AmountSet(address indexed token, uint256 amount);
    event Dripped(address indexed token, address indexed to, uint256 amount);
    event OwnerSet(address indexed owner);

    error NotOwner();
    error NotListed();

    constructor(address owner_) {
        owner = owner_;
        emit OwnerSet(owner_);
    }

    function setOwner(address newOwner) external {
        if (msg.sender != owner || newOwner == address(0)) revert NotOwner();
        owner = newOwner;
        emit OwnerSet(newOwner);
    }

    /// @notice List `token` at `amount` per call, or delist it with zero.
    function setAmount(address token, uint256 amount) external {
        if (msg.sender != owner) revert NotOwner();
        amountOf[token] = amount;
        emit AmountSet(token, amount);
    }

    /// @notice Mint the caller `token`'s fixed amount.
    function faucet(address token) external {
        uint256 amount = amountOf[token];
        if (amount == 0) revert NotListed();
        IFaucetMintable(token).mint(msg.sender, amount);
        emit Dripped(token, msg.sender, amount);
    }
}
