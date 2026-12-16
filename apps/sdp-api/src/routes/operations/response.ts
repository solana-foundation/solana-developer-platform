import {
  OPERATION_FEATURES,
  OPERATION_FEATURES_HEADER,
  type Operation,
  type OperationResponse,
  operationFeatures,
  type operationsPageSchema,
  splitOperationQuote,
  withoutOperationPayout,
} from "@sdp/types/operations";
import type { z } from "zod";
import { getAuth } from "@/lib/auth";
import { success } from "@/lib/response";
import type { AppContext } from "@/routes/earn/context";

function dashboardOperation(operation: Operation, payout: boolean): Operation {
  const shown = payout ? operation : withoutOperationPayout(operation);
  return { ...shown, terms: splitOperationQuote(shown.terms).terms };
}

/**
 * The API ships before web. Older tabs reject unknown terms and the previous
 * proxy forwards them unchanged. Omit hidden fields before idempotency stores
 * the dashboard response so a rollback can replay it verbatim. A tab that
 * advertises `payout-terms` gets the payout swap's fields. API keys have
 * their own replay principal and always receive the available inline quote.
 */
export function operationSuccess(
  c: AppContext,
  data: OperationResponse | z.infer<typeof operationsPageSchema>,
  status: 200 | 202 = 200
) {
  if (getAuth(c).authType !== "clerk") return success(c, data, status);
  c.header("Vary", OPERATION_FEATURES_HEADER, { append: true });
  const payout = operationFeatures(c.req.header(OPERATION_FEATURES_HEADER)).includes(
    OPERATION_FEATURES.payoutTerms
  );
  const dashboard =
    "operation" in data
      ? { operation: dashboardOperation(data.operation, payout) }
      : { ...data, operations: data.operations.map((op) => dashboardOperation(op, payout)) };
  return success(c, dashboard, status);
}
