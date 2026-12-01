import { UNIFIED_TRANSACTION_MODULES } from "@sdp/types/unified-transactions";
import { type ComponentProps, isValidElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TransactionsPage from "@/app/(session)/dashboard/[projectId]/payments/transactions/page";
import { enabledTransactionModules } from "@/app/(session)/dashboard/[projectId]/payments/transactions/transaction-modules";
import { TransactionsWorkspace } from "@/app/(session)/dashboard/[projectId]/payments/transactions/transactions-workspace";
import * as dashboardFlags from "@/flags/dashboard";
import { DashboardReadSeeds } from "@/lib/dashboard-read-seed";
import * as sdpApi from "@/lib/sdp-api";
import { dashboardFlagsAt } from "@/test/release-channel-flags";

vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ userId: "user_test", orgId: "org_test" }),
}));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
// The issued-token read follows the deployment's own `issuance` flag, off on stable.
vi.mock("@/flags", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/flags")>()),
  issuance: async () => false,
}));

type SeedsProps = ComponentProps<typeof DashboardReadSeeds>;
type WorkspaceProps = ComponentProps<typeof TransactionsWorkspace>;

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
  const page = await TransactionsPage({ searchParams: Promise.resolve(searchParams) });
  if (!isValidElement<SeedsProps>(page) || page.type !== DashboardReadSeeds) {
    throw new Error("The page did not seed its list");
  }
  const workspace = page.props.children;
  if (!isValidElement<WorkspaceProps>(workspace) || workspace.type !== TransactionsWorkspace) {
    throw new Error("The page did not render the transactions workspace");
  }
  return workspace.props;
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
      expect(transactionsReads, module).toEqual(["/v1/transactions?limit=25"]);
    }
  });
});
