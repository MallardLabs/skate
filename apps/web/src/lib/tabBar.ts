import { useEffect, type RefObject } from "react";

/** How far the phones' bottom tab bar (Header's MobileTabBar) reaches up from the bottom of the viewport; 0 when it isn't shown. */
export function tabBarReach(): number {
  const pill = document.querySelector<HTMLElement>("[data-tabbar] nav");
  const top = pill?.getBoundingClientRect();
  return top && top.height > 0 ? Math.max(0, window.innerHeight - top.top) : 0;
}

/** Room kept between the tab bar and anything that must stay tappable above it. */
export const TABBAR_GAP = 12;

/**
 * Phones: when something the user did makes the card grow (an amount typed, the plan arriving), its main button must
 * not come to rest half under the tab bar, where a tap meant for it switches tabs. If it does, the page scrolls just
 * enough to bring it clear. A button wholly below the fold is left for the user to scroll to; the page's bottom
 * padding lets it clear the bar. `onMount`: the button arrived with a view the user just opened (Review): the tap that
 * opened it armed the previous view's button, which went with it, so this one starts armed.
 */
export function useClearOfTabBar(ref: RefObject<HTMLElement | null>, onMount = false) {
  useEffect(() => {
    const area = ref.current?.closest("main");
    if (!area) return;
    let armed = 0;
    let timer = 0;
    const arm = () => (armed = performance.now());
    const disarm = () => (armed = 0);
    const settle = () => {
      const el = ref.current;
      const reach = tabBarReach();
      if (!reach || !el?.isConnected) return;
      const r = el.getBoundingClientRect();
      const limit = window.innerHeight - reach - TABBAR_GAP;
      if (r.height === 0 || r.top >= window.innerHeight || r.bottom <= limit) return;
      // Never past the sticky header.
      const header = document.querySelector("header")?.getBoundingClientRect().bottom ?? 0;
      const by = Math.min(r.bottom - limit, r.top - header - TABBAR_GAP);
      if (by <= 0) return;
      const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
      window.scrollBy({ top: by, behavior: reduced ? "auto" : "smooth" });
    };
    // The card's height glides (MorphCard), so check once the page has stopped resizing.
    const ro = new ResizeObserver(() => {
      if (!armed || performance.now() - armed > 4000) return;
      clearTimeout(timer);
      timer = window.setTimeout(settle, 380);
    });
    ro.observe(area);
    if (onMount) {
      arm();
      timer = window.setTimeout(settle, 380);
    }
    area.addEventListener("input", arm);
    area.addEventListener("click", arm);
    window.addEventListener("touchmove", disarm, { passive: true });
    window.addEventListener("wheel", disarm, { passive: true });
    return () => {
      ro.disconnect();
      clearTimeout(timer);
      area.removeEventListener("input", arm);
      area.removeEventListener("click", arm);
      window.removeEventListener("touchmove", disarm);
      window.removeEventListener("wheel", disarm);
    };
  }, [ref, onMount]);
}
