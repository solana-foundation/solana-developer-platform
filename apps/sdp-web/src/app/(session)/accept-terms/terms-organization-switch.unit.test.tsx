// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import * as sdpApi from "@/lib/sdp-api";
import * as sdpAuth from "@/lib/sdp-auth";

const mocks = vi.hoisted(() => ({ replace: vi.fn(), setActive: vi.fn(), refresh: vi.fn() }));

vi.mock("next/navigation", async () => ({
  ...(await import("@/test/next-navigation")),
  useRouter: () => ({ replace: mocks.replace, refresh: mocks.refresh }),
}));
vi.mock("next/headers", () => import("@/test/next-headers"));
vi.mock("@clerk/nextjs", () => ({
  useClerk: () => ({ setActive: mocks.setActive }),
  useUser: () => ({
    isLoaded: true,
    user: { organizationMemberships: [{ organization: { id: "org_a" } }] },
  }),
}));

import AcceptTermsPage from "./page";

async function open(organization: string) {
  vi.spyOn(sdpAuth, "getSdpAuth").mockResolvedValue(
    // SAFETY: the page reads only the session's organization.
    { orgId: "org_b" } as Awaited<ReturnType<typeof sdpAuth.getSdpAuth>>
  );
  const owed = vi.spyOn(sdpApi, "requestOrganizationOwingTerms").mockResolvedValue("org_sdp_b");
  render(
    <I18nProvider locale="en" messages={getMessages("en")}>
      {await AcceptTermsPage({ searchParams: Promise.resolve({ organization }) })}
    </I18nProvider>
  );
  return owed;
}

describe("a terms link for another organization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.setActive.mockResolvedValue(undefined);
  });
  afterEach(cleanup);

  it("opens that organization before showing any terms", async () => {
    const owed = await open("org_a");
    await waitFor(() =>
      expect(mocks.setActive).toHaveBeenCalledExactlyOnceWith({ organization: "org_a" })
    );
    expect(owed).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("goes to the dashboard for someone who is not a member of it", async () => {
    await open("org_stranger");
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith("/dashboard"));
    expect(mocks.setActive).not.toHaveBeenCalled();
  });

  it("goes to the dashboard when the switch fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.setActive.mockRejectedValue(new Error("offline"));
    await open("org_a");
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith("/dashboard"));
  });
});
