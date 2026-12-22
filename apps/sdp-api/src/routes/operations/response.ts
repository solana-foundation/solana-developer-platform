import {
  type dashboardOperationsPageSchema,
  OPERATION_FEATURES,
  OPERATION_FEATURES_HEADER,
  type Operation,
  type OperationFeature,
  type OperationResponse,
  operationFeatures,
  readableOperationNextActionSchema,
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
 * Older dashboard tabs reject unknown fields. Only send fields the tab advertises.
 */
function advertised(c: Context<{ Bindings: Env }>): OperationFeature[] {
  return operationFeatures(c.req.header(OPERATION_FEATURES_HEADER));
}

/** Whether the request reads every field that can be hidden, so nothing needs dropping. */
function readsEveryField(features: readonly OperationFeature[]): boolean {
  return (
    features.includes(OPERATION_FEATURES.payoutTerms) &&
    features.includes(OPERATION_FEATURES.payoutMovement) &&
    features.includes(OPERATION_FEATURES.requestAmount)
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
 * the dashboard response so a rollback can replay it. API keys have their
 * own replay principal and always receive the available inline quote.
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
 * A stored operation, read only where optional fields sit. Everything else
 * passes through untouched, so a body stored by an older or newer revision still replays.
 */
const storedOperationSchema = z.looseObject({
  nextAction: z.unknown().optional(),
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
 * Strip fields the retrying tab cannot read, as operationSuccess would.
 * Preserve the stored outcome and any unrelated response.
 */
export function operationReplayBody(c: Context<{ Bindings: Env }>, body: string): string {
  const features = advertised(c);
  const filter = getAuth(c).authType === "clerk" && !readsEveryField(features);
  // A pre-upgrade success can outlive the route-choice action. Keep other
  // stored bodies byte-for-byte when no dashboard projection is required.
  if (!filter && !body.includes("select_option")) return body;
  function project(operation: z.infer<typeof storedOperationSchema>) {
    const action = readableOperationNextActionSchema.safeParse(operation.nextAction);
    const current = action.success ? { ...operation, nextAction: action.data } : operation;
    return filter ? withAdvertisedKeys(current, features) : current;
  }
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
      data: { ...data, operation: project(data.operation) },
    });
  }
  const page = storedOperationsPageSchema.safeParse(json);
  if (page.success) {
    const { data } = page.data;
    return JSON.stringify({
      ...page.data,
      data: {
        ...data,
        operations: data.operations.map(project),
      },
    });
  }
  return body;
}
