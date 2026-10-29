// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Id, MarketParams} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {MarketParamsLib} from "../../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";
import {SkateSystem} from "../../script/SkateSystem.sol";
import {SkateMockToken} from "../../src/mocks/SkateMockToken.sol";

/// @dev Audit 2026-10-24 #10 (a script run writes the committed address book from whatever RPC it is given) and #16
/// (ListAccountMarkets checks one market's id and lists the params of another).
contract ContractsScriptsTest is Test, SkateSystem {
    using MarketParamsLib for MarketParams;

    address internal constant MORPHO = address(0x10);

    function load(string memory json) external view returns (Deployment memory) {
        return loadDeployment(json);
    }

    function loadEntry(string memory entry, Deployment memory d) external view returns (MarketDeployment memory) {
        return loadMarketAt(entry, "", d);
    }

    /// @dev A deployment file's top level for chain `chainId`.
    function _file(uint256 chainId) internal returns (string memory) {
        string memory k = "file";
        vm.serializeUint(k, "chainId", chainId);
        vm.serializeAddress(k, "adaptiveCurveIrm", address(0x11));
        vm.serializeAddress(k, "bundler3", address(0x12));
        vm.serializeAddress(k, "generalAdapter1", address(0x13));
        vm.serializeAddress(k, "wNative", address(0x14));
        vm.serializeAddress(k, "oracleFactory", address(0x15));
        vm.serializeAddress(k, "usdg", address(0x16));
        vm.serializeAddress(k, "usdgFeed", address(0x17));
        return vm.serializeAddress(k, "morpho", MORPHO);
    }

    /// @dev A market entry recording `id` and the terms of `mp`.
    function _entry(Id id, MarketParams memory mp) internal returns (string memory) {
        string memory k = "entry";
        vm.serializeAddress(k, "collateralToken", mp.collateralToken);
        vm.serializeAddress(k, "feed", address(0x20));
        vm.serializeAddress(k, "oracle", mp.oracle);
        vm.serializeBytes32(k, "id", Id.unwrap(id));
        vm.serializeUint(k, "lltv", mp.lltv);
        return vm.serializeBool(k, "vault", true);
    }

    /* #10: no deployment file from a dry run, nor from another chain's RPC */

    // A dry run (and a test) writes no deployment file: only a broadcast does.
    function test_10_dryRunWritesNoDeploymentFile() public {
        vm.chainId(4_242_424_242);
        Deployment memory d;
        string memory path = writeDeployment(d, 1, address(this), address(this));
        assertEq(path, "deployments/4242424242.json");
        bool wrote = vm.exists(path);
        if (wrote) vm.removeFile(path);
        assertFalse(wrote, "a dry run wrote the deployment file");
    }

    // The scripts take a file only on its own chain, and only from an RPC whose chain has the file's Morpho: a fresh
    // node started with the testnet's chain id has none.
    function test_10_loaderRefusesAnotherChainsFile() public {
        vm.etch(MORPHO, hex"00");
        vm.expectRevert(bytes("the deployment file is another chain's"));
        this.load(_file(84_532));
        assertEq(address(this.load(_file(block.chainid)).morpho), MORPHO);
    }

    function test_10_loaderRefusesAChainWithoutTheFilesMorpho() public {
        vm.expectRevert(bytes("the deployment file's Morpho has no code on this RPC's chain"));
        this.load(_file(block.chainid));
    }

    function noFile() external view {
        requireNoDeploymentFile();
    }

    // A fresh deploy (DeploySkate, DeployBaseTestnet) doesn't write over a chain's address book unless REPLACE=true; a
    // local node's file, and a chain without one, are fine.
    function test_10_freshDeployRefusesAnExistingFile() public {
        vm.chainId(46_630);
        vm.expectRevert(bytes("deployments/46630.json exists: set REPLACE=true to replace it"));
        this.noFile();
        vm.chainId(LOCAL_CHAIN_ID);
        this.noFile();
        vm.chainId(4_242_424_242);
        this.noFile();
    }

    /* #16: the id a script checks is the market of the params it sends */

    // An entry whose id is market A's and whose terms are market B's doesn't load, so ListAccountMarkets can't check
    // isListed and feeBps on A and then list B.
    function test_16_entryWhoseIdIsAnotherMarketsRefused() public {
        Deployment memory d;
        d.usdg = SkateMockToken(address(0x16));
        d.irm = address(0x11);
        MarketParams memory a = MarketParams(address(d.usdg), address(0x30), address(0x31), d.irm, 0.77e18);
        MarketParams memory b = MarketParams(address(d.usdg), address(0x40), address(0x41), d.irm, 0.86e18);

        vm.expectRevert(bytes("deployment file: .id isn't the id of its params"));
        this.loadEntry(_entry(a.id(), b), d);

        MarketDeployment memory m = this.loadEntry(_entry(b.id(), b), d);
        assertEq(Id.unwrap(m.id), Id.unwrap(m.params.id()));
        assertEq(m.params.collateralToken, b.collateralToken);
    }
}
