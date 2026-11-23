// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {IMorpho} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {SkateSystem} from "../../script/SkateSystem.sol";
import {DeployAccounts} from "../../script/DeployAccounts.s.sol";
import {DeployLiquidationLab} from "../../script/DeployLiquidationLab.s.sol";
import {MigrateToUniswap} from "../../script/MigrateToUniswap.s.sol";
import {SetupRateKeeper} from "../../script/SetupRateKeeper.s.sol";
import {DeepenLiquidity} from "../../script/DeepenLiquidity.s.sol";
import {SeedUtilization} from "../../script/SeedUtilization.s.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {SkateMarketMaker} from "../../src/mocks/SkateMarketMaker.sol";
import {SkateMockSparkVault} from "../../src/mocks/SkateMockSparkVault.sol";

/// @dev DeployAccounts' checks as run() applies them. Its runtime embeds the factory's creation code, so tests etch it
/// rather than deploy it.
contract V9DeployAccountsHarness is DeployAccounts {
    function roles(address finalOwner, address feeRecipient, address guardian) external view {
        if (!isTestnet()) checkMainnetRoles(finalOwner, feeRecipient, guardian);
    }

    function sameMorpho(address factory, address morpho) external view {
        Deployment memory d;
        d.morpho = IMorpho(morpho);
        checkSameMorpho(SkateAccountFactory(factory), d);
    }
}

/// @dev A contract that isn't a timelock, standing in for an EIP-7702 delegate too.
contract V9Batch {
    function execute(address to, bytes calldata data) external {
        require(msg.sender == address(this), "only self");
        (bool ok,) = to.call(data);
        require(ok);
    }
}

/// @dev The deploy scripts' protections (2026-10-21 audits): A:H611 (mocks only on testnets, every other chain gets
/// mainnet's delays), B:L-51 (a slow mainnet owner), B:L-52 (no market lists without its pool off a testnet), A:H612
/// (DeploySkate with a keeper), A:H613 (factories to move from are on the same Morpho) and the retirement step (C28).
contract V9ScriptsTest is Test, SkateSystem {
    V9DeployAccountsHarness internal deployAccounts;

    function setUp() public {
        // A real date: from v11 the factory takes a closure calendar at most two years ahead of now, and the NYSE one
        // the deploy sends runs through 2027.
        vm.warp(1_790_000_000);
        deployAccounts = V9DeployAccountsHarness(makeAddr("deploy-accounts"));
        vm.etch(address(deployAccounts), type(V9DeployAccountsHarness).runtimeCode);
    }

    function delays() external view returns (uint256, uint256) {
        return (successorDelay(), feeDelay());
    }

    function callRequireTestnet() external view {
        requireTestnet();
    }

    function callDeployMarket(Deployment memory d, CollateralConfig memory c) external {
        _deployMarket(d, address(this), c);
    }

    function callListAccountMarket(Deployment memory d, MarketDeployment memory m) external {
        listAccountMarket(d, m);
    }

    function callDeployAccountFactory(Deployment memory d) external {
        deployAccountFactory(d, address(this), address(this), address(0xA1), address(0));
    }

    function _deployment() internal returns (Deployment memory) {
        return deploySkate(address(this), defaultCollaterals(120_000e8, 180e8, 400e8));
    }

    /// @dev `m` as a mainnet file records it: no market maker to look its pool up in, so only the pool fields the file
    /// wrote (when `withPool`) say which pool it trades in.
    function _fileEntry(Deployment memory d, MarketDeployment memory m, bool withPool, string memory k)
        internal
        returns (MarketDeployment memory)
    {
        vm.serializeAddress(k, "collateralToken", address(m.token));
        vm.serializeAddress(k, "feed", address(m.feed));
        vm.serializeAddress(k, "oracle", m.oracle);
        vm.serializeBytes32(k, "id", bytes32(abi.encode(m.id)));
        vm.serializeUint(k, "lltv", m.params.lltv);
        if (withPool) {
            vm.serializeUint(k, "poolFee", m.poolKey.fee);
            vm.serializeInt(k, "poolTickSpacing", m.poolKey.tickSpacing);
            vm.serializeAddress(k, "poolHooks", address(m.poolKey.hooks));
        }
        string memory entry = vm.serializeBool(k, "vault", false);
        Deployment memory noMaker = d;
        noMaker.marketMaker = SkateMarketMaker(address(0));
        return loadMarketAt(entry, "", noMaker);
    }

    /// @dev A factory with no trims, so listing a market only sets its guard and fee.
    function _bareFactory(Deployment memory d) internal returns (Deployment memory) {
        d.accountFactory =
            new SkateAccountFactory(d.morpho, address(this), address(this), address(0), 0, 0, d.uniswap.poolManager, movesModule(d.morpho));
        return d;
    }

    /* A:H611: mocks only on testnets */

    // A production chain other than 4663 gets mainnet's delays and refuses mocks; the testnets keep an hour.
    function test_H611_otherProductionChainGetsMainnetSettings() public {
        vm.chainId(8453);
        (uint256 s, uint256 f) = this.delays();
        assertEq(s, 7 days, "successor delay");
        assertEq(f, 7 days, "fee delay");
        vm.expectRevert(bytes("mocks are testnet only"));
        this.callRequireTestnet();
        vm.chainId(46630);
        (s, f) = this.delays();
        assertEq(s, 1 hours);
        assertEq(f, 1 hours);
        this.callRequireTestnet();
    }

    // Every path that deploys or mints mocks refuses off a testnet: the shared market deployer and each script.
    function test_H611_mockPathsRefuseOffTestnet() public {
        Deployment memory d = _deployment();
        CollateralConfig memory c = defaultCollaterals(120_000e8, 180e8, 400e8)[1];
        vm.chainId(MAINNET_CHAIN_ID);
        vm.expectRevert(bytes("mocks are testnet only"));
        this.callDeployMarket(d, c);

        bytes[5] memory code = [
            type(DeployLiquidationLab).runtimeCode,
            type(MigrateToUniswap).runtimeCode,
            type(SetupRateKeeper).runtimeCode,
            type(DeepenLiquidity).runtimeCode,
            type(SeedUtilization).runtimeCode
        ];
        for (uint256 i; i < code.length; ++i) {
            address script = makeAddr(string.concat("script-", vm.toString(i)));
            vm.etch(script, code[i]);
            vm.expectRevert(bytes("mocks are testnet only"));
            DeployLiquidationLab(script).run();
        }
    }

    /* B:L-52: off a testnet a market lists with its pool or not at all */

    // A file entry that records its pool (as marketJson writes it) loads with the pool the market maker would name.
    function test_L52_fileRecordedPoolKeepsPoolGuard() public {
        Deployment memory d = _deployment();
        MarketDeployment memory real = d.markets[1];
        MarketDeployment memory loaded = _fileEntry(d, real, true, "with-pool");
        bytes32 pid = accountGuard(loaded).poolId;
        assertTrue(pid != bytes32(0));
        assertEq(pid, accountGuard(real).poolId, "the market maker's pool");
        d = _bareFactory(d);
        vm.chainId(MAINNET_CHAIN_ID);
        this.callListAccountMarket(d, loaded);
        assertEq(d.accountFactory.guardOf(loaded.id).poolId, pid, "listed with the pool check");
    }

    // One that doesn't is refused off a testnet instead of listing without the pool check (the testnet keeps it).
    function test_L52_marketWithoutPoolRefusedOffTestnet() public {
        Deployment memory d = _bareFactory(_deployment());
        MarketDeployment memory loaded = _fileEntry(d, d.markets[1], false, "no-pool");
        assertEq(accountGuard(loaded).poolId, bytes32(0));
        vm.chainId(MAINNET_CHAIN_ID);
        vm.expectRevert(bytes("market has no pool for its guard"));
        this.callListAccountMarket(d, loaded);
        vm.chainId(46630);
        this.callListAccountMarket(d, loaded);
        assertEq(d.accountFactory.guardOf(loaded.id).poolId, bytes32(0));
    }

    // A vault market has no pool and lists anywhere.
    function test_L52_vaultMarketListsWithoutPool() public {
        Deployment memory d = _bareFactory(deploySkate(address(this), allCollaterals(85_000e8, 235e8, 163e8)));
        uint256 v;
        while (!d.markets[v].vault) ++v;
        vm.chainId(MAINNET_CHAIN_ID);
        this.callListAccountMarket(d, d.markets[v]);
        assertTrue(d.accountFactory.isListed(d.markets[v].id));
        assertEq(d.accountFactory.guardOf(d.markets[v].id).poolId, bytes32(0));
    }

    // v10: a new factory starts with the NYSE calendar from now on, since keeper fills on session markets stop once its
    // calendar runs out.
    function test_v10_newFactoryStartsWithTheCalendar() public {
        vm.warp(1_793_145_600); // 2026-10-28 00:00 UTC
        Deployment memory d = deploySkate(address(this), defaultCollaterals(120_000e8, 180e8, 400e8));
        SkateAccountFactory.Closure[] memory list = nyseClosures();
        assertEq(d.accountFactory.closures().length, list.length);
        assertEq(d.accountFactory.calendarEnd(), list[list.length - 1].until);
        assertFalse(d.accountFactory.sessionClosed(), "a Wednesday in session");
    }

    // Off a testnet the factory needs Uniswap's PoolManager for its pool checks.
    function test_L52_noPoolManagerRefusedOffTestnet() public {
        Deployment memory d = _deployment();
        d.uniswap.poolManager = IPoolManager(address(0));
        vm.chainId(MAINNET_CHAIN_ID);
        vm.expectRevert(bytes("no Uniswap PoolManager"));
        this.callDeployAccountFactory(d);
    }

    /* B:L-51: a mainnet owner that can't act at once */

    function test_L51_plainKeyRefused() public {
        vm.chainId(MAINNET_CHAIN_ID);
        vm.expectRevert(bytes("FINAL_OWNER must be a timelock"));
        deployAccounts.roles(vm.addr(0xA11CE), address(1), address(2));
    }

    function test_L51_delegatedKeyRefused() public {
        vm.chainId(MAINNET_CHAIN_ID);
        address key = vm.addr(0xA11CE);
        vm.signAndAttachDelegation(address(new V9Batch()), 0xA11CE);
        assertEq(key.code.length, 23);
        vm.expectRevert(bytes("FINAL_OWNER is a delegated key, not a timelock"));
        deployAccounts.roles(key, address(1), address(2));
    }

    function test_L51_contractThatIsntATimelockRefused() public {
        vm.chainId(MAINNET_CHAIN_ID);
        address notTimelock = address(new V9Batch());
        vm.expectRevert(bytes("FINAL_OWNER must be a TimelockController"));
        deployAccounts.roles(notTimelock, address(1), address(2));
    }

    function test_L51_timelockNeedsSevenDaysAndBothRoles() public {
        vm.chainId(MAINNET_CHAIN_ID);
        address short = _timelock(1 days);
        vm.expectRevert(bytes("FINAL_OWNER's delay is shorter than a chunk order's life"));
        deployAccounts.roles(short, address(1), address(2));
        address week = _timelock(7 days);
        deployAccounts.roles(week, address(1), address(2));
        vm.expectRevert(bytes("GUARDIAN is required"));
        deployAccounts.roles(week, address(1), address(0));
        vm.expectRevert(bytes("FEE_RECIPIENT is required"));
        deployAccounts.roles(week, address(0), address(2));
        // Any chain but the testnets is held to it.
        vm.chainId(8453);
        vm.expectRevert(bytes("FINAL_OWNER must be a timelock"));
        deployAccounts.roles(vm.addr(0xA11CE), address(1), address(2));
        vm.chainId(46630);
        deployAccounts.roles(vm.addr(0xA11CE), address(1), address(2));
    }

    function _timelock(uint256 delay) internal returns (address) {
        address[] memory proposers = new address[](1);
        proposers[0] = makeAddr("proposer");
        address[] memory executors = new address[](1);
        executors[0] = makeAddr("executor");
        return address(new TimelockController(delay, proposers, executors, address(0)));
    }

    /* A:H613: factories positions move from are on the same Morpho */

    function test_H613_factoryToMoveFromMustShareMorpho() public {
        Deployment memory d = _deployment();
        deployAccounts.sameMorpho(address(d.accountFactory), address(d.morpho));
        vm.expectRevert(bytes("a factory to move from uses another Morpho"));
        deployAccounts.sameMorpho(address(d.accountFactory), makeAddr("other-morpho"));
        vm.expectRevert(bytes("a factory to move from has no code"));
        deployAccounts.sameMorpho(makeAddr("nothing"), address(d.morpho));
    }

    /* A:H612, 10-19:ACL-1: DeploySkate with KEEPER */

    // The keeper becomes the factory's chunk filler and every mock feed's updater; vault markets (no feed, the one that
    // reverted at 19098a5) name it as their rate setter.
    function test_H612_deploySkateSetsTheKeeperEverywhere() public {
        address keeper = address(0xA1);
        Deployment memory d = deploySkate(address(this), keeper, allCollaterals(85_000e8, 235e8, 163e8));
        assertEq(d.accountFactory.keeper(), keeper);
        assertTrue(d.usdgFeed.isUpdater(keeper));
        uint256 vaults;
        for (uint256 i; i < d.markets.length; ++i) {
            if (d.markets[i].vault) {
                ++vaults;
                assertTrue(SkateMockSparkVault(address(d.markets[i].token)).isSetter(keeper), "vault rate setter");
            } else {
                assertTrue(d.markets[i].feed.isUpdater(keeper), "feed updater");
            }
        }
        assertGt(vaults, 0);
    }

    /* C28: retiring a version */

    // A retired factory lists nothing, charges nothing and has no keeper; its accounts can still close.
    function test_C28_retireFactoryDelistsZeroesFeesAndStopsTheKeeper() public {
        Deployment memory d = deploySkate(address(this), address(0xA1), defaultCollaterals(120_000e8, 180e8, 400e8));
        SkateAccountFactory f = d.accountFactory;
        retireFactory(f, d);
        assertEq(f.keeper(), address(0), "keeper stopped");
        for (uint256 i; i < d.markets.length; ++i) {
            assertFalse(f.isListed(d.markets[i].id), "delisted");
            assertEq(f.feeBps(d.markets[i].id), 0, "no fee");
        }
    }
}
