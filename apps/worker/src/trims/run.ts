import {
  accountFactoryAbi,
  deployments,
  morphoAbi,
  planTrim,
  preLiquidationAbi,
  readMarketSnapshot,
  toAssetsUp,
  tokenAbi,
  type MarketSnapshot,
  type SkateDeployment,
} from '@skate/sdk';
import { createWalletClient, maxUint256, parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { robinhoodTestnet } from 'viem/chains';
import type { Env } from '../env';
import { shortError, testnetClient, testnetTransport } from '../keeper/chain';
import { normalizePrivateKey } from '../keeper/run';

/**
 * Gentle trimmer: every minute, find skate9 accounts inside a market's trim band (past where trims start, short of
 * Morpho's liquidation line) and trim each one through the market's PreLiquidation contract: repay the slice it
 * allows and take that much collateral plus its small fee. One trim per position per run, so a position that keeps
 * sliding is trimmed step by step. The keeper pays in USDG; on testnet it keeps the collateral it takes.
 *
 * Accounts are listed a page at a time and their positions read in batches (multicall), so the scan stays a handful
 * of calls however many accounts exist, including ones created only to slow it down. Accounts on the previous skate9
 * version are scanned too until their owners move them.
 */

const CHAIN_ID = robinhoodTestnet.id;
const RECEIPT_TIMEOUT_MS = 20_000;
const PAGE = 500;

/** The previous account factory listed every account in one call. */
const previousFactoryAbi = parseAbi(['function allAccounts() view returns (address[])']);

export interface TrimAction {
  account: Address;
  symbol: string;
  action: 'trimmed' | 'failed' | 'short';
  repaid?: string;
  txHash?: Hex;
  reason?: string;
}

/** Every account on the current factory (paged) and on the previous one. */
async function listAccounts(client: PublicClient, d: SkateDeployment): Promise<Address[]> {
  const out: Address[] = [];
  if (d.accounts) {
    const factory = d.accounts.factory;
    const n = await client.readContract({ address: factory, abi: accountFactoryAbi, functionName: 'accountCount' });
    for (let start = 0n; start < n; start += BigInt(PAGE)) {
      out.push(...(await client.readContract({ address: factory, abi: accountFactoryAbi, functionName: 'accountsPage', args: [start, BigInt(PAGE)] })));
    }
  }
  if (d.previousAccounts) {
    const old = await client
      .readContract({ address: d.previousAccounts.factory, abi: previousFactoryAbi, functionName: 'allAccounts' })
      .catch(() => [] as readonly Address[]);
    out.push(...old);
  }
  return out;
}

export async function runTrims(env: Env): Promise<TrimAction[]> {
  const d: SkateDeployment | undefined = deployments[CHAIN_ID];
  const pk = normalizePrivateKey(env.KEEPER_PK);
  if (!d?.accounts || !pk) return [];
  const keeper = privateKeyToAccount(pk);
  const client = testnetClient(env) as PublicClient;
  const wallet = createWalletClient({ account: keeper, chain: robinhoodTestnet, transport: testnetTransport(env) });

  const accounts = await listAccounts(client, d);
  if (accounts.length === 0) return [];
  const snaps = (await Promise.all(d.markets.map((m) => readMarketSnapshot(client, d, m)))).filter(
    (s): s is MarketSnapshot & { trims: NonNullable<MarketSnapshot['trims']> } => !!s.trims,
  );
  const actions: TrimAction[] = [];

  for (const snap of snaps) {
    const symbol = snap.market.symbol;
    const pl = snap.trims.address;
    const positions = await client.multicall({
      contracts: accounts.map((a) => ({ address: d.morpho, abi: morphoAbi, functionName: 'position', args: [snap.market.id, a] }) as const),
      allowFailure: true,
    });
    for (const [i, account] of accounts.entries()) {
      const r = positions[i];
      if (!r || r.status !== 'success') continue;
      const [, borrowShares, collateral] = r.result;
      if (borrowShares === 0n) continue;
      try {
        const position = {
          collateral,
          borrowShares,
          debt: toAssetsUp(borrowShares, snap.state.totalBorrowAssets, snap.state.totalBorrowShares),
        };
        const plan = planTrim(snap, position);
        if (!plan) continue;
        const [balance, allowance] = await Promise.all([
          client.readContract({ address: d.usdg, abi: tokenAbi, functionName: 'balanceOf', args: [keeper.address] }),
          client.readContract({ address: d.usdg, abi: tokenAbi, functionName: 'allowance', args: [keeper.address, pl] }),
        ]);
        if (balance < plan.repaidAssets) {
          actions.push({ account, symbol, action: 'short', reason: 'keeper needs USDG' });
          continue;
        }
        if (allowance < plan.repaidAssets) {
          const hash = await wallet.writeContract({ address: d.usdg, abi: tokenAbi, functionName: 'approve', args: [pl, maxUint256] });
          await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
        }
        const hash = await wallet.writeContract({
          address: pl,
          abi: preLiquidationAbi,
          functionName: 'preLiquidate',
          args: [account, 0n, plan.repaidShares, '0x'],
        });
        const receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
        if (receipt.status !== 'success') throw new Error(`tx ${hash} reverted`);
        actions.push({ account, symbol, action: 'trimmed', repaid: (Number(plan.repaidAssets) / 1e6).toFixed(2), txHash: hash });
      } catch (err) {
        actions.push({ account, symbol, action: 'failed', reason: shortError(err) });
      }
    }
  }
  if (actions.length) {
    console.log(
      `[trims] ${actions.map((a) => `${a.symbol} ${a.account.slice(0, 8)} ${a.action}${a.repaid ? ` ${a.repaid} USDG` : ''}${a.reason ? ` (${a.reason})` : ''}`).join(' | ')}`,
    );
  }
  return actions;
}
