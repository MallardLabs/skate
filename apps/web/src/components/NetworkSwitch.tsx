import { robinhoodMainnet, robinhoodTestnet } from "@skate/sdk";
import { Check, ChevronDown, Eye, FlaskConical, Server } from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import { cn } from "../lib/cn";
import { customRpc, isRpcUrl, setCustomRpc, setViewNetwork, useViewNetwork, type ViewNetwork } from "../lib/network";
import { buttonClass, MenuItem, Popover } from "./ui";

const LABEL: Record<ViewNetwork, string> = { testnet: "Testnet", mainnet: "Mainnet" };
const CHAIN: Record<ViewNetwork, number> = { testnet: robinhoodTestnet.id, mainnet: robinhoodMainnet.id };

/** Picks what the app shows: the full app on testnet, or a read-only view of mainnet. Also sets this browser's RPC. */
export function NetworkSwitch() {
  const net = useViewNetwork();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const close = () => {
    setOpen(false);
    setEditing(false);
  };
  const pick = (n: ViewNetwork) => {
    close();
    setViewNetwork(n);
  };
  const custom = customRpc(CHAIN[net]);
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
        <MenuItem icon={FlaskConical} onClick={() => pick("testnet")} trail={net === "testnet" && <Check width={15} height={15} aria-hidden />}>
          Testnet
        </MenuItem>
        <MenuItem icon={Eye} onClick={() => pick("mainnet")} trail={net === "mainnet" && <Check width={15} height={15} aria-hidden />}>
          Mainnet <span className="text-ink-3">view only</span>
        </MenuItem>
        <div className="my-1 h-px bg-line" />
        {editing ? (
          <RpcForm chainId={CHAIN[net]} current={custom} />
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
        {chainId === robinhoodMainnet.id ? "Mainnet" : "Testnet"} RPC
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
