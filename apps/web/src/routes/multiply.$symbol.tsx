import { createFileRoute, redirect } from "@tanstack/react-router";

/** Old URL: markets are picked inside the trade widget now. */
export const Route = createFileRoute("/multiply/$symbol")({
  beforeLoad: ({ params }) => {
    throw redirect({ to: "/", search: { m: params.symbol }, replace: true });
  },
});
