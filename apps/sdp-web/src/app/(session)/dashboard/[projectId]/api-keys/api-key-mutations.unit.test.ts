// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dashboardDataResponse,
  dashboardErrorResponse,
  sentDashboardRequests,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { type ApiKeyAuthoringDraft, createApiKeyAuthoringDraft } from "./api-key-authoring";
import {
  type ApiKeySectionPatch,
  createApiKey,
  revokeApiKey,
  rotateApiKey,
  updateApiKey,
} from "./api-key-mutations";

const ISSUED_KEY = {
  id: "key_new",
  name: "Payouts worker",
  key: "sf_test_issued_secret",
  keyPrefix: "sf_test_issu",
};

/** What each request asked for: its route, method and body. */
function sent(fetchMock: Parameters<typeof sentDashboardRequests>[0]) {
  return sentDashboardRequests(fetchMock).map(({ path, method, body }) => ({ path, method, body }));
}

function draft(overrides: Partial<ApiKeyAuthoringDraft>): ApiKeyAuthoringDraft {
  return {
    ...createApiKeyAuthoringDraft(),
    name: " Payouts worker ",
    grants: ["transfers.execute"],
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createApiKey", () => {
  it("leaves out an empty allowlist and an unset expiry, and answers with the issued key", async () => {
    const fetchMock = stubDashboardFetch(() => dashboardDataResponse(201, { apiKey: ISSUED_KEY }));

    const result = await createApiKey(draft({ allowedIps: "  ", expiresAt: "" }));

    expect(result).toEqual({ ok: true, value: ISSUED_KEY });
    expect(sent(fetchMock)).toEqual([
      {
        path: "/api/dashboard/api-keys",
        method: "POST",
        body: { name: "Payouts worker", grants: ["transfers.execute"], walletScope: "all" },
      },
    ]);
  });

  it("sends a set allowlist and expiry", async () => {
    const fetchMock = stubDashboardFetch(() => dashboardDataResponse(201, { apiKey: ISSUED_KEY }));

    await createApiKey(
      draft({
        allowedIps: "203.0.113.10\n198.51.100.0/24",
        expiresAt: "2027-01-15T10:30:00.000Z",
      })
    );

    expect(sent(fetchMock).map((request) => request.body)).toEqual([
      {
        name: "Payouts worker",
        grants: ["transfers.execute"],
        walletScope: "all",
        expiresAt: "2027-01-15T10:30:00.000Z",
        allowedIps: ["203.0.113.10", "198.51.100.0/24"],
      },
    ]);
  });

  it.each([
    ["a server error", () => dashboardErrorResponse(503, "Service unavailable")],
    ["a success it cannot read", () => dashboardDataResponse(201, { apiKey: { id: "key_new" } })],
  ])("answers %s as an unknown outcome, not a refusal", async (_case, response) => {
    stubDashboardFetch(response);

    const result = await createApiKey(draft({}));

    expect(result).toMatchObject({ ok: false, failure: { kind: "outcomeUnknown" } });
  });
});

describe("updateApiKey", () => {
  it.each<[string, ApiKeySectionPatch, Record<string, unknown>]>([
    [
      "details, clearing a blank expiry and note with null",
      { section: "details", name: " Payouts worker ", expiresAt: "", description: "  " },
      { name: "Payouts worker", expiresAt: null, description: null },
    ],
    [
      "details, with a set expiry and note",
      {
        section: "details",
        name: "Payouts worker",
        expiresAt: "2027-01-15T10:30:00.000Z",
        description: " Settlement batch ",
      },
      {
        name: "Payouts worker",
        expiresAt: "2027-01-15T10:30:00.000Z",
        description: "Settlement batch",
      },
    ],
    [
      "access",
      { section: "access", grants: ["transfers.execute"] },
      { grants: ["transfers.execute"] },
    ],
    [
      "wallets",
      { section: "wallets", walletScope: "selected", selectedWalletIds: ["cwlt_a"] },
      { walletScope: "selected", walletIds: ["cwlt_a"] },
    ],
    [
      "allowed IPs, clearing an emptied list with null",
      { section: "allowedIps", allowedIps: " " },
      { allowedIps: null },
    ],
    [
      "allowed IPs",
      { section: "allowedIps", allowedIps: "203.0.113.10\n198.51.100.0/24" },
      { allowedIps: ["203.0.113.10", "198.51.100.0/24"] },
    ],
  ])("patches only the %s fields", async (_section, patch, body) => {
    const fetchMock = stubDashboardFetch(() => dashboardDataResponse(200, { success: true }));

    const result = await updateApiKey("key/1", patch);

    expect(result).toEqual({ ok: true, value: null });
    expect(sent(fetchMock)).toEqual([
      { path: "/api/dashboard/api-keys/key%2F1", method: "PATCH", body },
    ]);
  });

  it("refuses an unreadable expiry without sending anything", async () => {
    const fetchMock = stubDashboardFetch(() => dashboardDataResponse(200, { success: true }));

    const result = await updateApiKey("key_1", {
      section: "details",
      name: "Payouts worker",
      expiresAt: "not a date",
      description: "",
    });

    expect(result).toEqual({ ok: false, failure: { kind: "invalidExpiration" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("revokeApiKey", () => {
  it("sends the trimmed confirmation and the cancel choice, and counts what was canceled", async () => {
    const fetchMock = stubDashboardFetch(() =>
      dashboardDataResponse(200, {
        recurringPayments: { canceled: ["prp_1", "prp_2"], failed: ["prp_3"] },
      })
    );

    const result = await revokeApiKey({
      keyId: "key_1",
      confirmation: "  Payouts worker ",
      cancelRecurringPayments: true,
    });

    expect(result).toEqual({ ok: true, value: { canceled: 2, failed: 1 } });
    expect(sent(fetchMock)).toEqual([
      {
        path: "/api/dashboard/api-keys/key_1",
        method: "DELETE",
        body: { confirmation: "Payouts worker", cancelRecurringPayments: true },
      },
    ]);
  });
});

describe("rotateApiKey", () => {
  it("posts an empty body to the key's rotate route and answers with the replacement", async () => {
    const fetchMock = stubDashboardFetch(() =>
      dashboardDataResponse(200, {
        apiKey: ISSUED_KEY,
        previousKey: { id: "key/1", revokedAt: "2026-12-09T00:00:00.000Z" },
      })
    );

    const result = await rotateApiKey("key/1");

    expect(result).toEqual({ ok: true, value: ISSUED_KEY });
    expect(sent(fetchMock)).toEqual([
      { path: "/api/dashboard/api-keys/key%2F1/rotate", method: "POST", body: {} },
    ]);
  });
});
