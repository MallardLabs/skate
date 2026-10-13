import { useEffect } from "react";

/** Per-page document title, so tabs and screen-reader page announcements say where you are. */
export function useTitle(title: string) {
  useEffect(() => {
    document.title = `${title} | skate9`;
  }, [title]);
}
