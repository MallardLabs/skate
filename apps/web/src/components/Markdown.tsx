import { Fragment, type ReactNode } from "react";
import { safeHref } from "../lib/safeHref";

/*
 * A small Markdown renderer for the legal pages (docs/legal/*.md): headings, paragraphs, lists, one-level quotes and
 * tables, with bold, italics, links and code inline. Bracketed ALL-CAPS placeholders ("[CONTACT EMAIL]") are marked so
 * they can't ship unnoticed.
 */

export interface MdSection {
  id: string;
  num: string | null;
  title: string;
  body: string[];
}

export interface MdDoc {
  title: string;
  updated: string | null;
  summary: string[];
  sections: MdSection[];
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

export function parseDoc(md: string): MdDoc {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  let title = "";
  let updated: string | null = null;
  const summary: string[] = [];
  const sections: MdSection[] = [];
  let current: MdSection | null = null;
  for (const line of lines) {
    if (line.startsWith("# ")) {
      title = line.slice(2).trim();
      continue;
    }
    if (!current && /^Last updated:/i.test(line)) {
      updated = line.replace(/^Last updated:\s*/i, "").trim();
      continue;
    }
    if (!current && line.startsWith(">")) {
      const t = line.replace(/^>\s?/, "");
      if (/^[-*] /.test(t)) summary.push(t.slice(2));
      continue;
    }
    const h = line.match(/^## (?:(\d+)\.\s*)?(.*)$/);
    if (h) {
      current = { id: slug(h[2]!), num: h[1] ?? null, title: h[2]!.trim(), body: [] };
      sections.push(current);
      continue;
    }
    if (current) current.body.push(line);
  }
  return { title, updated, summary, sections };
}

/** Inline: **bold**, *italic*, `code`, [links](url) and [PLACEHOLDERS]. */
export function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|\[[A-Z][A-Z0-9 /&'.,:;()-]{2,}[^\]]*\])/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    if (t.startsWith("**")) out.push(<strong key={k++} className="font-semibold text-ink">{inline(t.slice(2, -2))}</strong>);
    else if (t.startsWith("`")) out.push(<code key={k++} className="rounded bg-raised px-1 py-0.5 font-mono text-[0.9em] text-ink">{t.slice(1, -1)}</code>);
    else if (t.startsWith("*")) out.push(<em key={k++}>{inline(t.slice(1, -1))}</em>);
    else if (t.includes("](")) {
      const [, label, raw] = t.match(/^\[([^\]]+)\]\(([^)]+)\)$/)!;
      // Only http(s) and same-site links; anything else shows as its label.
      const href = safeHref(raw!, { relative: true });
      const external = href !== null && /^https?:/i.test(href);
      out.push(
        href === null ? (
          <Fragment key={k++}>{inline(label!)}</Fragment>
        ) : (
          <a key={k++} href={href} {...(external ? { target: "_blank", rel: "noreferrer noopener" } : {})} className="font-medium text-ink underline decoration-ink/30 underline-offset-2 hover:decoration-ink">
            {inline(label!)}
          </a>
        ),
      );
    } else
      out.push(
        <mark key={k++} className="rounded-md border border-dashed border-ink/30 bg-ink/[0.06] px-1 text-ink" title="To be filled in">
          {t}
        </mark>,
      );
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Block-level rendering of a section body. */
export function MdBody({ lines }: { lines: string[] }) {
  const blocks: ReactNode[] = [];
  let i = 0;
  let k = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    if (line.startsWith("### ")) {
      blocks.push(
        <h3 key={k++} className="pt-2 text-base font-semibold text-ink">
          {inline(line.slice(4))}
        </h3>,
      );
      i++;
      continue;
    }
    if (/^\|/.test(line)) {
      const rows: string[][] = [];
      while (i < lines.length && /^\|/.test(lines[i]!)) {
        const cells = lines[i]!.split("|").slice(1, -1).map((c) => c.trim());
        if (!cells.every((c) => /^:?-+:?$/.test(c))) rows.push(cells);
        i++;
      }
      const [head, ...body] = rows;
      blocks.push(
        <div key={k++} className="overflow-x-auto rounded-tile border border-line">
          <table className="w-full min-w-[560px] text-left text-sm">
            <thead className="bg-raised text-xs text-ink-2">
              <tr>
                {head?.map((c, j) => (
                  <th key={j} className="px-4 py-3 font-semibold">
                    {inline(c)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {body.map((r, j) => (
                <tr key={j}>
                  {r.map((c, n) => (
                    <td key={n} className="px-4 py-3 align-top text-ink-2">
                      {inline(c)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    if (/^(\s*[-*] |\s*\d+\. )/.test(line)) {
      const ordered = /^\s*\d+\. /.test(line);
      const items: string[] = [];
      while (i < lines.length && /^(\s*[-*] |\s*\d+\. )/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*([-*]|\d+\.) /, ""));
        i++;
      }
      const List = ordered ? "ol" : "ul";
      blocks.push(
        <List key={k++} className={ordered ? "list-decimal space-y-2 pl-5" : "space-y-2 pl-1"}>
          {items.map((t, j) => (
            <li key={j} className={ordered ? "pl-1" : "relative pl-5"}>
              {!ordered && <span aria-hidden className="absolute top-[0.7em] left-0 size-1 rounded-full bg-ink-3" />}
              {inline(t)}
            </li>
          ))}
        </List>,
      );
      continue;
    }
    if (line.startsWith(">")) {
      const quote: string[] = [];
      while (i < lines.length && lines[i]!.startsWith(">")) quote.push(lines[i++]!.replace(/^>\s?/, ""));
      blocks.push(
        <blockquote key={k++} className="rounded-tile border border-line bg-panel px-5 py-4">
          <MdBody lines={quote} />
        </blockquote>,
      );
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(###|\||>|\s*[-*] |\s*\d+\. )/.test(lines[i]!)) para.push(lines[i++]!);
    blocks.push(<p key={k++}>{inline(para.join(" "))}</p>);
  }
  return <Fragment>{blocks}</Fragment>;
}
