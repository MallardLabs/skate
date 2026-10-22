// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title SkateMockToken
/// @notice TESTNET ONLY. Stand-in for USDG, cbBTC and Robinhood stock tokens on Robinhood Chain Testnet.
/// @dev Anyone can claim `faucetAmount` per call. Minters (the oracle swapper) can mint freely, and any holder can
/// burn their own balance, which is how the swapper retires input tokens.
contract SkateMockToken is ERC20, Ownable {
    uint8 private immutable _decimals;
    uint256 public immutable faucetAmount;

    mapping(address => bool) public isMinter;
    /// @notice Like a Robinhood stock token's issuer pause (corporate actions): skate9 refuses opens and fills while
    /// it's set, so testnet can exercise a pause.
    bool public oraclePaused;

    event MinterSet(address indexed minter, bool enabled);
    event OraclePausedSet(bool paused);

    error NotMinter();

    constructor(string memory name_, string memory symbol_, uint8 decimals_, uint256 faucetAmount_, address owner_)
        ERC20(name_, symbol_)
        Ownable(owner_)
    {
        _decimals = decimals_;
        faucetAmount = faucetAmount_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function setMinter(address minter, bool enabled) external onlyOwner {
        isMinter[minter] = enabled;
        emit MinterSet(minter, enabled);
    }

    function setOraclePaused(bool paused) external onlyOwner {
        oraclePaused = paused;
        emit OraclePausedSet(paused);
    }

    function mint(address to, uint256 amount) external {
        if (!isMinter[msg.sender] && msg.sender != owner()) revert NotMinter();
        _mint(to, amount);
    }

    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }

    /// @notice Testnet faucet: mints a fixed amount to the caller.
    function faucet() external {
        _mint(msg.sender, faucetAmount);
    }
}
