import { baseSepolia, skateFaucetAbi, tokenAbi, type SkateDeployment } from "@skate/sdk";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft, ArrowUpRight, Check, ChevronDown, Fuel } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { useEffect, useId, useMemo, useState } from "react";
import { formatEther, type Address } from "viem";
import { MainnetOnlyTestnet } from "../components/mainnet/MainnetViews";
import { AssetMark, Skeleton, Spinner } from "../components/ui";
import { cn } from "../lib/cn";
import { openConnect } from "../lib/connect";
import { fmtToken } from "../lib/format";
import { useViewNetwork } from "../lib/network";
import { loanName, marketMeta, sortMarkets, useBalances, useNetwork, useRefreshSkate, useSkateClient } from "../lib/skate";
import { useFaucetTx } from "../lib/tx";
import { useTitle } from "../lib/useTitle";
import { chainName, explorerTxUrl } from "../lib/wagmi";

export const Route = createFileRoute("/faucet")({ component: FaucetPage });

const GAS_FAUCETS = [
  { name: "Robinhood Chain faucet", url: "https://faucet.testnet.chain.robinhood.com" },
  { name: "Chainlink faucet", url: "https://faucets.chain.link/robinhood-testnet" },
  { name: "Alchemy faucet", url: "https://www.alchemy.com/faucets" },
  { name: "QuickNode faucet", url: "https://faucet.quicknode.com" },
];

/** Base Sepolia ETH. */
const BASE_GAS_FAUCETS = [
  { name: "Coinbase faucet", url: "https://portal.cdp.coinbase.com/products/faucet" },
  { name: "Chainlink faucet", url: "https://faucets.chain.link/base-sepolia" },
  { name: "Alchemy faucet", url: "https://www.alchemy.com/faucets/base-sepolia" },
  { name: "QuickNode faucet", url: "https://faucet.quicknode.com/base/sepolia" },
];

interface Token {
  address: Address;
  symbol: string;
  name: string;
  decimals: number;
}

/** The deployment's loan token's decimals, from a market that lends it; 6 (USDG's) when none lists it. */
const loanDecimalsOf = (d: Pick<SkateDeployment, "usdg" | "markets">): number =>
  d.markets.find((m) => m.loan.address.toLowerCase() === d.usdg.toLowerCase())?.loan.decimals ?? 6;

/** Mainnet is a read-only view; testnet is the full page. */
function FaucetPage() {
  return useViewNetwork() === "mainnet" ? <MainnetOnlyTestnet /> : <Faucet />;
}

function Faucet() {
  useTitle("Faucet");
  const { status, isConnected, deployment, chainId } = useNetwork();
  const balances = useBalances();
  const client = useSkateClient(chainId);
  const loanSymbol = deployment?.loanSymbol ?? "USDG";
  // Base's mirror mints through its SkateFaucet (its B20 stocks have no faucet of their own).
  const faucet = deployment?.faucet ?? null;
  const tokens = useMemo<Token[]>(
    () =>
      deployment
        ? [
            // The loan token's decimals as its markets list them (6 for USDG and USDC).
            { address: deployment.usdg, symbol: loanSymbol, name: loanName(loanSymbol), decimals: loanDecimalsOf(deployment) },
            // One per token: curators' markets on one asset (NVDA, NVDA Galaxy, NVDA Thesis) share it.
            ...sortMarkets(deployment.markets)
              .filter((mk, i, all) => all.findIndex((x) => x.collateral.address.toLowerCase() === mk.collateral.address.toLowerCase()) === i)
              .map((mk) => ({
                address: mk.collateral.address,
                symbol: mk.symbol,
                name: marketMeta(mk.symbol).name,
                decimals: mk.collateral.decimals,
              })),
          ]
        : [],
    [deployment, loanSymbol],
  );
  // What one faucet call mints, per token (fixed in each mock token's constructor, or listed on the SkateFaucet).
  const drips = useQuery({
    queryKey: ["skate", chainId, "faucet-amounts"],
    enabled: !!client && tokens.length > 0,
    staleTime: Infinity,
    queryFn: async () => {
      const amounts = await Promise.all(
        tokens.map((t) =>
          faucet
            ? client!.readContract({ address: faucet, abi: skateFaucetAbi, functionName: "amountOf", args: [t.address] })
            : client!.readContract({ address: t.address, abi: tokenAbi, functionName: "faucetAmount" }),
        ),
      );
      return Object.fromEntries(tokens.map((t, i) => [t.address.toLowerCase(), amounts[i]!])) as Record<string, bigint>;
    },
  });
  const eth = isConnected && balances.data ? Number(formatEther(balances.data.eth)) : null;

  return (
    <div className="flex justify-center sm:pt-3">
      <section aria-labelledby="faucet-title" className="flex w-full max-w-[440px] flex-col gap-2 rounded-card border border-line bg-panel p-4 shadow-card sm:p-5">
        <div className="flex items-center gap-2.5 pb-2.5">
          <Link
            to="/"
            aria-label="Back to trade"
            className="hit pointer-coarse:relative flex size-9 shrink-0 items-center justify-center rounded-full bg-raised text-ink transition-colors hover:bg-chip"
          >
            <ArrowLeft width={18} height={18} aria-hidden />
          </Link>
          <h1 id="faucet-title" className="text-base font-semibold">
            Faucet
          </h1>
        </div>

        {status.kind === "not-deployed" ? (
          <p className="rounded-tile bg-raised px-4 py-5 text-sm text-ink-2">skate9 isn't on {chainName(chainId)} yet.</p>
        ) : (
          <ul className="rounded-tile bg-raised p-1.5">
            {tokens.map((t) => (
              <TokenRow
                key={t.address}
                token={t}
                chainId={chainId}
                connected={isConnected}
                balance={isConnected ? balances.data?.tokens[t.address.toLowerCase()] : undefined}
                drip={drips.data?.[t.address.toLowerCase()]}
                faucet={faucet}
              />
            ))}
          </ul>
        )}

        <GasRow eth={eth} anvil={chainId === 31337} faucets={chainId === baseSepolia.id ? BASE_GAS_FAUCETS : GAS_FAUCETS} />
      </section>
    </div>
  );
}

function TokenRow({
  token,
  chainId,
  connected,
  balance,
  drip,
  faucet,
}: {
  token: Token;
  chainId: number;
  connected: boolean;
  balance?: bigint;
  drip?: bigint;
  faucet: Address | null;
}) {
  const refresh = useRefreshSkate();
  const tx = useFaucetTx(refresh);
  const [minted, setMinted] = useState(false);
  useEffect(() => {
    if (tx.status !== "done") return;
    setMinted(true);
    const t = setTimeout(() => setMinted(false), 8_000);
    return () => clearTimeout(t);
  }, [tx.status, tx.hash]);

  const amount = drip !== undefined ? fmtToken(drip, token.decimals) : null;
  const busy = tx.status === "wallet" || tx.status === "pending";
  const href = minted && tx.hash ? explorerTxUrl(chainId, tx.hash) : null;
  const pill = "hit-y pointer-coarse:relative flex h-[33px] shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold whitespace-nowrap";
  // A status, so plain text with a check (no capsule).
  const mintedText = "flex h-[33px] shrink-0 items-center gap-1.5 px-1 text-[13px] font-semibold whitespace-nowrap text-ink-2";

  return (
    <li className="flex items-center gap-3 p-2.5">
      <AssetMark symbol={token.symbol} size={36} />
      <div className="min-w-0 flex-1">
        <p className="flex min-w-0 items-baseline gap-2">
          <span className="text-[15px] font-semibold">{token.symbol}</span>
          <span className="truncate text-xs text-ink-3">{token.name}</span>
        </p>
        {tx.status === "error" ? (
          <p role="alert" className="mt-0.5 truncate text-[13px] font-medium text-down" title={tx.error}>
            {tx.error}
          </p>
        ) : connected ? (
          <p className="num mt-0.5 text-[13px] font-medium text-ink-3">
            {balance !== undefined ? fmtToken(balance, token.decimals) : <Skeleton className="mt-1 h-3 w-14" />}
          </p>
        ) : null}
      </div>
      <span aria-live="polite" className="flex shrink-0">
        {minted ? (
          href ? (
            <a href={href} target="_blank" rel="noreferrer noopener" className={cn(mintedText, "transition-colors hover:text-ink")}>
              <Check width={14} height={14} aria-hidden className="text-up" />
              Minted
              <span className="sr-only">{amount ? ` ${amount} ${token.symbol}` : ""}, view transaction (opens in a new tab)</span>
            </a>
          ) : (
            <span className={mintedText}>
              <Check width={14} height={14} aria-hidden className="text-up" />
              Minted
            </span>
          )
        ) : (
          <button
            type="button"
            disabled={busy}
            aria-label={busy ? `Minting ${token.symbol}` : `Get ${amount ? `${amount} ` : ""}${token.symbol}`}
            onClick={() => (connected ? void tx.send(token.address, chainId, faucet) : openConnect())}
            className={cn(
              pill,
              "bg-ink text-void transition-[background-color,transform] duration-150 hover:bg-ink/90 active:scale-[0.97]",
              "disabled:bg-chip disabled:text-ink-2",
            )}
          >
            {busy ? (
              <>
                <Spinner className="size-3.5" />
                {tx.status === "wallet" ? "Confirm" : "Minting"}
              </>
            ) : (
              <span className="num">{amount ? `+${amount}` : "Mint"}</span>
            )}
          </button>
        )}
      </span>
    </li>
  );
}

function GasRow({ eth, anvil, faucets }: { eth: number | null; anvil: boolean; faucets: { name: string; url: string }[] }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const balance = eth !== null && <span className="num ml-2 text-ink-3">{eth < 0.0001 && eth > 0 ? "<0.0001" : eth.toFixed(4)} ETH</span>;
  if (anvil)
    return (
      <div className="flex items-center gap-3 rounded-tile border border-line px-4 py-3.5 text-sm font-medium text-ink-2">
        <Fuel width={18} height={18} aria-hidden className="shrink-0" />
        <span>Local chain: dev accounts are prefunded{balance}</span>
      </div>
    );
  return (
    <div className="rounded-tile border border-line">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-3 rounded-tile px-4 py-3.5 text-left text-sm"
      >
        <Fuel width={18} height={18} aria-hidden className="shrink-0 text-ink-2" />
        <span className="min-w-0 flex-1 truncate font-medium text-ink-2">
          Need gas?
          {balance}
        </span>
        <span className="flex shrink-0 items-center gap-1 font-semibold text-ink">
          Get ETH
          <ChevronDown width={15} height={15} aria-hidden className={cn("transition-transform duration-200", open && "rotate-180")} />
        </span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <m.div
            id={id}
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="overflow-hidden"
          >
            <ul className="px-1.5 pb-1.5">
              {faucets.map((f) => (
                <li key={f.url}>
                  <a
                    href={f.url}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="flex items-center justify-between gap-3 rounded-xl px-2.5 py-2.5 text-sm font-medium text-ink-2 transition-colors hover:bg-raised hover:text-ink"
                  >
                    {f.name}
                    <ArrowUpRight width={15} height={15} aria-hidden className="shrink-0" />
                    <span className="sr-only"> (opens in a new tab)</span>
                  </a>
                </li>
              ))}
            </ul>
          </m.div>
        )}
      </AnimatePresence>
    </div>
  );
}
