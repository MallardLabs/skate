// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {SkateSystem} from "./SkateSystem.sol";

/// @notice Deploys the Skate testnet system and writes addresses to deployments/<chainId>.json.
/// @dev Usage:
///   forge script script/DeploySkate.s.sol --rpc-url robinhood_testnet --broadcast --private-key $DEPLOYER_PK
/// Optional env: KEEPER (feed updater, defaults to deployer), BTC_USD / NVDA_USD / MSTR_USD (8-decimal prices).
contract DeploySkate is Script, SkateSystem {
    function run() external {
        address deployer = msg.sender;
        address keeper = vm.envOr("KEEPER", deployer);
        int256 btc = int256(vm.envOr("BTC_USD", uint256(85_000e8)));
        int256 nvda = int256(vm.envOr("NVDA_USD", uint256(235e8)));
        int256 mstr = int256(vm.envOr("MSTR_USD", uint256(163e8)));

        vm.startBroadcast();
        Deployment memory d = deploySkate(deployer, defaultCollaterals(btc, nvda, mstr));
        if (keeper != deployer) {
            d.usdgFeed.setUpdater(keeper, true);
            for (uint256 i; i < d.markets.length; ++i) d.markets[i].feed.setUpdater(keeper, true);
        }
        vm.stopBroadcast();

        _write(d, deployer, keeper);
    }

    function _write(Deployment memory d, address deployer, address keeper) internal {
        string memory root = "root";
        vm.serializeUint(root, "chainId", block.chainid);
        vm.serializeUint(root, "deployedAtBlock", block.number);
        vm.serializeAddress(root, "deployer", deployer);
        vm.serializeAddress(root, "keeper", keeper);
        vm.serializeAddress(root, "morpho", address(d.morpho));
        vm.serializeAddress(root, "adaptiveCurveIrm", d.irm);
        vm.serializeAddress(root, "bundler3", address(d.bundler3));
        vm.serializeAddress(root, "generalAdapter1", address(d.generalAdapter1));
        vm.serializeAddress(root, "wNative", address(d.wNative));
        vm.serializeAddress(root, "oracleFactory", address(d.oracleFactory));
        vm.serializeAddress(root, "swapper", address(d.swapper));
        vm.serializeAddress(root, "usdg", address(d.usdg));
        vm.serializeAddress(root, "usdgFeed", address(d.usdgFeed));

        string memory marketsJson;
        for (uint256 i; i < d.markets.length; ++i) {
            MarketDeployment memory m = d.markets[i];
            string memory k = string.concat("market", vm.toString(i));
            vm.serializeString(k, "symbol", m.token.symbol());
            vm.serializeAddress(k, "collateralToken", address(m.token));
            vm.serializeUint(k, "collateralDecimals", m.token.decimals());
            vm.serializeAddress(k, "feed", address(m.feed));
            vm.serializeAddress(k, "oracle", m.oracle);
            vm.serializeUint(k, "lltv", m.params.lltv);
            string memory mj = vm.serializeBytes32(k, "id", bytes32(abi.encode(m.id)));
            marketsJson = vm.serializeString("markets", m.token.symbol(), mj);
        }
        string memory out = vm.serializeString(root, "markets", marketsJson);

        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        vm.writeJson(out, path);
        console2.log("Wrote", path);
    }
}
