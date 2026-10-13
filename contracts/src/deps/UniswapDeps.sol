// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.26;

// Compiles Uniswap v4's PoolManager and V4Quoter and UniversalRouter 2.1.1 at Uniswap's pinned compiler, so local
// chains can deploy the same code Robinhood Chain runs. Nothing here is modified.
import {PoolManager} from "@uniswap/v4-core/src/PoolManager.sol";
import {V4Quoter} from "@uniswap/v4-periphery/src/lens/V4Quoter.sol";
import {UniversalRouter} from "../../lib/universal-router/contracts/UniversalRouter.sol";
