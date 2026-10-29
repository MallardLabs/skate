import type { SkateDeployment, SkateMarket } from '@skate/sdk';
import type { Address } from 'viem';
import { describe, expect, it } from 'vitest';
import { readOpenPositions } from '../src/alerts/chain';
import { putSubscription } from '../src/alerts/store';
import { handleUpdate } from '../src/alerts/telegram';
import { at, D, fakeClient } from './alerts-chain-fake';
import { asKv, fakeKv } from './fake-kv';

// /status when some markets can't be read: the reply says so, rather than passing what was read off as the whole
// portfolio ("No open positions." beside a market it never saw).

const WALLET = '0x48b8dEC6329b6514a56BF98aC2188602D4709cF7' as Address;
const MARKETS = D.markets.filter((m) => !m.vault).slice(0, 2);
const [M1, M2] = MARKETS as [SkateMarket, SkateMarket];
const deployment = { ...D, markets: MARKETS, olderAccounts: [] } as SkateDeployment;
const lower = (a: string) => a.toLowerCase();

async function status(chain: Parameters<typeof fakeClient>[0]): Promise<string> {
  const kv = fakeKv();
  await putSubscription(asKv(kv), { chatId: 1, address: WALLET, threshold: 1.15, below: {} });
  const client = fakeClient(chain);
  const out = await handleUpdate(
    { update_id: 1, message: { chat: { id: 1 }, text: '/status' } },
    { kv: asKv(kv), readPositions: (address) => readOpenPositions({}, address, { client, deployment }) },
  );
  return out!.text;
}

describe('/status with a market that could not be read', () => {
  it("doesn't say there are no open positions", async () => {
    const text = await status({ failing: new Set([`${lower(WALLET)}:${M1.id}`]) });
    expect(text).not.toContain('No open positions');
    expect(text).toContain("Some markets couldn't be read. Try again in a minute.");
  });

  it('lists what it read, and says the list may be short', async () => {
    const text = await status({ positions: { [lower(WALLET)]: { [M2.id]: at(M2, 1.3) } }, failing: new Set([`${lower(WALLET)}:${M1.id}`]) });
    expect(text).toContain(`${M2.symbol} `);
    expect(text.split('\n').at(-1)).toBe("Some markets couldn't be read. Try again in a minute.");
  });

  it('says no open positions only when every market was read', async () => {
    expect((await status({})).split('\n').at(-1)).toBe('No open positions.');
  });
});
