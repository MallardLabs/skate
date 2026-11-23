/**
 * Trims show as on only where they act: the account authorized the market's pinned trim contract (an older account's
 * own factory's, for a position there) and its owner hasn't switched them off (B:L-4). The owner can switch them
 * either way.
 */
import { accountAbi, accountFactoryAbi, predictAccount, type AccountHolder } from "@skate/sdk";
import { renderToStaticMarkup } from "react-dom/server";
import { decodeFunctionData, getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { keepOwnTrims, readTrimState, trimsOn, withOwnTrims } from "../../lib/skate";
import { fmtLiq } from "./fmt";
import { d, HELD, nvda, snapAt } from "../trade/world.testkit";
import { PayoffColumn } from "./PayoffColumn";
import { setTrimsTx, trimsApply, trimsToggle } from "./TrimsControl";
import { TrimsRow } from "../trade/TradeForm";
import { positionMetrics } from "@skate/sdk";

const WAD = 10n ** 18n;
const pinned = nvda.preLiquidation!;
const trims = { address: pinned, preLltv: (70n * WAD) / 100n, preLCF1: 0n, preLCF2: 0n, preLIF1: 0n, preLIF2: 0n };
const snap = snapAt(10, { trims });
const owner = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
const account: AccountHolder = { kind: "account", address: predictAccount(d.accounts!, owner), deployed: true, version: d.accounts!.version };

describe("trims on only where they act (B:L-4)", () => {
  it("needs the account's trimmer to be the pinned contract, and trims not switched off", () => {
    expect(trimsOn({ trimmer: pinned, off: false }, snap)).toBe(true);
    expect(trimsOn({ trimmer: getAddress("0x00000000000000000000000000000000000000aa"), off: false }, snap)).toBe(false);
    expect(trimsOn({ trimmer: null, off: false }, snap)).toBe(false);
    expect(trimsOn({ trimmer: pinned, off: true }, snap)).toBe(false);
    expect(trimsOn({ trimmer: pinned, off: false }, snapAt(10))).toBe(false);
    expect(trimsOn(undefined, snap)).toBe(false);
  });

  it("shows where trims start only when they act, else the health", () => {
    const metrics = positionMetrics(nvda, HELD, snap.oraclePrice);
    const props = { snap, chart: { leverage: 2, liqPrice: 100, equityUsd: 9000 }, before: { metrics, debt: HELD.debt }, after: null, swapCost: null, onShare: () => {} };
    expect(renderToStaticMarkup(<PayoffColumn {...props} trims />)).toContain("Trims from");
    const off = renderToStaticMarkup(<PayoffColumn {...props} trims={false} />);
    expect(off).not.toContain("Trims from");
    expect(off).toContain("Health");
  });
});

describe("switching trims (B:L-4)", () => {
  it("calls setTrims on the account", () => {
    const tx = setTrimsTx(d, nvda, account, false);
    expect(tx.to).toBe(account.address);
    expect(decodeFunctionData({ abi: accountAbi, data: tx.data })).toMatchObject({ functionName: "setTrims", args: [nvda.params, false] });
  });

  it("deploys the current account through the factory first when needed", () => {
    const tx = setTrimsTx(d, nvda, { ...account, deployed: false }, true);
    expect(tx.to).toBe(d.accounts!.factory);
    expect(decodeFunctionData({ abi: accountFactoryAbi, data: tx.data }).functionName).toBe("createAndCall");
  });
});

describe("an older account's trims act through its own factory (B:L-4)", () => {
  const prevFactory = d.previousAccounts!.factory;
  const theirs = getAddress("0x00000000000000000000000000000000000000cc");
  const ownTrims = { address: theirs, preLltv: (60n * WAD) / 100n, preLCF1: 1n, preLCF2: 2n, preLIF1: 3n, preLIF2: 4n };

  /** An account on `prevFactory` that authorized `trimmer`, whose factory names `named` for the market. */
  const chain = (trimmer: string, named: string) => {
    const asked: string[] = [];
    const client = {
      readContract: async ({ address, functionName }: { address: string; functionName: string }) => {
        asked.push(`${functionName}@${address}`);
        if (functionName === "trimmer") return trimmer;
        if (functionName === "trimsOff") return false;
        if (functionName === "trimmerFor") return named;
        if (functionName === "preLiquidationParams") return { ...ownTrims, address: undefined };
        throw new Error(functionName);
      },
    };
    return { asked, client: client as never };
  };

  it("shows trims on when the account's trimmer is its own factory's contract, though not the current one", async () => {
    const s = await readTrimState(chain(theirs, theirs).client, account.address, nvda, prevFactory);
    expect(s).toEqual({ trimmer: theirs, off: false, own: ownTrims });
    expect(trimsOn(s, snap)).toBe(true);
    // The current factory's contract isn't what this account's trims act through.
    expect(trimsOn({ ...s, trimmer: pinned }, snap)).toBe(false);
  });

  it("uses the snapshot's contract when its factory names the same one, and asks no factory for the current account", async () => {
    const same = chain(pinned, pinned);
    const s = await readTrimState(same.client, account.address, nvda, prevFactory);
    expect(s).toEqual({ trimmer: pinned, off: false });
    expect(trimsOn(s, snap)).toBe(true);
    expect(same.asked.some((a) => a.startsWith("preLiquidationParams"))).toBe(false);
    const cur = chain(pinned, theirs);
    await readTrimState(cur.client, account.address, nvda);
    expect(cur.asked.some((a) => a.startsWith("trimmerFor"))).toBe(false);
  });

  it("reads the contract the account still authorizes when its factory lists another (2026-10-24 #17)", async () => {
    const s = await readTrimState(chain(theirs, pinned).client, account.address, nvda, prevFactory);
    expect(s).toEqual({ trimmer: theirs, off: false, held: ownTrims });
    expect(withOwnTrims({ snap }, s)).toEqual({ snap, heldTrims: ownTrims });
    expect((await readTrimState(chain(theirs, pinned).client, account.address, nvda)).held).toEqual(ownTrims);
  });

  it("counts trims off where its factory names none", async () => {
    const s = await readTrimState(chain(pinned, "0x0000000000000000000000000000000000000000").client, account.address, nvda, prevFactory);
    expect(s.own).toBeNull();
    expect(trimsOn(s, snap)).toBe(false);
  });

  it("shows where trims start from the account's own trim contract", async () => {
    const s = await readTrimState(chain(theirs, theirs).client, account.address, nvda, prevFactory);
    const metrics = positionMetrics(nvda, HELD, snap.oraclePrice);
    const view = withOwnTrims({ snap }, s);
    const props = { chart: { leverage: 2, liqPrice: 100, equityUsd: 9000 }, before: { metrics, debt: HELD.debt }, after: null, swapCost: null, onShare: () => {} };
    const html = renderToStaticMarkup(<PayoffColumn snap={view.snap} {...props} trims />);
    const lltv = Number(nvda.params.lltv) / 1e18;
    expect(html).toContain(fmtLiq((metrics.liquidationPrice! * lltv) / 0.6).replace(/'/g, "&#x27;"));
    expect(withOwnTrims({ snap }, { trimmer: pinned, off: false }).snap).toBe(snap);
  });

  it("builds a no-sale withdrawal on that line too, from a fresh snapshot", async () => {
    const s = await readTrimState(chain(theirs, theirs).client, account.address, nvda, prevFactory);
    const view = withOwnTrims({ snap, market: nvda }, s);
    const fresh = snapAt(10, { trims });
    expect(keepOwnTrims(fresh, view).trims).toEqual(ownTrims);
    // The pinned contract's line (or unknown trims) stays as the fresh read says.
    expect(keepOwnTrims(fresh, { snap, market: nvda })).toBe(fresh);
    expect(keepOwnTrims(snapAt(10, { trimsUnknown: true }), { snap, market: nvda }).trimsUnknown).toBe(true);
  });
});

describe("trims the snapshot couldn't read may still act (2026-10-29 final F-03)", () => {
  const unknown = snapAt(10, { trims: null, trimsUnknown: true });
  const view = { holder: account, ref: { version: 10 }, role: "current", market: nvda, snap: unknown } as never;

  it("shows the trims control, so the owner can switch them off", () => {
    expect(trimsApply(view)).toBe(true);
  });

  it("shows them on unless the owner switched them off, and says the line is unknown", () => {
    expect(trimsToggle({ trimmer: null, off: false }, unknown, true)).toEqual({ on: true, hint: "Couldn't read the trim line. They may act." });
    expect(trimsToggle({ trimmer: pinned, off: true }, unknown, true)).toEqual({ on: false, hint: "Off: no trims, liquidation instead." });
    // Known trims read as before.
    expect(trimsToggle({ trimmer: pinned, off: false }, snap, true)).toEqual({ on: true, hint: "Small sales before liquidation." });
  });

  it("never says off while the account's own switch is still loading or couldn't be read", () => {
    expect(trimsToggle(undefined, unknown, true)).toEqual({ on: true, hint: "Couldn't read the trim line. They may act." });
    // Known trims read as before: off until the account says they act.
    expect(trimsToggle(undefined, snap, true)).toEqual({ on: false, hint: "Off: no trims, liquidation instead." });
  });

  it("shows the open preview's trims row as unknown", () => {
    const html = renderToStaticMarkup(<TrimsRow snap={unknown} liq={100} lltv={0.77} />);
    expect(html).toContain("Trims from");
    expect(html).toContain("Unknown");
  });
});
