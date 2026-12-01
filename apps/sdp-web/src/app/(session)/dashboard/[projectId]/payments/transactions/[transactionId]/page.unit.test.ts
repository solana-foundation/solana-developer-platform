import { type ComponentProps, isValidElement } from "react";
import { unstable_serialize } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { DashboardReadSeeds } from "@/lib/dashboard-read-seed";
import { SANDBOX_PROJECT } from "@/test/projects";
import { setPageRequest } from "@/test/request-project";
import { required } from "@/test/required";
import { answerSdpApiPaths, type StubSdpApiClient, stubSdpApiClient } from "@/test/sdp-api-client";
import { LEDGER_DVP_LEG, LEDGER_PAYMENT, PAYMENT_TRANSFER } from "@/test/transactions";
import TransactionDetailRoute from "./page";

vi.mock("@clerk/nextjs/server", () => ({ auth: async () => ({ orgId: "org_test" }) }));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("next/headers", () => import("@/test/next-headers"));
// The issued-token read follows the deployment's own `issuance` flag.
vi.mock("@/flags", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/flags")>()),
  issuance: async () => false,
}));

const PAYMENT_LEDGER_PATH = "/v1/transactions?search=xfr_pay&limit=25";
const TRANSFER_PATH = "/v1/payments/transfers/xfr_pay";
const TRANSFER_KEY = unstable_serialize(
  paymentsQueryKeys.paymentTransfer({ transferId: "xfr_pay" })
);
/** The ledger listing the payment, without a contact so the page reads nothing else of it. */
const PAYMENT_LISTED = {
  [PAYMENT_LEDGER_PATH]: {
    transactions: [{ ...LEDGER_PAYMENT, counterpartyId: null }],
    nextCursor: null,
  },
};

type SeedsProps = ComponentProps<typeof DashboardReadSeeds>;

let client: StubSdpApiClient;

function openPage(transactionId: string) {
  return TransactionDetailRoute({ params: Promise.resolve({ transactionId }) });
}

/** The reads the page seeds for the browser, by key. */
async function renderPage(transactionId: string): Promise<ReadonlyMap<string, Promise<unknown>>> {
  const page = await openPage(transactionId);
  if (!isValidElement<SeedsProps>(page) || page.type !== DashboardReadSeeds) {
    throw new Error("The page did not render the transaction");
  }
  return new Map(page.props.seeds);
}

beforeEach(() => {
  setPageRequest(`/dashboard/${SANDBOX_PROJECT.id}/payments/transactions/xfr_pay`);
  client = stubSdpApiClient();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("TransactionDetailRoute", () => {
  it("seeds a payment's transfer under the key its browser reads", async () => {
    answerSdpApiPaths(client, {
      ...PAYMENT_LISTED,
      [TRANSFER_PATH]: { transfer: PAYMENT_TRANSFER },
    });

    const seeds = await renderPage("xfr_pay");

    await expect(required(seeds.get(TRANSFER_KEY))).resolves.toEqual({
      data: PAYMENT_TRANSFER,
      readAt: expect.any(Number),
    });
  });

  it("seeds no transfer when its read fails, leaving it to the browser", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    // The transfer path has no answer, so its read fails.
    answerSdpApiPaths(client, PAYMENT_LISTED);

    const seeds = await renderPage("xfr_pay");

    await expect(required(seeds.get(TRANSFER_KEY))).resolves.toBeUndefined();
  });

  it("seeds and reads no transfer for another module's row", async () => {
    const ledgerPath = "/v1/transactions?search=dvp_trade%3Afund%3Aa&limit=25";
    answerSdpApiPaths(client, {
      [ledgerPath]: { transactions: [LEDGER_DVP_LEG], nextCursor: null },
    });

    const seeds = await renderPage("dvp_trade:fund:a");

    expect([...seeds.keys()]).toEqual([]);
    expect(client.fetch.mock.calls.map(([path]) => path)).toEqual([ledgerPath]);
  });

  it("sends a transaction the ledger does not list back to the list, reading no transfer", async () => {
    answerSdpApiPaths(client, { [PAYMENT_LEDGER_PATH]: { transactions: [], nextCursor: null } });

    await expect(openPage("xfr_pay")).rejects.toThrow(
      `NEXT_REDIRECT /dashboard/${SANDBOX_PROJECT.id}/payments/transactions`
    );
    expect(client.fetch.mock.calls.map(([path]) => path)).toEqual([PAYMENT_LEDGER_PATH]);
  });
});
