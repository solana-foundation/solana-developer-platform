// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Suspense } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { DashboardReadSeeds } from "@/lib/dashboard-read-seed";
import { seedDashboardRead } from "@/lib/seed-dashboard-read";
import { useDropDashboardReads } from "@/lib/use-drop-dashboard-reads";
import { stubClerkSession } from "@/test/clerk";
import { stubClipboard } from "@/test/clipboard";
import {
  dashboardDataResponse,
  dashboardErrorResponse,
  sentDashboardRequests,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { dashboardRouter, resetDashboardNavigation } from "@/test/dashboard-navigation";
import { stubMatchMedia } from "@/test/media-queries";
import { testPaymentRequest } from "@/test/payment-requests";
import { refreshFailedLine } from "@/test/read-status";
import { refocusAfterThrottle } from "@/test/swr";
import { walletsWorkspace } from "@/test/wallets";
import type {
  PaymentRequestListRow,
  PaymentRequestsListPage,
  PaymentRequestsListState,
} from "./payment-requests-page.data";
import { PaymentRequestsWorkspace } from "./payment-requests-workspace";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const FIRST_PAGE: PaymentRequestsListState = { page: 1, pageSize: 25, status: null, search: null };
const LIST_PATH = "/api/dashboard/payments/requests?page=1&pageSize=25";

function listRow(changes: Partial<PaymentRequestListRow>): PaymentRequestListRow {
  const { id, status, amount, token, destinationAddress, reference, createdAt } =
    testPaymentRequest(changes);
  return { id, status, amount, token, destinationAddress, reference, createdAt };
}

const paymentRequest = listRow({});
const otherRequest = listRow({ id: "preq_2", amount: "80", reference: "ref_2" });

function listPage(changes: Partial<PaymentRequestsListPage> = {}): PaymentRequestsListPage {
  return { rows: [paymentRequest], total: 1, totalIsExact: true, hasNextPage: false, ...changes };
}

/** Mounts the list with its read seeded as its page seeds it, or with no seed. */
async function renderWorkspace(
  listState: PaymentRequestsListState = FIRST_PAGE,
  seeded: PaymentRequestsListPage | null = listPage()
) {
  const Workspace = walletsWorkspace("admin");
  const seeds =
    seeded === null
      ? []
      : [seedDashboardRead(paymentsQueryKeys.paymentRequests(listState), Promise.resolve(seeded))];
  await act(async () => {
    render(
      <Workspace>
        <DashboardReadSeeds seeds={seeds}>
          <Suspense fallback={null}>
            <PaymentRequestsWorkspace listState={listState} />
          </Suspense>
        </DashboardReadSeeds>
      </Workspace>
    );
  });
}

/** A write that changes the requests, dropping their reads as creating one does. */
function WriteRequests() {
  const drop = useDropDashboardReads();
  return (
    <button type="button" onClick={() => void drop(paymentsQueryKeys.isPaymentRequestsKey)}>
      Write
    </button>
  );
}

beforeEach(() => {
  stubClerkSession();
  // The workspace's motion components read the reduced-motion query, which jsdom lacks.
  stubMatchMedia();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetDashboardNavigation();
  window.history.replaceState(null, "", "/");
});

describe("PaymentRequestsWorkspace read", () => {
  it("says a list never read could not be loaded, and reads it again on Retry", async () => {
    let answer = () => dashboardErrorResponse(503, "unavailable");
    const fetchMock = stubDashboardFetch(() => answer());
    await renderWorkspace(FIRST_PAGE, null);

    const failed = await screen.findByRole("alert");
    expect(failed.textContent).toContain("Unable to load payment requests");
    answer = () => dashboardDataResponse(200, { paymentRequests: [paymentRequest], total: 1 });
    await userEvent.click(within(failed).getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("5.00 SOL")).toBeTruthy();
    expect(sentDashboardRequests(fetchMock).map((request) => request.path)).toEqual([
      LIST_PATH,
      LIST_PATH,
    ]);
  });

  it("shows a list handed back with its seed from before a write as loading, then as read again", async () => {
    const answer = Promise.withResolvers<Response>();
    stubDashboardFetch(() => answer.promise);
    const Workspace = walletsWorkspace("admin");
    const seeds = [
      seedDashboardRead(paymentsQueryKeys.paymentRequests(FIRST_PAGE), Promise.resolve(listPage())),
    ];
    const requests = (listShown: boolean) => (
      <Workspace>
        <WriteRequests />
        <DashboardReadSeeds seeds={seeds}>
          <Suspense fallback={null}>
            {listShown ? <PaymentRequestsWorkspace listState={FIRST_PAGE} /> : null}
          </Suspense>
        </DashboardReadSeeds>
      </Workspace>
    );
    const { rerender } = await act(async () => render(requests(false)));
    await userEvent.click(screen.getByRole("button", { name: "Write" }));

    await act(async () => rerender(requests(true)));

    expect(document.querySelector('[data-loading-layout="payment-requests"]')).not.toBeNull();
    expect(screen.queryByText("5.00 SOL")).toBeNull();
    answer.resolve(
      dashboardDataResponse(200, { paymentRequests: [otherRequest, paymentRequest], total: 2 })
    );
    expect(await screen.findByText("80.00 SOL")).toBeTruthy();
  });

  it("offers the first request when the project has none", async () => {
    await renderWorkspace(FIRST_PAGE, listPage({ rows: [], total: 0 }));

    expect(await screen.findByText("You haven't created a request yet")).toBeTruthy();
    expect(screen.getByRole("link", { name: "New request" }).getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/payments/requests/new"
    );
  });

  it.each([
    { kept: "rows", seeded: listPage(), shown: "5.00 SOL" },
    {
      kept: "empty state",
      seeded: listPage({ rows: [], total: 0 }),
      shown: "You haven't created a request yet",
    },
  ])(
    "keeps the $kept when a refresh fails, and says when the list was last read",
    async ({ seeded, shown }) => {
      const fetchMock = stubDashboardFetch(() => dashboardErrorResponse(503, "unavailable"));
      await renderWorkspace(FIRST_PAGE, seeded);
      await screen.findByText(shown);

      refocusAfterThrottle();

      expect(await screen.findByText(refreshFailedLine())).toBeTruthy();
      expect(screen.getByText(shown)).toBeTruthy();
      expect(sentDashboardRequests(fetchMock).map((request) => request.path)).toEqual([LIST_PATH]);
    }
  );
});

describe("PaymentRequestsWorkspace search", () => {
  it("puts a search in the URL on Enter, from the first page", async () => {
    window.history.replaceState(
      null,
      "",
      "/dashboard/prj_test_sandbox/payments/requests?page=3&status=paid"
    );
    await renderWorkspace({ page: 3, pageSize: 25, status: "paid", search: null });

    await userEvent.type(await screen.findByRole("searchbox"), " jane {Enter}");

    expect(dashboardRouter.replace).toHaveBeenCalledWith(
      "/dashboard/prj_test_sandbox/payments/requests?status=paid&search=jane",
      { scroll: false }
    );
  });

  it("does not reload for a search the list already shows", async () => {
    await renderWorkspace({ ...FIRST_PAGE, search: "jane" });

    await userEvent.type(await screen.findByRole("searchbox"), "{Enter}");

    expect(dashboardRouter.replace).not.toHaveBeenCalled();
  });

  it("shows the page's rows that match the search, with no pager on one page", async () => {
    await renderWorkspace(
      { ...FIRST_PAGE, search: "80" },
      listPage({ rows: [paymentRequest, otherRequest], total: 2 })
    );

    expect(await screen.findByText("80.00 SOL")).toBeTruthy();
    expect(screen.queryByText("5.00 SOL")).toBeNull();
    expect(screen.queryByText("Page 1")).toBeNull();
    expect(screen.queryByText(/of 2 requests/)).toBeNull();
  });

  it("shows no matches, not the empty directory, when a search finds nothing", async () => {
    await renderWorkspace({ ...FIRST_PAGE, search: "nobody" });

    expect(await screen.findByText("No requests match these filters.")).toBeTruthy();
    expect(screen.getByRole("searchbox")).toHaveProperty("value", "nobody");
  });
});

describe("PaymentRequestsWorkspace pager", () => {
  it("shows which rows of how many when the total is exact", async () => {
    await renderWorkspace(FIRST_PAGE, listPage({ total: 40, hasNextPage: true }));

    expect(await screen.findByText("1-25 of 40 requests")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Next page" })).toHaveProperty("disabled", false);
  });

  it("names the page alone when the total is not exact, and offers the next while there is one", async () => {
    const awaitingSecondPage: PaymentRequestsListState = {
      page: 2,
      pageSize: 25,
      status: "awaiting_payment",
      search: null,
    };
    await renderWorkspace(
      awaitingSecondPage,
      listPage({ total: 40, totalIsExact: false, hasNextPage: true })
    );

    expect(await screen.findByText("Page 2")).toBeTruthy();
    expect(screen.queryByText(/of 40 requests/)).toBeNull();
    expect(screen.getByRole("button", { name: "Next page" })).toHaveProperty("disabled", false);
    cleanup();

    await renderWorkspace(
      awaitingSecondPage,
      listPage({ total: 40, totalIsExact: false, hasNextPage: false })
    );
    expect(await screen.findByRole("button", { name: "Next page" })).toHaveProperty(
      "disabled",
      true
    );
  });
});

// APE-849 moved the pay link behind a read on Copy; Safari only lets a
// clipboard write start inside the click, so the write must not wait for it.
describe("PaymentRequestsWorkspace copy link", () => {
  it("starts the clipboard write in the click, with the link read as its contents", async () => {
    let answerLink: (response: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(
        () =>
          new Promise((resolve) => {
            answerLink = resolve;
          })
      )
    );
    const copied = vi.spyOn(toast, "success");
    await renderWorkspace();
    const user = userEvent.setup();
    const clipboard = stubClipboard("writes");

    const [copy] = await screen.findAllByRole("button", { name: "Copy link" });
    if (!copy) throw new Error("no Copy link button");
    await user.click(copy);

    // Called before the link read has answered.
    expect(clipboard.writes).toHaveLength(1);
    answerLink(Response.json({ data: { id: "preq_1", publicToken: "tok_1" } }));
    const [pending] = clipboard.writes;
    if (!pending) throw new Error("no clipboard contents");
    await expect((await pending).text()).resolves.toBe(`${window.location.origin}/pay/tok_1`);
    await waitFor(() => expect(copied).toHaveBeenCalledWith("Payment link copied"));
  });

  it("copies nothing and says nothing when the list leaves the page before the link answers", async () => {
    let answerLink: (response: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(
        () =>
          new Promise((resolve) => {
            answerLink = resolve;
          })
      )
    );
    const copied = vi.spyOn(toast, "success");
    const failed = vi.spyOn(toast, "error");
    await renderWorkspace();
    const user = userEvent.setup();
    const clipboard = stubClipboard("writes");

    const [copy] = await screen.findAllByRole("button", { name: "Copy link" });
    if (!copy) throw new Error("no Copy link button");
    await user.click(copy);
    cleanup();
    answerLink(Response.json({ data: { id: "preq_1", publicToken: "tok_1" } }));

    const [pending] = clipboard.writes;
    if (!pending) throw new Error("no clipboard write started");
    await expect(pending).rejects.toThrow();
    expect(copied).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
  });
});
