import {
  deployments,
  fillChunkTx,
  nextChunk,
  oracleAmountOut,
  oracleFloorX36,
  readMarketSnapshot,
  readOrders,
  readPosition,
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
 * every live order whose wait is over, whose market's price passes the factory's guard, whose pool has recovered and
 * whose fill stays under the order's LTV ceiling. Each fill is bounded on-chain by the order's own oracle tolerance
 * and ceiling (SkateAccount.fillChunk); this side only picks when and how. Orders past their deadline are ended, and
 * so are orders on a delisted market or a position that's gone (the fill ends them), which returns the unused deposit
 * to the owner. A run stops sending after RUN_BUDGET_MS so the next minute's trims aren't held up.
 */

const CHAIN_ID = robinhoodTestnet.id;
/** Fill only once the pool is back within this many bps of the oracle. */
const RECOVERED_BPS = 15;
/** Slippage allowed against the keeper's own quote. */
const SLIPPAGE_BPS = 30n;
const RECEIPT_TIMEOUT_MS = 20_000;
/** Stop sending fills this long into a run; the rest wait for the next minute. */
const RUN_BUDGET_MS = 30_000;
const WAD = 10n ** 18n;
const ORACLE_PRICE_SCALE = 10n ** 36n;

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
  const started = Date.now();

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
        if (Date.now() - started > RUN_BUDGET_MS) {
          actions.push({ account, symbol, action: 'waiting', chunk, reason: 'next run' });
          continue;
        }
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
        const position = await readPosition(client as PublicClient, d, snap, account);
        // A delisted market or a position that's gone: the fill ends the order and refunds the deposit.
        if (snap.openCheck === 'unlisted' || (position.collateral === 0n && position.borrowShares === 0n)) {
          const tx = fillChunkTx(account, o.market, 0n, uniswapLeg(d, o.market, o.market.loan.address, account, { minAmountOut: 1n, minPriceX36: 1n, deadline: block.timestamp + 300n }));
          const txHash = await send(tx.to, tx.data);
          actions.push({ account, symbol, action: 'expired', chunk, txHash, reason: 'order ended' });
          continue;
        }
        const blocked = snap.openCheck !== null ? snap.openCheck !== 'ok' : snap.priceStale;
        if (blocked) {
          actions.push({ account, symbol, action: 'waiting', chunk, reason: snap.openCheck === 'paused' ? 'price paused' : 'price frozen' });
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
        // The order's LTV ceiling, at the expected fill: past it the account would refuse (the price fell since the
        // order was placed), so wait for it to recover or the order to expire.
        if (o.maxLtv > 0n) {
          const value = ((position.collateral + quoted) * snap.oraclePrice) / ORACLE_PRICE_SCALE;
          if ((position.debt + borrow) * WAD > value * o.maxLtv) {
            actions.push({ account, symbol, action: 'waiting', chunk, reason: 'over the LTV ceiling' });
            continue;
          }
        }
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
