import type { Address, PublicClient } from "viem";
import { accountFactoryAbi, morphoAbi, type AccountVersion } from "./abis";
import { predictAccount, type Holder } from "./account";
import type { SkateDeployment, SkateMarket } from "./deployments";
import { toAssetsUp } from "./math";
import type { AnyMarketSnapshot, UserPosition } from "./reads";

/**
 * Every address that can hold a wallet's positions: its account on the current skate9 version, on the previous one,
 * on older versions that may still hold positions, and the wallet itself (positions from before accounts, or moved
 * there by anyone, since Morpho credits any address). A view of the wallet's positions reads them all and shows each
 * non-empty one: picking one holder per market by precedence hides the others, and anyone can make a holder non-empty
 * with dust.
 */

/** Which of a wallet's holders this is. */
export type HolderRole = "current" | "previous" | "older" | "wallet";

export interface HolderRef {
  role: HolderRole;
  address: Address;
  /** The account's version (null for the wallet), which picks the ABI its calls use. */
  version: AccountVersion | null;
  /** The factory the account comes from (null for the wallet): its fee is the one this holder's trades pay. */
  factory: Address | null;
}

/** `wallet`'s holders on `d`, computed offline: the current account first, then older versions newest first, then the wallet. */
export function holdersOf(d: SkateDeployment, wallet: Address): HolderRef[] {
  const out: HolderRef[] = [];
  const add = (role: HolderRole, a: NonNullable<SkateDeployment["accounts"]>) =>
    out.push({ role, address: predictAccount(a, wallet), version: a.version, factory: a.factory });
  if (d.accounts) add("current", d.accounts);
  if (d.previousAccounts) add("previous", d.previousAccounts);
  for (const a of d.olderAccounts) add("older", a);
  out.push({ role: "wallet", address: wallet, version: null, factory: null });
  return out;
}

/** One holder's position in one market. */
export interface Holding {
  ref: HolderRef;
  /**
   * Ready for the transaction builders: the wallet, or the account with its version (and `previous` when it is). An
   * account other than the current one that isn't deployed holds only what someone supplied to its address: the
   * builders refuse it (viaAccount).
   */
  holder: Holder;
  position: UserPosition;
  /**
   * skate9's fee on this holder's trades in this market, in bps, from the holder's own factory: 0 for the wallet,
   * whose bundles charge none. Null for versions before 7, which charged a share of interest instead of a fee per
   * trade.
   */
  tradeFeeBps: number | null;
}

/**
 * One market's holders. `snap` is the snapshot the positions were read against, priced or not: a position's debt
 * needs only the market's totals, so a market whose oracle can't price it still lists its holders (2026-10-29 final
 * F-01). `S` narrows it for a caller that passed priced snapshots only.
 */
export interface MarketHoldings<S extends AnyMarketSnapshot = AnyMarketSnapshot> {
  market: SkateMarket;
  snap: S;
  /**
   * Where new positions go: the current account (the wallet on a deployment without accounts), even when empty. If
   * it is in `unreadable`, its position here is a placeholder.
   */
  current: Holding;
  /** Every other holder with collateral or debt in this market, in holdersOf order. */
  others: Holding[];
  /** Holders whose reads failed: what they hold here is unknown (keep any alert state for this market as it is). */
  unreadable: HolderRef[];
}

/** Versions from 7 on charge a fee per trade (feeBps); older ones took a share of interest. */
const TRADE_FEE_FROM = 7;

const has = (p: { collateral: bigint; borrowShares: bigint }) => p.collateral > 0n || p.borrowShares > 0n;

type Read = { address: Address; abi: typeof morphoAbi | typeof accountFactoryAbi; functionName: string; args: readonly unknown[] };

/** Accounts each client has found deployed (readHoldings). */
const deployedByClient = new WeakMap<object, Set<string>>();

/** Each read's result or failure: one multicall where the chain has Multicall3, else separate reads. */
async function readAll(client: PublicClient, contracts: Read[]): Promise<{ ok: boolean; result?: unknown }[]> {
  if (client.chain?.contracts?.multicall3) {
    const results = (await client.multicall({ contracts: contracts as never, allowFailure: true })) as readonly (
      | { status: "success"; result: unknown }
      | { status: "failure" }
    )[];
    return results.map((r) => (r.status === "success" ? { ok: true, result: r.result } : { ok: false }));
  }
  const results = await Promise.allSettled(contracts.map((c) => client.readContract(c as never)));
  return results.map((r) => (r.status === "fulfilled" ? { ok: true, result: r.value } : { ok: false }));
}

/**
 * Every holder's position in each market `snaps` covers, with the current holder's always there and every other
 * non-empty one beside it. One multicall for the positions and the older factories' fees, plus a code check for the
 * current account and any other account that holds something, until the client has found it deployed. A snapshot
 * without a price works as well as a priced one: only its market, totals and fee are read.
 */
export async function readHoldings<S extends AnyMarketSnapshot>(
  client: PublicClient,
  d: SkateDeployment,
  wallet: Address,
  snaps: readonly S[],
): Promise<MarketHoldings<S>[]> {
  const refs = holdersOf(d, wallet);
  const reads: Read[] = [];
  const at = new Map<string, number>();
  for (const snap of snaps) {
    for (const ref of refs) {
      at.set(`p:${snap.market.id}:${ref.address}`, reads.length);
      reads.push({ address: d.morpho, abi: morphoAbi, functionName: "position", args: [snap.market.id, ref.address] });
      // The current factory's fee is the snapshot's; older ones charge their own.
      if (ref.factory && ref.role !== "current" && ref.version! >= TRADE_FEE_FROM) {
        at.set(`f:${snap.market.id}:${ref.address}`, reads.length);
        reads.push({ address: ref.factory, abi: accountFactoryAbi, functionName: "feeBps", args: [snap.market.id] });
      }
    }
  }
  const results = await readAll(client, reads);

  // An account found deployed stays deployed: the positions refresh every few seconds, and asks only of the rest.
  let found = deployedByClient.get(client);
  if (!found) deployedByClient.set(client, (found = new Set()));
  const known = found;
  const codes = new Map<Address, Promise<boolean>>();
  const deployed = (address: Address) => {
    if (known.has(address.toLowerCase())) return Promise.resolve(true);
    if (!codes.has(address))
      codes.set(
        address,
        client.getCode({ address }).then((c) => {
          const is = !!c && c !== "0x";
          if (is) known.add(address.toLowerCase());
          return is;
        }),
      );
    return codes.get(address)!;
  };

  // Where new positions go: shown even when empty.
  const home: HolderRole = d.accounts ? "current" : "wallet";
  const holding = async (ref: HolderRef, snap: S, p: { collateral: bigint; borrowShares: bigint }, fee: number | null) => {
    const holder: Holder =
      ref.role === "wallet"
        ? { kind: "wallet", address: ref.address }
        : {
            kind: "account",
            address: ref.address,
            deployed: await deployed(ref.address),
            version: ref.version!,
            ...(ref.role === "previous" && { previous: true }),
          };
    const debt = toAssetsUp(p.borrowShares, snap.state.totalBorrowAssets, snap.state.totalBorrowShares);
    return { ref, holder, position: { collateral: p.collateral, borrowShares: p.borrowShares, debt }, tradeFeeBps: fee };
  };

  return Promise.all(
    snaps.map(async (snap) => {
      const id = snap.market.id;
      const unreadable: HolderRef[] = [];
      let current: Holding | null = null;
      const others: Holding[] = [];
      for (const ref of refs) {
        const p = results[at.get(`p:${id}:${ref.address}`)!]!;
        const feeAt = at.get(`f:${id}:${ref.address}`);
        const f = feeAt === undefined ? undefined : results[feeAt]!;
        const empty = { collateral: 0n, borrowShares: 0n };
        if (!p.ok || (f && !f.ok)) {
          unreadable.push(ref);
          if (ref.role === home) current = await holding(ref, snap, empty, null);
          continue;
        }
        const [, borrowShares, collateral] = p.result as readonly [bigint, bigint, bigint];
        const fee = ref.role === "wallet" ? 0 : ref.role === "current" ? snap.tradeFeeBps : f ? Number(f.result) : null;
        if (ref.role === home) current = await holding(ref, snap, { collateral, borrowShares }, fee);
        else if (has({ collateral, borrowShares })) others.push(await holding(ref, snap, { collateral, borrowShares }, fee));
      }
      return { market: snap.market, snap, current: current!, others, unreadable };
    }),
  );
}
