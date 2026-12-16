import {
  type Operation,
  type OperationResponse,
  type operationsPageSchema,
  splitOperationQuote,
} from "@sdp/types/operations";
import type { z } from "zod";
import { getAuth } from "@/lib/auth";
import { success } from "@/lib/response";
import type { AppContext } from "@/routes/earn/context";

function dashboardOperation(operation: Operation): Operation {
  return { ...operation, terms: splitOperationQuote(operation.terms).terms };
}

/**
 * The API ships before web. Older tabs reject unknown terms and the previous
 * proxy forwards them unchanged. Omit hidden fields before idempotency stores
 * the dashboard response so a rollback can replay it verbatim. API keys have
 * their own replay principal and always receive the available inline quote.
 */
export function operationSuccess(
  c: AppContext,
  data: OperationResponse | z.infer<typeof operationsPageSchema>,
  status: 200 | 202 = 200
) {
  if (getAuth(c).authType !== "clerk") return success(c, data, status);
  const dashboard =
    "operation" in data
      ? { operation: dashboardOperation(data.operation) }
      : { ...data, operations: data.operations.map(dashboardOperation) };
  return success(c, dashboard, status);
}
