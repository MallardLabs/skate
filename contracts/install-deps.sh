#!/usr/bin/env bash
# Fetches Skate's audited Solidity dependencies at pinned commits into contracts/lib.
# Morpho Blue, AdaptiveCurveIrm and MorphoChainlinkOracleV2 are pinned to their release tags; Bundler3 to the
# latest main commit, whose src/ is unchanged since its Spearbit + OpenZeppelin audits (Jan–Feb 2025).
set -euo pipefail
# lib/ is git-ignored, so a fresh clone doesn't have it.
mkdir -p "$(dirname "$0")/lib"
cd "$(dirname "$0")/lib"

fetch() { # name url commit [submodules...]
  local name=$1 url=$2 commit=$3; shift 3
  if [ ! -d "$name/.git" ]; then git clone -q "$url" "$name"; fi
  git -C "$name" fetch -q origin "$commit" 2>/dev/null || true
  git -C "$name" -c advice.detachedHead=false checkout -q "$commit"
  [ $# -gt 0 ] && git -C "$name" submodule -q update --init "$@"
  echo "$name @ $(git -C "$name" rev-parse --short HEAD)"
}

# forge-std v1.17.0, pinned by commit like the rest (a tag can move).
fetch forge-std           https://github.com/foundry-rs/forge-std.git           151c12c8ee481b5373dd70a7a8daa69927c9926e
fetch morpho-blue         https://github.com/morpho-org/morpho-blue.git         55d2d99304fb3fb930c688462ae2ccabb1d533ad
fetch morpho-blue-irm     https://github.com/morpho-org/morpho-blue-irm.git     a7d9cce3451b4a106bfd40933ac57a785b5228f3 lib/morpho-blue lib/solmate
fetch morpho-blue-oracles https://github.com/morpho-org/morpho-blue-oracles.git 07a9a6988b0e1b316ac2fa97ec62ad485fbd0041 lib/morpho-blue lib/openzeppelin-contracts
fetch bundler3            https://github.com/morpho-org/bundler3.git            b4014349e3527f44ceaab697b26e29f2b11457f3 lib/morpho-blue lib/openzeppelin-contracts lib/permit2
# Uniswap UniversalRouter 2.1.1 (the release deployed on Robinhood Chain at 0x8876…0904) and the v4-periphery /
# v4-core it pins. Local chains deploy PoolManager, V4Quoter and UniversalRouter from this source.
fetch universal-router    https://github.com/Uniswap/universal-router.git      d3123d99493aa6524bc5de44423c3961177758cb lib/v4-periphery lib/permit2 lib/solmate lib/v3-periphery
git -C universal-router/lib/v4-periphery submodule -q update --init lib/v4-core
git -C universal-router/lib/v4-periphery/lib/v4-core submodule -q update --init lib/openzeppelin-contracts lib/solmate
fetch v3-core             https://github.com/Uniswap/v3-core.git               e3589b192d0be27e100cd0daaf6c97204fdb1899
fetch v2-core             https://github.com/Uniswap/v2-core.git               4dd59067c76dea4a0e8e4bfdda41877a6b16dedc
# Morpho PreLiquidation (gentle trims). Audited by Spearbit and ABDK in Oct–Nov 2024; src/ has only been reformatted
# since. Its morpho-blue submodule is pinned over SSH upstream, so point it at HTTPS first.
fetch pre-liquidation     https://github.com/morpho-org/pre-liquidation.git     6f15d201b15f101f0956b8b7eab0d85defe18959
git -C pre-liquidation config submodule.lib/morpho-blue.url https://github.com/morpho-org/morpho-blue.git
git -C pre-liquidation submodule -q update --init lib/morpho-blue lib/solmate
