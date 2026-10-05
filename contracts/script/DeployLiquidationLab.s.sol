// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IMorpho} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {SkateSystem, IMorphoChainlinkOracleV2Factory} from "./SkateSystem.sol";
import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";
import {SkateMockFeed} from "../src/mocks/SkateMockFeed.sol";
import {SkateOracleSwapper} from "../src/mocks/SkateOracleSwapper.sol";

/// @notice TESTNET ONLY. Adds an isolated "LAB" market to an existing Skate deployment for liquidation testing.
/// Its feed is updated only by the deployer (the keeper never touches it), so the price stays wherever the
/// liquidation lab sets it. Written to deployments/<chainId>.lab.json, which sync-deployments ignores, so the
/// production app never lists it.
/// @dev Usage: forge script script/DeployLiquidationLab.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast --private-key $PK
/// Optional env: LAB_PRICE_USD (8 decimals, default $100), LAB_LLTV (WAD, default 0.77e18, NVDA's).
contract DeployLiquidationLab is Script, SkateSystem {
    function run() external {
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        string memory json = vm.readFile(path);

        Deployment memory d;
        d.morpho = IMorpho(vm.parseJsonAddress(json, ".morpho"));
        d.irm = vm.parseJsonAddress(json, ".adaptiveCurveIrm");
        d.oracleFactory = IMorphoChainlinkOracleV2Factory(vm.parseJsonAddress(json, ".oracleFactory"));
        d.swapper = SkateOracleSwapper(vm.parseJsonAddress(json, ".swapper"));
        d.usdg = SkateMockToken(vm.parseJsonAddress(json, ".usdg"));
        d.usdgFeed = SkateMockFeed(vm.parseJsonAddress(json, ".usdgFeed"));

        CollateralConfig memory c = CollateralConfig({
            name: "Skate Liquidation Lab",
            symbol: "LAB",
            decimals: 18,
            faucetAmount: 100e18,
            feedDescription: "LAB / USD",
            initialPrice: int256(vm.envOr("LAB_PRICE_USD", uint256(100e8))),
            lltv: vm.envOr("LAB_LLTV", uint256(0.77e18)),
            seedLiquidity: 100_000e6
        });

        vm.startBroadcast();
        MarketDeployment memory m = _deployMarket(d, msg.sender, c);
        vm.stopBroadcast();

        string memory k = "lab";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeString(k, "symbol", c.symbol);
        vm.serializeAddress(k, "collateralToken", address(m.token));
        vm.serializeUint(k, "collateralDecimals", c.decimals);
        vm.serializeAddress(k, "feed", address(m.feed));
        vm.serializeAddress(k, "oracle", m.oracle);
        vm.serializeUint(k, "lltv", c.lltv);
        string memory out = vm.serializeBytes32(k, "id", bytes32(abi.encode(m.id)));
        string memory labPath = string.concat("deployments/", vm.toString(block.chainid), ".lab.json");
        vm.writeJson(out, labPath);
        console2.log("Wrote", labPath);
    }
}
