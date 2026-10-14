// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.27;

// Compiles Morpho's audited PreLiquidation and its factory (Spearbit and ABDK, Oct–Nov 2024; the source has only been
// reformatted since) at their pinned compiler version, so deploy code can load them by artifact. Nothing here is
// modified. skate9's gentle trims are pre-liquidations through these contracts.
import {PreLiquidationFactory} from "../../lib/pre-liquidation/src/PreLiquidationFactory.sol";
