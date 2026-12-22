import {
  UNIFIED_TRANSACTION_MODULES,
  type UnifiedTransactionModule,
} from "@sdp/types/unified-transactions";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enabledTransactionModules } from "@/app/(session)/dashboard/[projectId]/activity/transaction-modules";
import { TransactionsWorkspaceData } from "@/app/(session)/dashboard/[projectId]/activity/transactions-workspace-data";
import { readTransactionsWorkspaceOptions } from "@/app/(session)/dashboard/[projectId]/activity/transactions-workspace-options";
import * as dashboardFlags from "@/flags/dashboard";
import * as sdpApi from "@/lib/sdp-api";
import { dashboardFlagsAt } from "@/test/release-channel-flags";

vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ userId: "user_test", orgId: "org_test" }),
}));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
// The issued-token read follows the Issuance module, which stable does not run.
vi.mock("@/flags/modules", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/flags/modules")>()),
  issuance: async () => false,
}));

/** What the page hands its workspace that the release channel decides. */
type WorkspaceProps = {
  modules: UnifiedTransactionModule[];
  initialFilters: { module?: UnifiedTransactionModule };
};

/** The API paths the page read, so a test can see which module it asked for. */
const requestedPaths: string[] = [];

/** Each read the page makes besides the list, answered as the API answers an empty Project. */
const EMPTY_PROJECT_ANSWERS: Record<string, unknown> = {
  "/v1/wallets?view=summary": { data: { wallets: [] } },
  "/v1/counterparties?page=1&pageSize=100": { data: { counterparties: [], total: 0 } },
};

/** Reads no answer covers; the page's readers swallow the throw, so each test checks this. */
const unexpectedPaths: string[] = [];

/**
 * Answers the reads the page makes for an empty Project, recording each path. Any other read
 * throws and is recorded, so a page that starts reading something new fails the test.
 */
function emptyApiClient(): sdpApi.SdpApiClient {
  const body = (path: string) => {
    if (path.startsWith("/v1/transactions?")) return { transactions: [], nextCursor: null };
    if (!(path in EMPTY_PROJECT_ANSWERS)) {
      unexpectedPaths.push(path);
      throw new Error(`Unexpected request: ${path}`);
    }
    return EMPTY_PROJECT_ANSWERS[path];
  };
  return {
    request: async (path: string) => {
      requestedPaths.push(path);
      return Response.json(body(path));
    },
    fetch: async <T,>(path: string): Promise<T> => {
      requestedPaths.push(path);
      // SAFETY: each empty body matches the response type its reader declares for that path.
      return body(path) as T;
    },
  };
}

async function renderStablePage(searchParams: Record<string, string>): Promise<WorkspaceProps> {
  vi.spyOn(dashboardFlags, "getDashboardFlags").mockResolvedValue(dashboardFlagsAt("stable"));
  // SAFETY: the loader returns its workspace element, whose props include `WorkspaceProps`.
  const element = (await TransactionsWorkspaceData({
    params: searchParams,
  })) as ReactElement<WorkspaceProps>;
  return element.props;
}

beforeEach(() => {
  requestedPaths.length = 0;
  unexpectedPaths.length = 0;
  vi.spyOn(sdpApi, "createSdpApiClient").mockImplementation(async () => emptyApiClient());
});

afterEach(() => {
  expect(unexpectedPaths).toEqual([]);
  vi.restoreAllMocks();
});

describe("transactions page on the stable channel", () => {
  it("opens All from its first page for a deep link to a module stable hides", async () => {
    const shown = enabledTransactionModules(dashboardFlagsAt("stable"));
    const hidden = UNIFIED_TRANSACTION_MODULES.filter((module) => !shown.includes(module));
    expect(hidden).not.toEqual([]);
    for (const module of hidden) {
      requestedPaths.length = 0;
      const { modules, initialFilters } = await renderStablePage({
        module,
        cursor: "c2",
        cursors: "c1",
      });
      expect(modules, module).not.toContain(module);
      expect(initialFilters, module).toEqual({ cursors: [] });
      const transactionsReads = requestedPaths.filter((path) =>
        path.startsWith("/v1/transactions")
      );
      expect(transactionsReads, module).toEqual(["/v1/transactions?limit=25&scope=organization"]);
    }
  });
});

describe("Payments' Activity tab", () => {
  it("offers Payments alone and leaves the list to the tab's own read", async () => {
    vi.spyOn(dashboardFlags, "getDashboardFlags").mockResolvedValue(dashboardFlagsAt("stable"));
    const { modules } = await readTransactionsWorkspaceOptions("payments");
    expect(modules).toEqual(["payments"]);
    expect(requestedPaths.filter((path) => path.startsWith("/v1/transactions"))).toEqual([]);
  });
});
