import { predictAccount, type SkateDeployment, type SkateMarket } from '@skate/sdk';
import type { Address } from 'viem';
import { describe, expect, it } from 'vitest';
import { readHealth } from '../src/alerts/chain';
import { thresholdFor, TRIM_ALERT_MARGIN } from '../src/alerts/config';
import { checkSubscription, describePosition, statusMessage, type PositionHealth } from '../src/alerts/rules';
import { at, D, fakeClient } from './alerts-chain-fake';

// Trims start at health lltv / preLltv (1.0504 on MSTR, 1.0339 on Earn). An alert must come before that, so a
// position's level is never below its trim line plus a margin, and the message says where trims start.

const T0 = 1_791_780_000_000;
const WALLET = '0x48b8dEC6329b6514a56BF98aC2188602D4709cF7' as Address;
const MSTR_TRIMS = 0.625 / 0.595;
const EARN_TRIMS = 0.915 / 0.885;

const pos = (symbol: string, healthFactor: number, extra: Partial<PositionHealth> = {}): PositionHealth => ({
  symbol,
  open: true,
  healthFactor,
  leverage: 4.1,
  distanceToLiquidation: 0.06,
  ...extra,
});

describe('alert levels and the trim line', () => {
  it("never sit below a position's trim line plus the margin", () => {
    expect(TRIM_ALERT_MARGIN).toBe(0.02);
    expect(thresholdFor(1.05, 'MSTR', MSTR_TRIMS)).toBeCloseTo(MSTR_TRIMS + 0.02, 10);
    expect(thresholdFor(1.25, 'MSTR', MSTR_TRIMS)).toBe(1.25);
    // Earn's 1.04, 1.02 and 1.01 all sit at or under spUSDG's trim line.
    expect(thresholdFor(1.25, 'spUSDG', EARN_TRIMS)).toBeCloseTo(EARN_TRIMS + 0.02, 10);
    expect(thresholdFor(1.15, 'spUSDG', EARN_TRIMS)).toBeCloseTo(EARN_TRIMS + 0.02, 10);
    // No trims on the position (wallet-held, or trims off): the level stands.
    expect(thresholdFor(1.15, 'spUSDG')).toBe(1.02);
    expect(thresholdFor(1.05, 'MSTR')).toBe(1.05);
  });

  it('alerts a loop written down into the trim band before the trimmer acts', () => {
    // A 5x spUSDG loop written down from 1.14 to 1.04: trimmable from 1.034, under Earn's 1.02 level.
    const sub = { threshold: 1.15 as const, below: {} };
    expect(checkSubscription(sub, [pos('spUSDG', 1.04)], T0).alerts).toEqual([]);
    expect(checkSubscription(sub, [pos('spUSDG', 1.04, { trimsAt: EARN_TRIMS })], T0).alerts.map((p) => p.symbol)).toEqual(['spUSDG']);
    // MSTR at 1.06 with the lowest level, 1.05: trims start at 1.0504.
    const low = { threshold: 1.05 as const, below: {} };
    expect(checkSubscription(low, [pos('MSTR', 1.06, { trimsAt: MSTR_TRIMS })], T0).alerts).toHaveLength(1);
  });

  it('says where trims start', () => {
    expect(describePosition(pos('MSTR', 1.06, { trimsAt: MSTR_TRIMS }))).toBe('MSTR 4.1× long: health 1.06. Trims start at 1.05. 6% from liquidation.');
    expect(describePosition(pos('spUSDG', 1.04, { leverage: 5, trimsAt: EARN_TRIMS }))).toBe('spUSDG 5.0× loop: health 1.04. Trims start at 1.03.');
    expect(describePosition(pos('MSTR', 1.06))).toBe('MSTR 4.1× long: health 1.06. 6% from liquidation.');
  });

  it('/status says alerts come before trims start', () => {
    expect(statusMessage(WALLET, 1.15, [pos('spUSDG', 1.1, { leverage: 5, trimsAt: EARN_TRIMS })])).toBe(
      '0x48b8…9cF7, alerts below 1.15, loops below 1.02, and before trims start.\nspUSDG 5.0× loop: health 1.10. Trims start at 1.03.',
    );
    expect(statusMessage(WALLET, 1.15, [pos('MSTR', 1.3)])).toBe(
      '0x48b8…9cF7, alerts below 1.15.\nMSTR 4.1× long: health 1.30. 6% from liquidation.',
    );
  });
});

describe('readHealth: trims', () => {
  const ACCOUNT = predictAccount(D.accounts!, WALLET).toLowerCase();
  const MSTR = D.markets.find((m) => m.symbol === 'MSTR') as SkateMarket;
  const TRIMMER = '0x00000000000000000000000000000000000e0001' as Address;
  // The deployment pins the market's trim contract; the factory's trimmerFor names the same one.
  const d = { ...D, markets: [{ ...MSTR, preLiquidation: TRIMMER }] } as SkateDeployment;
  const trims = { [MSTR.id]: { address: TRIMMER, preLltv: 595_000_000_000_000_000n } };

  const read = async (holder: string, opts: { authorized?: boolean; off?: boolean } = {}) => {
    const client = fakeClient({
      positions: { [holder]: { [MSTR.id]: at(MSTR, 1.06) } },
      trims,
      authorized: new Set(opts.authorized === false ? [] : [`${holder}:${TRIMMER.toLowerCase()}`]),
      trimsOff: new Set(opts.off ? [`${holder}:${MSTR.id}`] : []),
    });
    return (await readHealth(client, d, [WALLET])).byAddress.get(WALLET)![0]!;
  };

  it("gives an account's position its trim line when the account allows trims", async () => {
    expect((await read(ACCOUNT)).trimsAt).toBeCloseTo(MSTR_TRIMS, 10);
  });

  it('gives none to a wallet-held position, or an account with trims off or not authorized', async () => {
    expect((await read(WALLET.toLowerCase())).trimsAt).toBeUndefined();
    expect((await read(ACCOUNT, { off: true })).trimsAt).toBeUndefined();
    expect((await read(ACCOUNT, { authorized: false })).trimsAt).toBeUndefined();
  });
});
