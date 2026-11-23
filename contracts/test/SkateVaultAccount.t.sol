// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {IMorpho, MarketParams} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";

import {SkateAccount, Swap} from "../src/SkateAccount.sol";
import {SkateAccountCore} from "../src/SkateAccountCore.sol";
import {SkateVaultRouter} from "../src/SkateVaultRouter.sol";
import {SkateMockSparkVault} from "../src/mocks/SkateMockSparkVault.sol";
import {SkateTestBase} from "./SkateLeverage.t.sol";

/// @dev A vault a route could name instead of the market's own, behaving badly inside the account's swap.
contract HostileVault is ERC20 {
    enum Mode {
        Reenter, // calls back into the account
        MovePosition, // supplies collateral to the account's Morpho position mid-swap
        WrongToken // pays its own shares instead of the market's collateral
    }

    address public immutable asset;
    Mode internal mode;
    MarketParams internal mp;
    IMorpho internal morpho;
    IERC4626 internal real;

    constructor(address asset_) ERC20("Hostile", "HOST") {
        asset = asset_;
    }

    function set(Mode m, MarketParams memory mp_, IMorpho morpho_, IERC4626 real_) external {
        (mode, mp, morpho, real) = (m, mp_, morpho_, real_);
    }

    function deposit(uint256 assets, address receiver) external returns (uint256) {
        IERC20(asset).transferFrom(msg.sender, address(this), assets);
        if (mode == Mode.Reenter) {
            SkateAccount(receiver).syncTrims(mp);
        } else if (mode == Mode.MovePosition) {
            IERC20(asset).approve(address(real), assets);
            uint256 shares = real.deposit(assets, address(this));
            IERC20(address(real)).approve(address(morpho), shares);
            morpho.supplyCollateral(mp, shares, receiver, "");
        }
        _mint(receiver, assets);
        return assets;
    }
}

/// @notice spUSDG through a skate9 account and the vault router: what the account's own checks stop when the route
/// names a hostile vault, and how a loop still closes when Spark's vault is short of USDG.
contract SkateVaultAccountTest is SkateTestBase {
    using MorphoBalancesLib for IMorpho;

    SkateMockSparkVault internal vault;
    SkateVaultRouter internal router;
    HostileVault internal hostile;
    uint256 internal sp;
    address internal acct;

    function setUp() public {
        vm.warp(1_790_000_000);
        _deploy();
        Deployment memory dm = d;
        addMarkets(dm, address(this), address(this), addedCollaterals());
        for (uint256 i = d.markets.length; i < dm.markets.length; ++i) {
            d.markets.push(dm.markets[i]);
        }
        sp = d.markets.length - 1;
        vault = SkateMockSparkVault(address(market(sp).token));
        assertEq(vault.symbol(), "spUSDG");
        router = dm.vaultRouter;
        hostile = new HostileVault(address(d.usdg));
        acct = d.accountFactory.accountOf(user);

        vm.startPrank(user);
        d.usdg.faucet();
        d.usdg.faucet(); // 20,000 USDG
        d.usdg.approve(acct, type(uint256).max);
        vm.stopPrank();
    }

    /// @dev Open 5x from 2,000 USDG, routing the 10,000 (less skate9's 1 bp) through the router into `into`.
    function _openCall(IERC4626 into) internal view returns (bytes memory) {
        uint256 swapIn = 10_000e6 - 10_000e6 * EARN_FEE_BPS / 10_000;
        SkateAccount.OpenParams memory p = SkateAccount.OpenParams({
            market: market(sp).params,
            depositCollateral: 0,
            depositLoan: 2_000e6,
            borrowAssets: 8_000e6,
            minCollateralOut: vault.previewDeposit(swapIn),
            maxOracleDeviationBps: 10,
            deadline: block.timestamp + DEADLINE,
            maxFeeBps: 100,
            maxLtv: 1e18,
            swap: Swap({
                target: address(router),
                spender: address(0),
                prefund: true,
                data: abi.encodeCall(SkateVaultRouter.deposit, (into, acct, swapIn, 1))
            })
        });
        return abi.encodeCall(SkateAccount.open, (p));
    }

    function _open(IERC4626 into) internal {
        bytes memory call = _openCall(into);
        vm.prank(user);
        d.accountFactory.createAndCall(call);
    }

    /// @dev The open through `into` must revert with `err`, matched on its selector.
    function _openReverts(IERC4626 into, bytes4 err) internal {
        bytes memory call = _openCall(into);
        vm.prank(user);
        vm.expectPartialRevert(err);
        d.accountFactory.createAndCall(call);
    }

    function _hostile(HostileVault.Mode m) internal {
        hostile.set(m, market(sp).params, d.morpho, IERC4626(address(vault)));
    }

    /* HOSTILE VAULTS */

    function test_hostileVault_reenteringTheAccount_reverts() public {
        _hostile(HostileVault.Mode.Reenter);
        _openReverts(IERC4626(address(hostile)), SkateAccountCore.Reentrancy.selector);
    }

    function test_hostileVault_movingThePosition_reverts() public {
        _hostile(HostileVault.Mode.MovePosition);
        _openReverts(IERC4626(address(hostile)), SkateAccountCore.PositionMoved.selector);
    }

    function test_hostileVault_payingTheWrongToken_reverts() public {
        _hostile(HostileVault.Mode.WrongToken);
        _openReverts(IERC4626(address(hostile)), SkateAccountCore.TooLittleReceived.selector);
    }

    /* SPARK SHORT OF USDG */

    function test_vaultShortOfUsdg_saleReverts_repayFromWalletCloses() public {
        _open(IERC4626(address(vault)));
        uint256 shares = pos(sp, acct).collateral;
        vm.warp(block.timestamp + 7 days);

        // Spark's Liquidity Layer has deployed nearly all of the vault's USDG.
        vault.setStrictLiquidity(true);
        vault.take(IERC20(address(d.usdg)).balanceOf(address(vault)) - 1_000e6);

        uint256 debt = d.morpho.expectedBorrowAssets(market(sp).params, acct);
        SkateAccount.ReduceParams memory r = SkateAccount.ReduceParams({
            market: market(sp).params,
            repayShares: type(uint256).max,
            collateralToSell: type(uint256).max,
            minLoanOut: debt,
            maxOracleDeviationBps: 10,
            withdrawRest: false,
            deadline: block.timestamp + DEADLINE,
            swap: Swap({
                target: address(router),
                spender: address(0),
                prefund: true,
                data: abi.encodeCall(SkateVaultRouter.redeem, (IERC4626(address(vault)), acct, shares, debt))
            })
        });
        vm.prank(user);
        vm.expectRevert(bytes("SparkVault/insufficient-liquidity"));
        SkateAccount(acct).reduce(r);

        // Repaying from the wallet needs no sale: the debt clears and the shares come back.
        SkateAccount.RepayParams memory p = SkateAccount.RepayParams({
            market: market(sp).params,
            pull: debt + debt / 1000,
            repayShares: type(uint256).max,
            withdrawCollateral: type(uint256).max
        });
        vm.prank(user);
        SkateAccount(acct).repay(p);
        assertEq(pos(sp, acct).collateral, 0);
        assertEq(pos(sp, acct).borrowShares, 0);
        assertApproxEqRel(vault.balanceOf(user), shares, 0.001e18, "the shares, less skate9's 1 bp");
    }
}

/// @notice SkateVaultRouter against Spark's real spUSDG vault on Robinhood Chain mainnet, on a fork.
/// @dev Skipped unless RH_MAINNET_RPC_URL is set.
contract SkateVaultRouterMainnetForkTest is Test {
    IERC4626 internal constant SPUSDG = IERC4626(0xde770c84FE66E063336b31737cFE9790f18c4087);
    SkateVaultRouter internal router;
    IERC20 internal usdg;

    function setUp() public {
        string memory rpc = vm.envOr("RH_MAINNET_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc);
        router = new SkateVaultRouter();
        usdg = IERC20(SPUSDG.asset());
    }

    function test_fork_depositAndRedeemAtTheVaultsRate() public {
        assertEq(address(usdg), 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168, "USDG");
        // Pay the router 1,000 USDG (from the vault's own idle balance), as an account would.
        vm.prank(address(SPUSDG));
        usdg.transfer(address(router), 1_000e6);
        uint256 expected = SPUSDG.previewDeposit(1_000e6);
        uint256 shares = router.deposit(SPUSDG, address(this), 1_000e6, expected);
        assertEq(shares, expected);
        assertApproxEqAbs(SPUSDG.convertToAssets(shares), 1_000e6, 1, "at the vault's rate");

        IERC20(address(SPUSDG)).transfer(address(router), shares);
        uint256 out = SPUSDG.previewRedeem(shares);
        uint256 assets = router.redeem(SPUSDG, address(this), shares, out);
        assertEq(assets, out);
        assertApproxEqAbs(assets, 1_000e6, 1, "back, less a unit of rounding");
        assertEq(usdg.balanceOf(address(router)), 0);
        assertEq(IERC20(address(SPUSDG)).balanceOf(address(router)), 0);
    }
}
