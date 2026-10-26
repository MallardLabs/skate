import { isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { inline } from "./Markdown";

/** Every <a> in the rendered nodes, as [href, props]. */
function links(nodes: ReactNode[]): Array<{ href: unknown; target: unknown }> {
  const out: Array<{ href: unknown; target: unknown }> = [];
  const walk = (n: ReactNode) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!isValidElement(n)) return;
    const el = n as ReactElement<{ href?: unknown; target?: unknown; children?: ReactNode }>;
    if (el.type === "a") out.push({ href: el.props.href, target: el.props.target });
    walk(el.props.children);
  };
  nodes.forEach(walk);
  return out;
}

describe("Markdown links (A:H667)", () => {
  it("renders https links, opening in a new tab", () => {
    expect(links(inline("See [Morpho](https://morpho.org)."))).toEqual([{ href: "https://morpho.org", target: "_blank" }]);
  });

  it("renders same-site links in place", () => {
    expect(links(inline("Read the [Privacy Policy](/privacy) and [fees](#3-fees)."))).toEqual([
      { href: "/privacy", target: undefined },
      { href: "#3-fees", target: undefined },
    ]);
  });

  it("renders any other scheme as plain text", () => {
    for (const md of ["[click](javascript:alert(1))", "[x](JavaScript:void(0))", "[x](data:text/html,hi)", "[x](//evil.example)"]) {
      const nodes = inline(md);
      expect(links(nodes), md).toEqual([]);
      expect(JSON.stringify(nodes), md).not.toContain("javascript");
    }
  });
});
