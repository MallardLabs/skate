import { createFileRoute, redirect } from "@tanstack/react-router";

/** Old URL: Positions is now Portfolio. */
export const Route = createFileRoute("/positions")({
  beforeLoad: () => {
    throw redirect({ to: "/portfolio", replace: true });
  },
});
