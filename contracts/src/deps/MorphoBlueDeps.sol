// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.19;

// Compiles the audited Morpho Blue core and AdaptiveCurveIrm at their pinned compiler version so deploy code can
// load them by artifact. Nothing here is modified.
import {Morpho} from "../../lib/morpho-blue/src/Morpho.sol";
import {AdaptiveCurveIrm} from "../../lib/morpho-blue-irm/src/AdaptiveCurveIrm.sol";
