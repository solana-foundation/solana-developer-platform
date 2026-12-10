// @vitest-environment jsdom

import * as clerkSdk from "@clerk/nextjs";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dashboardDataResponse,
  dashboardErrorResponse,
  sentDashboardRequests,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { SANDBOX_PROJECT } from "@/test/projects";
import { FreshSWRCache } from "@/test/swr";
import { useEarnDepositConsent } from "./use-earn-deposit-consent";

const workspace = vi.hoisted(
  (): { selectedProjectId: string; projects: { id: string; organizationId: string }[] } => ({
    selectedProjectId: "prj_test_sandbox",
    projects: [],
  })
);
vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useOptionalDashboardWorkspace: () => workspace,
}));

const COUNTRY_PATH = `/api/dashboard/organizations/${SANDBOX_PROJECT.organizationId}/mainnet-access`;

/** Clerk's organization as the hook reads it: whether it loaded, and its name. */
function stubOrganization(organization: { name: string } | null, isLoaded = true) {
  vi.mocked(vi.spyOn(clerkSdk, "useOrganization"), { partial: true, deep: true }).mockReturnValue({
    isLoaded,
    organization,
  });
}

beforeEach(() => {
  workspace.projects = [SANDBOX_PROJECT];
  stubOrganization({ name: "Acme" });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useEarnDepositConsent", () => {
  it("names the organization and the country it gave SDP, as the sentence reads it", async () => {
    const fetchMock = stubDashboardFetch(() =>
      dashboardDataResponse(200, { countryCode: "US", status: "approved" })
    );
    const { result } = renderHook(useEarnDepositConsent, { wrapper: FreshSWRCache });
    expect(result.current).toEqual({ status: "loading" });
    await waitFor(() =>
      expect(result.current).toEqual({
        status: "ready",
        organization: "Acme",
        country: "the United States",
      })
    );
    expect(sentDashboardRequests(fetchMock).map(({ path }) => path)).toEqual([COUNTRY_PATH]);
  });

  it("holds until Clerk loads the organization", () => {
    stubDashboardFetch(() => dashboardDataResponse(200, { countryCode: "FR" }));
    stubOrganization(null, false);
    const { result } = renderHook(useEarnDepositConsent, { wrapper: FreshSWRCache });
    expect(result.current).toEqual({ status: "loading" });
  });

  it.each([
    ["no country on record", () => dashboardDataResponse(200, { countryCode: null })],
    ["a failed read", () => dashboardErrorResponse(503, "unavailable")],
    ["an unknown country code", () => dashboardDataResponse(200, { countryCode: "ZZ" })],
  ])("leaves the country to the line's general words after %s", async (_, answer) => {
    stubDashboardFetch(answer);
    const { result } = renderHook(useEarnDepositConsent, { wrapper: FreshSWRCache });
    await waitFor(() =>
      expect(result.current).toEqual({ status: "ready", organization: "Acme", country: undefined })
    );
  });

  it("reads nothing for a project it can't place in an organization", () => {
    const fetchMock = stubDashboardFetch(() => dashboardDataResponse(200, { countryCode: "US" }));
    workspace.projects = [];
    const { result } = renderHook(useEarnDepositConsent, { wrapper: FreshSWRCache });
    expect(result.current).toEqual({ status: "ready", organization: "Acme", country: undefined });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
