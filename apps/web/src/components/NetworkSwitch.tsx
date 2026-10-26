import { Check, ChevronDown, Eye, FlaskConical, Layers, Server } from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import { useAccount, useSwitchChain } from "wagmi";
import { cn } from "../lib/cn";
import { customRpc, isRpcUrl, setCustomRpc, setViewNetwork, useViewNetwork, type ViewNetwork } from "../lib/network";
import { chainName, viewChainId } from "../lib/wagmi";
import { buttonClass, MenuItem, Popover } from "./ui";

const LABEL: Record<ViewNetwork, string> = { testnet: "Testnet", base: "Base Sepolia", mainnet: "Mainnet" };

/**
 * Picks the network the app shows: Robinhood Chain testnet or Base Sepolia (a mirror of Base mainnet's stock markets),
 * each the full app, or a read-only view of Robinhood Chain mainnet. A connected wallet is asked to follow. Also sets
 * this browser's RPC for the network in view.
 */
export function NetworkSwitch() {
  const net = useViewNetwork();
  const { isConnected, chainId: walletChainId } = useAccount();
  const { switchChain } = useSwitchChain();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const close = () => {
    setOpen(false);
    setEditing(false);
  };
  const pick = (n: ViewNetwork) => {
    close();
    setViewNetwork(n);
    // The mainnet view sends nothing, so the wallet stays where it is. Declining leaves "Switch network" in the header.
    const target = viewChainId(n);
    if (n !== "mainnet" && isConnected && walletChainId !== target) switchChain({ chainId: target as never });
  };
  const item = (n: ViewNetwork, icon: typeof Eye, label: string, sub?: string) => (
    <MenuItem icon={icon} onClick={() => pick(n)} trail={net === n && <Check width={15} height={15} aria-hidden />}>
      {label} {sub && <span className="text-ink-3">{sub}</span>}
    </MenuItem>
  );
  const custom = customRpc(viewChainId(net));
  return (
    <div className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Network: ${LABEL[net]}`}
        onClick={() => (open ? close() : setOpen(true))}
        className="flex h-11 items-center gap-1 rounded-full px-2 text-sm font-semibold text-ink-2 transition-colors hover:bg-raised hover:text-ink sm:px-3"
      >
        {LABEL[net]}
        <ChevronDown width={15} height={15} aria-hidden className={cn("hidden transition-transform duration-200 sm:block", open && "rotate-180")} />
      </button>
      <Popover open={open} onClose={close} className="w-[268px] max-sm:fixed max-sm:inset-x-3 max-sm:top-[72px] max-sm:w-auto">
        <p className="px-3 pt-2 pb-1 text-xs font-medium text-ink-3">Robinhood Chain</p>
        {item("testnet", FlaskConical, "Testnet")}
        {item("mainnet", Eye, "Mainnet", "view only")}
        <div className="my-1 h-px bg-line" />
        <p className="px-3 pt-2 pb-1 text-xs font-medium text-ink-3">Base</p>
        {item("base", Layers, "Sepolia", "mirrors mainnet")}
        <div className="my-1 h-px bg-line" />
        {editing ? (
          <RpcForm chainId={viewChainId(net)} current={custom} />
        ) : (
          <MenuItem icon={Server} onClick={() => setEditing(true)} trail={<span className="text-xs text-ink-3">{custom ? "Custom" : "Default"}</span>}>
            RPC
          </MenuItem>
        )}
      </Popover>
    </div>
  );
}

/** This browser's RPC for the chain in view. Saving reloads, since the clients are built at load. */
function RpcForm({ chainId, current }: { chainId: number; current: string | null }) {
  const id = useId();
  const [url, setUrl] = useState(current ?? "");
  const [error, setError] = useState<string | null>(null);
  const save = (next: string | null) => {
    if (next !== null && !isRpcUrl(next)) return setError("Use an https URL.");
    if (!setCustomRpc(chainId, next)) return setError("This browser won't save it.");
    window.location.reload();
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save(url.trim() || null);
  };
  return (
    <form onSubmit={submit} className="px-3 pt-2 pb-2.5">
      <label htmlFor={id} className="text-xs font-medium text-ink-3">
        {chainName(chainId)} RPC
      </label>
      <input
        id={id}
        type="url"
        inputMode="url"
        autoComplete="off"
        spellCheck={false}
        placeholder="https://"
        value={url}
        onChange={(e) => {
          setUrl(e.target.value);
          setError(null);
        }}
        aria-invalid={error !== null}
        aria-describedby={`${id}-hint`}
        className="mt-1.5 h-9 w-full rounded-xl border border-line bg-raised px-3 text-sm text-ink outline-none placeholder:text-ink-3 focus:border-line-strong"
      />
      <p id={`${id}-hint`} role={error ? "alert" : undefined} className={cn("mt-1.5 text-xs", error ? "text-down" : "text-ink-3")}>
        {error ?? "Saving reloads skate9."}
      </p>
      <div className="mt-2.5 flex justify-end gap-2">
        {current && (
          <button type="button" onClick={() => save(null)} className={buttonClass("ghost", "sm")}>
            Use default
          </button>
        )}
        <button type="submit" className={buttonClass("primary", "sm")}>
          Save
        </button>
      </div>
    </form>
  );
}
