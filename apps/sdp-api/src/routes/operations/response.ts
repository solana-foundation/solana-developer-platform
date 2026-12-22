import {
  type dashboardOperationsPageSchema,
  OPERATION_FEATURES,
  OPERATION_FEATURES_HEADER,
  type Operation,
  type OperationFeature,
  type OperationResponse,
  operationFeatures,
  splitOperationQuote,
  withAdvertisedKeys,
} from "@sdp/types/operations";
import type { Context } from "hono";
import { z } from "zod";
import { getAuth, walletAccessAllows } from "@/lib/auth";
import { success } from "@/lib/response";
import type { AppContext } from "@/routes/earn/context";
import type { Env } from "@/types/env";

/**
 * The optional fields a dashboard request advertises it reads. Strict readers reject unknown
 * keys, so a tab that doesn't advertise `payout-terms` or `payout-movement` gets the operation
 * without those fields, as before.
 */
function advertised(c: Context<{ Bindings: Env }>): OperationFeature[] {
  return operationFeatures(c.req.header(OPERATION_FEATURES_HEADER));
}

/** Whether the request reads every field that can be hidden, so nothing needs dropping. */
function readsEveryField(features: readonly OperationFeature[]): boolean {
  return (
    features.includes(OPERATION_FEATURES.payoutTerms) &&
    features.includes(OPERATION_FEATURES.payoutMovement)
  );
}

function dashboardOperation(
  operation: Operation,
  features: readonly OperationFeature[]
): Operation {
  // The dashboard uses custody wallets. Existing tabs parse intent strictly.
  const { sponsorFees, ...intent } = operation.intent;
  const shown = withAdvertisedKeys({ ...operation, intent }, features);
  // API-only custody review. Existing dashboard readers reject new terms.
  const { transactionSummary, ...terms } = splitOperationQuote(shown.terms).terms;
  return { ...shown, terms };
}

/**
 * The API ships before web. Older tabs reject unknown terms and the previous
 * proxy forwards them unchanged. Omit hidden fields before idempotency stores
 * the dashboard response so a rollback can replay it verbatim. A tab that
 * advertises `payout-terms` gets the payout swap's fields, and one that advertises
 * `payout-movement` gets a queued withdrawal's `result.movementId`. API keys have
 * their own replay principal and always receive the available inline quote.
 */
export function operationSuccess(
  c: AppContext,
  data: OperationResponse | z.infer<typeof dashboardOperationsPageSchema>,
  status: 200 | 202 = 200
) {
  const auth = getAuth(c);
  const features = advertised(c);
  if (auth.authType === "clerk") c.header("Vary", OPERATION_FEATURES_HEADER, { append: true });
  function project(operation: Operation): Operation {
    if (auth.authType === "clerk") return dashboardOperation(operation, features);
    // History remains project-wide. Only show the new account details for a wallet the key can open.
    const { transactionSummary, ...terms } = operation.terms;
    if (transactionSummary && !walletAccessAllows(auth.walletAccess, transactionSummary.walletId))
      return { ...operation, terms };
    return operation;
  }
  const shown =
    "operation" in data
      ? { operation: project(data.operation) }
      : { ...data, operations: data.operations.map(project) };
  return success(c, shown, status);
}

/**
 * A stored operation, read only as far as where the payout swap's fields sit: everything else
 * passes through untouched, so a body stored by an older or newer revision still replays.
 */
const storedOperationSchema = z.looseObject({
  intent: z.looseObject({}),
  terms: z.looseObject({}),
  result: z.looseObject({}).nullable(),
});

/** A stored success envelope holding one operation. */
const storedOperationAnswerSchema = z.looseObject({
  data: z.looseObject({ operation: storedOperationSchema }),
});

/** A stored success envelope holding a page of operations. */
const storedOperationsPageSchema = z.looseObject({
  data: z.looseObject({ operations: z.array(storedOperationSchema) }),
});

/**
 * The stored body a retry replays, in the format this request asks for. A dashboard response
 * stored for a tab that advertised `payout-terms` or `payout-movement` keeps those fields; a
 * retry from a tab that no longer does (a rollback, a reload into older code) gets them removed, as
 * {@link operationSuccess} would. The idempotency key and its stored outcome are unchanged.
 * A body that isn't a stored operation response replays as it was.
 */
export function operationReplayBody(c: Context<{ Bindings: Env }>, body: string): string {
  const features = advertised(c);
  if (getAuth(c).authType !== "clerk" || readsEveryField(features)) return body;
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
      data: { ...data, operation: withAdvertisedKeys(data.operation, features) },
    });
  }
  const page = storedOperationsPageSchema.safeParse(json);
  if (page.success) {
    const { data } = page.data;
    return JSON.stringify({
      ...page.data,
      data: {
        ...data,
        operations: data.operations.map((operation) => withAdvertisedKeys(operation, features)),
      },
    });
  }
  return body;
}
