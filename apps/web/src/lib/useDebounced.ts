import { useEffect, useState } from "react";

/** Value that settles `ms` after the last change: keeps planning RPC calls off every keystroke and slider tick. */
export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}
