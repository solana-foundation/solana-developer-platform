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
import type { Context } from "hono";
import type { z } from "zod";
import { getAuth } from "@/lib/auth";
import { success } from "@/lib/response";
import type { AppContext } from "@/routes/earn/context";
import type { Env } from "@/types/env";

/** Whether a dashboard request advertises the payout swap's fields. */
function wantsPayout(c: Context<{ Bindings: Env }>): boolean {
  return operationFeatures(c.req.header(OPERATION_FEATURES_HEADER)).includes(
    OPERATION_FEATURES.payoutTerms
  );
}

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
  const payout = wantsPayout(c);
  const dashboard =
    "operation" in data
      ? { operation: dashboardOperation(data.operation, payout) }
      : { ...data, operations: data.operations.map((op) => dashboardOperation(op, payout)) };
  return success(c, dashboard, status);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A stored operation's JSON, without the payout swap's fields. */
function withoutStoredPayout(operation: unknown): unknown {
  if (!isRecord(operation)) return operation;
  const strip = (part: unknown, keys: readonly string[]) =>
    isRecord(part)
      ? Object.fromEntries(Object.entries(part).filter(([k]) => !keys.includes(k)))
      : part;
  return {
    ...operation,
    intent: strip(operation.intent, ["payoutMint", "payoutSlippageBps"]),
    terms: strip(operation.terms, ["payout"]),
    result: strip(operation.result, ["settledPayout"]),
  };
}

/**
 * The stored body a retry replays, in the format this request asks for. A dashboard response
 * stored for a tab that advertised `payout-terms` keeps those fields; a retry from a tab that
 * no longer does (a rollback, a reload into older code) gets them removed, as
 * {@link operationSuccess} would. The idempotency key and its stored outcome are unchanged.
 */
export function operationReplayBody(c: Context<{ Bindings: Env }>, body: string): string {
  if (getAuth(c).authType !== "clerk" || wantsPayout(c)) return body;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (!isRecord(parsed) || !isRecord(parsed.data)) return body;
  const { data } = parsed;
  const shown =
    "operation" in data
      ? { ...data, operation: withoutStoredPayout(data.operation) }
      : Array.isArray(data.operations)
        ? { ...data, operations: data.operations.map(withoutStoredPayout) }
        : data;
  return JSON.stringify({ ...parsed, data: shown });
}
