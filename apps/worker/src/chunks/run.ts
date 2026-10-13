import {
  deployments,
  fillChunkTx,
  nextChunk,
  oracleAmountOut,
  oracleFloorX36,
  readMarketSnapshot,
  readOrders,
  uniswapLeg,
  uniswapQuoter,
  accountAbi,
  accountFactoryAbi,
  type ChunkOrder,
  type SkateDeployment,
} from '@skate/sdk';
import { createWalletClient, encodeFunctionData, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { robinhoodTestnet } from 'viem/chains';
import type { Env } from '../env';
import { shortError, testnetClient, testnetTransport } from '../keeper/chain';
import { normalizePrivateKey } from '../keeper/run';

/**
 * Chunk filler: every minute, after the price keeper has pulled the pools back to the oracle, fill the next chunk of
 * every live order whose wait is over, whose market's price is fresh and whose pool has recovered. Each fill is
 * bounded on-chain by the order's own oracle tolerance (SkateAccount.fillChunk); this side only picks when and how.
 * Orders past their deadline are ended, which returns the unused deposit to the owner.
 */

const CHAIN_ID = robinhoodTestnet.id;
/** Fill only once the pool is back within this many bps of the oracle. */
const RECOVERED_BPS = 15;
/** Slippage allowed against the keeper's own quote. */
const SLIPPAGE_BPS = 30n;
const RECEIPT_TIMEOUT_MS = 20_000;

export interface ChunkAction {
  account: Address;
  symbol: string;
  action: 'filled' | 'expired' | 'waiting' | 'failed';
  chunk?: string;
  reason?: string;
  txHash?: Hex;
}

export async function runChunks(env: Env): Promise<ChunkAction[]> {
  const d: SkateDeployment | undefined = deployments[CHAIN_ID];
  const pk = normalizePrivateKey(env.KEEPER_PK);
  if (!d?.accounts || !pk) return [];
  const keeper = privateKeyToAccount(pk);
  const client = testnetClient(env);
  const wallet = createWalletClient({ account: keeper, chain: robinhoodTestnet, transport: testnetTransport(env) });

  const accounts = await client.readContract({ address: d.accounts.factory, abi: accountFactoryAbi, functionName: 'accountsWithOrders' });
  if (accounts.length === 0) return [];
  const block = await client.getBlock();
  const now = Number(block.timestamp);
  const quoter = uniswapQuoter(client, d);
  const actions: ChunkAction[] = [];

  const send = async (to: Address, data: Hex): Promise<Hex> => {
    const gas = ((await client.estimateGas({ account: keeper.address, to, data })) * 13n) / 10n;
    const hash = await wallet.sendTransaction({ to, data, gas });
    const r = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
    if (r.status !== 'success') throw new Error(`tx ${hash} reverted`);
    return hash;
  };

  for (const account of accounts) {
    let orders: ChunkOrder[];
    try {
      orders = await readOrders(client as PublicClient, d, account);
    } catch (err) {
      actions.push({ account, symbol: '?', action: 'failed', reason: shortError(err) });
      continue;
    }
    for (const o of orders) {
      const symbol = o.market.symbol;
      const chunk = `${o.chunksTotal - o.chunksLeft + 1}/${o.chunksTotal}`;
      try {
        if (now > o.deadline) {
          const txHash = await send(account, encodeFunctionData({ abi: accountAbi, functionName: 'expireOrder', args: [o.market.id] }));
          actions.push({ account, symbol, action: 'expired', chunk, txHash });
          continue;
        }
        if (now < o.lastFill + o.minInterval) {
          actions.push({ account, symbol, action: 'waiting', chunk, reason: 'interval' });
          continue;
        }
        const snap = await readMarketSnapshot(client as PublicClient, d, o.market);
        if (snap.priceStale) {
          actions.push({ account, symbol, action: 'waiting', chunk, reason: 'price frozen' });
          continue;
        }
        if (snap.poolDeviationBps > RECOVERED_BPS) {
          actions.push({ account, symbol, action: 'waiting', chunk, reason: `pool ${snap.poolDeviationBps} bps off the oracle` });
          continue;
        }
        const { loanIn, borrow } = nextChunk(o);
        const amountIn = loanIn + borrow;
        const quoted = await quoter.quote(o.market.pool, o.market.loan.address, amountIn);
        const fair = oracleAmountOut(amountIn, snap.oraclePrice, 'buyCollateral');
        const floor = (fair * BigInt(10_000 - o.maxOracleDeviationBps)) / 10_000n;
        if (quoted < floor) {
          actions.push({ account, symbol, action: 'waiting', chunk, reason: 'quote under the order limit' });
          continue;
        }
        const planned = (quoted * (10_000n - SLIPPAGE_BPS)) / 10_000n;
        const minOut = planned > floor ? planned : floor;
        const leg = uniswapLeg(d, o.market, o.market.loan.address, account, {
          minAmountOut: minOut,
          minPriceX36: oracleFloorX36(snap.oraclePrice, 'buyCollateral', o.maxOracleDeviationBps),
          deadline: block.timestamp + 300n,
        });
        const tx = fillChunkTx(account, o.market, minOut, leg);
        const txHash = await send(tx.to, tx.data);
        actions.push({ account, symbol, action: 'filled', chunk, txHash });
      } catch (err) {
        actions.push({ account, symbol, action: 'failed', chunk, reason: shortError(err) });
      }
    }
  }
  console.log(
    `[chunks] ${actions.map((a) => `${a.symbol} ${a.chunk ?? ''} ${a.action}${a.reason ? ` (${a.reason})` : ''}${a.txHash ? ` ${a.txHash}` : ''}`).join(' | ')}`,
  );
  return actions;
}
