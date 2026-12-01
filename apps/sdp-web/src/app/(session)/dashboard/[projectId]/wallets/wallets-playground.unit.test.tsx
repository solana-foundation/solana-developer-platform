// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { Suspense } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardReadSeeds } from "@/lib/dashboard-read-seed";
import { seedDashboardRead } from "@/lib/seed-dashboard-read";
import { stubClerkSession } from "@/test/clerk";
import {
  dashboardDataResponse,
  dashboardErrorResponse,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { resetDashboardNavigation, setDashboardUrl } from "@/test/dashboard-navigation";
import { SANDBOX_PROJECT } from "@/test/projects";
import { refreshFailedLine } from "@/test/read-status";
import { refocusAfterThrottle } from "@/test/swr";
import { type ListedWallet, listedWallet, walletsWorkspace } from "@/test/wallets";
import { custodyQueryKeys } from "./custody-query-key";
import { WalletsPlayground } from "./wallets-playground";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const SETTLEMENT = listedWallet({ walletId: "fb_wallet" });

let answerList: () => Response;

/** Mounts the Playground with the wallet list seeded as the page seeds it, or with no seed. */
async function mount(seeded: ListedWallet[] | null) {
  const seeds =
    seeded === null ? [] : [seedDashboardRead(custodyQueryKeys.wallets(), Promise.resolve(seeded))];
  await act(async () => {
    render(
      <DashboardReadSeeds seeds={seeds}>
        <Suspense fallback={null}>
          <WalletsPlayground connectedProviders={[]} configsError={null} />
        </Suspense>
      </DashboardReadSeeds>,
      { wrapper: walletsWorkspace("admin") }
    );
  });
}

/** The example answer of the list endpoint the Playground opens on, built from the wallets read. */
function exampleResponse(): string | null {
  return screen.getByTestId("api-playground-code").textContent;
}

beforeEach(() => {
  stubClerkSession();
  resetDashboardNavigation();
  setDashboardUrl(`/dashboard/${SANDBOX_PROJECT.id}/wallets?tab=playground`, {});
  answerList = () => dashboardDataResponse(200, { wallets: [SETTLEMENT] });
  stubDashboardFetch(() => answerList());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("WalletsPlayground wallet list", () => {
  it("says nothing over a current list, and keeps its wallets through a failed refresh", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-30T12:00:00.000Z"));
    await mount([SETTLEMENT]);
    expect(exampleResponse()).toContain("fb_wallet");
    expect(screen.queryByText(refreshFailedLine())).toBeNull();

    answerList = () => dashboardErrorResponse(503, "Upstream timed out");
    now.mockReturnValue(Date.parse("2026-12-01T12:00:00.000Z"));
    refocusAfterThrottle();

    expect(await screen.findByText(refreshFailedLine("Nov 30, 2026"))).toBeTruthy();
    expect(screen.queryByText("Upstream timed out")).toBeNull();
    expect(exampleResponse()).toContain("fb_wallet");
  });

  it("names the error when the list has never been read", async () => {
    answerList = () => dashboardErrorResponse(503, "Upstream timed out");
    await mount(null);
    expect(await screen.findByText("Upstream timed out")).toBeTruthy();
  });
});
