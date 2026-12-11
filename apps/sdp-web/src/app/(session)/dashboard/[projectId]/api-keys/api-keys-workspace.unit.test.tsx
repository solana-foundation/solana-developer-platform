// @vitest-environment jsdom
import type { OrganizationRole } from "@sdp/types/roles";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardUrlStateProvider } from "@/lib/dashboard-url-state";
import { testApiKey } from "@/test/api-keys";
import { stubClerkSession } from "@/test/clerk";
import { dashboardDataResponse, stubDashboardFetch } from "@/test/dashboard-fetch";
import { resetDashboardNavigation, setDashboardUrl } from "@/test/dashboard-navigation";
import { EnglishI18n } from "@/test/i18n";
import { stubMatchMedia } from "@/test/media-queries";
import { SANDBOX_PROJECT } from "@/test/projects";
import { FreshSWRCache } from "@/test/swr";
import { walletsWorkspace } from "@/test/wallets";
import { restoreWindowLocation, setWindowPathname } from "@/test/window-location";
import type { ApiKeyListItem } from "./api-keys.data";
import { ApiKeysWorkspace } from "./api-keys-workspace";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const LIST_URL = `/dashboard/${SANDBOX_PROJECT.id}/api-keys`;

function Providers({ children }: { children: ReactNode }) {
  return (
    <EnglishI18n>
      <FreshSWRCache>{children}</FreshSWRCache>
    </EnglishI18n>
  );
}

function renderList(apiKeys: ApiKeyListItem[]) {
  stubDashboardFetch(({ path }) =>
    dashboardDataResponse(200, path === "/api/dashboard/wallets" ? { wallets: [] } : { apiKeys })
  );
  render(<ApiKeysWorkspace initialApiKeys={apiKeys} initialWallets={[]} />, {
    wrapper: Providers,
  });
}

function renderEmptyList(role: OrganizationRole) {
  stubDashboardFetch(({ path }) =>
    dashboardDataResponse(
      200,
      path === "/api/dashboard/wallets" ? { wallets: [] } : { apiKeys: [] }
    )
  );
  render(<ApiKeysWorkspace initialApiKeys={[]} initialWallets={[]} />, {
    wrapper: walletsWorkspace(role),
  });
}

/** The keys the table lists, by the name each row links with. */
function listedNames(): (string | null)[] {
  return screen.getAllByRole("link").map((link) => link.textContent);
}

beforeEach(() => {
  stubMatchMedia();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  restoreWindowLocation();
  resetDashboardNavigation();
});

describe("ApiKeysWorkspace", () => {
  it("searches names and prefixes without regard to case", async () => {
    setWindowPathname(LIST_URL);
    renderList([
      testApiKey({ id: "key_a", name: "Payouts worker", keyPrefix: "sf_aa11", expiresAt: null }),
      testApiKey({ id: "key_b", name: "Reporting", keyPrefix: "sf_bb22", expiresAt: null }),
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
      testApiKey({
        id: "key_week",
        name: "Weekly payouts",
        keyPrefix: "sf_cc33",
        expiresAt: "2026-12-16T12:00:00.000Z",
      }),
      testApiKey({
        id: "key_later",
        name: "Monthly export",
        keyPrefix: "sf_dd44",
        expiresAt: "2026-12-16T12:00:00.001Z",
      }),
      testApiKey({
        id: "key_gone",
        name: "Old export",
        keyPrefix: "sf_ee55",
        expiresAt: "2026-12-09T11:59:59.999Z",
      }),
      testApiKey({ id: "key_open", name: "Forever", keyPrefix: "sf_ff66", expiresAt: null }),
    ]);

    expect(await screen.findByRole("link", { name: "Weekly payouts" })).toBeTruthy();
    expect(listedNames()).toEqual(["Weekly payouts"]);
  });

  it("waits for the clock before filtering on expiry, rather than matching no key", () => {
    setDashboardUrl(`${LIST_URL}?expiry=soon`, {});
    const markup = renderToStaticMarkup(
      <Providers>
        <DashboardUrlStateProvider>
          <ApiKeysWorkspace
            initialApiKeys={[testApiKey({ expiresAt: "2026-12-16T12:00:00.000Z" })]}
            initialWallets={[]}
          />
        </DashboardUrlStateProvider>
      </Providers>
    );

    expect(markup).toContain('aria-busy="true"');
    expect(markup).not.toContain("No keys match");
  });

  it("offers an admin its own Create key on an empty list", async () => {
    stubClerkSession();
    renderEmptyList("admin");

    const create = await screen.findByRole("link", { name: "Create key" });
    expect(create.getAttribute("href")).toBe(`${LIST_URL}/new`);
  });

  it("tells a member who cannot manage keys that the empty list is read-only", async () => {
    stubClerkSession();
    renderEmptyList("member");

    expect(
      await screen.findByText(
        "You have read-only access. Ask a teammate who can make changes to add the first one."
      )
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Create key" })).toBeNull();
  });
});
