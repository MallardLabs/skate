import { useRouterState } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { useConnectOpen } from "../../lib/connect";
import { useIntroDone } from "../../lib/intro";
import { hasOnboarded, openOnboarding, useOnboardingOpen } from "../../lib/onboarding";

export { openOnboarding, useOnboardingOpen };

/* The tour's code loads on demand: warmed while a first visit's auto-open is pending, otherwise on openOnboarding(). */
const loadTour = () => import("./OnboardingDialog");
const OnboardingDialog = lazy(loadTour);

/** Pages that never open the tour by themselves. */
const QUIET = new Set(["/terms", "/privacy"]);
/** Pause after the first-load intro before the tour appears. */
const AUTO_OPEN_DELAY_MS = 400;

/** Auto-opens at most once per page load, even if storage is unavailable and the seen flag can't stick. */
let autoOpened = false;

/**
 * The four-step welcome for new users. Opens by itself on a first visit (nothing stored, no wallet connected, the
 * intro finished), or with openOnboarding(). Renders nothing until it's first opened.
 */
export function Onboarding() {
  const open = useOnboardingOpen();
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  useAutoOpen();
  if (!mounted) return null;
  return (
    <Suspense fallback={null}>
      <OnboardingDialog open={open} />
    </Suspense>
  );
}

function useAutoOpen() {
  const introDone = useIntroDone();
  const { status } = useAccount();
  const connectOpen = useConnectOpen();
  const path = useRouterState({ select: (s) => s.location.pathname.replace(/\/+$/, "") || "/" });
  // "disconnected" only: while wagmi is still reconnecting a returning wallet, wait.
  const eligible = introDone && status === "disconnected" && !connectOpen && !QUIET.has(path);

  useEffect(() => {
    if (!eligible || autoOpened || hasOnboarded()) return;
    void loadTour();
    const t = setTimeout(() => {
      if (autoOpened || hasOnboarded()) return;
      autoOpened = true;
      openOnboarding();
    }, AUTO_OPEN_DELAY_MS);
    return () => clearTimeout(t);
  }, [eligible]);
}
