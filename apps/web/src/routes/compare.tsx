import { createFileRoute, redirect } from "@tanstack/react-router";

/** Old URL: the perp comparison now lives beside the trade widget. */
export const Route = createFileRoute("/compare")({
  beforeLoad: () => {
    throw redirect({ to: "/", replace: true });
  },
});
