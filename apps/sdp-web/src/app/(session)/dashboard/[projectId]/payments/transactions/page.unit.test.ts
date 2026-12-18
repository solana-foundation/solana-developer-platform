import { beforeEach, describe, expect, it, vi } from "vitest";
import { nextNavigationMock, resetDashboardNavigation } from "@/test/dashboard-navigation";
import LegacyTransactionsPage from "./page";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/lib/sdp-api", () => ({ requestProjectHref: async (path: string) => path }));

/** Where the legacy Transactions link lands: the URL the page redirected to. */
async function destination(params: Record<string, string>): Promise<string> {
  await expect(LegacyTransactionsPage({ searchParams: Promise.resolve(params) })).rejects.toThrow(
    "NEXT_REDIRECT"
  );
  const [url] = nextNavigationMock.redirect.mock.lastCall ?? [];
  if (url === undefined) throw new Error("The page did not redirect.");
  return url;
}

beforeEach(() => {
  resetDashboardNavigation();
});

describe("LegacyTransactionsPage", () => {
  // The old list showed every module unless its link named one.
  it("keeps a link with no module across every module", async () => {
    await expect(destination({ token: "trackedMint" })).resolves.toBe(
      "/dashboard/activity?token=trackedMint"
    );
  });

  it("keeps another module's link on All activity", async () => {
    await expect(destination({ module: "issuance" })).resolves.toBe(
      "/dashboard/activity?module=issuance"
    );
  });

  it("opens Payments' Activity tab for a link scoped to Payments", async () => {
    const href = new URL(
      await destination({ module: "payments", token: "trackedMint" }),
      "http://localhost"
    );
    expect(href.pathname).toBe("/dashboard/payments");
    expect(href.searchParams.get("token")).toBe("trackedMint");
    expect(href.searchParams.get("module")).toBeNull();
  });
});
