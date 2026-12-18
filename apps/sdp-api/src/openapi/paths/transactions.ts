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
  "Totals each token's amount over at most 31 days, over the rows `GET /v1/transactions` lists with these filters. Counts `succeeded` transactions by default. Each total names its token's mint.";

/** Keep each resource's read grants visible wherever that resource is published. */
function transactionListDescription(includeRamps: boolean): string {
  const description =
    "Lists project transactions, newest first. You only see transactions you have permission to read. Recorded deposits are `deposit` rows; `depositSync` says how fresh they are.";
  return includeRamps
    ? `${description} You need \`onramp.read\` or \`offramp.read\` for a ramp transfer.`
    : description;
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
      ...errorResponses(errorResponseSchema, [400, 401, 403, 429, 500, 503], {
        403: "Filtering by a module or payment type also requires its read action. Check `error.details.action` for the missing permission.",
        429: "Limit requests to 60 per minute per credential and 240 per minute per organization.",
        503: "The service couldn't check the request quota. Retry later.",
      }),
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
      ...errorResponses(errorResponseSchema, [400, 401, 403, 429, 500, 503], {
        400: "`createdAtFrom` is required, and the range can span at most 31 days.",
        403: "Filtering by a module or payment type also requires its read action. Check `error.details.action` for the missing permission.",
        429: "Shares the list's limit: 60 requests per minute per credential and 240 per minute per organization.",
        503: "The service couldn't check the request quota. Retry later.",
      }),
    },
  });
}
