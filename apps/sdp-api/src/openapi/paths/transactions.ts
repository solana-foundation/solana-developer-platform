import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import { DESCRIPTION_GATE } from "@/openapi/release-channel-values";
import { errorResponseSchema } from "@/openapi/schemas/base";
import {
  dashboardTransactionsListResponseSchema,
  unifiedTransactionsListResponseSchema,
  unifiedTransactionsQuerySchema,
  unifiedTransactionsSummaryQuerySchema,
  unifiedTransactionsSummaryResponseSchema,
} from "@/routes/transactions/schemas";
import { DOCS_GROUP, errorResponses, jsonContent } from "./helpers";
import { PAYMENT_GROUPS } from "./payments";

const summaryResponseSchema = z.object({ data: unifiedTransactionsSummaryResponseSchema });

const SUMMARY_DESCRIPTION =
  "Totals each token over at most 31 days, over the rows `GET /v1/transactions` lists with these filters, `succeeded` by default. Leaves out `external_send` and `internal_transfer` unless `kind` names one. Totals name their mint.";

/** Keep each resource's read grants visible wherever that resource is published. */
function transactionListDescription(includeRamps: boolean): string {
  const description =
    "Lists project transactions you may read, newest first. `deposit`, `external_send` and `internal_transfer` rows come from wallet history; `depositSync` says how fresh they are.";
  return includeRamps
    ? `${description} You need \`onramp.read\` or \`offramp.read\` for a ramp transfer.`
    : description;
}

export function registerTransactionsPaths(registry: OpenAPIRegistry, publicOnly = false) {
  const responseSchema = z.object({
    data: publicOnly
      ? unifiedTransactionsListResponseSchema
      : dashboardTransactionsListResponseSchema,
  });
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
