// @vitest-environment jsdom

import type { Action } from "@sdp/types/actions";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as dashboardWorkspace from "@/contexts/dashboard-workspace-context";
import { resolveDashboardAccess } from "@/lib/dashboard-access";
import { testApiKey, testApiKeyWallet } from "@/test/api-keys";
import {
  dashboardDataResponse,
  dashboardErrorResponse,
  sentDashboardWrites,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { resetDashboardNavigation } from "@/test/dashboard-navigation";
import { DashboardHeaderHost } from "@/test/dashboard-page-title";
import { EnglishI18n } from "@/test/i18n";
import { required } from "@/test/required";
import { stubResizeObserver } from "@/test/resize-observer";
import { FreshSWRCache } from "@/test/swr";
import { restoreWindowLocation, setWindowPathname } from "@/test/window-location";
import { ApiKeyDetailWorkspace } from "./api-key-detail-workspace";
import type { ApiKeyDetail } from "./api-keys.data";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const KEY = testApiKey({});
const TREASURY = testApiKeyWallet("wallet_treasury", "Treasury", 1);
const OFFERED: Action[] = ["transfers.read", "transfers.execute"];

/**
 * Answers the wallets' read, the key's reads with `apiKey`, and a PATCH with `patch`; once a
 * PATCH succeeds the key reads back as `saved`, as the API would store it.
 */
function serveKey(
  apiKey: ApiKeyDetail,
  patch: () => Response | Promise<Response>,
  saved: ApiKeyDetail
) {
  let current = apiKey;
  return stubDashboardFetch(async ({ method, path }) => {
    if (method === "PATCH") {
      const answer = await patch();
      if (answer.ok) current = saved;
      return answer;
    }
    return path === "/api/dashboard/wallets"
      ? Response.json({ data: { wallets: [TREASURY] } })
      : dashboardDataResponse(200, current);
  });
}

const noWrite = () => dashboardErrorResponse(400, "No write expected");

function renderKey(apiKey: ApiKeyDetail) {
  render(
    <ApiKeyDetailWorkspace
      initialKey={apiKey}
      initialWallets={[TREASURY]}
      offeredActions={OFFERED}
    />,
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <EnglishI18n>
          <FreshSWRCache>
            <DashboardHeaderHost>{children}</DashboardHeaderHost>
          </FreshSWRCache>
        </EnglishI18n>
      ),
    }
  );
  return userEvent.setup();
}

const header = () => screen.getByRole("banner");
const button = (name: string) => screen.getByRole("button", { name });
const nameField = () => within(header()).getByRole("textbox", { name: "Name" });
/** Read fresh each time: Edit swaps the section's view for its form, a new element. */
const walletsSection = () =>
  required(screen.getByRole("heading", { name: "Wallets" }).closest("section"));

async function setExpiryHour(user: ReturnType<typeof userEvent.setup>, hour: string) {
  await user.click(screen.getByLabelText("Expiration (optional)"));
  await user.click(await screen.findByRole("combobox", { name: "Time Hours" }));
  await user.click(await screen.findByRole("option", { name: hour }));
  await user.click(button("Done"));
}

function switchTab(search: string) {
  setWindowPathname(`/${search}`);
  act(() => {
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
}

beforeEach(() => {
  resetDashboardNavigation();
  stubResizeObserver();
  vi.mocked(vi.spyOn(dashboardWorkspace, "useDashboardWorkspace"), {
    partial: true,
  }).mockImplementation(() => ({ dashboardAccess: resolveDashboardAccess("admin") }));
});

afterEach(() => {
  cleanup();
  restoreWindowLocation();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("ApiKeyDetailWorkspace in-place editing", () => {
  it("renames the key from the title's pencil, sending only the trimmed name", async () => {
    const success = vi.spyOn(toast, "success");
    const fetchMock = serveKey(
      KEY,
      () => dashboardDataResponse(200, { success: true }),
      testApiKey({ name: "Settlement worker" })
    );
    const user = renderKey(KEY);

    await user.click(button("Rename key"));
    expect(nameField()).toHaveProperty("value", "Payouts worker");
    await user.clear(nameField());
    await user.type(nameField(), " Settlement worker {Enter}");

    await waitFor(() => expect(within(header()).queryByRole("textbox")).toBeNull());
    expect(within(header()).getByRole("heading", { name: "Settlement worker" })).toBeTruthy();
    expect(sentDashboardWrites(fetchMock)).toEqual([
      {
        path: "/api/dashboard/api-keys/key_1",
        method: "PATCH",
        idempotencyKey: expect.any(String),
        body: { name: "Settlement worker" },
      },
    ]);
    expect(success).toHaveBeenCalledExactlyOnceWith(
      'API key "Settlement worker" updated.',
      expect.anything()
    );
  });

  it("hides the status while renaming, and Escape drops the entry without a write", async () => {
    const fetchMock = serveKey(KEY, noWrite, KEY);
    const user = renderKey(KEY);

    await user.click(button("Rename key"));
    await user.type(nameField(), " v2");
    expect(within(header()).queryByText("Active")).toBeNull();
    await user.keyboard("{Escape}");

    expect(within(header()).queryByRole("textbox")).toBeNull();
    expect(within(header()).getByRole("heading", { name: "Payouts worker" })).toBeTruthy();
    expect(within(header()).getByText("Active")).toBeTruthy();
    expect(sentDashboardWrites(fetchMock)).toEqual([]);
  });

  it("clears the expiry from its pencil, sending only the expiry", async () => {
    const dated = testApiKey({ expiresAt: "2027-01-15T10:30:00.000Z" });
    const fetchMock = serveKey(
      dated,
      () => dashboardDataResponse(200, { success: true }),
      testApiKey({ expiresAt: null })
    );
    const user = renderKey(dated);
    expect(screen.queryByText("No expiry")).toBeNull();

    await user.click(button("Change expiry"));
    await user.click(screen.getByLabelText("Expiration (optional)"));
    await user.click(await screen.findByRole("button", { name: "Clear" }));
    await user.click(button("Save"));

    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
    expect(screen.getByText("No expiry")).toBeTruthy();
    expect(sentDashboardWrites(fetchMock).map(({ method, body }) => ({ method, body }))).toEqual([
      { method: "PATCH", body: { expiresAt: null } },
    ]);
  });

  it("preserves the full instant in the second hour of a DST fold when unchanged", async () => {
    vi.stubEnv("TZ", "America/Toronto");
    const expiresAt = "2026-11-01T06:30:45.123Z";
    const dated = testApiKey({ expiresAt });
    const fetchMock = serveKey(dated, () => dashboardDataResponse(200, { success: true }), dated);
    const user = renderKey(dated);

    await user.click(button("Change expiry"));
    await user.click(screen.getByLabelText("Expiration (optional)"));
    await user.click(button("Done"));
    await user.click(button("Save"));

    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
    expect(sentDashboardWrites(fetchMock).map(({ body }) => body)).toEqual([{ expiresAt }]);
  });

  it("rejects a DST gap and sends the corrected local expiry in UTC", async () => {
    vi.stubEnv("TZ", "America/Toronto");
    const dated = testApiKey({ expiresAt: "2026-03-08T06:30:45.123Z" });
    const expiresAt = "2026-03-08T07:30:00.000Z";
    const fetchMock = serveKey(
      dated,
      () => dashboardDataResponse(200, { success: true }),
      testApiKey({ expiresAt })
    );
    const user = renderKey(dated);

    await user.click(button("Change expiry"));
    await setExpiryHour(user, "02");
    await user.click(button("Save"));
    expect(screen.getByRole("alert").textContent).toBe("Invalid expiration date.");
    expect(sentDashboardWrites(fetchMock)).toEqual([]);

    await setExpiryHour(user, "03");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(button("Save"));

    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
    expect(sentDashboardWrites(fetchMock).map(({ body }) => body)).toEqual([{ expiresAt }]);
  });

  it("opens the access picker from its Edit, holding the other edits until Cancel", async () => {
    const fetchMock = serveKey(KEY, noWrite, KEY);
    const user = renderKey(KEY);

    await user.click(button("Edit"));

    expect(screen.getByRole("checkbox", { name: "Execute on Transfers" })).toBeTruthy();
    expect(button("Rename key")).toHaveProperty("disabled", true);
    expect(button("Change expiry")).toHaveProperty("disabled", true);

    await user.click(button("Cancel"));

    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByRole("list", { name: "What this key may do" })).toBeTruthy();
    expect(button("Rename key")).toHaveProperty("disabled", false);
    expect(button("Change expiry")).toHaveProperty("disabled", false);
    expect(sentDashboardWrites(fetchMock)).toEqual([]);
  });

  it("ends a section's edit when its tab is left", async () => {
    serveKey(KEY, noWrite, KEY);
    const user = renderKey(KEY);

    await user.click(button("Edit"));
    switchTab("?tab=configuration");
    switchTab("");

    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(button("Rename key")).toHaveProperty("disabled", false);
  });

  it("keeps a refused save open, with the entry and the API's reason", async () => {
    serveKey(KEY, () => dashboardErrorResponse(400, "Name is already in use"), KEY);
    const user = renderKey(KEY);

    await user.click(button("Rename key"));
    await user.clear(nameField());
    await user.type(nameField(), "Settlement worker");
    await user.click(within(header()).getByRole("button", { name: "Save" }));

    expect((await within(header()).findByRole("alert")).textContent).toBe(
      "API key could not be saved: Name is already in use"
    );
    expect(nameField()).toHaveProperty("value", "Settlement worker");
    expect(button("Change expiry")).toHaveProperty("disabled", true);
  });

  it("offers no pencil or Edit on a revoked key", () => {
    const revoked = testApiKey({ status: "revoked" });
    serveKey(revoked, noWrite, revoked);
    renderKey(revoked);

    expect(screen.getByRole("list", { name: "What this key may do" })).toBeTruthy();
    expect(within(header()).getByText("Revoked")).toBeTruthy();
    for (const name of ["Rename key", "Change expiry", "Edit"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });

  it("distinguishes wallet scope from signing grants and key limits from organization rules", () => {
    const key = testApiKey({ grants: ["transfers.read"], walletScope: "all", allowedIps: null });
    serveKey(key, noWrite, key);
    renderKey(key);
    switchTab("?tab=configuration");

    expect(within(walletsSection()).getByText(/If this key has signing permissions/)).toBeTruthy();
    expect(screen.getByText("No additional IP restrictions on this key")).toBeTruthy();
  });

  it("saves Selected wallets with none picked once the last wallet is unticked", async () => {
    const restricted = testApiKey({ walletScope: "selected", walletIds: [TREASURY.id] });
    const fetchMock = serveKey(
      restricted,
      () => dashboardDataResponse(200, { success: true }),
      testApiKey({ walletScope: "selected", walletIds: [] })
    );
    const user = renderKey(restricted);
    switchTab("?tab=configuration");

    await user.click(within(walletsSection()).getByRole("button", { name: "Edit" }));
    await user.click(within(walletsSection()).getByRole("checkbox", { name: "Select Treasury" }));
    expect(
      within(walletsSection()).getByText("No wallet picked. This key signs with no wallet.")
    ).toBeTruthy();
    await user.click(button("Save"));

    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
    expect(within(walletsSection()).getByText("This key signs with no wallet.")).toBeTruthy();
    expect(sentDashboardWrites(fetchMock).map(({ body }) => body)).toEqual([
      { walletScope: "selected", walletIds: [] },
    ]);
  });

  it("saves No wallets for a key that lists a wallet as Selected with no wallet ids", async () => {
    const restricted = testApiKey({ walletScope: "selected", walletIds: [TREASURY.id] });
    const fetchMock = serveKey(
      restricted,
      () => dashboardDataResponse(200, { success: true }),
      testApiKey({ walletScope: "selected", walletIds: [] })
    );
    const user = renderKey(restricted);
    switchTab("?tab=configuration");

    await user.click(within(walletsSection()).getByRole("button", { name: "Edit" }));
    await user.click(within(walletsSection()).getByRole("radio", { name: /^No wallets/ }));
    await user.click(button("Save"));

    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
    expect(within(walletsSection()).getByText("This key signs with no wallet.")).toBeTruthy();
    expect(sentDashboardWrites(fetchMock).map(({ body }) => body)).toEqual([
      { walletScope: "selected", walletIds: [] },
    ]);
  });
});

describe("ApiKeyDetailWorkspace key actions while a section saves", () => {
  it.each([
    ["lands", () => dashboardDataResponse(200, { success: true })],
    ["is refused", () => dashboardErrorResponse(400, "Grants are not allowed")],
  ])(
    "holds Rotate while an Access save is pending, and frees it once the save %s",
    async (_, answer) => {
      const pending = Promise.withResolvers<Response>();
      const fetchMock = serveKey(KEY, () => pending.promise, testApiKey({ grants: OFFERED }));
      const user = renderKey(KEY);

      await user.click(button("Edit"));
      await user.click(screen.getByRole("checkbox", { name: "Execute on Transfers" }));
      await user.click(button("Save"));
      await waitFor(() => expect(sentDashboardWrites(fetchMock)).toHaveLength(1));

      expect(button("Rotate key")).toHaveProperty("disabled", true);
      await user.click(button("Rotate key"));
      expect(screen.queryByRole("dialog")).toBeNull();

      pending.resolve(answer());
      await waitFor(() => expect(button("Rotate key")).toHaveProperty("disabled", false));
      await user.click(button("Rotate key"));
      expect(screen.getByRole("dialog", { name: "Rotate Payouts worker?" })).toBeTruthy();
    }
  );

  it("holds Revoke while a Wallets save is pending, and frees it once the save lands", async () => {
    const pending = Promise.withResolvers<Response>();
    const fetchMock = serveKey(KEY, () => pending.promise, KEY);
    const user = renderKey(KEY);
    switchTab("?tab=configuration");

    await user.click(within(walletsSection()).getByRole("button", { name: "Edit" }));
    await user.click(button("Save"));
    await waitFor(() => expect(sentDashboardWrites(fetchMock)).toHaveLength(1));

    expect(button("Revoke key…")).toHaveProperty("disabled", true);
    await user.click(button("Revoke key…"));
    expect(screen.queryByRole("dialog")).toBeNull();

    pending.resolve(dashboardDataResponse(200, { success: true }));
    await waitFor(() => expect(button("Revoke key…")).toHaveProperty("disabled", false));
  });
});
