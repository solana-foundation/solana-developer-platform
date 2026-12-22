// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dashboardDataResponse,
  sentDashboardRequests,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { resetDashboardNavigation, setDashboardUrl } from "@/test/dashboard-navigation";
import { EnglishI18n } from "@/test/i18n";
import { stubMatchMedia } from "@/test/media-queries";
import { FreshSWRCache } from "@/test/swr";
import { restoreWindowLocation, setWindowPathname } from "@/test/window-location";
import { PaymentsActivityPanel } from "./payments-activity-panel";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/lib/use-solana-cluster", () => ({ useSolanaCluster: () => "devnet" }));

const PAYMENTS_PATH = "/dashboard/prj_test_sandbox/payments";

function renderPanel() {
  return render(
    <FreshSWRCache>
      <EnglishI18n>
        <PaymentsActivityPanel
          options={{
            modules: ["payments"],
            paymentKinds: ["pay", "deposit", "batch_pay"],
            issuedTokensByMint: {},
            wallets: [],
            counterparties: [],
          }}
        />
      </EnglishI18n>
    </FreshSWRCache>
  );
}

beforeEach(() => {
  resetDashboardNavigation();
  stubMatchMedia();
});

afterEach(() => {
  cleanup();
  restoreWindowLocation();
  vi.unstubAllGlobals();
});

describe("PaymentsActivityPanel", () => {
  it("reads Payments' rows with the URL's filters, whatever module the link names", async () => {
    const url = `${PAYMENTS_PATH}?tab=activity&module=earn&scope=customers&cursor=old&status=failed`;
    setDashboardUrl(url, { projectId: "prj_test_sandbox" });
    setWindowPathname(url);
    const fetchMock = stubDashboardFetch(() =>
      dashboardDataResponse(200, { transactions: [], nextCursor: null })
    );
    renderPanel();

    await waitFor(() => expect(sentDashboardRequests(fetchMock)).not.toHaveLength(0));
    const read = new URL(sentDashboardRequests(fetchMock)[0]?.path ?? "", "https://dashboard.test");
    expect(read.pathname).toBe("/api/dashboard/payments/transactions");
    expect(read.searchParams.get("module")).toBe("payments");
    expect(read.searchParams.has("cursor")).toBe(false);
    expect(read.searchParams.get("scope")).toBe("organization");
    expect(read.searchParams.get("status")).toBe("failed");
    expect(await screen.findByText("No transactions found")).toBeDefined();
    expect(screen.getByRole("link", { name: "View all activity" }).getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/activity"
    );
  });

  it.each([
    ["kind=batch_pay", "batch_pay"],
    ["module=earn&kind=withdraw", null],
  ])(
    "keeps a Payments kind the link names and drops another module's (%s)",
    async (query, kind) => {
      const url = `${PAYMENTS_PATH}?tab=activity&${query}`;
      setDashboardUrl(url, { projectId: "prj_test_sandbox" });
      setWindowPathname(url);
      const fetchMock = stubDashboardFetch(() =>
        dashboardDataResponse(200, { transactions: [], nextCursor: null })
      );
      renderPanel();

      await waitFor(() => expect(sentDashboardRequests(fetchMock)).not.toHaveLength(0));
      const read = new URL(
        sentDashboardRequests(fetchMock)[0]?.path ?? "",
        "https://dashboard.test"
      );
      expect(read.searchParams.get("module")).toBe("payments");
      expect(read.searchParams.get("kind")).toBe(kind);
    }
  );
});
