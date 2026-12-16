// @vitest-environment jsdom
import type { ProviderPolicyCheck } from "@sdp/types/custody";
import { cleanup, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { ProviderPolicyCallout } from "./provider-policy-callout";

function view(
  check: ProviderPolicyCheck | undefined,
  scope: "connection" | "wallet" = "connection"
) {
  return (
    <I18nProvider locale="en" messages={getMessages("en")}>
      <ProviderPolicyCallout check={check} provider="fireblocks" scope={scope} />
    </I18nProvider>
  );
}
describe("provider policy advisory", () => {
  afterEach(cleanup);
  it("shows a missing-policy warning without disabling wallet actions", () => {
    render(view({ status: "missing", reason: "no_policy", checkedAt: null }));
    expect(screen.getByText("No provider policy detected")).toBeTruthy();
    expect(screen.getByText(/At least one connected wallet/)).toBeTruthy();
    expect(screen.getByText(/checks the active policy before submitting/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
  it("distinguishes Privy direct-signing limits from the periodic observation", () => {
    render(
      <I18nProvider locale="en" messages={getMessages("en")}>
        <ProviderPolicyCallout
          check={{ status: "present", reason: "policy_detected", checkedAt: null }}
          provider="privy"
          scope="wallet"
        />
      </I18nProvider>
    );
    expect(screen.getByText(/before each signature/)).toBeTruthy();
    expect(screen.queryByText(/Signing is not blocked/)).toBeNull();
  });
  it("scopes the missing-policy copy to the wallet it warns about", () => {
    render(view({ status: "missing", reason: "no_policy", checkedAt: null }, "wallet"));
    expect(screen.getByText(/signing for this wallet on its own/)).toBeTruthy();
    expect(screen.queryByText(/At least one connected wallet/)).toBeNull();
  });
  it("distinguishes denied reads from confirmed absence", () => {
    render(view({ status: "unknown", reason: "access_denied", checkedAt: null }));
    expect(screen.getByText("Provider policy not verified")).toBeTruthy();
    expect(screen.getByText(/not allowed to read policies/)).toBeTruthy();
    expect(screen.queryByText("No provider policy detected")).toBeNull();
  });
  it("does not describe a detected policy as secure and renders server markup", () => {
    const html = renderToStaticMarkup(
      view({ status: "present", reason: "policy_detected", checkedAt: "2026-11-12T12:00:00.000Z" })
    );
    expect(html).toContain("Provider policy detected");
    expect(html).toContain("does not assess how restrictive");
    expect(html).toContain("Last checked");
  });
  it.each([
    ["provider_unavailable", /could not reach Fireblocks/, true],
    ["unsupported_response", /cannot interpret/, false],
    ["not_checked", /has not checked/, false],
    ["stale", /more than two hours old/, false],
    ["credential_changed", /credential changed/, false],
  ] as const)("says one thing for an unknown %s observation", (reason, body, retries) => {
    render(view({ status: "unknown", reason, checkedAt: null }));
    expect(screen.getByText("Provider policy not verified")).toBeTruthy();
    expect(screen.getByText(body)).toBeTruthy();
    // The next hourly check is named only where it can change the result on its own.
    expect(screen.queryByText(/within the hour/) !== null).toBe(retries);
  });
  it("omits the advisory where there is no BYOK observation", () => {
    expect(renderToStaticMarkup(view(undefined))).toBe("");
  });
});
