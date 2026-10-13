/*
 * Scroll lock for overlays (the connect drawer, the onboarding tour). `overflow: hidden` on the body takes the page's
 * scrollbar away, and with classic scrollbars (Windows) the page would widen and jump sideways. So while locked, the
 * root reserves the scrollbar's gutter instead, but only when the page had a scrollbar to begin with: no empty strip
 * on pages that don't scroll, and nothing changes with overlay scrollbars. Counted, so nested locks (tour, then the
 * drawer) and StrictMode's doubled effects release only when the last one does.
 */
let locks = 0;
let saved: { overflow: string; gutter: string } | null = null;

/** Locks page scrolling; returns the release (safe to call more than once). */
export function lockScroll(): () => void {
  if (locks++ === 0) {
    const html = document.documentElement;
    const { body } = document;
    saved = { overflow: body.style.overflow, gutter: html.style.scrollbarGutter };
    if (window.innerWidth > html.clientWidth) html.style.scrollbarGutter = "stable";
    body.style.overflow = "hidden";
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--locks > 0 || !saved) return;
    document.body.style.overflow = saved.overflow;
    document.documentElement.style.scrollbarGutter = saved.gutter;
    saved = null;
  };
}
