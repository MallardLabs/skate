// What scripts/sync-deployments.mjs writes, as functions the drift test (test/deployments-drift.test.ts) reuses.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Display order: the 24/7 collateral first (cbBTC, then the yield tokens), then stocks alphabetically. */
const CRYPTO_FIRST = ["cbBTC", "spUSDG", "syrupUSDG"];
const rank = (symbol) => (CRYPTO_FIRST.includes(symbol) ? CRYPTO_FIRST.indexOf(symbol) : CRYPTO_FIRST.length);
/** Local chains, whose deployment files git ignores (the fallback when git can't say). */
const LOCAL_CHAINS = ["31337"];
/** Uniswap v4's dynamic-fee flag: such a pool's fee isn't in its key, so Skate can't size swaps on it. */
const DYNAMIC_FEE_FLAG = 0x800000;

/** Whether git ignores `path` (a local chain's deployment file, which a clean clone doesn't have). */
function ignored(path, file) {
  try {
    execFileSync("git", ["check-ignore", "-q", path], { stdio: "ignore" });
    return true;
  } catch (e) {
    // Exit 1: not ignored. Anything else: no git here, so go by the chain id.
    return e.status === 1 ? false : LOCAL_CHAINS.includes(file.replace(/\.json$/, ""));
  }
}

/**
 * contracts/deployments/<chainId>.json files, parsed with big integers kept as strings. Git-ignored ones (a local
 * anvil chain) only with `local`: the committed generated module must reproduce from a clean clone.
 */
export function deploymentFiles(dir, { local }) {
  return readdirSync(dir)
    .filter((f) => /^\d+\.json$/.test(f))
    .filter((f) => local || !ignored(join(dir, f), f))
    .map((file) => {
      // Quote big integers before parsing so lltv (1e18-scaled) survives as a string.
      const raw = readFileSync(join(dir, file), "utf8").replace(/:\s*(\d{16,})/g, ': "$1"');
      const json = JSON.parse(raw);
      // A file is named for its chain: one whose chainId says otherwise (a copy of another chain's file) would put
      // its addresses under the wrong chain in the SDK.
      if (String(json.chainId) !== file.replace(/\.json$/, "")) {
        throw new Error(`${file}: its chainId is ${json.chainId}, not the chain its name says`);
      }
      return { file, chainId: Number(json.chainId), json, local: ignored(join(dir, file), file) };
    });
}

/**
 * On Arbitrum Orbit chains (Robinhood Chain) Solidity's block.number is the L1 block, so a deploy script's
 * deployedAtBlock is useless for log queries; the DeploySkate broadcast's first receipt has the real L2 block. The
 * broadcast is git-ignored, so the deployment file must hold that block itself: this refuses one that doesn't.
 */
export function checkDeployBlock(dir, f) {
  const path = join(dir, `../broadcast/DeploySkate.s.sol/${f.chainId}/run-latest.json`);
  if (f.local || !existsSync(path)) return;
  const first = JSON.parse(readFileSync(path, "utf8")).receipts?.[0]?.blockNumber;
  if (first && Number(BigInt(first)) !== Number(f.json.deployedAtBlock)) {
    throw new Error(
      `${f.file}: deployedAtBlock is ${f.json.deployedAtBlock}, but the DeploySkate broadcast's first receipt is block ` +
        `${Number(BigInt(first))}. Set deployedAtBlock to that in ${f.file}.`,
    );
  }
}

/** One deployment file as the SDK's RawDeployment (src/deployments.ts). */
export function toRawDeployment(file, d) {
  const markets = Object.entries(d.markets)
    .map(([key, m]) => {
      if (Number(m.poolFee) & DYNAMIC_FEE_FLAG) throw new Error(`${file}: ${key} is on a dynamic-fee pool`);
      // v12: a market's key is its key in the file; an entry that names one must name that one.
      if (m.key != null && m.key !== key) throw new Error(`${file}: market ${key} says its key is ${m.key}`);
      return { key, m };
    })
    .map(({ key, m }) => ({
      symbol: m.symbol,
      // Written only when it isn't the symbol (every market before v12), so older files generate as they did.
      ...(key !== m.symbol ? { key } : {}),
      ...(m.curator ? { curator: String(m.curator) } : {}),
      id: m.id,
      collateralToken: m.collateralToken,
      collateralDecimals: Number(m.collateralDecimals),
      feed: m.feed,
      oracle: m.oracle,
      lltv: String(m.lltv),
      poolFee: Number(m.poolFee),
      poolTickSpacing: Number(m.poolTickSpacing),
      poolHooks: m.poolHooks,
      vault: m.vault === true,
      // The deploy scripts write the zero address for a market without trims: no pin.
      preLiquidation: m.preLiquidation && BigInt(m.preLiquidation) !== 0n ? m.preLiquidation : null,
      // Base mirror markets (contracts/script/BaseMirror.sol) only.
      ...(m.mirrorMarketId ? { b20: m.b20 === true, mirrorMarketId: m.mirrorMarketId, mirrorFeed: m.mirrorFeed, mirrorToken: m.mirrorToken } : {}),
    }))
    .sort(
      (a, b) =>
        rank(a.symbol) - rank(b.symbol) || a.symbol.localeCompare(b.symbol) || (a.key ?? a.symbol).localeCompare(b.key ?? b.symbol),
    );
  // Market ids are unique on Morpho, and keys within a file (object keys); two keys can't differ only in case either,
  // since lookups ignore case.
  const seen = new Set();
  for (const m of markets) {
    const k = (m.key ?? m.symbol).toLowerCase();
    if (seen.has(k)) throw new Error(`${file}: two markets have the key ${m.key ?? m.symbol}`);
    seen.add(k);
  }
  return {
    chainId: Number(d.chainId),
    deployedAtBlock: Number(d.deployedAtBlock),
    morpho: d.morpho,
    adaptiveCurveIrm: d.adaptiveCurveIrm,
    bundler3: d.bundler3,
    generalAdapter1: d.generalAdapter1,
    poolManager: d.poolManager,
    v4Quoter: d.v4Quoter,
    universalRouter: d.universalRouter,
    marketMaker: d.marketMaker ?? null,
    usdg: d.usdg,
    usdgFeed: d.usdgFeed,
    keeper: d.keeper,
    accountFactory: d.accountFactory ?? null,
    accountImplementation: d.accountImplementation ?? null,
    previousAccountFactory: d.previousAccountFactory ?? null,
    previousAccountImplementation: d.previousAccountImplementation ?? null,
    accountVersion: d.accountVersion ?? null,
    // v12 on: the accounts' moves module. Left out when the file has none, so older files generate as they did.
    ...(d.accountMoves ? { accountMoves: d.accountMoves } : {}),
    previousAccountVersion: d.previousAccountVersion ?? null,
    olderAccountFactories: (d.olderAccountFactories ?? []).map((f) => {
      // Each older factory's accounts are found by address prediction, which needs the implementation they clone.
      if (!f.factory || !f.implementation || typeof f.version !== "number") {
        throw new Error(`${file}: olderAccountFactories entries need factory, implementation and version`);
      }
      return { factory: f.factory, implementation: f.implementation, version: f.version };
    }),
    vaultRouter: d.vaultRouter ?? null,
    // vaultRouterPull: written by the deploy scripts once the vault router pulls (v11). loanDecimals: written by every
    // deploy from v11 on (the loan token's own decimals()). Each is left out when the file has none, so older files
    // generate as they did.
    ...(d.vaultRouterPull === true ? { vaultRouterPull: true } : {}),
    ...(d.loanDecimals != null ? { loanDecimals: Number(d.loanDecimals) } : {}),
    // Base mirror deployments only.
    ...(d.irmKind
      ? {
          loanSymbol: d.loanSymbol,
          faucet: d.faucet,
          mirrorRouter: d.mirrorRouter ?? null,
          irmKind: d.irmKind,
          mirrorChainId: Number(d.mirrorChainId),
          mirrorMorpho: d.mirrorMorpho,
          mirrorLoanFeed: d.mirrorLoanFeed,
        }
      : {}),
    markets,
  };
}

/** The generated module's text. */
export const renderGenerated = (entries) =>
  `// Generated by scripts/sync-deployments.mjs from contracts/deployments. Do not edit.\n` +
  `import type { RawDeployment } from "./deployments";\n\n` +
  `export const rawDeployments: RawDeployment[] = ${JSON.stringify(entries, null, 2)};\n`;
