// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dashboardDataResponse,
  dashboardErrorResponse,
  sentDashboardRequests,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { translateEnglish as t } from "@/test/i18n";
import { type ApiKeyAuthoringDraft, createApiKeyAuthoringDraft } from "./api-key-authoring";
import { createApiKey, revokeApiKey, rotateApiKey, updateApiKey } from "./api-key-mutations";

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

    const result = await createApiKey(draft({ allowedIps: "  ", expiresAt: "" }), t);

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
      }),
      t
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
});

describe("updateApiKey", () => {
  it.each([
    [false, { name: "Payouts worker", expiresAt: null, allowedIps: null, walletScope: "all" }],
    [
      true,
      {
        name: "Payouts worker",
        expiresAt: null,
        allowedIps: null,
        walletScope: "all",
        grants: ["transfers.execute"],
      },
    ],
  ])(
    "clears an emptied expiry and allowlist with null, and sends grants only once touched (%s)",
    async (grantsTouched, body) => {
      const fetchMock = stubDashboardFetch(() => dashboardDataResponse(200, { success: true }));

      const result = await updateApiKey(
        "key/1",
        draft({ allowedIps: "", expiresAt: "" }),
        grantsTouched,
        t
      );

      expect(result).toEqual({ ok: true, value: null });
      expect(sent(fetchMock)).toEqual([
        { path: "/api/dashboard/api-keys/key%2F1", method: "PATCH", body },
      ]);
    }
  );
});

describe("revokeApiKey", () => {
  it("refuses a confirmation that is not the key's name without sending anything", async () => {
    const fetchMock = stubDashboardFetch(() =>
      dashboardDataResponse(200, { recurringPayments: null })
    );

    const result = await revokeApiKey(
      {
        keyId: "key_1",
        keyName: "Payouts worker",
        confirmation: "Payouts",
        cancelRecurringPayments: false,
      },
      t
    );

    expect(result).toEqual({ ok: false, error: "Confirmation did not match the key name." });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the trimmed confirmation and the cancel choice, and reports what was canceled", async () => {
    const fetchMock = stubDashboardFetch(() =>
      dashboardDataResponse(200, {
        recurringPayments: { canceled: ["prp_1", "prp_2"], failed: ["prp_3"] },
      })
    );

    const result = await revokeApiKey(
      {
        keyId: "key_1",
        keyName: "Payouts worker",
        confirmation: "  Payouts worker ",
        cancelRecurringPayments: true,
      },
      t
    );

    expect(result).toEqual({
      ok: true,
      value:
        'API key "Payouts worker" has been deactivated. Recurring payments canceled: 2. Not canceled: 1.',
    });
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

  it("answers with the API's own message when the API refuses", async () => {
    stubDashboardFetch(() =>
      dashboardErrorResponse(409, "This key was already rotated. Revoke it and create a new one.")
    );

    expect(await rotateApiKey("key_1")).toEqual({
      ok: false,
      error: "This key was already rotated. Revoke it and create a new one.",
    });
  });
});
