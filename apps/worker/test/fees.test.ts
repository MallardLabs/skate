import { describe, expect, it } from 'vitest';
import { dueCheckpoints } from '../src/fees/run';

const ACCOUNT = '0xacc0000000000000000000000000000000000acc' as const;
const OTHER = '0xacc0000000000000000000000000000000000bbb' as const;
const WALLET = '0x1110000000000000000000000000000000000111' as const;
const TRIMMER = '0x7770000000000000000000000000000000000777' as const;
const NVDA = `0x${'11'.repeat(32)}` as const;
const MSTR = `0x${'22'.repeat(32)}` as const;

describe('fee checkpoints', () => {
  it('checkpoints a market when someone else repays the account on Morpho', () => {
    expect(dueCheckpoints([{ id: NVDA, caller: WALLET, onBehalf: ACCOUNT }], [])).toEqual([{ account: ACCOUNT, id: NVDA }]);
  });

  it("skips the account's own repayments and gentle trims", () => {
    const repays = [
      { id: NVDA, caller: ACCOUNT, onBehalf: ACCOUNT },
      { id: NVDA, caller: TRIMMER, onBehalf: ACCOUNT },
    ];
    expect(dueCheckpoints(repays, [TRIMMER])).toEqual([]);
  });

  it('checkpoints each account and market once, however many repayments landed', () => {
    const repays = [
      { id: NVDA, caller: WALLET, onBehalf: ACCOUNT },
      { id: NVDA, caller: WALLET, onBehalf: ACCOUNT.toUpperCase().replace('0X', '0x') as `0x${string}` },
      { id: MSTR, caller: WALLET, onBehalf: ACCOUNT },
      { id: NVDA, caller: WALLET, onBehalf: OTHER },
    ];
    expect(dueCheckpoints(repays, [])).toHaveLength(3);
  });
});
