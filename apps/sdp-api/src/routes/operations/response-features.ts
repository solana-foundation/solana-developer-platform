import {
  OPERATION_FEATURES,
  OPERATION_FEATURES_HEADER,
  type Operation,
  operationFeatures,
  operationQuoteDetailsSchema,
  splitOperationQuote,
} from "@sdp/types/operations";
import type { Next } from "hono";
import { z } from "zod";
import type { OperationScope } from "@/db/repositories/operations.repository";
import { getAuth } from "@/lib/auth";
import { success, successMeta } from "@/lib/response";
import type { AppContext } from "@/routes/earn/context";
import { approvalDeadlines } from "./approval-deadlines";

function acceptsQuoteDetails(c: AppContext) {
  return operationFeatures(c.req.header(OPERATION_FEATURES_HEADER)).includes(
    OPERATION_FEATURES.quoteDetails
  );
}

/** Project detail and history before serialization, leaving stored terms intact. */
export async function operationReadView(
  c: AppContext,
  scope: OperationScope,
  projected: Operation[]
) {
  const operations = await approvalDeadlines(c, scope, projected);
  if (getAuth(c).authType !== "clerk" || acceptsQuoteDetails(c)) return operations;
  return operations.map((operation) => ({
    ...operation,
    terms: splitOperationQuote(operation.terms).terms,
  }));
}

/**
 * An older API server can replay this snapshot verbatim. Keep data compatible
 * with the previous dashboard and store the exact quote in metadata it ignores.
 */
export function operationWriteAnswer(c: AppContext, operation: Operation, status: 200 | 202 = 200) {
  if (getAuth(c).authType !== "clerk") return success(c, { operation }, status);
  const { terms, details } = splitOperationQuote(operation.terms);
  if (!details) return success(c, { operation }, status);
  return c.json(
    {
      data: { operation: { ...operation, terms } },
      meta: { ...successMeta(c), quoteDetails: details },
    },
    status
  );
}

const writeSnapshot = z.looseObject({
  data: z.looseObject({ operation: z.looseObject({ terms: operationQuoteDetailsSchema.loose() }) }),
  meta: z.looseObject({ quoteDetails: operationQuoteDetailsSchema.optional() }),
});

/** Run outside idempotency so a replay uses the requesting tab's features. */
export async function negotiateOperationResponse(c: AppContext, next: Next) {
  await next();
  const response = c.res;
  if (!response.ok || response.body === null) return;
  c.header("Vary", OPERATION_FEATURES_HEADER, { append: true });
  if (c.req.method !== "POST" || getAuth(c).authType !== "clerk") return;
  const snapshot = writeSnapshot.parse(await response.json());
  const { quoteDetails, ...meta } = snapshot.meta;
  // Earlier previews cached the quote inline. Project either format per tab.
  const { operation } = snapshot.data;
  const { terms, details } = splitOperationQuote(operation.terms);
  operation.terms = acceptsQuoteDetails(c) ? { ...terms, ...(quoteDetails ?? details) } : terms;
  c.res = Response.json({ ...snapshot, meta }, response);
}
