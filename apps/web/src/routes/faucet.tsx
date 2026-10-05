import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { tokenAbi } from "@skate/sdk";
import { formatEther, type Address } from "viem";
import { ConnectPrompt, NetworkGate } from "../components/gates";
import { CheckIcon } from "../components/icons";
import { ActionButton } from "../components/Preview";
import { AssetMark, ExternalLink, Panel, Skeleton } from "../components/ui";
import { fmtToken, shortHash } from "../lib/format";
import { MARKET_META, sortMarkets, useBalances, useNetwork, useRefreshSkate, useSkateClient } from "../lib/skate";
import { useFaucetTx } from "../lib/tx";
import { explorerTxUrl } from "../lib/wagmi";
import { useTitle } from "../lib/useTitle";

export const Route = createFileRoute("/faucet")({ component: Faucet });

const GAS_FAUCETS = [
  { name: "Robinhood Chain faucet", url: "https://faucet.testnet.chain.robinhood.com" },
  { name: "Chainlink faucet", url: "https://faucets.chain.link/robinhood-testnet" },
  { name: "Alchemy faucet", url: "https://www.alchemy.com/faucets" },
  { name: "QuickNode faucet", url: "https://faucet.quicknode.com" },
];

interface TokenRow {
  address: Address;
  symbol: string;
  name: string;
  decimals: number;
  kind: "crypto" | "stock" | "cash";
}

function Faucet() {
  useTitle("Testnet faucet");
  const { status, isConnected, deployment, chainId } = useNetwork();
  const balances = useBalances();
  const client = useSkateClient(chainId);
  const tokens: TokenRow[] = deployment
    ? [
        { address: deployment.usdg, symbol: "USDG", name: "Global Dollar (mock)", decimals: 6, kind: "cash" },
        ...sortMarkets(deployment.markets).map((m) => ({
          address: m.collateral.address,
          symbol: m.symbol,
          name: `${MARKET_META[m.symbol]?.name ?? m.symbol} (mock)`,
          decimals: m.collateral.decimals,
          kind: MARKET_META[m.symbol]?.kind ?? ("crypto" as const),
        })),
      ]
    : [];
  const drips = useQuery({
    queryKey: ["skate", chainId, "faucet-amounts"],
    enabled: !!client && tokens.length > 0,
    staleTime: Infinity,
    queryFn: async () => {
      const amounts = await Promise.all(
        tokens.map((t) => client!.readContract({ address: t.address, abi: tokenAbi, functionName: "faucetAmount" })),
      );
      return Object.fromEntries(tokens.map((t, i) => [t.address.toLowerCase(), amounts[i]!])) as Record<string, bigint>;
    },
  });
  const isAnvil = chainId === 31337;

  return (
    <div>
      <h1 className="display text-4xl sm:text-5xl">Testnet faucet</h1>
      <p className="mt-3 max-w-[60ch] text-ink-2 text-pretty">
        Skate's testnet runs on mock tokens with oracle-priced swaps. Mint some here, then open a position. You'll also need
        a little ETH for gas.
      </p>

      <div className="mt-8 grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <section aria-labelledby="tokens-h">
          <h2 id="tokens-h" className="text-lg font-bold wide">
            Test tokens
          </h2>
          <div className="mt-3">
            {!isConnected ? (
              <ConnectPrompt title="Connect a wallet to mint test tokens" body="Each faucet call mints a fixed amount of a mock token straight to your wallet." />
            ) : status.kind !== "ok" ? (
              <NetworkGate status={status} />
            ) : (
              <ul className="space-y-3">
                {tokens.map((t) => (
                  <TokenFaucet
                    key={t.address}
                    token={t}
                    chainId={chainId}
                    balance={balances.data?.tokens[t.address.toLowerCase()]}
                    drip={drips.data?.[t.address.toLowerCase()]}
                  />
                ))}
              </ul>
            )}
          </div>
        </section>

        <section aria-labelledby="gas-h">
          <h2 id="gas-h" className="text-lg font-bold wide">
            Gas
          </h2>
          <Panel className="mt-3 p-5">
            {isConnected && balances.data && (
              <p className="mb-4 text-sm text-ink-2">
                Your ETH: <span className="num text-ink">{Number(formatEther(balances.data.eth)).toFixed(4)}</span>
              </p>
            )}
            {isAnvil ? (
              <p className="text-sm text-ink-2 text-pretty">
                You're on a local anvil chain. Dev accounts start with 10,000 ETH, so there's nothing to claim.
              </p>
            ) : (
              <>
                <p className="text-sm text-ink-2 text-pretty">Robinhood Chain testnet ETH is free from any of these:</p>
                <ul className="mt-3 space-y-2 text-sm">
                  {GAS_FAUCETS.map((f) => (
                    <li key={f.url}>
                      <ExternalLink href={f.url}>{f.name}</ExternalLink>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </Panel>
        </section>
      </div>
    </div>
  );
}

function TokenFaucet({ token, chainId, balance, drip }: { token: TokenRow; chainId: number; balance?: bigint; drip?: bigint }) {
  const refresh = useRefreshSkate();
  const tx = useFaucetTx(refresh);
  const dripText = drip !== undefined ? `${fmtToken(drip, token.decimals)} ${token.symbol}` : token.symbol;
  const url = tx.hash ? explorerTxUrl(chainId, tx.hash) : null;
  return (
    <li>
      <Panel as="div" className="flex flex-wrap items-center gap-4 p-4 sm:flex-nowrap">
        <AssetMark symbol={token.symbol} kind={token.kind === "stock" ? "stock" : "crypto"} />
        <div className="min-w-0 flex-1">
          <p className="font-semibold wide">{token.symbol}</p>
          <p className="truncate text-xs text-ink-3">{token.name}</p>
        </div>
        <div className="text-right">
          <p className="text-xs text-ink-3">Balance</p>
          <p className="num text-sm">{balance !== undefined ? fmtToken(balance, token.decimals) : <Skeleton className="ml-auto h-4 w-16" />}</p>
        </div>
        <div className="w-full sm:w-44">
          <ActionButton
            chainId={chainId}
            variant="secondary"
            label={`Get ${dripText}`}
            running={tx.status === "wallet" || tx.status === "pending"}
            onClick={() => void tx.send(token.address, chainId)}
          />
        </div>
        {(tx.status === "done" || tx.status === "error") && (
          <p className="w-full text-xs" role="status">
            {tx.status === "done" ? (
              <span className="inline-flex items-center gap-1 text-blue">
                <CheckIcon width={14} height={14} /> Minted {dripText}.{" "}
                {url ? <ExternalLink href={url}>View transaction</ExternalLink> : tx.hash ? <span className="num text-ink-3">Tx {shortHash(tx.hash)}</span> : null}
              </span>
            ) : (
              <span className="text-red">{tx.error}</span>
            )}
          </p>
        )}
      </Panel>
    </li>
  );
}
