import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import { DESCRIPTION_GATE } from "@/openapi/release-channel-values";
import { errorResponseSchema } from "@/openapi/schemas/base";
import {
  unifiedTransactionsListResponseSchema,
  unifiedTransactionsQuerySchema,
  unifiedTransactionsSummaryQuerySchema,
  unifiedTransactionsSummaryResponseSchema,
} from "@/routes/transactions/schemas";
import { DOCS_GROUP, errorResponses, jsonContent } from "./helpers";
import { PAYMENT_GROUPS } from "./payments";

const responseSchema = z.object({ data: unifiedTransactionsListResponseSchema });
const summaryResponseSchema = z.object({ data: unifiedTransactionsSummaryResponseSchema });

const SUMMARY_DESCRIPTION =
  "Totals what the project's transactions moved, per token, over a range of at most 31 days: the same rows `GET /v1/transactions` lists with these filters, summed exactly. By default it counts `succeeded` transactions, the ones that moved value. Amounts of different tokens are never added together; each total names its token's mint, so price each token to compare them. A transaction with no disclosed amount, such as a confidential payment, is counted in `transactionCount` and `withoutAmountCount` but in no total.\n\nFor today's volume in the viewer's time zone, pass their local midnight as `createdAtFrom`. Include `Z` or an explicit UTC offset.\n\nRequires `transactions.read`, and each row needs the same `read` action as in the list; rows the caller cannot read are left out. When the range can include deposits, `depositSync` says how fresh they are, as in the list: while it is `updating`, a total can still grow. Metered with the list (60/min per credential, 240/min per organization).";

/** Keep each resource's read grants visible wherever that resource is published. */
function transactionListDescription(includeRamps: boolean): string {
  const rampGrants = includeRamps
    ? ", and `onramp.read` or `offramp.read` for a ramp transfer"
    : "";
  return [
    "Lists the project's transactions across SDP modules, newest first by `createdAt`. Pass the opaque `nextCursor` as `cursor` to continue.\n\nRequires `transactions.read`. Every row also needs the `read` action of the module it comes from (which its `manage` or `execute` includes): a Payments row needs `transfers.read` for a transfer or deposit, `transfer_batches.read` for a batch item, `recurring.read` for a recurring collection, `payment_requests.read` for a payment request's fulfilment",
    rampGrants,
    "; every other module's rows need that module's `read`. Rows the caller cannot read are left out. Requesting a module, or a Payments `kind`, without its action returns `403` `INSUFFICIENT_PERMISSIONS` naming it.\n\n`createdAtFrom` and `createdAtTo` are inclusive. Include `Z` or an explicit UTC offset, such as `2026-12-01T08:00:00-05:00`. Responses use UTC with milliseconds.\n\nA deposit into one of the project's wallets that SDP did not send is a Payments `deposit` row once SDP records it. SDP records deposits in SOL, in well-known tokens such as USDC, and in tokens the project already uses: one its organization issued through SDP, or one a payment, payout or payment request of the project names. A deposit in any other token is not recorded. Listing deposits asks SDP to read the project's wallets for new ones, at most once a minute per wallet, and `depositSync` says how fresh that read is. A deposit can appear on a later read and sort before a cursor you already passed, so read from the first page again after `depositSync.status` was `updating`. A project with more than 200 wallets has them read in turns; pass `custodyWalletId` for one wallet. A list whose filters cannot include a deposit, such as a `status` other than `succeeded`, reads no wallet and returns no `depositSync`. A wallet's first read covers the last 24 hours, and at least the newest 200 transactions, of its address and of each of its token accounts.\n\n`search` matches transaction id, module id, or signature as a prefix, not a substring. The endpoint is metered (60/min per credential, 240/min per organization); exceeding the quota returns `429`, and `503` indicates the quota backend was unavailable.",
  ].join("");
}

export function registerTransactionsPaths(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: "get",
    path: "/v1/transactions",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.balances,
    summary: "List transactions",
    operationId: "listUnifiedTransactions",
    description: transactionListDescription(true),
    [DESCRIPTION_GATE]: {
      module: "ramps",
      description: transactionListDescription(false),
    },
    security: [{ apiKeyAuth: [] }],
    request: { query: unifiedTransactionsQuerySchema },
    responses: {
      200: { description: "Unified transactions", content: jsonContent(responseSchema) },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 429, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/transactions/summary",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.balances,
    summary: "Summarize transactions",
    operationId: "summarizeUnifiedTransactions",
    description: SUMMARY_DESCRIPTION,
    security: [{ apiKeyAuth: [] }],
    request: { query: unifiedTransactionsSummaryQuerySchema },
    responses: {
      200: { description: "Totals per token", content: jsonContent(summaryResponseSchema) },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 429, 500, 503]),
    },
  });
}
