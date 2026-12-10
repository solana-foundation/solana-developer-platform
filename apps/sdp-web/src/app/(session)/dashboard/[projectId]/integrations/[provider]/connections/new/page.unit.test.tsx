import { isValidElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AddConnectionFlow } from "@/app/(session)/dashboard/[projectId]/wallets/connections/add-connection-flow";
import * as connectionPage from "@/lib/custody-connection-page.server";
import { PRODUCTION_PROJECT } from "@/test/projects";
import { setPageRequest } from "@/test/request-project";

// The gate reads the signed-in Organization from Clerk; these tests answer for the gate itself.
vi.mock("@clerk/nextjs/server", () => ({ auth: async () => ({ orgId: "org_test" }) }));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("next/headers", () => import("@/test/next-headers"));

import NewCustodyConnectionPage from "./page";

const gate = vi.fn<typeof connectionPage.custodyConnectionPageGate>();

function openPage() {
  return NewCustodyConnectionPage({ params: Promise.resolve({ provider: "fireblocks" }) });
}

beforeEach(() => {
  vi.restoreAllMocks();
  gate.mockReset();
  vi.spyOn(connectionPage, "custodyConnectionPageGate").mockImplementation(gate);
  setPageRequest(`/dashboard/${PRODUCTION_PROJECT.id}/integrations/fireblocks/connections/new`);
});

describe("new custody connection page", () => {
  it("renders the add connection flow for the provider its gate opens", async () => {
    gate.mockResolvedValue({ open: true, provider: "fireblocks" });

    const page = await openPage();

    if (!isValidElement(page)) throw new Error("The page rendered no element");
    expect(page.type).toBe(AddConnectionFlow);
    expect(page.props).toEqual({ provider: "fireblocks" });
    expect(gate).toHaveBeenCalledExactlyOnceWith("fireblocks");
  });

  it("sends a visitor with no organization to choose one", async () => {
    gate.mockResolvedValue({ open: false, reason: "signed_out" });

    await expect(openPage()).rejects.toThrow(/^NEXT_REDIRECT \/dashboard$/);
  });

  it("sends a member who cannot manage custody back to the provider's page", async () => {
    gate.mockResolvedValue({ open: false, reason: "not_permitted" });

    await expect(openPage()).rejects.toThrow(
      `NEXT_REDIRECT /dashboard/${PRODUCTION_PROJECT.id}/integrations/fireblocks`
    );
  });

  it("is not found where the project has no connections to add", async () => {
    gate.mockResolvedValue({ open: false, reason: "not_found" });

    await expect(openPage()).rejects.toThrow("NEXT_NOT_FOUND");
  });
});
