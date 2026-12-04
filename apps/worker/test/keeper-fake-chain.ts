// An in-memory testnet behind a fetch stub, for driving the keeper's real step runners through the real viem
// transports and wallet. Transactions are signed locally with a throwaway key and decoded from eth_sendRawTransaction;
// nothing leaves the process. Adapted from the audit verifier's harness (verify/v6-worker-trims/harness/fakechain.ts).
import {
  accountAbi,
  accountAbiFor,
  accountFactoryAbi,
  accountFactoryAbiV8,
  deployments,
  feedAbi,
  irmAbi,
  marketKey,
  morphoAbi,
  oracleAbi,
  poolManagerAbi,
  preLiquidationAbi,
  tokenAbi,
  v4QuoterAbi,
  type SkateDeployment,
  type SkateMarket,
} from '@skate/sdk';
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionResult,
  keccak256,
  multicall3Abi,
  numberToHex,
  pad,
  parseAbi,
  parseTransaction,
  recoverTransactionAddress,
  toEventSelector,
  toFunctionSelector,
  toHex,
  type Abi,
  type AbiFunction,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { FEED_ABI, MARKET_MAKER_ABI } from '../src/keeper/config';
import { MOCK_TOKEN_ABI, MORPHO_RATES_ABI } from '../src/rates/config';
import { SPARK_VAULT_ABI } from '../src/vaults/run';

export const KEEPER_PK = `0x${'11'.repeat(32)}` as Hex;
export const KEEPER = privateKeyToAccount(KEEPER_PK).address;
export const PRIMARY = 'https://primary.rpc.invalid';
export const THIRD = 'https://third.rpc.invalid';
export const MAINNET = 'https://mainnet.rpc.invalid';
export const MAINNET_2 = 'https://mainnet-2.rpc.invalid';
export const NOW = 1_800_000_000n;
export const HEAD = 140_000_000n;
const WAD = 10n ** 18n;
const ZERO = '0x0000000000000000000000000000000000000000' as Address;
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const lc = (a: string) => a.toLowerCase();

export const BORROW_TOPIC = toEventSelector('event Borrow(bytes32 indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets, uint256 shares)');
export const APPROVAL_TOPIC = toEventSelector('event Approval(address indexed owner, address indexed spender, uint256 value)');

const EXTRA = parseAbi([
  'function maxRedeem(address owner) view returns (uint256)',
  'function convertToAssets(uint256 shares) view returns (uint256)',
  'function asset() view returns (address)',
  'function vsr() view returns (uint256)',
  'function maxVsr() view returns (uint256)',
]);
const READ_ABI = [
  ...accountFactoryAbi,
  ...morphoAbi,
  ...oracleAbi,
  ...feedAbi,
  ...irmAbi,
  ...tokenAbi,
  ...poolManagerAbi,
  ...preLiquidationAbi,
  ...accountAbi,
  ...v4QuoterAbi,
  ...MARKET_MAKER_ABI,
  ...MOCK_TOKEN_ABI,
  ...EXTRA,
] as Abi;
/** Each read's ABI item by selector, the first of a name winning: decoding against the whole merged ABI hashes it all. */
const READ_ITEMS = new Map<string, AbiFunction>();
for (const item of READ_ABI) if (item.type === 'function' && !READ_ITEMS.has(toFunctionSelector(item))) READ_ITEMS.set(toFunctionSelector(item), item);
/** A testnet mock loan token's mint, which the keeper may call where it's a minter (Base Sepolia's USDC). */
const MINT_ABI = parseAbi(['function mint(address to, uint256 amount)']);
const SEND_ABI = [...tokenAbi, ...preLiquidationAbi, ...accountAbi, ...FEED_ABI, ...MARKET_MAKER_ABI, ...MORPHO_RATES_ABI, ...SPARK_VAULT_ABI, ...MINT_ABI] as Abi;

/** Oracle prices (loan raw per collateral raw, 1e36) per market symbol. */
export const PRICES: Record<string, bigint> = {
  cbBTC: 120_000n * 10n ** 34n,
  spUSDG: 105n * 10n ** 34n,
  syrupUSDG: 110n * 10n ** 34n,
  // 18-decimal tokens against USDG's 6: a price of 1 is 1e24.
  mGLO: 997n * 10n ** 21n,
  sUSDe: 1_260n * 10n ** 21n,
  MSTR: 400n * 10n ** 24n,
  NVDA: 180n * 10n ** 24n,
};

/**
 * The testnet deployment as the SDK has it (its factories, markets and pinned trim contracts), with other account
 * versions when a test asks: `current: 9` makes the current factory a v9 one, as after the v9 release.
 */
export function testDeployment(o: { current?: number; previous?: number } = {}): SkateDeployment {
  const d = deployments[46630]!;
  return {
    ...d,
    accounts: { ...d.accounts!, version: o.current ?? d.accounts!.version },
    previousAccounts: { ...d.previousAccounts!, version: o.previous ?? d.previousAccounts!.version },
  };
}

/** A market's id in the SDK's testnet deployment by key, or `fallback` while the file doesn't list it yet. */
const testnetId = (key: string, fallback: Hex) => (deployments[46630]!.markets.find((m) => marketKey(m) === key)?.id ?? fallback) as Hex;
/** Ids of the v12 curated markets in curatedDeployment: AddCuratorMarkets' real ones once the SDK lists them. */
export const GALAXY_ID = testnetId('NVDA-galaxy', `0x${'9a'.repeat(32)}`);
export const THESIS_ID = testnetId('NVDA-thesis', `0x${'7e'.repeat(32)}`);
/** Their Robinhood Chain mainnet counterparts (SDK mainnet.ts). */
export const MAINNET_GALAXY_ID = '0xf5ff7d546af5e72f3912d2aa723088fd0bf66fddc158714995637714d9db6e4c' as Hex;
export const MAINNET_THESIS_ID = '0xaa5c15428a5532e10f6ef598ff1bfcaffe41f3c3b37247399adb35a1cb5702e2' as Hex;

/**
 * The testnet deployment after v12's AddCuratorMarkets: NVDA-galaxy (LLTV 62.5%) and NVDA-thesis (38.5%), on NVDA's
 * token, oracle, feed and pool, beside NVDA (77%). Accounts on v12 unless `current` says otherwise. The SDK's file
 * lists both since the v12 release; one it doesn't list yet is added here, with no trim contract.
 */
export function curatedDeployment(o: { current?: number; previous?: number } = {}): SkateDeployment {
  const d = testDeployment({ current: 12, ...o });
  const nvda = d.markets.find((m) => marketKey(m) === 'NVDA')!;
  const listed = new Set(d.markets.map(marketKey));
  const curated = (key: string, curator: string, id: Hex, lltv: bigint): SkateMarket => ({
    ...nvda,
    key,
    curator,
    id,
    params: { ...nvda.params, lltv },
    preLiquidation: null,
  });
  return {
    ...d,
    markets: [
      ...d.markets,
      ...[curated('NVDA-galaxy', 'Galaxy', GALAXY_ID, 625n * 10n ** 15n), curated('NVDA-thesis', 'Thesis', THESIS_ID, 385n * 10n ** 15n)].filter(
        (m) => !listed.has(marketKey(m)),
      ),
    ],
  };
}

export const acct = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;

export interface FakeFactory {
  version: number;
  accounts: Address[];
  /** Accounts with a live chunk order (the factory's order set). */
  withOrders: Address[];
  keeper: Address;
  /** v9: Saturday 00:00 to Monday 02:00 UTC. */
  sessionClosed?: boolean;
  /** v10: when the holiday calendar runs out (default the end of 2027's); null: the read fails. */
  calendarEnd?: bigint | null;
  /** Market key → what trimmerFor answers (default: the market's pin). */
  trimmerFor?: Record<string, Address>;
  /** Market key → listed (default true). */
  listed?: Record<string, boolean>;
  /** accountCount and accountsPage revert. */
  unreadable?: boolean;
  /** accountsPage reverts for a start at or past this index. */
  failPagesFrom?: number;
  /** v11: market keys whose guard now names another pool than their orders were placed under (checkFill false). */
  poolReplaced?: Set<string>;
}

export interface SentTx {
  url: string;
  from: Address;
  to: Address;
  fn: string;
  args: readonly unknown[];
  gas: bigint;
  nonce: number;
  maxFeePerGas: bigint;
  hash: Hex;
}

export interface FakeState {
  d: SkateDeployment;
  now: bigint;
  head: bigint;
  factories: Map<string, FakeFactory>;
  /** lc account → the version of the factory that made it. */
  accountVersion: Map<string, number>;
  /** `${lc id}:${lc account}` → [supplyShares, borrowShares, collateral]. */
  positions: Map<string, readonly [bigint, bigint, bigint]>;
  /** `${lc account}:${lc spender}` authorized on Morpho. */
  authorized: Set<string>;
  /** `${lc account}:${lc id}`. */
  trimsOff: Set<string>;
  /** `${lc account}:${lc id}` → the account's trimmer. */
  trimmer: Map<string, Address>;
  /** lc account → its live orders. */
  orders: Map<string, { id: Hex; order: Record<string, unknown> }[]>;
  /** Oracle prices by collateral symbol: markets on one collateral share their oracle. */
  prices: Record<string, bigint>;
  /** Collateral symbols whose oracle reverts. */
  revertPrice: Set<string>;
  /** Market key → the factory's checkOpen revert (e.g. 'PricePaused', 'MarketNotListed'). */
  checkOpenError: Record<string, string>;
  /** Market keys whose checkOpen and guardOf reads fail (an RPC's internal error, no revert). */
  failCheckOpen: Set<string>;
  failGuard: Set<string>;
  /** Market keys whose Morpho totals (market(id)) can't be read: their whole snapshot fails. */
  failMarket: Set<string>;
  /** Market key → a fee change the factory has scheduled (marketConfig's nextFeeBps from nextFeeFrom, unix s). */
  nextFee: Record<string, { bps: number; from: number }>;
  /**
   * Morpho totals by market id (lowercase), testnet's or mainnet's: [supply, supply shares, borrow, borrow shares,
   * lastUpdate, fee]. Default: 10M supplied, 1M borrowed, shares at 1e6 per asset, booked `marketAge` ago.
   */
  totals: Map<string, readonly bigint[]>;
  /** Mainnet markets' params (idToMarketParams) by id (lowercase). */
  mainnetParams: Map<string, { loanToken: Address; collateralToken: Address; oracle: Address; irm: Address; lltv: bigint }>;
  /** `${lc token}:${lc account}` the mock token lets mint. */
  minters: Set<string>;
  /** `${lc token}:${lc account}` → a balance of a token other than USDG. */
  balances: Map<string, bigint>;
  /** How long ago every market's totals were last booked (seconds; default 0, at `now`). */
  marketAge: bigint;
  usdg: Map<string, bigint>;
  eth: Map<string, bigint>;
  allowance: Map<string, bigint>;
  code: Set<string>;
  nonces: Map<string, number>;
  borrowLogs: { block: bigint; id: Hex; onBehalf: Address }[];
  approvalLogs: { block: bigint; owner: Address; spender: Address }[];
  maxLogSpan: bigint;
  /** Gas estimate per call; a thrown Revert makes eth_estimateGas revert. */
  gas: (to: string, fn: string, args: readonly unknown[]) => bigint;
  /** What the V4Quoter quotes for `amountIn` on a market (default: the oracle amount, less 5 bps). */
  quote: (m: SkateMarket, amountIn: bigint) => bigint;
  /** Vault shares the keeper holds, and what the vault lets it redeem. */
  vaultShares: bigint;
  maxRedeem: bigint;
  /** Feed address → its latest round (answer, updatedAt) and decimals, on either chain. */
  rounds: Map<string, { answer: bigint; updatedAt: bigint; decimals?: number }>;
  /** Vault savings rate per RPC URL (mainnet's vault or testnet's mock). */
  vsr: Record<string, bigint>;
  /** Hashes whose receipt says reverted. */
  reverted: Set<string>;
  /**
   * The next this many sends are refused for their nonce, with `refuseNonceAs` (default "nonce too low", as when another
   * run's transactions just landed, or this one's own took the nonce).
   */
  refuseNonce: number;
  refuseNonceAs?: string;
  sent: SentTx[];
  /** Every eth_call's function and every RPC method, with the URL that answered. */
  calls: { url: string; method: string; fn?: string; to?: string; args?: string }[];
}

/** Roughly what each call uses on testnet. */
const GAS: Record<string, bigint> = {
  approve: 46_000n,
  preLiquidate: 190_000n,
  syncTrims: 80_000n,
  setAnswer: 40_000n,
  alignAll: 400_000n,
  fillChunk: 460_000n,
  expireOrder: 146_000n,
  borrow: 200_000n,
  repay: 150_000n,
  redeem: 90_000n,
  setVsr: 50_000n,
};

export class Revert extends Error {
  constructor(public data: Hex = '0x') {
    super('execution reverted');
  }
}

export function fakeState(d: SkateDeployment): FakeState {
  const factories = new Map<string, FakeFactory>();
  for (const a of [d.accounts!, d.previousAccounts!, ...d.olderAccounts]) {
    factories.set(lc(a.factory), { version: a.version, accounts: [], withOrders: [], keeper: KEEPER });
  }
  return {
    d,
    now: NOW,
    head: HEAD,
    factories,
    accountVersion: new Map(),
    positions: new Map(),
    authorized: new Set(),
    trimsOff: new Set(),
    trimmer: new Map(),
    orders: new Map(),
    prices: { ...PRICES },
    revertPrice: new Set(),
    checkOpenError: {},
    failCheckOpen: new Set(),
    failGuard: new Set(),
    failMarket: new Set(),
    nextFee: {},
    totals: new Map(),
    mainnetParams: new Map(),
    minters: new Set(),
    balances: new Map(),
    marketAge: 0n,
    usdg: new Map([[lc(KEEPER), 10n ** 12n]]),
    eth: new Map([[lc(KEEPER), 10n ** 16n]]),
    allowance: new Map(),
    code: new Set(),
    nonces: new Map(),
    borrowLogs: [],
    approvalLogs: [],
    maxLogSpan: 10_000_000n,
    gas: (_to, fn) => GAS[fn] ?? 200_000n,
    quote: (m, amountIn) => (((amountIn * 10n ** 36n) / PRICES[m.symbol]!) * 9_995n) / 10_000n,
    vaultShares: 0n,
    maxRedeem: 0n,
    rounds: new Map(),
    vsr: {},
    reverted: new Set(),
    refuseNonce: 0,
    sent: [],
    calls: [],
  };
}

/** Adds an account made by `factory`'s version (`which`: 'current', 'previous' or an older version number). */
export function addAccount(s: FakeState, account: Address, which: 'current' | 'previous' | number = 'current'): void {
  const a = which === 'current' ? s.d.accounts! : which === 'previous' ? s.d.previousAccounts! : s.d.olderAccounts.find((o) => o.version === which)!;
  s.factories.get(lc(a.factory))!.accounts.push(account);
  s.accountVersion.set(lc(account), a.version);
  s.code.add(lc(account));
}

/** The market with key `key` (every market from before v12 has its symbol for its key). */
export const marketOf = (s: FakeState, key: string) => s.d.markets.find((m) => marketKey(m) === key)!;

/** The fields of a chunk order, as liveOrders returns them; the version's own ones are filled in by addOrder. */
export interface FakeOrder {
  loanLeft: bigint;
  borrowLeft: bigint;
  chunksLeft: number;
  chunksTotal: number;
  maxOracleDeviationBps: number;
  minInterval: number;
  lastFill: number;
  deadline: number;
  maxLtv: bigint;
  feeBps: number;
  collateralAfter: bigint;
  guard: number;
}

/**
 * A live order on `symbol` in `account` (which addAccount made), due now: two of three chunks left, 1,000 USDG put in
 * and 1,000 borrowed per chunk, a 1% tolerance, a 70% ceiling, an hour to go. Its factory lists the account.
 */
export function addOrder(s: FakeState, account: Address, symbol: string, o: Partial<FakeOrder> = {}): void {
  const m = marketOf(s, symbol);
  const version = s.accountVersion.get(lc(account))!;
  const order: Record<string, unknown> = {
    market: m.params,
    loanLeft: 2_000n * 10n ** 6n,
    borrowLeft: 2_000n * 10n ** 6n,
    chunksLeft: 2,
    chunksTotal: 3,
    maxOracleDeviationBps: 100,
    minInterval: 60,
    lastFill: Number(s.now) - 120,
    deadline: Number(s.now) + 3_600,
    maxLtv: 7n * 10n ** 17n,
    ...(version >= 8 && { feeBps: 10 }),
    ...(version >= 9 && { collateralAfter: 0n, guard: 0 }),
    ...o,
  };
  if (version < 8) delete order.feeBps;
  s.orders.set(lc(account), [...(s.orders.get(lc(account)) ?? []), { id: m.id, order }]);
  const fac = [...s.factories.values()].find((f) => f.accounts.some((a) => lc(a) === lc(account)))!;
  if (!fac.withOrders.some((a) => lc(a) === lc(account))) fac.withOrders.push(account);
}

/** A position at `ltvBps` of its collateral's value (borrow shares at 1e6 per asset unit, as the fake market has). */
export function setPosition(s: FakeState, symbol: string, account: Address, collateral: bigint, ltvBps: bigint): void {
  const m = marketOf(s, symbol);
  const value = (collateral * s.prices[m.symbol]!) / 10n ** 36n;
  const debt = (value * ltvBps) / 10_000n;
  s.positions.set(`${lc(m.id)}:${lc(account)}`, [0n, debt * 10n ** 6n, collateral]);
}

/** The account authorizes the market's pinned trim contract and keeps trims on. */
export function allowTrims(s: FakeState, symbol: string, account: Address): void {
  const m = marketOf(s, symbol);
  s.authorized.add(`${lc(account)}:${lc(m.preLiquidation!)}`);
  s.trimmer.set(`${lc(account)}:${lc(m.id)}`, m.preLiquidation!);
}

/** Integer square root (Newton). */
function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

/** PoolManager's storage slot of a market's pool slot0 (v4-core StateLibrary), as the SDK reads it. */
function slot0Slot(m: SkateMarket): Hex {
  const p = m.pool;
  const id = keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
      [p.currency0, p.currency1, p.fee, p.tickSpacing, p.hooks],
    ),
  );
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [id, 6n]));
}

/** The pool's slot0 word at the oracle price. */
function slot0(m: SkateMarket, price: bigint): Hex {
  const collateralIsToken0 = lc(m.pool.currency0) === lc(m.collateral.address);
  const q192 = 1n << 192n;
  const sqrt = collateralIsToken0 ? isqrt((price * q192) / 10n ** 36n) : isqrt((q192 * 10n ** 36n) / price);
  return pad(toHex(sqrt), { size: 32 });
}

function factoryAbiOf(version: number): Abi {
  return (version >= 9 ? accountFactoryAbi : accountFactoryAbiV8) as Abi;
}

function answer(s: FakeState, to: string, data: Hex, liar: Liar | undefined, url: string): Hex {
  const item = READ_ITEMS.get(data.slice(0, 10).toLowerCase());
  let decoded: { functionName: string; args?: readonly unknown[] };
  try {
    if (!item) throw new Error('unknown selector');
    decoded = decodeFunctionData({ abi: [item], data }) as { functionName: string; args?: readonly unknown[] };
  } catch {
    // A function no contract here has (an older factory's allAccounts): revert, as a contract without it would.
    s.calls.push({ url, method: 'eth_call', fn: data.slice(0, 10), to: lc(to) });
    throw new Revert();
  }
  const { functionName, args } = decoded;
  s.calls.push({ url, method: 'eth_call', fn: functionName, to: lc(to), args: JSON.stringify(args ?? [], (_, v) => (typeof v === 'bigint' ? v.toString() : v)) });
  const r = (value: unknown, abi: Abi = [item!]) => encodeFunctionResult({ abi, functionName, result: value } as never);
  const lied = liar?.(functionName, lc(to), args);
  if (lied) return r(lied.value);
  const a = args as readonly unknown[] | undefined;
  // By id, or by params: their collateral and LLTV, as markets on one collateral differ by LLTV (v12's curated ones).
  const market = (x: unknown) => {
    if (typeof x === 'string') return s.d.markets.find((m) => lc(m.id) === lc(x));
    const p = x as { collateralToken: string; lltv: bigint };
    return s.d.markets.find((m) => lc(m.collateral.address) === lc(p.collateralToken) && m.params.lltv === p.lltv);
  };
  const keyOf = (x: unknown) => marketKey(market(x)!);
  const fac = s.factories.get(lc(to));
  switch (functionName) {
    case 'accountCount':
      if (!fac || fac.version < 5 || fac.unreadable) throw new Revert();
      return r(BigInt(fac.accounts.length));
    case 'accountsPage': {
      if (!fac || fac.version < 5 || fac.unreadable) throw new Revert();
      const [start, count] = a as [bigint, bigint];
      if (fac.failPagesFrom !== undefined && start >= BigInt(fac.failPagesFrom)) throw new Revert();
      return r(fac.accounts.slice(Number(start), Number(start + count)));
    }
    case 'isAccount':
      if (!fac || fac.version < 5) throw new Revert();
      return r(fac.accounts.some((x) => lc(x) === lc(a![0] as string)));
    case 'ordersCount':
      if (!fac || fac.version < 6) throw new Revert();
      return r(BigInt(fac.withOrders.length));
    case 'accountsWithOrdersPage': {
      if (!fac || fac.version < 6) throw new Revert();
      const [start, count] = a as [bigint, bigint];
      return r(fac.withOrders.slice(Number(start), Number(start + count)));
    }
    case 'keeper':
      return r(fac?.keeper ?? ZERO);
    case 'checkFill': {
      if (!fac || fac.version < 11) throw new Revert();
      const key = keyOf(a![0]);
      return r((fac.listed?.[key] ?? true) && !fac.poolReplaced?.has(key));
    }
    case 'sessionClosed':
      if (!fac || fac.version < 9) throw new Revert();
      return r(!!fac.sessionClosed);
    case 'calendarEnd':
      if (!fac || fac.version < 10) throw new Revert();
      if (fac.calendarEnd === null) throw new RpcError(-32603, 'internal error');
      return r(fac.calendarEnd ?? 1_829_700_000n);
    case 'isListed':
      return r(fac?.listed?.[keyOf(a![0])] ?? true);
    case 'market': {
      const m = market(a![0]);
      if (m && s.failMarket.has(marketKey(m))) throw new RpcError(-32603, 'internal error');
      return r(s.totals.get(lc(a![0] as string)) ?? [10n ** 13n, 10n ** 19n, 10n ** 12n, 10n ** 18n, s.now - s.marketAge, 0n]);
    }
    case 'idToMarketParams': {
      const p = s.mainnetParams.get(lc(a![0] as string)) ?? market(a![0])?.params;
      if (!p) throw new Revert();
      return r([p.loanToken, p.collateralToken, p.oracle, p.irm, p.lltv]);
    }
    case 'isMinter':
      return r(s.minters.has(`${lc(to)}:${lc(a![0] as string)}`));
    case 'price': {
      const m = s.d.markets.find((x) => lc(x.params.oracle) === lc(to))!;
      if (s.revertPrice.has(m.symbol)) throw new Revert();
      return r(s.prices[m.symbol]!);
    }
    case 'latestRoundData': {
      const round = s.rounds.get(lc(to));
      return r(round ? [1n, round.answer, round.updatedAt, round.updatedAt, 1n] : [1n, 100n * 10n ** 8n, s.now - 60n, s.now - 60n, 1n]);
    }
    case 'decimals':
      return r(s.rounds.get(lc(to))?.decimals ?? 8);
    case 'rateAtTarget':
      return r(1_268_391_679n);
    case 'vsr':
      return r(s.vsr[url] ?? 10n ** 27n);
    case 'maxVsr':
      return r(1_000_000_001_847_694_957_439_350_562n);
    case 'misaligned':
      return r([]);
    case 'extsload': {
      // Each pool sits at its market's oracle price.
      const m = s.d.markets.find((x) => !x.vault && lc(slot0Slot(x)) === lc(a![0] as string));
      return m ? slot0(m, s.prices[m.symbol]!) : pad('0x0', { size: 32 });
    }
    case 'feeBps':
      return r(10);
    case 'marketConfig': {
      const key = keyOf(a![0]);
      const next = s.nextFee[key];
      return r([fac?.listed?.[key] ?? true, 10, next?.bps ?? 0, next?.from ?? 0, true]);
    }
    case 'trimmerFor': {
      const m = market(a![0])!;
      return r(fac?.trimmerFor?.[marketKey(m)] ?? m.preLiquidation ?? ZERO);
    }
    case 'preLiquidationOf': {
      const m = market(a![0])!;
      return r(m.preLiquidation ?? ZERO);
    }
    case 'preLiquidationParams': {
      const m = s.d.markets.find((x) => lc(x.preLiquidation ?? '') === lc(to)) ?? marketOf(s, 'NVDA');
      const lltv = m.params.lltv;
      return r({ preLltv: lltv - 3n * 10n ** 16n, preLCF1: WAD / 20n, preLCF2: WAD / 5n, preLIF1: (101n * WAD) / 100n, preLIF2: (102n * WAD) / 100n, preLiquidationOracle: m.params.oracle });
    }
    case 'checkOpen': {
      const key = keyOf(a![0]);
      if (s.failCheckOpen.has(key)) throw new RpcError(-32603, 'internal error');
      const err = s.checkOpenError[key];
      if (err) throw new Revert(encodeErrorResult({ abi: accountFactoryAbi, errorName: err } as never));
      return r(0);
    }
    case 'guardOf': {
      const version = fac?.version ?? 8;
      const m = market(a![0])!;
      if (s.failGuard.has(marketKey(m))) throw new RpcError(-32603, 'internal error');
      const g = { maxAge: [86_400, 0, 0, 0], maxPremiumBps: 100, minChunk: 10n ** 6n, poolId: `0x${'00'.repeat(32)}` };
      const session = m.symbol === 'NVDA' || m.symbol === 'MSTR';
      return r(version >= 9 ? { ...g, session, pauseProbe: false } : g, factoryAbiOf(version));
    }
    case 'borrowRateView':
      return r(10n ** 9n);
    case 'position':
      return r(s.positions.get(`${lc(a![0] as string)}:${lc(a![1] as string)}`) ?? [0n, 0n, 0n]);
    case 'isAuthorized':
      return r(s.authorized.has(`${lc(a![0] as string)}:${lc(a![1] as string)}`));
    case 'trimsOff':
      if (!s.accountVersion.has(lc(to))) throw new Revert();
      return r(s.trimsOff.has(`${lc(to)}:${lc(a![0] as string)}`));
    case 'trimmer':
      return r(s.trimmer.get(`${lc(to)}:${lc(a![0] as string)}`) ?? ZERO);
    case 'liveOrders': {
      const version = s.accountVersion.get(lc(to));
      if (version === undefined) throw new Revert();
      const orders = s.orders.get(lc(to)) ?? [];
      return encodeFunctionResult({
        abi: accountAbiFor(version),
        functionName: 'liveOrders',
        result: [orders.map((o) => o.id), orders.map((o) => o.order)],
      } as never);
    }
    case 'balanceOf':
      if (lc(to) === lc(s.d.usdg)) return r(s.usdg.get(lc(a![0] as string)) ?? 0n);
      if (s.balances.has(`${lc(to)}:${lc(a![0] as string)}`)) return r(s.balances.get(`${lc(to)}:${lc(a![0] as string)}`)!);
      if (lc(a![0] as string) === lc(KEEPER)) return r(s.vaultShares);
      return r(10n ** 15n);
    case 'allowance':
      return r(s.allowance.get(`${lc(a![0] as string)}:${lc(a![1] as string)}`) ?? 0n);
    case 'maxRedeem':
      return r(s.maxRedeem);
    case 'convertToAssets':
      return r(a![0] as bigint);
    case 'asset':
      return r(s.d.usdg);
    case 'quoteExactInputSingle': {
      const p = a![0] as { poolKey: { currency0: string; currency1: string }; exactAmount: bigint };
      const m = s.d.markets.find((x) => !x.vault && lc(x.pool.currency0) === lc(p.poolKey.currency0) && lc(x.pool.currency1) === lc(p.poolKey.currency1))!;
      return r([s.quote(m, p.exactAmount), 100_000n]);
    }
    default:
      throw new Error(`fake chain: unexpected ${functionName} on ${to}`);
  }
}

function block(s: FakeState, number: bigint, timestamp: bigint) {
  return {
    number: numberToHex(number),
    hash: keccak256(toHex(`block${number}`)),
    parentHash: keccak256(toHex(`block${number - 1n}`)),
    timestamp: numberToHex(timestamp),
    baseFeePerGas: '0x989680',
    gasLimit: '0x4000000000000',
    gasUsed: '0x0',
    transactions: [],
    logsBloom: `0x${'00'.repeat(256)}`,
    miner: ZERO,
    difficulty: '0x1',
    extraData: '0x',
    nonce: '0x0000000000000000',
    sha3Uncles: keccak256(toHex('u')),
    size: '0x1',
    stateRoot: keccak256(toHex('s')),
    transactionsRoot: keccak256(toHex('t')),
    receiptsRoot: keccak256(toHex('r')),
    uncles: [],
    mixHash: keccak256(toHex('m')),
    totalDifficulty: '0x1',
  };
}

class RpcError extends Error {
  constructor(public code: number, message: string) {
    super(message);
  }
}

function inRange(block: bigint, from: unknown, to: unknown, head: bigint): boolean {
  const f = typeof from === 'string' && from.startsWith('0x') ? BigInt(from) : 0n;
  const t = typeof to === 'string' && to.startsWith('0x') ? BigInt(to) : head;
  return block >= f && block <= t;
}

function getLogs(s: FakeState, filter: { address?: string; topics?: (Hex | Hex[] | null)[]; fromBlock?: string; toBlock?: string }) {
  const from = filter.fromBlock ? BigInt(filter.fromBlock) : 0n;
  const to = filter.toBlock && filter.toBlock !== 'latest' ? BigInt(filter.toBlock) : s.head;
  if (to - from + 1n > s.maxLogSpan) throw new RpcError(-32602, `query spans ${to - from + 1n} blocks, but only ${s.maxLogSpan} are allowed for this request; narrow the block range`);
  const matches = (i: number, value: Hex) => {
    const t = filter.topics?.[i];
    if (t === undefined || t === null) return true;
    return (Array.isArray(t) ? t : [t]).some((x) => lc(x) === lc(value));
  };
  const out: unknown[] = [];
  const log = (b: bigint, address: string, topics: Hex[], data: Hex, i: number) => ({
    address,
    topics,
    data,
    blockNumber: numberToHex(b),
    blockHash: keccak256(toHex(`block${b}`)),
    transactionHash: keccak256(toHex(`log${b}:${i}`)),
    transactionIndex: '0x0',
    logIndex: numberToHex(i),
    removed: false,
  });
  if (!filter.address || lc(filter.address) === lc(s.d.morpho)) {
    s.borrowLogs.forEach((l, i) => {
      const topics = [BORROW_TOPIC, l.id, pad(l.onBehalf), pad(l.onBehalf)] as Hex[];
      if (inRange(l.block, filter.fromBlock, filter.toBlock, s.head) && topics.every((t, k) => matches(k, t))) {
        out.push(log(l.block, s.d.morpho, topics, encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }], [l.onBehalf, 1n, 1n]), i));
      }
    });
  }
  if (!filter.address || lc(filter.address) === lc(s.d.usdg)) {
    s.approvalLogs.forEach((l, i) => {
      const topics = [APPROVAL_TOPIC, pad(l.owner), pad(l.spender)] as Hex[];
      if (inRange(l.block, filter.fromBlock, filter.toBlock, s.head) && topics.every((t, k) => matches(k, t))) {
        out.push(log(l.block, s.d.usdg, topics, encodeAbiParameters([{ type: 'uint256' }], [1n]), 1_000 + i));
      }
    });
  }
  return out;
}

/** What sending a transaction does to the fake chain: only what the keeper's own later reads look at. */
function apply(s: FakeState, tx: SentTx): void {
  const from = lc(tx.from);
  if (tx.fn === 'approve') {
    const spender = lc(tx.args[0] as string);
    s.allowance.set(`${from}:${spender}`, tx.args[1] as bigint);
    s.approvalLogs.push({ block: s.head, owner: tx.from, spender: tx.args[0] as Address });
  } else if (tx.fn === 'syncTrims') {
    const m = s.d.markets.find((x) => lc(x.params.collateralToken) === lc((tx.args[0] as { collateralToken: string }).collateralToken))!;
    const fac = [...s.factories.values()].find((f) => f.accounts.some((x) => lc(x) === lc(tx.to)));
    const want = s.trimsOff.has(`${lc(tx.to)}:${lc(m.id)}`) ? ZERO : (fac?.trimmerFor?.[m.symbol] ?? m.preLiquidation ?? ZERO);
    const current = s.trimmer.get(`${lc(tx.to)}:${lc(m.id)}`);
    if (current) s.authorized.delete(`${lc(tx.to)}:${lc(current)}`);
    if (want !== ZERO) s.authorized.add(`${lc(tx.to)}:${lc(want)}`);
    s.trimmer.set(`${lc(tx.to)}:${lc(m.id)}`, want);
  } else if (tx.fn === 'setAnswer') {
    s.rounds.set(lc(tx.to), { ...s.rounds.get(lc(tx.to)), answer: tx.args[0] as bigint, updatedAt: tx.args[1] as bigint });
  } else if (tx.fn === 'expireOrder') {
    s.orders.set(lc(tx.to), (s.orders.get(lc(tx.to)) ?? []).filter((o) => lc(o.id) !== lc(tx.args[0] as string)));
  } else if (tx.fn === 'mint' && lc(tx.to) === lc(s.d.usdg)) {
    const to = lc(tx.args[0] as string);
    s.usdg.set(to, (s.usdg.get(to) ?? 0n) + (tx.args[1] as bigint));
  } else if (tx.fn === 'mint') {
    const k = `${lc(tx.to)}:${lc(tx.args[0] as string)}`;
    s.balances.set(k, (s.balances.get(k) ?? 0n) + (tx.args[1] as bigint));
  }
}

async function rpc(s: FakeState, ep: Endpoint, url: string, method: string, params: unknown[]): Promise<unknown> {
  if (method !== 'eth_call') s.calls.push({ url, method });
  switch (method) {
    case 'eth_chainId':
      return numberToHex(ep.chainId ?? 46630);
    case 'eth_blockNumber':
      return numberToHex(s.head);
    case 'eth_getBlockByNumber': {
      const tag = params[0];
      const n = typeof tag === 'string' && tag.startsWith('0x') ? BigInt(tag) : s.head;
      const ts = ep.blockTimestamp ?? s.now;
      return block(s, n, ts - (s.head - n) / 6n);
    }
    case 'eth_getBalance':
      return numberToHex(s.eth.get(lc(params[0] as string)) ?? 0n);
    case 'eth_getCode':
      return s.code.has(lc(params[0] as string)) ? '0x6080' : '0x';
    case 'eth_maxPriorityFeePerGas':
      return '0x0';
    case 'eth_gasPrice':
      return '0x989680';
    case 'eth_getTransactionCount':
      return numberToHex(s.nonces.get(lc(params[0] as string)) ?? 0);
    case 'eth_estimateGas': {
      const [{ to, data }] = params as [{ to: string; data: Hex }];
      const { functionName, args } = decodeFunctionData({ abi: SEND_ABI, data });
      return numberToHex(s.gas(lc(to), functionName, args ?? []));
    }
    case 'eth_sendRawTransaction': {
      if (s.refuseNonce > 0) {
        s.refuseNonce--;
        throw new RpcError(-32000, s.refuseNonceAs ?? 'nonce too low');
      }
      const raw = params[0] as Hex;
      const tx = parseTransaction(raw);
      const from = await recoverTransactionAddress({ serializedTransaction: raw as never });
      const { functionName, args } = decodeFunctionData({ abi: SEND_ABI, data: tx.data! });
      const hash = keccak256(raw);
      const sent: SentTx = { url, from, to: tx.to!, fn: functionName, args: args ?? [], gas: tx.gas!, nonce: tx.nonce!, maxFeePerGas: tx.maxFeePerGas ?? 0n, hash };
      s.sent.push(sent);
      s.nonces.set(lc(from), (s.nonces.get(lc(from)) ?? 0) + 1);
      apply(s, sent);
      return hash;
    }
    case 'eth_getTransactionReceipt': {
      const hash = params[0] as Hex;
      const tx = s.sent.find((t) => t.hash === hash);
      return {
        transactionHash: hash,
        blockNumber: numberToHex(s.head),
        blockHash: keccak256(toHex(`block${s.head}`)),
        transactionIndex: '0x0',
        from: tx?.from ?? ZERO,
        to: tx?.to ?? ZERO,
        cumulativeGasUsed: '0x1',
        gasUsed: '0x1',
        effectiveGasPrice: '0x1',
        contractAddress: null,
        logs: [],
        logsBloom: `0x${'00'.repeat(256)}`,
        status: s.reverted.has(hash) ? '0x0' : '0x1',
        type: '0x2',
      };
    }
    case 'eth_getTransactionByHash': {
      // keeper/send.ts asks after a failed send whether the chain took it anyway.
      const tx = s.sent.find((t) => t.hash === params[0]);
      if (!tx) return null;
      return {
        hash: tx.hash,
        blockNumber: numberToHex(s.head),
        blockHash: keccak256(toHex(`block${s.head}`)),
        transactionIndex: '0x0',
        from: tx.from,
        to: tx.to,
        nonce: numberToHex(tx.nonce),
        gas: numberToHex(tx.gas),
        maxFeePerGas: numberToHex(tx.maxFeePerGas),
        maxPriorityFeePerGas: '0x0',
        value: '0x0',
        input: '0x',
        type: '0x2',
        chainId: numberToHex(46630),
        v: '0x0',
        r: '0x1',
        s: '0x1',
      };
    }
    case 'eth_getLogs':
      return getLogs(s, params[0] as never);
    case 'eth_call': {
      const [{ to, data }] = params as [{ to: string; data: Hex }];
      if (lc(to) === MULTICALL3) {
        const { args } = decodeFunctionData({ abi: multicall3Abi, data });
        const calls = args![0] as readonly { target: string; callData: Hex }[];
        const results = calls.map((c) => {
          try {
            return { success: true, returnData: answer(s, c.target, c.callData, ep.liar, url) };
          } catch (e) {
            if (!(e instanceof Revert)) throw e;
            return { success: false, returnData: e.data };
          }
        });
        return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: results });
      }
      return answer(s, to, data, ep.liar, url);
    }
    default:
      throw new Error(`fake chain: unexpected method ${method}`);
  }
}

export type Liar = (fn: string, to: string, args: readonly unknown[] | undefined) => { value: unknown } | undefined;

export interface Endpoint {
  /** Every request gets HTTP 503. */
  down?: boolean;
  liar?: Liar;
  /** This RPC's latest block time (default the chain's `now`). */
  blockTimestamp?: bigint;
  /** What it answers for eth_chainId (default Robinhood Chain testnet's). */
  chainId?: number;
}

/** A fetch stub serving each URL from the shared state, with per-URL behaviour. Anything else fails the test. */
export function fakeFetch(s: FakeState, endpoints: Record<string, Endpoint>) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).replace(/\/$/, '');
    const ep = endpoints[url];
    if (!ep) throw new Error(`fake chain: unexpected fetch ${url}`);
    if (ep.down) return new Response('Service Unavailable', { status: 503 });
    const body = JSON.parse(String(init?.body));
    const one = async (b: { id: number; method: string; params: unknown[] }) => {
      try {
        return { jsonrpc: '2.0', id: b.id, result: await rpc(s, ep, url, b.method, b.params) };
      } catch (e) {
        if (e instanceof Revert) return { jsonrpc: '2.0', id: b.id, error: { code: 3, message: 'execution reverted', data: e.data } };
        if (e instanceof RpcError) return { jsonrpc: '2.0', id: b.id, error: { code: e.code, message: e.message } };
        throw e;
      }
    };
    const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

/** Sent transactions, decoded, without the hash and nonce noise. */
export const sends = (s: FakeState) => s.sent.map((t) => ({ to: lc(t.to), fn: t.fn, args: t.args }));
