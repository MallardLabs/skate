// Move nudges in the Telegram alerts (account v12): a subscriber holding a position on a market skate9 delisted hears
// once that it is closing, and where to move it; with ALERTS_MOVE_HINTS on, of a cheaper market at most weekly.
import { predictAccount } from '@skate/sdk';
import { getAddress } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readHealth } from '../src/alerts/chain';
import { CHEAPER_EVERY_MS, moveHintsOn } from '../src/alerts/config';
import { alertMessage, checkSubscription, describeMove, statusMessage, type PositionHealth } from '../src/alerts/rules';
import { getSubscription, putSubscription, stillStored } from '../src/alerts/store';
import { clearMemoryCache } from '../src/cache';
import { forgetKeeperRpcFailures, signingClient } from '../src/keeper/chain';
import { asKv, fakeKv } from './fake-kv';
import { acct, addAccount, curatedDeployment, fakeFetch, fakeState, PRIMARY, setPosition, type FakeState } from './keeper-fake-chain';

const T0 = 1_791_780_000_000;
const DAY = 86_400_000;
const WAD = 10n ** 18n;
const WALLET = getAddress(acct(0xbeef));

const pos = (key: string, extra: Partial<PositionHealth> = {}): PositionHealth => ({
  symbol: 'NVDA',
  key,
  label: key === 'NVDA' ? 'NVDA' : `NVDA ${key.slice(5, 6).toUpperCase()}${key.slice(6)}`,
  open: true,
  healthFactor: 2,
  leverage: 2,
  distanceToLiquidation: 0.5,
  listed: true,
  ...extra,
});
const closing = (to: string | null = 'NVDA Thesis') => ({ listed: false, move: { reason: 'delisted' as const, to, saving: -0.01 } });
const cheaper = { move: { reason: 'cheaper' as const, to: 'NVDA Thesis', saving: 0.012 } };
const sub = { threshold: 1.15 as const, below: {} };

describe('a closing market', () => {
  it('is heard of once, and again only after it is listed again', () => {
    const first = checkSubscription(sub, [pos('NVDA-galaxy', closing())], T0);
    expect(first.nudges.map((p) => p.key)).toEqual(['NVDA-galaxy']);
    expect(first.moved).toEqual({ 'closing:NVDA-galaxy': T0 });
    expect(first.changed).toBe(true);

    const later = checkSubscription({ ...sub, moved: first.moved }, [pos('NVDA-galaxy', closing())], T0 + DAY);
    expect(later).toMatchObject({ nudges: [], moved: first.moved, changed: false });

    // Its listing unread this run: the nudge stays as sent.
    const unread = checkSubscription({ ...sub, moved: first.moved }, [pos('NVDA-galaxy', { listed: undefined })], T0 + DAY);
    expect(unread).toMatchObject({ nudges: [], moved: first.moved, changed: false });

    // Listed again: re-armed, so a later delisting is heard.
    const relisted = checkSubscription({ ...sub, moved: first.moved }, [pos('NVDA-galaxy')], T0 + 2 * DAY);
    expect(relisted).toMatchObject({ nudges: [], moved: {}, changed: true });
    expect(checkSubscription({ ...sub, moved: relisted.moved }, [pos('NVDA-galaxy', closing())], T0 + 3 * DAY).nudges).toHaveLength(1);
  });

  it("is forgotten once the position closes, and never heard of without one", () => {
    const moved = { 'closing:NVDA-galaxy': T0 };
    expect(checkSubscription({ ...sub, moved }, [pos('NVDA-galaxy', { ...closing(), open: false })], T0 + DAY)).toMatchObject({ nudges: [], moved: {} });
    expect(checkSubscription(sub, [pos('NVDA-galaxy', { ...closing(), open: false })], T0).nudges).toEqual([]);
  });

  it('comes with a health alert in one message', () => {
    const r = checkSubscription(sub, [pos('NVDA-galaxy', { ...closing(), healthFactor: 1.1 })], T0);
    expect(r.alerts).toHaveLength(1);
    expect(r.nudges).toHaveLength(1);
    expect(alertMessage(r.alerts, r.nudges)).toBe(
      'NVDA Galaxy 2.0× long: health 1.10. 50% from liquidation.\nNVDA Galaxy is closing. Move to NVDA Thesis in skate9.\nhttps://skate.mallard.workers.dev/portfolio',
    );
  });

  it('keeps its state per chain and market key', () => {
    const r = checkSubscription(sub, [pos('NVDA-galaxy', closing()), pos('84532:NVDA-galaxy', closing())], T0);
    expect(Object.keys(r.moved).sort()).toEqual(['closing:84532:NVDA-galaxy', 'closing:NVDA-galaxy']);
  });
});

describe('a cheaper market', () => {
  it('is off by default', () => {
    expect(moveHintsOn({})).toBe(false);
    expect(moveHintsOn({ ALERTS_MOVE_HINTS: '1' })).toBe(true);
    expect(checkSubscription(sub, [pos('NVDA', cheaper)], T0)).toMatchObject({ nudges: [], moved: {}, changed: false });
  });

  it('is heard of at most once a week with hints on', () => {
    const hints = { hints: true };
    const first = checkSubscription(sub, [pos('NVDA', cheaper)], T0, hints);
    expect(first.nudges).toHaveLength(1);
    expect(first.moved).toEqual({ 'cheaper:NVDA': T0 });
    expect(checkSubscription({ ...sub, moved: first.moved }, [pos('NVDA', cheaper)], T0 + 6 * DAY, hints).nudges).toEqual([]);
    const week = checkSubscription({ ...sub, moved: first.moved }, [pos('NVDA', cheaper)], T0 + CHEAPER_EVERY_MS, hints);
    expect(week.nudges).toHaveLength(1);
    expect(week.moved).toEqual({ 'cheaper:NVDA': T0 + CHEAPER_EVERY_MS });
    // A week on with nothing cheaper, the old stamp goes.
    expect(checkSubscription({ ...sub, moved: first.moved }, [pos('NVDA')], T0 + CHEAPER_EVERY_MS, hints)).toMatchObject({ moved: {}, changed: true });
  });
});

describe('the words', () => {
  it('are short and plain', () => {
    expect(describeMove(pos('NVDA-galaxy', closing()))).toBe('NVDA Galaxy is closing. Move to NVDA Thesis in skate9.');
    expect(describeMove(pos('NVDA-galaxy', closing(null)))).toBe('NVDA Galaxy is closing. Close it in skate9.');
    expect(describeMove(pos('NVDA', cheaper))).toBe('Save 1.2% on NVDA. Move to NVDA Thesis in skate9.');
    for (const p of [pos('NVDA-galaxy', closing()), pos('NVDA', cheaper)]) expect(describeMove(p)).not.toMatch(/·/);
  });

  it('/status says a position is on a closing market', () => {
    expect(statusMessage(WALLET, 1.15, [pos('NVDA-galaxy', closing())])).toBe(
      '0xbeef…beef, alerts below 1.15.\nNVDA Galaxy 2.0× long: health 2.00. 50% from liquidation.\nNVDA Galaxy is closing. Move to NVDA Thesis in skate9.'.replace(
        '0xbeef…beef',
        `${WALLET.slice(0, 6)}…${WALLET.slice(-4)}`,
      ),
    );
  });
});

describe('the subscription keeps what it was nudged about', () => {
  it('across a write and a read, and a change to it counts as a change', async () => {
    const kv = asKv(fakeKv());
    const s = { chatId: 7, address: WALLET, threshold: 1.15 as const, below: {}, moved: { 'closing:NVDA-galaxy': T0 } };
    await putSubscription(kv, s, T0);
    expect((await getSubscription(kv, 7))!.moved).toEqual({ 'closing:NVDA-galaxy': T0 });
    expect(await stillStored(kv, s)).toBe(true);
    expect(await stillStored(kv, { ...s, moved: {} })).toBe(false);
    await putSubscription(kv, { ...s, moved: {} }, T0);
    expect((await getSubscription(kv, 7))!.moved).toBeUndefined();
  });
});

describe('readHealth on a delisted market', () => {
  beforeEach(() => {
    forgetKeeperRpcFailures();
    clearMemoryCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const read = async (s: FakeState) => {
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {} }));
    const r = await readHealth(signingClient({ TESTNET_RPC_URL: PRIMARY }), s.d, [WALLET]);
    return Object.fromEntries(r.byAddress.get(WALLET)!.map((p) => [p.key, p]));
  };

  it('says it is closing and names the best listed market on its collateral', async () => {
    const s = fakeState(curatedDeployment());
    const account = predictAccount(s.d.accounts!, WALLET);
    addAccount(s, account);
    setPosition(s, 'NVDA-galaxy', account, 100n * WAD, 3_000n);
    s.checkOpenError['NVDA-galaxy'] = 'MarketNotListed';
    const byKey = await read(s);
    // NVDA (77%) takes the position with nothing paid down; Thesis (38.5%) would need some.
    expect(byKey['NVDA-galaxy']).toMatchObject({ listed: false, move: { reason: 'delisted', to: 'NVDA' } });
    expect(byKey.NVDA).toMatchObject({ listed: true, open: false });
    expect(byKey.NVDA!.move).toBeUndefined();
  });

  it("counts the account's own position on a target, as the move would merge with it", async () => {
    const s = fakeState(curatedDeployment());
    const account = predictAccount(s.d.accounts!, WALLET);
    addAccount(s, account);
    setPosition(s, 'NVDA-galaxy', account, 100n * WAD, 3_000n);
    // The account already borrows 76.5% of 1,000 NVDA on NVDA (77%): merged there, past its 72% ceiling, the move would pay down.
    setPosition(s, 'NVDA', account, 1_000n * WAD, 7_650n);
    s.checkOpenError['NVDA-galaxy'] = 'MarketNotListed';
    const byKey = await read(s);
    expect(byKey['NVDA-galaxy']).toMatchObject({ move: { reason: 'delisted', to: 'NVDA Thesis' } });
  });

  it('says it is closing with no listed market to go to', async () => {
    const s = fakeState(curatedDeployment());
    addAccount(s, predictAccount(s.d.accounts!, WALLET));
    // A wallet's own Morpho position counts too.
    setPosition(s, 'NVDA-galaxy', WALLET, 100n * WAD, 3_000n);
    for (const k of ['NVDA', 'NVDA-galaxy', 'NVDA-thesis']) s.checkOpenError[k] = 'MarketNotListed';
    const byKey = await read(s);
    expect(byKey['NVDA-galaxy']).toMatchObject({ listed: false, move: { reason: 'delisted', to: null } });
  });

  it("leaves a listed market's position without a nudge when nothing lends meaningfully cheaper", async () => {
    const s = fakeState(curatedDeployment());
    const account = predictAccount(s.d.accounts!, WALLET);
    addAccount(s, account);
    setPosition(s, 'NVDA-galaxy', account, 100n * WAD, 3_000n);
    const byKey = await read(s);
    expect(byKey['NVDA-galaxy']).toMatchObject({ listed: true, open: true });
    expect(byKey['NVDA-galaxy']!.move).toBeUndefined();
  });
});
