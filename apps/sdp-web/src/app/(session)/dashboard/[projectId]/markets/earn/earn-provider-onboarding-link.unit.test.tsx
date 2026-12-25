// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { EnglishI18n } from "@/test/i18n";
import { EarnProviderOnboardingLink } from "./earn-provider-onboarding-link";

const ONBOARDING_URL = "https://provider.example/onboarding";

function renderLink(url: string) {
  return render(
    <EnglishI18n>
      <EarnProviderOnboardingLink onboarding={{ label: "WisdomTree", url }} />
    </EnglishI18n>
  );
}

/** The issuer's onboarding URL crosses the wire untyped, so the link only renders a safe one. */
describe("EarnProviderOnboardingLink", () => {
  afterEach(cleanup);

  it("links the issuer's onboarding destination in a new tab", () => {
    renderLink(ONBOARDING_URL);
    const link = screen.getByRole("link", { name: "Start onboarding with WisdomTree" });
    expect(link.getAttribute("href")).toBe(ONBOARDING_URL);
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.getAttribute("target")).toBe("_blank");
  });

  it.each([
    "http://provider.example/onboarding",
    "javascript:alert(1)",
    "data:text/html,blocked",
    "https://user:pass@provider.example/onboarding",
    "malformed",
  ])("links no onboarding handoff at %s", (url) => {
    renderLink(url);
    expect(screen.queryByRole("link")).toBeNull();
  });
});
