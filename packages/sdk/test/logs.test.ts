import type { AbiEvent, Address, Hex, PublicClient } from "viem";
import { describe, expect, it } from "vitest";
import { accountAbi, morphoAbi } from "../src/abis";
import { chainProfile, robinhoodTestnet } from "../src/chains";
import { LOG_CONCURRENCY, limitLogs, scanLogs, type LogQuery, type LogScanStore } from "../src/logs";

const { logRange: RANGE, logListRange: LIST_RANGE, logReorgMargin: MARGIN } = chainProfile(robinhoodTestnet.id);
const eventIn = (abi: readonly { type: string; name?: string }[], name: string) => abi.find((x): x is AbiEvent => x.type === "event" && x.name === name)!;
const SUPPLY = eventIn(morphoAbi, "SupplyCollateral");
const FEE = eventIn(accountAbi, "FeeCharged");
const ENDED = eventIn(accountAbi, "OrderEnded");
const MORPHO = "0x00000000000000000000000000000000000000b0" as Address;
const A = "0x00000000000000000000000000000000000000a1" as Address;
const C = "0x00000000000000000000000000000000000000c1" as Address;
const C2 = "0x00000000000000000000000000000000000000c2" as Address;
const ID = `0x${"11".repeat(32)}` as Hex;
const B = 1_000_000n;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

interface Log {
  address: Address;
  eventName: string;
  args: Record<string, unknown>;
  transactionHash: Hex;
  blockNumber: bigint;
  logIndex: number;
}
interface Asked {
  address: Address | Address[];
  event?: AbiEvent;
  events?: AbiEvent[];
  args?: Record<string, unknown>;
  fromBlock: bigint;
  toBlock: bigint;
}
const anyOf = (want: unknown, got: unknown) => [want].flat().some((w) => String(w).toLowerCase() === String(got).toLowerCase());

/** A client serving `logs` like eth_getLogs (any of the addresses, events and arg values), failing ranges `fail` names. */
function fakeClient(logs: Log[], fail: (q: Asked) => boolean = () => false) {
  const asked: Asked[] = [];
  let running = 0;
  let most = 0;
  const client = {
    chain: { id: robinhoodTestnet.id },
    getLogs: async (q: Asked) => {
      asked.push(q);
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 1));
      running--;
      if (fail(q)) throw new Error("429");
      const events = q.events ?? [q.event!];
      return logs.filter(
        (l) =>
          anyOf(q.address, l.address) &&
          events.some((e) => e.name === l.eventName) &&
          l.blockNumber >= q.fromBlock &&
          l.blockNumber <= q.toBlock &&
          Object.entries(q.args ?? {}).every(([k, v]) => anyOf(v, l.args[k])),
      );
    },
  } as unknown as PublicClient;
  return { client, asked, most: () => most };
}

let n = 0;
const supply = (holder: Address, blockNumber: bigint): Log => ({
  address: MORPHO,
  eventName: "SupplyCollateral",
  args: { id: ID, caller: holder, onBehalf: holder, assets: 5n },
  transactionHash: hash(++n),
  blockNumber,
  logIndex: 0,
});
const fee = (account: Address, blockNumber: bigint): Log => ({
  address: account,
  eventName: "FeeCharged",
  args: { id: ID, token: MORPHO, amount: 7n },
  transactionHash: hash(++n),
  blockNumber,
  logIndex: 1,
});
const supplyOf = (h: Address): LogQuery => ({ address: MORPHO, event: SUPPLY, args: { onBehalf: h } });

/** A store over a plain map, like the app's localStorage one. */
const mapStore = () => {
  const m = new Map<string, string>();
  const store: LogScanStore = { get: (k) => m.get(k), set: (k, v) => void m.set(k, v), remove: (k) => void m.delete(k) };
  return { m, store };
};

describe("limitLogs", () => {
  // A batch of 40 log queries draws a 429 from Robinhood Chain's public RPC (measured 2026-12-04); 35 pass.
  it("runs at most LOG_CONCURRENCY of a client's log queries at once", async () => {
    const { client, most } = fakeClient([]);
    await Promise.all(Array.from({ length: 40 }, () => limitLogs(client, () => client.getLogs({ address: MORPHO, event: SUPPLY, fromBlock: 0n, toBlock: 1n } as never))));
    expect(most()).toBe(LOG_CONCURRENCY);
  });

  it("frees a slot when a query fails", async () => {
    const { client } = fakeClient([], () => true);
    const all = await Promise.allSettled(
      Array.from({ length: LOG_CONCURRENCY * 2 }, () => limitLogs(client, () => client.getLogs({ address: MORPHO, event: SUPPLY, fromBlock: 0n, toBlock: 1n } as never))),
    );
    expect(all.every((r) => r.status === "rejected")).toBe(true);
    await expect(limitLogs(client, async () => "ran")).resolves.toBe("ran");
  });
});

describe("scanLogs", () => {
  it("asks one value per position over a long span, and lists over a short one", async () => {
    const logs = [supply(A, B + 10n), supply(C, B + 20n)];
    const { client, asked } = fakeClient(logs);
    const head = B + 2n * RANGE;
    const [a, c] = await scanLogs(client, [supplyOf(A), supplyOf(C)], B, head);
    expect([a!.length, c!.length]).toEqual([1, 1]);
    expect(asked.every((q) => !Array.isArray(q.args?.onBehalf))).toBe(true);
    expect(asked).toHaveLength(2 * 3); // three LOG_RANGE windows each
    asked.length = 0;
    // A later read: the blocks since the last, less the reorg margin, both holders in one query.
    const [a2, c2] = await scanLogs(client, [supplyOf(A), supplyOf(C)], B, head + 100n);
    expect(asked.map((q) => [q.args, q.fromBlock, q.toBlock])).toEqual([[{ onBehalf: [A, C] }, head - MARGIN + 1n, head + 100n]]);
    expect([a2, c2]).toEqual([a, c]);
  });

  it("gives each query only its own logs from a list query", async () => {
    // Arg-less queries go as one: both accounts, both events, though only C asked for OrderEnded.
    const logs = [fee(C, B + 10n), fee(C2, B + 11n), { ...fee(C2, B + 12n), eventName: "OrderEnded", args: { id: ID, chunksLeft: 0n, refunded: 0n } }];
    const { client, asked } = fakeClient(logs);
    const qs: LogQuery[] = [
      { address: C, event: FEE },
      { address: C, event: ENDED },
      { address: C2, event: FEE },
    ];
    const [cFee, cEnded, c2Fee] = await scanLogs(client, qs, B, B + 1_000n);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.events!.map((e) => e.name)).toEqual(["FeeCharged", "OrderEnded"]);
    expect([cFee!.length, cEnded!.length, c2Fee!.length]).toEqual([1, 0, 1]);
    expect(c2Fee![0]!.blockNumber).toBe(B + 11n);
  });

  it("reads a query from its own start block", async () => {
    const { client, asked } = fakeClient([supply(A, B + 5n), supply(A, B + 3n * RANGE)]);
    const [a] = await scanLogs(client, [{ ...supplyOf(A), from: B + 3n * RANGE - 10n }], B, B + 3n * RANGE + 50_000n);
    expect(a!.map((l) => l.blockNumber)).toEqual([B + 3n * RANGE]);
    expect(asked.map((q) => q.fromBlock)).toEqual([B + 3n * RANGE - 10n]);
  });

  // A refused range costs only itself: the retry asks from there.
  it("keeps what a failed read got, and throws", async () => {
    let refuse = true;
    const logs = [supply(A, B + 10n), supply(A, B + 2n * RANGE + 10n)];
    const { client, asked } = fakeClient(logs, (q) => refuse && q.fromBlock === B + RANGE);
    const head = B + 2n * RANGE + 50_000n;
    await expect(scanLogs(client, [supplyOf(A)], B, head)).rejects.toThrow("429");
    refuse = false;
    asked.length = 0;
    const [a] = await scanLogs(client, [supplyOf(A)], B, head);
    expect(asked.map((q) => q.fromBlock)).toEqual([B + RANGE, B + 2n * RANGE]);
    expect(a!.map((l) => l.blockNumber)).toEqual([B + 10n, B + 2n * RANGE + 10n]);
  });

  it("keeps scans in the store across clients, so a reload asks only for the blocks since", async () => {
    const logs = [supply(A, B + 10n)];
    const { store, m } = mapStore();
    const head = B + 2n * RANGE;
    const first = fakeClient(logs);
    const [a] = await scanLogs(first.client, [supplyOf(A)], B, head, store);
    expect(m.size).toBe(1);
    const second = fakeClient(logs);
    const [again] = await scanLogs(second.client, [supplyOf(A)], B, head + 10n, store);
    expect(second.asked.map((q) => [q.fromBlock, q.toBlock])).toEqual([[head - MARGIN + 1n, head + 10n]]);
    expect(again).toEqual(a!.map((l) => ({ ...l, address: MORPHO })));
  });

  it("keeps each log's block time in the store", async () => {
    const logs = [{ ...supply(A, B + 10n), blockTimestamp: 1_800_000_000n }];
    const { store } = mapStore();
    await scanLogs(fakeClient(logs).client, [supplyOf(A)], B, B + 2n * RANGE, store);
    const [a] = await scanLogs(fakeClient([]).client, [supplyOf(A)], B, B + 2n * RANGE, store);
    expect(a!.map((l) => l.blockTimestamp)).toEqual([1_800_000_000n]);
  });

  // Anything on the app's origin can write localStorage (2026-10-29 final F-08): an entry that isn't a scan of its own
  // query is dropped and read again, never handed on.
  it.each([
    ["not JSON", () => "{"],
    ["a log of another holder", (raw: string) => raw.replaceAll(A.slice(2), C.slice(2))],
    ["an arg of the wrong type", (raw: string) => raw.replace('"assets":"5"', '"assets":5')],
    ["a log past the scan's head", (raw: string) => raw.replace(/"b":"\d+"/, `"b":"${B + 10n * RANGE}"`)],
  ])("drops a stored scan with %s", async (_, spoil) => {
    const logs = [supply(A, B + 10n)];
    const { store, m } = mapStore();
    const head = B + LIST_RANGE * 2n;
    await scanLogs(fakeClient(logs).client, [supplyOf(A)], B, head, store);
    const [k, raw] = [...m.entries()][0]!;
    m.set(k, spoil(raw));
    const fresh = fakeClient(logs);
    const [a] = await scanLogs(fresh.client, [supplyOf(A)], B, head, store);
    expect(fresh.asked.map((q) => q.fromBlock)).toEqual([B]);
    expect(a!.map((l) => [l.blockNumber, l.args.onBehalf])).toEqual([[B + 10n, A]]);
    expect(JSON.parse(m.get(k)!).done).toBe(String(head - MARGIN));
  });
});
