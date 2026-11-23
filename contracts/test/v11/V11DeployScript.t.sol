// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IMorpho} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";

import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {SkateVaultRouter} from "../../src/SkateVaultRouter.sol";
import {SkateMockToken} from "../../src/mocks/SkateMockToken.sol";
import {SkateSystem} from "../../script/SkateSystem.sol";

/// @notice The deploy scripts for v11 (2026-10-29 final): the deployment file records version 11 (F-20: it said 10,
/// so the worker skipped v11's checkFill and version-keyed app logic couldn't tell the two apart), and the vault router
/// v11 accounts approve (F-02): a new factory lists it as a router and an approval target, a router from before the
/// pull shape is replaced and listed on the older factories too, and the file says `vaultRouterPull`.
contract V11DeployScriptTest is Test, SkateSystem {
    address internal constant MORPHO = address(0x10);

    function load(string memory json) external view returns (Deployment memory) {
        return loadDeployment(json);
    }

    function setUp() public {
        vm.warp(1_790_000_000);
    }

    /// @dev A factory owned by `owner`, on a Morpho that's never called here.
    function _factory(address owner) internal returns (SkateAccountFactory) {
        return new SkateAccountFactory(IMorpho(MORPHO), owner, owner, address(0), 0, 0, IPoolManager(address(0)), movesModule(IMorpho(MORPHO)));
    }

    /// @dev A deployment with no markets, as far as deployAccountFactory reads one.
    function _bare() internal pure returns (Deployment memory d) {
        d.morpho = IMorpho(MORPHO);
        d.uniswap.universalRouter = address(0x20);
    }

    // F-20: a factory this source deploys is recorded as the current version (12), with its moves module.
    function test_F20_fileRecordsCurrentVersion() public {
        assertEq(ACCOUNT_VERSION, 12);
        Deployment memory d = _bare();
        d.accountFactory = _factory(address(this));
        string memory json = deploymentJson(d, 1, address(this), address(this));
        assertTrue(vm.parseJsonAddress(json, ".accountMoves") != address(0), "moves module recorded");
        assertEq(vm.parseJsonUint(json, ".accountVersion"), ACCOUNT_VERSION);
    }

    // F-02: the file says whether its vault router pulls, and reads back the same; a file from before v11 (no flag)
    // reads as a router that only takes prefunded input.
    function test_F02_fileRecordsTheRouterPulls() public {
        Deployment memory d = _bare();
        d.vaultRouter = new SkateVaultRouter();
        d.vaultRouterPull = true;
        // Loadable: the file is this chain's, and its Morpho has code.
        vm.etch(MORPHO, hex"00");
        string memory json = deploymentJson(d, 1, address(this), address(this));
        assertTrue(vm.parseJsonBool(json, ".vaultRouterPull"));
        Deployment memory back = this.load(json);
        assertEq(address(back.vaultRouter), address(d.vaultRouter));
        assertTrue(back.vaultRouterPull);

        string memory old = vm.serializeAddress("old", "vaultRouter", address(d.vaultRouter));
        old = vm.serializeUint("old", "chainId", block.chainid);
        old = vm.serializeAddress("old", "morpho", MORPHO);
        old = vm.serializeAddress("old", "adaptiveCurveIrm", address(0x11));
        old = vm.serializeAddress("old", "bundler3", address(0x12));
        old = vm.serializeAddress("old", "generalAdapter1", address(0x13));
        old = vm.serializeAddress("old", "wNative", address(0x14));
        old = vm.serializeAddress("old", "oracleFactory", address(0x15));
        old = vm.serializeAddress("old", "usdg", address(0x16));
        old = vm.serializeAddress("old", "usdgFeed", address(0x17));
        assertFalse(this.load(old).vaultRouterPull, "no flag: prefunded only");
    }

    // F-02: a new factory replaces a vault router from before the pull shape, allows the new one as a router and an
    // approval target, and lists it the same way on the older factory it replaces (owned by the broadcaster), which
    // keeps the old router too.
    function test_F02_newFactoryReplacesAPrefundOnlyRouter() public {
        address broadcaster = msg.sender;
        SkateVaultRouter oldRouter = new SkateVaultRouter();
        vm.startPrank(broadcaster);
        SkateAccountFactory prev = _factory(broadcaster);
        prev.setRouter(address(oldRouter), true);
        Deployment memory d = _bare();
        d.vaultRouter = oldRouter;
        d.previousAccountFactory = prev;
        deployAccountFactory(d, broadcaster, broadcaster, address(0x30), address(0));
        vm.stopPrank();

        assertTrue(d.vaultRouterPull, "the file will say it pulls");
        assertTrue(address(d.vaultRouter) != address(oldRouter), "a new router");
        assertTrue(d.accountFactory.isRouter(address(d.vaultRouter)));
        assertTrue(d.accountFactory.isSpender(address(d.vaultRouter)), "v11 accounts approve it");
        assertFalse(d.accountFactory.isRouter(address(oldRouter)));
        assertTrue(prev.isRouter(address(d.vaultRouter)), "older accounts sell through it too");
        assertTrue(prev.isSpender(address(d.vaultRouter)));
        assertTrue(prev.isRouter(address(oldRouter)), "the old one stays where it was");
    }

    // F-02: a router that already pulls is kept and allowed both ways on the new factory; an older factory the
    // broadcaster doesn't own is left for its owner (logged), not called.
    function test_F02_pullRouterKeptAndUnownedFactoryLeft() public {
        address broadcaster = msg.sender;
        SkateAccountFactory notOurs = _factory(address(this));
        SkateVaultRouter router = new SkateVaultRouter();
        vm.startPrank(broadcaster);
        Deployment memory d = _bare();
        d.vaultRouter = router;
        d.vaultRouterPull = true;
        d.previousAccountFactory = notOurs;
        deployAccountFactory(d, broadcaster, broadcaster, address(0x30), address(0));
        vm.stopPrank();
        assertEq(address(d.vaultRouter), address(router), "kept");
        assertTrue(d.accountFactory.isRouter(address(router)));
        assertTrue(d.accountFactory.isSpender(address(router)));

        vm.startPrank(broadcaster);
        d.vaultRouterPull = false;
        replaceVaultRouter(d);
        vm.stopPrank();
        assertFalse(notOurs.isRouter(address(d.vaultRouter)), "not the broadcaster's: left to its owner");
    }

    // N-14: DeployVaultRouter's swap takes the router it replaces off the account factory both ways, as a router and
    // as an approval target (it left the old one an approval target). The older factory gets the new one and keeps the
    // old one, as replaceVaultRouter lists it.
    function test_N14_swapTakesTheOldRouterOffTheFactory() public {
        address broadcaster = msg.sender;
        vm.startPrank(broadcaster);
        Deployment memory d = _bare();
        d.accountFactory = _factory(broadcaster);
        SkateAccountFactory prev = _factory(broadcaster);
        d.previousAccountFactory = prev;
        SkateVaultRouter old = new SkateVaultRouter();
        d.vaultRouter = old;
        d.vaultRouterPull = true;
        allowVaultRouter(d.accountFactory, old);
        allowVaultRouter(prev, old);
        swapVaultRouter(d);
        vm.stopPrank();

        assertTrue(address(d.vaultRouter) != address(old), "a new router");
        assertTrue(d.vaultRouterPull);
        assertTrue(d.accountFactory.isRouter(address(d.vaultRouter)));
        assertTrue(d.accountFactory.isSpender(address(d.vaultRouter)));
        assertFalse(d.accountFactory.isRouter(address(old)), "the old router is off the router list");
        assertFalse(d.accountFactory.isSpender(address(old)), "and off the approval targets");
        assertTrue(prev.isRouter(address(d.vaultRouter)) && prev.isSpender(address(d.vaultRouter)));
        assertTrue(prev.isRouter(address(old)) && prev.isSpender(address(old)), "the older factory keeps the old one");
    }

    // D-07: the file carries the loan token's decimals, which the SDK reads as `loanDecimals` (absent: 6). They're read
    // from the token each time the file is written, so a load and a rewrite keep them, and a loan token that isn't 6
    // decimals says so.
    function test_D07_fileRecordsTheLoanTokensDecimals() public {
        vm.etch(MORPHO, hex"00");
        Deployment memory d = _bare();
        d.usdg = new SkateMockToken("Loan", "LOAN", 18, 0, address(this));
        string memory json = deploymentJson(d, 1, address(this), address(this));
        assertEq(vm.parseJsonUint(json, ".loanDecimals"), 18);
        Deployment memory back = this.load(json);
        assertEq(address(back.usdg), address(d.usdg));
        assertEq(vm.parseJsonUint(deploymentJson(back, 1, address(this), address(this)), ".loanDecimals"), 18);

        d.usdg = new SkateMockToken("USDG", "USDG", 6, 0, address(this));
        assertEq(vm.parseJsonUint(deploymentJson(d, 1, address(this), address(this)), ".loanDecimals"), 6);
    }
}
