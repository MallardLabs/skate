const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** What tabbables() reads of an element: enough to test without a DOM. */
interface Candidate {
  closest(selector: string): unknown;
  getClientRects(): { length: number };
}

/**
 * The controls Tab can land on inside `root`, in order: not inert, and rendered. One hidden by CSS (a phone-only
 * button at desktop width, `display: none`) has no layout box, so focusing it would leave a dead stop.
 */
export function tabbables<T extends Candidate = HTMLElement>(root: { querySelectorAll(selector: string): Iterable<unknown> } | null | undefined): T[] {
  if (!root) return [];
  return ([...root.querySelectorAll(FOCUSABLE)] as T[]).filter((el) => !el.closest("[inert]") && el.getClientRects().length > 0);
}

/**
 * Where Tab (or Shift+Tab) goes next among `stops`, wrapping at either end. From anywhere else (the panel itself,
 * the page behind) it starts at the first stop, or the last going back.
 */
export function nextStop<T>(stops: readonly T[], active: unknown, back: boolean): T | undefined {
  const i = stops.indexOf(active as T);
  if (back) return i <= 0 ? stops[stops.length - 1] : stops[i - 1];
  return i === -1 || i === stops.length - 1 ? stops[0] : stops[i + 1];
}

/**
 * Keep Tab and Shift+Tab inside a modal: call from its keydown listener. With nothing to tab to, focus stays where it
 * is.
 */
export function trapTab(e: KeyboardEvent, root: HTMLElement | null | undefined): void {
  if (e.key !== "Tab" || !root) return;
  e.preventDefault();
  nextStop(tabbables(root), document.activeElement, e.shiftKey)?.focus();
}
