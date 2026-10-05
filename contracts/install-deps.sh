#!/usr/bin/env bash
# Fetches Skate's audited Solidity dependencies at pinned commits into contracts/lib.
# Morpho Blue, AdaptiveCurveIrm and MorphoChainlinkOracleV2 are pinned to their release tags; Bundler3 to the
# latest main commit, whose src/ is unchanged since its Spearbit + OpenZeppelin audits (Jan–Feb 2025).
set -euo pipefail
cd "$(dirname "$0")/lib"

fetch() { # name url commit [submodules...]
  local name=$1 url=$2 commit=$3; shift 3
  if [ ! -d "$name/.git" ]; then git clone -q "$url" "$name"; fi
  git -C "$name" fetch -q origin "$commit" 2>/dev/null || true
  git -C "$name" -c advice.detachedHead=false checkout -q "$commit"
  [ $# -gt 0 ] && git -C "$name" submodule -q update --init "$@"
  echo "$name @ $(git -C "$name" rev-parse --short HEAD)"
}

[ -d forge-std ] || git clone -q --depth 1 --branch v1.17.0 https://github.com/foundry-rs/forge-std.git forge-std
fetch morpho-blue         https://github.com/morpho-org/morpho-blue.git         55d2d99304fb3fb930c688462ae2ccabb1d533ad
fetch morpho-blue-irm     https://github.com/morpho-org/morpho-blue-irm.git     a7d9cce3451b4a106bfd40933ac57a785b5228f3 lib/morpho-blue lib/solmate
fetch morpho-blue-oracles https://github.com/morpho-org/morpho-blue-oracles.git 07a9a6988b0e1b316ac2fa97ec62ad485fbd0041 lib/morpho-blue lib/openzeppelin-contracts
fetch bundler3            https://github.com/morpho-org/bundler3.git            b4014349e3527f44ceaab697b26e29f2b11457f3 lib/morpho-blue lib/openzeppelin-contracts lib/permit2
