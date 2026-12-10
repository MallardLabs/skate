// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {MarketParams} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";
import {SkateAccountBase} from "./SkateAccountBase.sol";

/// @dev WETH9's shape: no `oraclePaused()`, and a fallback that deposits. A static call to it halts at the write and
/// burns all the gas it was handed.
contract Weth9Like {
    event Deposit(address indexed dst, uint256 wad);

    mapping(address => uint256) public balanceOf;

    fallback() external payable {
        balanceOf[msg.sender] += msg.value;
        emit Deposit(msg.sender, msg.value);
    }

    receive() external payable {
        balanceOf[msg.sender] += msg.value;
        emit Deposit(msg.sender, msg.value);
    }
}

/// @notice The factory's `oraclePaused()` probe has a gas cap (PAUSE_PROBE_GAS). Uncapped, a collateral like Base's
/// WETH took 63/64 of every open's, fill's and checkOpen's gas (docs/base-mainnet.md).
contract SkatePauseProbeGasTest is SkateAccountBase {
    uint256 internal constant CBBTC = 0;

    /// @dev cbBTC's guard has no pause probe, like WETH's on Base. Its code becomes WETH9's shape.
    function _wethShaped() internal returns (MarketParams memory m) {
        m = market(CBBTC).params;
        vm.etch(m.collateralToken, type(Weth9Like).runtimeCode);
    }

    function test_probeOfAWritingFallbackBurnsOnlyTheCap() public {
        MarketParams memory m = _wethShaped();
        uint256 g = gasleft();
        factory.checkOpen{gas: 5_000_000}(m);
        uint256 used = g - gasleft();
        assertLt(used, factory.PAUSE_PROBE_GAS() + 60_000, "checkOpen spent more than the probe's cap");
        assertGt(used, factory.PAUSE_PROBE_GAS(), "the probe still fails, at the cap");
    }

    /// @dev Where the collateral must answer, a probe that fails at the cap still counts as paused.
    function test_writingFallbackStillPausedWhereTheTokenMustAnswer() public {
        MarketParams memory m = market(CBBTC).params;
        SkateAccountFactory.Guard memory g = testGuard(m, 1e6);
        g.pauseProbe = true;
        factory.setGuard(m, g, market(CBBTC).poolKey);
        _wethShaped();
        vm.expectRevert(SkateAccountFactory.PricePaused.selector);
        factory.checkOpen{gas: 5_000_000}(m);
    }

    /// @dev A token that answers inside the cap is read as before.
    function test_answerInsideTheCapStillCounts() public {
        MarketParams memory m = market(NVDA).params;
        factory.checkOpen(m);
        vm.mockCall(m.collateralToken, abi.encodeWithSignature("oraclePaused()"), abi.encode(true));
        vm.expectRevert(SkateAccountFactory.PricePaused.selector);
        factory.checkOpen(m);
    }
}
