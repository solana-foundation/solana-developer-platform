import { describe, expect, it, vi } from "vitest";
import LegacyTransactionsPage from "./page";

vi.mock("@/lib/sdp-api", () => ({ requestProjectHref: async (path: string) => path }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
}));

/** Where the legacy Transactions link lands, read from the redirect it throws. */
async function destination(params: Record<string, string>): Promise<string> {
  try {
    await LegacyTransactionsPage({ searchParams: Promise.resolve(params) });
  } catch (error) {
    return String((error as Error).message).replace(/^redirect:/, "");
  }
  throw new Error("The page did not redirect.");
}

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
    const href = await destination({ module: "payments", token: "trackedMint" });
    expect(href.startsWith("/dashboard/payments?")).toBe(true);
    expect(new URL(href, "http://x").searchParams.get("token")).toBe("trackedMint");
    expect(new URL(href, "http://x").searchParams.get("module")).toBeNull();
  });
});
