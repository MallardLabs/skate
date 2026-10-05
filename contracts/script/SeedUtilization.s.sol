// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IMorpho, MarketParams, Id, Market} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";

/// @notice TESTNET ONLY. Borrows each Skate market up to a target utilization (default 90%) from the deployer, so
/// AdaptiveCurveIrm sits at its target rate (starts at 4% APR) instead of the 1% it charges an idle market. This
/// mirrors the Mezo vault plan of ~4% borrow at 90% utilization, keeping Skate's perp comparison honest.
/// The deployer posts 10x over-collateralization (LTV ~10%) using freshly minted mock collateral.
/// @dev Usage: forge script script/SeedUtilization.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast --private-key $PK
/// Optional env: TARGET_UTILIZATION_BPS (default 9000).
contract SeedUtilization is Script {
    function run() external {
        string memory json = vm.readFile(string.concat("deployments/", vm.toString(block.chainid), ".json"));
        IMorpho morpho = IMorpho(vm.parseJsonAddress(json, ".morpho"));
        address irm = vm.parseJsonAddress(json, ".adaptiveCurveIrm");
        address usdg = vm.parseJsonAddress(json, ".usdg");
        uint256 targetBps = vm.envOr("TARGET_UTILIZATION_BPS", uint256(9000));
        string[3] memory symbols = ["cbBTC", "NVDA", "MSTR"];

        vm.startBroadcast();
        address me = msg.sender;
        for (uint256 i; i < symbols.length; ++i) {
            string memory k = string.concat(".markets.", symbols[i]);
            MarketParams memory mp = MarketParams({
                loanToken: usdg,
                collateralToken: vm.parseJsonAddress(json, string.concat(k, ".collateralToken")),
                oracle: vm.parseJsonAddress(json, string.concat(k, ".oracle")),
                irm: irm,
                lltv: vm.parseJsonUint(json, string.concat(k, ".lltv"))
            });
            Id id = Id.wrap(vm.parseJsonBytes32(json, string.concat(k, ".id")));

            morpho.accrueInterest(mp);
            Market memory m = morpho.market(id);
            uint256 target = uint256(m.totalSupplyAssets) * targetBps / 10_000;
            if (m.totalBorrowAssets >= target) {
                console2.log(symbols[i], "already at/above target utilization");
                continue;
            }
            uint256 borrow = target - m.totalBorrowAssets;

            // Collateral worth 10x the borrow: assets = borrow * 1e36 / price * 10.
            uint256 price = IOracle(mp.oracle).price();
            uint256 collateral = borrow * 1e36 / price * 10;
            SkateMockToken(mp.collateralToken).mint(me, collateral);
            SkateMockToken(mp.collateralToken).approve(address(morpho), collateral);
            morpho.supplyCollateral(mp, collateral, me, "");
            morpho.borrow(mp, borrow, 0, me, me);
            console2.log(symbols[i], "borrowed USDG", borrow / 1e6);
        }
        vm.stopBroadcast();
    }
}
