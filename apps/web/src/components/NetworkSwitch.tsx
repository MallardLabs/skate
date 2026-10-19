import { Check, ChevronDown, Eye, FlaskConical } from "lucide-react";
import { useState } from "react";
import { cn } from "../lib/cn";
import { setViewNetwork, useViewNetwork, type ViewNetwork } from "../lib/network";
import { MenuItem, Popover } from "./ui";

const LABEL: Record<ViewNetwork, string> = { testnet: "Testnet", mainnet: "Mainnet" };

/** Picks what the app shows: the full app on testnet, or a read-only view of mainnet. */
export function NetworkSwitch() {
  const net = useViewNetwork();
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const pick = (n: ViewNetwork) => {
    close();
    setViewNetwork(n);
  };
  return (
    <div className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Network: ${LABEL[net]}`}
        onClick={() => setOpen(!open)}
        className="flex h-11 items-center gap-1 rounded-full px-2 text-sm font-semibold text-ink-2 transition-colors hover:bg-raised hover:text-ink sm:px-3"
      >
        {LABEL[net]}
        <ChevronDown width={15} height={15} aria-hidden className={cn("hidden transition-transform duration-200 sm:block", open && "rotate-180")} />
      </button>
      <Popover open={open} onClose={close} className="w-[236px]">
        <MenuItem icon={FlaskConical} onClick={() => pick("testnet")} trail={net === "testnet" && <Check width={15} height={15} aria-hidden />}>
          Testnet
        </MenuItem>
        <MenuItem icon={Eye} onClick={() => pick("mainnet")} trail={net === "mainnet" && <Check width={15} height={15} aria-hidden />}>
          Mainnet <span className="text-ink-3">view only</span>
        </MenuItem>
      </Popover>
    </div>
  );
}
