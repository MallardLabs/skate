// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {SkateAccount, Swap} from "../../src/SkateAccount.sol";
import {SkateAccountCore} from "../../src/SkateAccountCore.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {SkateAccountV5Base} from "../SkateAccountV5.t.sol";

/// @dev A listed route that pays a set amount of collateral for its input (funded by the test).
contract V9SetPayRoute {
    function swap(address tokenIn, uint256 amountIn, address tokenOut, uint256 amountOut, address to) external {
        IERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn);
        IERC20(tokenOut).transfer(to, amountOut);
    }
}

/// @dev B:L-48 (2026-10-21 audits): the account guards no test reached, PriceBehind and ReservedSpent.
contract V9GuardsTest is SkateAccountV5Base {
    /// @dev An owner's 3x open whose route pays `bps` of its input's oracle value in NVDA, under a guard that allows a
    /// 3% premium (no pool).
    function _openPaying(uint256 bps) internal returns (SkateAccount.OpenParams memory p, uint256 fair, uint256 out) {
        SkateAccountFactory.Guard memory g = testGuard(mp(), 1e6);
        g.maxPremiumBps = 300;
        PoolKey memory none;
        factory.setGuard(mp(), g, none);
        V9SetPayRoute route = new V9SetPayRoute();
        factory.setRouter(address(route), true);
        factory.setSpender(address(route), true);

        p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        uint256 swapIn = afterFee(p.borrowAssets);
        (fair,) = factory.swapBounds(mp(), swapIn, false, p.maxOracleDeviationBps, p.minCollateralOut);
        out = fair * bps / 10_000;
        deal(address(nvda()), address(route), out);
        p.swap = Swap({
            target: address(route),
            spender: address(route),
            prefund: false,
            data: abi.encodeCall(V9SetPayRoute.swap, (address(d.usdg), swapIn, address(nvda()), out, acct))
        });
    }

    // B:L-48: a buy whose route pays more than its oracle value plus the guard's premium means the oracle is behind the
    // market (a stale-high price): refused PriceBehind, nothing opened.
    function test_BL48_buyPastThePremiumIsPriceBehind() public {
        (SkateAccount.OpenParams memory p, uint256 fair, uint256 out) = _openPaying(10_400);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(SkateAccountFactory.PriceBehind.selector, out, fair));
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        assertEq(acct.code.length, 0, "no account, no position");
    }

    // Control: up to the premium the same route opens.
    function test_BL48_buyWithinThePremiumOpens() public {
        (SkateAccount.OpenParams memory p,, uint256 out) = _openPaying(10_300);
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        assertEq(pos(NVDA, acct).collateral, p.depositCollateral + out);
    }

    // B:L-48 (B:I-10): an action that would leave the account holding less than its live orders reserve reverts
    // ReservedSpent (here an issuer took 1 USDG of the reserve); cancelling the order is always the way out.
    function test_BL48_actionShortOfTheReserveIsReservedSpent() public {
        _place();
        uint256 kept = account().reserved(address(d.usdg));
        assertGt(kept, 0, "the order reserves its later chunks");
        deal(address(d.usdg), acct, kept - 1);
        vm.expectRevert(SkateAccountCore.ReservedSpent.selector);
        poke();
        vm.prank(user);
        account().cancelOrder(_id());
        assertEq(orderOf(_id()).chunksLeft, 0, "order ended");
        assertEq(account().reserved(address(d.usdg)), 0, "nothing reserved");
        poke();
    }
}
