// @vitest-environment jsdom
import { SDP_TERMS } from "@sdp/types/mainnet-access";
import type { OrganizationRole } from "@sdp/types/roles";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import * as dashboardFetchModule from "@/lib/dashboard-fetch";
import * as sdpApi from "@/lib/sdp-api";

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), signOut: vi.fn() }));

vi.mock("next/navigation", async () => ({
  ...(await import("@/test/next-navigation")),
  useRouter: () => ({ refresh: mocks.refresh }),
}));
vi.mock("next/headers", () => import("@/test/next-headers"));
vi.mock("@/flags", () => ({ betaLabel: async () => false }));
vi.mock("@clerk/nextjs", () => ({
  OrganizationSwitcher: () => <button type="button">Switch organization</button>,
  useClerk: () => ({ signOut: mocks.signOut }),
}));

import { TermsAcceptanceScreen } from "./terms-acceptance-screen";

async function renderAs(role: OrganizationRole) {
  vi.spyOn(sdpApi, "requestMemberRole").mockResolvedValue(role);
  vi.spyOn(sdpApi, "requestOrganizationOwingTerms").mockResolvedValue("org_sdp");
  vi.spyOn(sdpApi, "createOrgSdpApiClient").mockResolvedValue({
    request: vi.fn(),
    // SAFETY: the screen reads only the organization, and parses it.
    fetch: async <T,>() => ({ name: "Acme Pay" }) as T,
  });
  render(
    <I18nProvider locale="en" messages={getMessages("en")}>
      {await TermsAcceptanceScreen()}
    </I18nProvider>
  );
}

describe("terms acceptance screen", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it("records an admin's acceptance of the version shown, then renders the page again", async () => {
    const send = vi
      .spyOn(dashboardFetchModule, "dashboardFetch")
      .mockResolvedValue({ ok: true, status: 200, data: {} });
    await renderAs("admin");

    const accept = screen.getByRole("button", { name: /^Accept and continue/ });
    expect(accept).toHaveProperty("disabled", true);
    // jsdom lays nothing out, so the reader already counts as read to its end.
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(accept);

    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledWith("/api/dashboard/organizations/org_sdp/terms-acceptance", {
      method: "POST",
      body: { termsVersion: SDP_TERMS.version, acceptTerms: true },
    });
  });

  it("says why an acceptance failed and stays on the terms", async () => {
    vi.spyOn(dashboardFetchModule, "dashboardFetch").mockResolvedValue({
      ok: false,
      error: "The terms changed",
      status: 409,
      body: null,
    });
    await renderAs("admin");
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /^Accept and continue/ }));

    expect((await screen.findByRole("alert")).textContent).toContain("The terms changed");
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it.each(["member", "viewer"] as const)(
    "sends a %s to an admin, with no way to accept",
    async (role) => {
      await renderAs(role);
      expect(screen.getByText(/Ask an Admin of Acme Pay/)).toBeTruthy();
      expect(screen.queryByRole("checkbox")).toBeNull();
    }
  );

  it("leaves switching organization and signing out as the only ways off it", async () => {
    await renderAs("admin");
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Switch organization",
      "Sign out",
      "Accept and continue",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(mocks.signOut).toHaveBeenCalledWith({ redirectUrl: "/" });
  });
});
