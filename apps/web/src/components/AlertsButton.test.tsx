import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TelegramStillOn } from "./AlertsButton";

// Under the main switch once it's off but the signed unlink didn't go through (B:L-37): the error shows, with a retry.
describe("Telegram still on", () => {
  const render = (confirmed: boolean, error: string | null) =>
    renderToStaticMarkup(<TelegramStillOn confirmed={confirmed} error={error} busy={false} onTurnOff={() => {}} />);

  it("says so, shows why the stop failed and offers Turn off", () => {
    const html = render(true, "Couldn't reach the alerts service.");
    expect(html).toContain("Telegram still on");
    expect(html).toMatch(/role="alert"[^>]*>Couldn(?:&#x27;|')t reach the alerts service\.</);
    expect(html).toMatch(/<button[^>]*>(?:<[^>]+>)*Turn off<\/button>/);
  });

  it("says may be on for a link it couldn't confirm", () => {
    const html = render(false, null);
    expect(html).toContain("Telegram may be on");
    expect(html).not.toContain('role="alert"');
  });
});
