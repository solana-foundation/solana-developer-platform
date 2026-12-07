// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { useSWRConfig } from "swr";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import { stubClerkSession } from "@/test/clerk";
import {
  dashboardDataResponse,
  dashboardErrorResponse,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { resetDashboardNavigation } from "@/test/dashboard-navigation";
import { walletsWorkspace } from "@/test/wallets";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const { useManagedWalletHeld } = await import("./use-managed-wallet-held");

beforeEach(() => {
  resetDashboardNavigation();
  stubClerkSession();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps the last answer when a later read of it fails", async () => {
  const reads = vi
    .fn<() => Response>()
    .mockReturnValueOnce(dashboardDataResponse(200, { wallets: [{ id: "cw_local" }] }))
    .mockReturnValueOnce(dashboardErrorResponse(500, "Unavailable"));
  stubDashboardFetch(reads);
  const { result } = renderHook(
    () => ({ held: useManagedWalletHeld("local"), revalidate: useSWRConfig().mutate }),
    { wrapper: walletsWorkspace("admin") }
  );
  await act(async () => {});
  expect(result.current.held).toEqual({ status: "read", held: true });

  await act(async () => {
    await result.current.revalidate(custodyQueryKeys.managedWalletHeld({ provider: "local" }));
  });

  expect(reads).toHaveBeenCalledTimes(2);
  expect(result.current.held).toEqual({ status: "read", held: true });
});
