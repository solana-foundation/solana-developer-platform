// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dashboardDataResponse, stubDashboardFetch } from "@/test/dashboard-fetch";
import { EnglishI18n } from "@/test/i18n";
import { SANDBOX_PROJECT } from "@/test/projects";
import { FreshSWRCache } from "@/test/swr";
import { restoreWindowLocation, setWindowPathname } from "@/test/window-location";
import type { ApiKeyListItem } from "./api-keys.data";
import { ApiKeysWorkspace } from "./api-keys-workspace";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const LIST_URL = `/dashboard/${SANDBOX_PROJECT.id}/api-keys`;

function apiKey(
  overrides: Pick<ApiKeyListItem, "id" | "name" | "keyPrefix" | "expiresAt">
): ApiKeyListItem {
  return {
    grants: ["transfers.read"],
    environment: "sandbox",
    status: "active",
    walletScope: "all",
    walletIds: [],
    lastUsedAt: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  };
}

function Providers({ children }: { children: ReactNode }) {
  return (
    <EnglishI18n>
      <FreshSWRCache>{children}</FreshSWRCache>
    </EnglishI18n>
  );
}

function renderList(apiKeys: ApiKeyListItem[]) {
  stubDashboardFetch(() => dashboardDataResponse(200, { apiKeys }));
  render(<ApiKeysWorkspace initialApiKeys={apiKeys} wallets={[]} />, { wrapper: Providers });
}

/** The keys the table lists, by the name each row links with. */
function listedNames(): (string | null)[] {
  return screen.getAllByRole("link").map((link) => link.textContent);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  restoreWindowLocation();
});

describe("ApiKeysWorkspace", () => {
  it("searches names and prefixes without regard to case", async () => {
    setWindowPathname(LIST_URL);
    renderList([
      apiKey({ id: "key_a", name: "Payouts worker", keyPrefix: "sf_aa11", expiresAt: null }),
      apiKey({ id: "key_b", name: "Reporting", keyPrefix: "sf_bb22", expiresAt: null }),
    ]);
    const user = userEvent.setup();
    const search = screen.getByLabelText("Search name or prefix");

    await user.type(search, "SF_BB");
    expect(listedNames()).toEqual(["Reporting"]);

    await user.clear(search);
    await user.type(search, "pAYOUTS");
    expect(listedNames()).toEqual(["Payouts worker"]);
  });

  it("filters on the key's expiry state, seven days out counting as expiring soon", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    setWindowPathname(`${LIST_URL}?expiry=soon`);
    renderList([
      apiKey({
        id: "key_week",
        name: "Weekly payouts",
        keyPrefix: "sf_cc33",
        expiresAt: "2026-12-16T12:00:00.000Z",
      }),
      apiKey({
        id: "key_later",
        name: "Monthly export",
        keyPrefix: "sf_dd44",
        expiresAt: "2026-12-16T12:00:00.001Z",
      }),
      apiKey({
        id: "key_gone",
        name: "Old export",
        keyPrefix: "sf_ee55",
        expiresAt: "2026-12-09T11:59:59.999Z",
      }),
      apiKey({ id: "key_open", name: "Forever", keyPrefix: "sf_ff66", expiresAt: null }),
    ]);

    expect(await screen.findByRole("link", { name: "Weekly payouts" })).toBeTruthy();
    expect(listedNames()).toEqual(["Weekly payouts"]);
  });
});
