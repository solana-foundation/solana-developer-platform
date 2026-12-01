import { type ComponentProps, isValidElement } from "react";
import { unstable_serialize } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OnboardingStatusResponse } from "@/app/(session)/dashboard/[projectId]/onboarding-status";
import { DashboardReadSeeds } from "@/lib/dashboard-read-seed";
import * as sdpApi from "@/lib/sdp-api";
import { translateServerMessagesToKeys } from "@/test/i18n-server";
import { SANDBOX_PROJECT } from "@/test/projects";
import { setPageRequest } from "@/test/request-project";
import { required } from "@/test/required";
import { syntheticWalletAddress } from "@/test/wallets";
import { custodyQueryKeys } from "./custody-query-key";

vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(async () => ({ orgId: "org_test" })),
}));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("next/headers", () => import("@/test/next-headers"));

import WalletsPage from "./page";

type SeedsProps = ComponentProps<typeof DashboardReadSeeds>;

const LIST_PATH = "/v1/wallets";
const LIST_KEY = unstable_serialize(custodyQueryKeys.wallets());

const LISTED_WALLET = {
  walletId: "wallet_one",
  publicKey: syntheticWalletAddress(1),
  label: "Fast wallet",
  provider: "privy",
  purpose: null,
  status: "active",
  isRuntimeExecutionAllowed: true,
};

const request = vi.fn<(path: string) => Promise<Response>>();

/** Answers the list read with `answer`, and the providers' read with none connected. */
function answerList(answer: () => Promise<Response>) {
  request.mockImplementation(async (path) => {
    if (path === "/v1/wallets/managed-signing/configurations") {
      return Response.json({ data: { configs: [] } });
    }
    if (path === LIST_PATH) return answer();
    throw new Error(`Unexpected request: ${path}`);
  });
}

/** The reads the page seeds for the browser, by key. */
async function renderPage(): Promise<ReadonlyMap<string, Promise<unknown>>> {
  const page = await WalletsPage();
  if (!isValidElement<SeedsProps>(page) || page.type !== DashboardReadSeeds) {
    throw new Error("The page did not seed its reads");
  }
  return new Map(page.props.seeds);
}

beforeEach(() => {
  vi.clearAllMocks();
  translateServerMessagesToKeys();
  setPageRequest(`/dashboard/${SANDBOX_PROJECT.id}/wallets`);
  vi.spyOn(sdpApi, "createSdpApiClient").mockResolvedValue({ request, fetch: vi.fn() });
  vi.spyOn(sdpApi, "requestOnboardingStatus").mockResolvedValue({
    linked: true,
    organization: { id: "org_test" },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("WalletsPage", () => {
  it("seeds the list under the key its browser reads, without waiting for it", async () => {
    const { promise: list, resolve } = Promise.withResolvers<Response>();
    answerList(() => list);

    const seeds = await renderPage();

    resolve(Response.json({ data: { wallets: [LISTED_WALLET] } }));
    await expect(required(seeds.get(LIST_KEY))).resolves.toEqual({
      data: [LISTED_WALLET],
      readAt: expect.any(Number),
    });
  });

  it("seeds nothing for the list when the API cannot list the wallets, leaving it to the browser", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    answerList(async () => new Response("upstream unavailable", { status: 503 }));

    const seeds = await renderPage();

    await expect(required(seeds.get(LIST_KEY))).resolves.toBeUndefined();
  });

  it.each<[string, () => Promise<OnboardingStatusResponse>, string]>([
    [
      "sends a Project that is not linked yet to the loading page",
      async () => ({ linked: false, organization: null }),
      `NEXT_REDIRECT /workspace-loading?return_to=%2Fdashboard%2F${SANDBOX_PROJECT.id}%2Fwallets`,
    ],
    [
      "fails to read the onboarding status",
      async () => {
        throw new Error("onboarding unavailable");
      },
      "onboarding unavailable",
    ],
  ])("never lists the wallets when the page %s", async (_case, onboarding, thrown) => {
    answerList(async () => Response.json({ data: { wallets: [] } }));
    vi.mocked(sdpApi.requestOnboardingStatus).mockImplementation(onboarding);

    await expect(WalletsPage()).rejects.toThrow(thrown);
    expect(request.mock.calls.map(([path]) => path)).not.toContain(LIST_PATH);
  });
});
