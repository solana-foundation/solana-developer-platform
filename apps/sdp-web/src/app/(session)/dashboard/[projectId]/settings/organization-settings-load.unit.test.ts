import { beforeEach, describe, expect, it, vi } from "vitest";
import * as sdpApi from "@/lib/sdp-api";
import { PRODUCTION_PROJECT } from "@/test/projects";
import { setPageRequest } from "@/test/request-project";

vi.mock("next/headers", () => import("@/test/next-headers"));
vi.mock("next/navigation", () => import("@/test/next-navigation"));

import {
  loadAlertEmailPreferences,
  loadOrganizationIpAllowlist,
} from "./organization-settings-load";

const fetchMock = vi.spyOn(globalThis, "fetch");

function answer(organization: unknown) {
  fetchMock.mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    const data = url.endsWith("/v1/onboarding/status")
      ? { linked: true, organization: { id: "org_sdp" } }
      : organization;
    return Response.json({ data });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SDP_API_BASE_URL", "https://api.sdp.test");
  setPageRequest(`/dashboard/${PRODUCTION_PROJECT.id}/settings`);
  vi.spyOn(sdpApi, "createOrgSdpApiClient").mockImplementation(async () =>
    sdpApi.createTokenSdpApiClient("test-session-token")
  );
});

describe("loadOrganizationIpAllowlist", () => {
  it("loads the stored allowlist, empty when unrestricted", async () => {
    answer({ settings: {} });

    expect(await loadOrganizationIpAllowlist()).toEqual({
      ok: true,
      organizationId: "org_sdp",
      allowedIps: [],
    });
  });

  it("refuses a response it cannot read rather than showing it as unrestricted", async () => {
    answer({ settings: { allowedIpAddresses: "203.0.113.0/24" } });

    expect((await loadOrganizationIpAllowlist()).ok).toBe(false);
  });
});

describe("loadAlertEmailPreferences", () => {
  it("reads the caller's muted topics, dropping one this dashboard does not know", async () => {
    answer({ mutedTopics: ["custody_policy", "a_newer_topic", "api_keys"] });

    expect(await loadAlertEmailPreferences()).toEqual({
      ok: true,
      mutedTopics: ["api_keys", "custody_policy"],
    });
    const urls = fetchMock.mock.calls.map(([input]) =>
      input instanceof Request ? input.url : String(input)
    );
    expect(urls).toContain("https://api.sdp.test/v1/members/me/alert-emails");
  });

  it("refuses a response it cannot read rather than showing every alert as on", async () => {
    answer({ mutedTopics: "api_keys" });

    expect((await loadAlertEmailPreferences()).ok).toBe(false);
  });
});
