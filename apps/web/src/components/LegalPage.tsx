import { Link } from "@tanstack/react-router";
import { Check, FileWarning } from "lucide-react";
import { m } from "motion/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { cn } from "../lib/cn";
import { useTitle } from "../lib/useTitle";
import { inline, MdBody, parseDoc } from "./Markdown";

/** Terms of Use / Privacy Policy: a switch and numbered contents on the left, the document on the right. */
export function LegalPage({ markdown, current }: { markdown: string; current: "terms" | "privacy" }) {
  const doc = useMemo(() => parseDoc(markdown), [markdown]);
  const title = doc.title.replace(/^skate9\s+/i, "");
  useTitle(title);
  const [active, setActive] = useState(doc.sections[0]?.id);

  // Scroll-spy: the section nearest the top of the viewport is the active one.
  useEffect(() => {
    const els = doc.sections.map((s) => document.getElementById(s.id)).filter((e): e is HTMLElement => !!e);
    const io = new IntersectionObserver(
      (entries) => {
        const top = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (top) setActive(top.target.id);
      },
      { rootMargin: "-90px 0px -65% 0px" },
    );
    els.forEach((e) => io.observe(e));
    return () => io.disconnect();
  }, [doc]);

  // The contents can be taller than the window (Terms has 22 sections): keep the active entry in view inside it.
  const aside = useRef<HTMLElement>(null);
  useEffect(() => {
    const box = aside.current;
    const a = box?.querySelector<HTMLElement>(`a[aria-current="location"]`);
    if (!box || !a) return;
    if (a.offsetTop < box.scrollTop) box.scrollTop = a.offsetTop - 8;
    else if (a.offsetTop + a.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = a.offsetTop + a.offsetHeight - box.clientHeight + 8;
  }, [active]);

  return (
    <div className="mx-auto flex max-w-[1000px] gap-16 pt-6 pb-10 sm:pt-10">
      <aside
        ref={aside}
        className="sticky top-24 hidden max-h-[calc(100dvh-7rem)] w-[220px] shrink-0 flex-col gap-4 self-start overflow-y-auto pr-1 lg:flex"
      >
        <DocSwitch current={current} />
        <nav aria-label="Contents">
          <ol className="space-y-0.5">
            {doc.sections.map((s) => (
              <li key={s.id}>
                <a
                  href={`#${s.id}`}
                  aria-current={active === s.id ? "location" : undefined}
                  className={cn(
                    "flex items-baseline gap-2.5 rounded-[10px] px-3 py-1.5 text-[13px] transition-colors",
                    active === s.id ? "bg-raised font-semibold text-ink" : "font-medium text-ink-2 hover:text-ink",
                  )}
                >
                  {s.num && <span className="num w-4 shrink-0 text-xs font-semibold text-ink-3">{s.num.padStart(2, "0")}</span>}
                  <span className="min-w-0">{s.title}</span>
                </a>
              </li>
            ))}
          </ol>
        </nav>
      </aside>

      <article className="min-w-0 flex-1">
        <div className="mb-6 lg:hidden">
          <DocSwitch current={current} />
        </div>
        <m.header initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
          <h1 className="display text-[34px] text-balance sm:text-[40px]">{title}</h1>
          {doc.updated && <p className="mt-2.5 text-sm font-medium text-ink-3">Last updated {doc.updated}</p>}
        </m.header>

        <p className="mt-6 flex items-center gap-2.5 rounded-[14px] border border-line-strong bg-ink/[0.03] px-3.5 py-2.5 text-[13px] font-semibold">
          <FileWarning width={16} height={16} aria-hidden className="shrink-0" />
          Draft, under legal review.
        </p>

        {doc.summary.length > 0 && (
          <section aria-label="In short" className="mt-6 rounded-[20px] border border-line bg-panel p-5 sm:p-6">
            <h2 className="text-[13px] font-semibold text-ink-2">In short</h2>
            <ul className="mt-3 space-y-2.5">
              {doc.summary.map((t, i) => (
                <li key={i} className="flex gap-2.5 text-sm leading-relaxed">
                  <Check width={16} height={16} aria-hidden className="mt-[3px] shrink-0 text-up" />
                  <span>{inline(t)}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        <div className="mt-10 space-y-10">
          {doc.sections.map((s) => (
            <section key={s.id} id={s.id} aria-labelledby={`${s.id}-h`} className="scroll-mt-24">
              <h2 id={`${s.id}-h`} className="flex items-baseline gap-3 text-xl font-semibold tracking-[-0.02em]">
                {s.num && <span className="num text-[13px] font-semibold text-ink-3">{s.num.padStart(2, "0")}</span>}
                {s.title}
              </h2>
              <div className="mt-3.5 space-y-3.5 text-[15px] leading-[1.7] text-ink-2">
                <MdBody lines={s.body} />
              </div>
            </section>
          ))}
        </div>
      </article>
    </div>
  );
}

function DocSwitch({ current }: { current: "terms" | "privacy" }) {
  // Each switch instance needs its own pill id: the mobile and desktop copies are both mounted.
  const pill = useId();
  return (
    <nav aria-label="Legal documents" className="inline-flex gap-0.5 rounded-full border border-line bg-glass p-1">
      {(
        [
          ["terms", "/terms", "Terms"],
          ["privacy", "/privacy", "Privacy"],
        ] as const
      ).map(([key, to, label]) => (
        <Link
          key={key}
          to={to}
          aria-current={current === key ? "page" : undefined}
          className={cn(
            "relative flex h-8 items-center rounded-full px-4 text-[13px] font-semibold transition-colors",
            current === key ? "text-void" : "text-ink-2 hover:text-ink",
          )}
        >
          {current === key && <m.span layoutId={pill} className="absolute inset-0 rounded-full bg-ink" />}
          <span className="relative">{label}</span>
        </Link>
      ))}
    </nav>
  );
}
