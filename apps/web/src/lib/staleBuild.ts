/*
 * After a deploy, an open tab still asks for the old build's route chunks, which are gone. Vite reports that as
 * `vite:preloadError`; the app reloads once to pick up the new build. A second failure soon after means reloading
 * didn't help, so it shows the route error instead of looping.
 */

const KEY = "skate9:stale-reload";
/** A failure this soon after the last reload isn't a stale build. */
const WINDOW_MS = 60_000;

type Store = Pick<Storage, "getItem" | "setItem">;

/** Reloads unless the last reload was under a minute ago. Returns whether it reloaded. */
export function reloadOnce(store: Store | null, reload: () => void, now = Date.now()): boolean {
  let last = 0;
  try {
    last = Number(store?.getItem(KEY)) || 0;
  } catch {
    /* storage blocked: reload anyway */
  }
  if (now - last < WINDOW_MS) return false;
  try {
    store?.setItem(KEY, String(now));
  } catch {
    /* storage blocked */
  }
  reload();
  return true;
}

/** A failed dynamic import or chunk preload, in any browser's wording. */
export function isStaleChunkError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return (
    e.name === "ChunkLoadError" ||
    /dynamically imported module|importing a module script failed|unable to preload css|not a valid javascript mime type/i.test(e.message)
  );
}

/** Session storage, when the browser allows it. */
export function sessionStore(): Store | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}
