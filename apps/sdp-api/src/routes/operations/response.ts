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
import { z } from "zod";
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

/**
 * A stored operation, read only as far as the payout swap's fields: everything else passes
 * through untouched, so a body stored by an older or newer revision still replays.
 */
const storedOperationSchema = z.looseObject({
  intent: z.looseObject({
    payoutMint: z.string().optional(),
    payoutSlippageBps: z.number().optional(),
  }),
  terms: z.looseObject({ payout: z.unknown().optional() }),
  result: z.looseObject({ settledPayout: z.unknown().optional() }).nullable(),
});

/** A stored success envelope holding one operation. */
const storedOperationAnswerSchema = z.looseObject({
  data: z.looseObject({ operation: storedOperationSchema }),
});

/** A stored success envelope holding a page of operations. */
const storedOperationsPageSchema = z.looseObject({
  data: z.looseObject({ operations: z.array(storedOperationSchema) }),
});

/** A stored operation's JSON, without the payout swap's fields. */
function withoutStoredPayout(operation: z.infer<typeof storedOperationSchema>) {
  const { payoutMint: _mint, payoutSlippageBps: _bps, ...intent } = operation.intent;
  const { payout: _payout, ...terms } = operation.terms;
  const result =
    operation.result === null
      ? null
      : (({ settledPayout: _settled, ...rest }) => rest)(operation.result);
  return { ...operation, intent, terms, result };
}

/**
 * The stored body a retry replays, in the format this request asks for. A dashboard response
 * stored for a tab that advertised `payout-terms` keeps those fields; a retry from a tab that
 * no longer does (a rollback, a reload into older code) gets them removed, as
 * {@link operationSuccess} would. The idempotency key and its stored outcome are unchanged.
 * A body that isn't a stored operation response replays as it was.
 */
export function operationReplayBody(c: Context<{ Bindings: Env }>, body: string): string {
  if (getAuth(c).authType !== "clerk" || wantsPayout(c)) return body;
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return body;
  }
  const answer = storedOperationAnswerSchema.safeParse(json);
  if (answer.success) {
    const { data } = answer.data;
    return JSON.stringify({
      ...answer.data,
      data: { ...data, operation: withoutStoredPayout(data.operation) },
    });
  }
  const page = storedOperationsPageSchema.safeParse(json);
  if (page.success) {
    const { data } = page.data;
    return JSON.stringify({
      ...page.data,
      data: { ...data, operations: data.operations.map(withoutStoredPayout) },
    });
  }
  return body;
}
