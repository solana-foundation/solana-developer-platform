import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import GlobalError from "./global-error";

vi.mock("./fonts", () => ({ APP_FONT_VARIABLES: "app-font-variables" }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn(), showReportDialog: vi.fn() }));

function render(error: Error & { digest?: string }) {
  return renderToStaticMarkup(<GlobalError error={error} retry={vi.fn()} />);
}

describe("GlobalError", () => {
  it("draws the dashboard's error card in a document set in the app's faces", () => {
    const markup = render(new Error("boom"));

    expect(markup).toMatch(/<html class="app-font-variables" lang="en"/);
    expect(markup).toContain("This view couldn&#x27;t load");
    expect(markup).toContain('data-variant="default"');
    expect(markup).toContain("Try again");
  });

  it("names the page with the one h1, since no layout above it does", () => {
    expect(render(new Error("boom"))).toMatch(/<h1 class="[^"]*">This view couldn&#x27;t load/);
  });

  it("shows the digest when Next supplies one, and nothing when it doesn't", () => {
    const withDigest = Object.assign(new Error("boom"), { digest: "1234567890" });
    expect(render(withDigest)).toContain("Reference 1234567890");
    expect(render(new Error("boom"))).not.toContain("Reference");
  });

  it("keeps the raw error message out of the page", () => {
    expect(render(new Error("Selected project required"))).not.toContain(
      "Selected project required"
    );
  });
});
