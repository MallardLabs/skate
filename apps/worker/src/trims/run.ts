import {
  accountFactoryAbi,
  deployments,
  planTrim,
  preLiquidationAbi,
  readMarketSnapshot,
  readPosition,
  tokenAbi,
  type MarketSnapshot,
  type SkateDeployment,
} from '@skate/sdk';
import { createWalletClient, maxUint256, type Address, type Hex, type PublicClient } from 'viem';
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
 */

const CHAIN_ID = robinhoodTestnet.id;
const RECEIPT_TIMEOUT_MS = 20_000;

export interface TrimAction {
  account: Address;
  symbol: string;
  action: 'trimmed' | 'failed' | 'short';
  repaid?: string;
  txHash?: Hex;
  reason?: string;
}

export async function runTrims(env: Env): Promise<TrimAction[]> {
  const d: SkateDeployment | undefined = deployments[CHAIN_ID];
  const pk = normalizePrivateKey(env.KEEPER_PK);
  if (!d?.accounts || !pk) return [];
  const keeper = privateKeyToAccount(pk);
  const client = testnetClient(env) as PublicClient;
  const wallet = createWalletClient({ account: keeper, chain: robinhoodTestnet, transport: testnetTransport(env) });

  const accounts = await client.readContract({ address: d.accounts.factory, abi: accountFactoryAbi, functionName: 'allAccounts' });
  if (accounts.length === 0) return [];
  const snaps = (await Promise.all(d.markets.map((m) => readMarketSnapshot(client, d, m)))).filter(
    (s): s is MarketSnapshot & { trims: NonNullable<MarketSnapshot['trims']> } => !!s.trims,
  );
  const actions: TrimAction[] = [];

  for (const snap of snaps) {
    const symbol = snap.market.symbol;
    const pl = snap.trims.address;
    for (const account of accounts) {
      try {
        const position = await readPosition(client, d, snap, account);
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
        const r = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
        if (r.status !== 'success') throw new Error(`tx ${hash} reverted`);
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
