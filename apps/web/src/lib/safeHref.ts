/**
 * An href that is safe to render, or null: absolute http(s) URLs, plus same-site paths and anchors when `relative`.
 * Anything else (javascript:, data:, other schemes, protocol-relative //host) should render as plain text.
 */
export function safeHref(href: string, { relative = false }: { relative?: boolean } = {}): string | null {
  // As browsers parse it: control characters and spaces trimmed from both ends, tabs and newlines dropped anywhere
  // ("java\tscript:" is javascript:).
  const h = href.replace(/^[\u0000- ]+|[\u0000- ]+$/g, "").replace(/[\t\n\r]/g, "");
  if (!h) return null;
  if (/^https?:\/\//i.test(h)) {
    try {
      new URL(h);
      return h;
    } catch {
      return null;
    }
  }
  // A scheme is letters, digits, + - . up to the first ':' before any / ? #; "//host" borrows the page's scheme, and
  // browsers read "\" as "/" there, so any two of them lead to another host.
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(h);
  if (!relative || hasScheme || /^[\\/]{2}/.test(h)) return null;
  return h;
}
