import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import {
  operationsPageSchema,
  refreshOperationSchema,
  submitOperationSchema,
} from "@sdp/types/operations";
import { z } from "zod";
import { successResponseSchema, withOpenApi } from "@/openapi/schemas/base";
import {
  EARN_OPERATION_EXAMPLES,
  operationResponseExample,
} from "@/openapi/schemas/earn-operation-examples";
import {
  emptyOperationBodySchema,
  operationIdParamsSchema,
  operationsListQuerySchema,
} from "@/routes/operations/schemas";
import { earnDepositConflictResponse, earnErrorResponses } from "./earn-errors";
import { EARN_GROUPS } from "./earn-groups";
import { DOCS_GROUP, declaredIdempotencyHeaders, jsonContent } from "./helpers";

/** Shared lifecycle contract; publication follows the owning module's release channel. */
export function registerOperationsPaths(registry: OpenAPIRegistry, publicOnly = false) {
  const security: Array<Record<string, string[]>> = publicOnly
    ? [{ apiKeyAuth: [] }]
    : [{ apiKeyAuth: [] }, { clerkBearerAuth: [] }];
  // Operations track Earn's actions, so the reference nests them under Earn as their own group.
  const approvalHeaders = z.object({
    "sdp-operation-features": z
      .literal("custody-deadline")
      .optional()
      .describe(
        "Include nextAction.expiresAt for pending async custody approvals. Omit for compatibility with older strict readers."
      ),
  });
  const common = { tags: ["Earn"], [DOCS_GROUP]: EARN_GROUPS.operations, security };
  registry.registerPath({
    ...common,
    method: "get",
    path: "/v1/operations",
    operationId: "listOperations",
    summary: "List operations",
    description:
      "Lists deposits and withdrawals in the authenticated project and environment, newest first. Pass ownerAddress to list one wallet's operations. Without a filter, the list holds only SDP custody wallet operations, and walletId narrows it to one wallet. status=active returns every operation not yet final, preparations included. status=movement excludes preparations before pagination. An exact status returns only that state, and no status returns full history. kind=earn.deposit or kind=earn.withdraw returns one type. operationIds takes up to 100 comma-separated IDs for a batched status read and doesn't widen which wallets you can see. Use limit=100 to read that whole set, or follow nextCursor. movementId returns the operation behind one Earn movement, such as an Earn transaction's moduleId. strategyId returns deposits into one strategy and withdrawals from its positions. Every filter applies before pagination. A returned operation can already show a newer final result than the status the filter matched. Solver-queue operations include the stored request state and dates in result.withdrawalRequest. Requires earn.read. Reading never starts execution.",
    request: { headers: approvalHeaders, query: operationsListQuerySchema },
    responses: {
      200: {
        description: "One operation page",
        content: jsonContent(
          successResponseSchema(
            withOpenApi(operationsPageSchema, { example: EARN_OPERATION_EXAMPLES.list })
          )
        ),
      },
      ...earnErrorResponses([400, 401, 403, 404, 429, 500, 503]),
    },
  });
  registry.registerPath({
    ...common,
    method: "get",
    path: "/v1/operations/{operationId}",
    operationId: "getOperation",
    summary: "Get an operation",
    description:
      "Returns an operation's status, terms, current actionId and version, nextAction and settlement result. Poll it after you submit or the owner's wallet broadcasts the prepared transaction directly. SDP checks finalized wallet history in the background and tracks the exact message after verifying every required signature. Incomplete history can leave the operation prepared even if the transaction landed. Keep the signed bytes and use submit with the same actionId and version if needed. nextAction says what to do next. sign_transaction means the owner signs, select_option means the position holds a recovery and you choose a route with refresh, and wait means keep polling the same attempt. queued, awaiting_signature, submitted and settling are in progress. For a queued withdrawal, submitted means its request is still confirming. A solver-queue withdrawal can stay settling after its payment window expires. Read result.withdrawalRequest for the stored request state, earliest payment time and end of the solver's payment window. Provider-order operations stay settling after opening-transfer finality until correlated finalized delivery is verified. A finalized receipt with a conflicting owner, token account or program, no credit despite complete token metadata, an observed non-positive owner credit, or a delivery slot at or before the finalized source slot holds the operation in settling with error PROVIDER_SETTLEMENT_MISMATCH; automatic provider settlement checks stop pending investigation. Conflicting mutable issuer reports, including reported output amounts, remain retryable and emit diagnostics. Do not resubmit the original transaction. Missing orders, delivery hashes, execution metadata, token-balance ownership or finalized source history remain unresolved; a provider refusal or refund alone never proves payout or nonexecution. completed means SDP verified delivery. For a selected recovery, result.settlementOutcome recovered means assets were released, not that withdrawal proceeds were paid. A release_current_redemption recovery reports settledAmount null, so read the position's parIntermediate for the intermediate token it left available. An earlier redemption operation covered by a finalized release ends failed with REDEMPTION_SUPERSEDED, with no settled amount or settlement outcome. That ends tracking, but it doesn't prove the redemption never ran or that it paid out, so never retry that original withdrawal automatically. cancelled means SDP verified the cancellation. For async custody, SDP either confirmed that the request was never sent or received a terminal cancellation from the provider. After the verified transaction opens an Earn withdrawal request, the operation follows that withdrawal's lifecycle. A later withdrawal cancellation or superseding redemption release can end it cancelled or failed with REDEMPTION_SUPERSEDED, respectively, while the custody transaction stays completed. SDP leaves nonce management to the provider. canCancel permits cancelling a preparation or requesting best-effort cancellation of open async custody execution, with earn.manage. Send sdp-operation-features: custody-deadline to include nextAction.expiresAt for an approval and omit the duplicate UTC cutoff from instructions. Requesting cancellation removes the approval prompt and wakes recovery. Acknowledged provider cancellation requests are only polled; declined or ambiguous requests retry at least five minutes apart. cancelRequestedAt on its own is only a pending request. result fields stay null until SDP knows their values. Requires earn.read and visibility of the operation's source.",
    request: { headers: approvalHeaders, params: operationIdParamsSchema },
    responses: {
      200: {
        description: "Current operation",
        content: jsonContent(operationResponseExample(EARN_OPERATION_EXAMPLES.get)),
      },
      ...earnErrorResponses([400, 401, 403, 404, 429, 500, 503]),
    },
  });
  const bodies = {
    submit: withOpenApi(submitOperationSchema, {
      example: { actionId: "opa_example", version: 1, signedTransaction: "AQ==" },
    }),
    refresh: withOpenApi(refreshOperationSchema, {
      example: { actionId: "opa_example", version: 1 },
    }),
    cancel: withOpenApi(emptyOperationBodySchema, { example: {} }),
  };
  for (const action of ["submit", "refresh", "cancel"] as const) {
    const response = operationResponseExample(EARN_OPERATION_EXAMPLES[action]);
    const errors = earnErrorResponses([400, 401, 403, 404, 409, 422, 429, 500, 501, 503]);
    if (action === "refresh") errors[409] = earnDepositConflictResponse;
    const descriptions = {
      submit:
        "Accepts the reviewed operation for execution and returns 202. Pass the current actionId and version. For an ownerAddress source, also pass signedTransaction, the prepared transaction signed in the owner's wallet and base64-encoded. SDP checks it against the stored message and the required signatures, then records your authorization. A worker handles execution and tracking, so poll GET /v1/operations/{operationId}. Once SDP has verified a direct wallet broadcast, it tracks that transaction without sending it again. Stale actions return 409. Requires earn.execute and the current action principal. Before each new signing or broadcast step, the worker rechecks the credential, execute permission, project membership and wallet binding. Losing authority stops new steps, but it never proves a transaction didn't run. The worker rechecks deposit eligibility for the recorded wallet and fund before SDP broadcasts or requests provider execution. While approval is pending, it rechecks permission without repeating the eligibility check. An eligibility refusal reports DEPOSIT_REFUSED while exposed signed bytes remain under observation; provider outages remain retryable. Withdrawals and settlement observation do not acquire a deposit eligibility gate. On a production project, submitting a deposit rechecks the organization's declared jurisdiction and returns 403 FORBIDDEN with details.reason region_unavailable and details.jurisdictionReason when it no longer admits the strategy, as preparation does. For SDP-submitted transactions, if the worker never sends the signed transaction, the operation ends failed with TRANSACTION_EXPIRED only once its blockhash has expired and every configured RPC endpoint misses it in a finalized read, with at least two different endpoints answering. With a single endpoint, an uncertain outcome stays pending. A vault exposure-cap refusal stops further broadcasts and reports DEPOSIT_REFUSED while SDP keeps watching for the signed transaction. The refusal becomes final only once SDP proves the transaction never ran. SDP still records a deposit it sees on chain, even when current caps or exposure reads refuse new deposits. For an SDP custody wallet, omit signedTransaction. Synchronous custodians return a signature for SDP submission. For an async-only custodian, the provider owns approvals, transaction lifetime, fee payment and broadcast. The provider sets the final fee, so terms.fees is null. Keep SOL in the source wallet. The worker records one immutable provider execution and polls it; sign_in_provider means approve at the custodian and keep polling without another submit. For provider-owned program calls, GET with sdp-operation-features: custody-deadline returns sign_in_provider.expiresAt as the approval deadline. The window starts at accepted submit and lasts 24 hours, or five minutes for a swap-funded deposit. At the deadline stop approving. SDP stops new requests, requests best-effort cancellation where possible and keeps observing the original identity. A failed or abandoned preflight before dispatch ends with CUSTODY_NOT_SENT. A cancellation confirmed before dispatch ends as cancelled. If the provider cannot confirm a potentially sent request, keep polling the original operation. Follow the support instructions in nextAction if the outcome remains unknown. A missing queued-withdrawal address reservation ends with TRANSACTION_EXPIRED before provider create. CUSTODY_APPROVAL_EXPIRED can accompany wait while the outcome is unresolved. Elapsed time alone never proves nonexecution. Cancellation is best effort. A transaction that executes can still settle. An uncertain provider create never authorizes a replacement. SDP reserves pending deposit exposure before provider acceptance and verifies finalized execution against the reviewed instructions before recording settlement. A completed receipt whose instructions, payer or fee exceed SDP requirements records CUSTODY_EXECUTION_REFUSED, holds its reservations and stays in settling for operator review. Keep tracking the same operation. A verified receipt resumes settlement. Confirmed absence of the intended effect ends the operation as failed. Sync-only endpoints reject async-only wallets with 400 BAD_REQUEST and details.reason async_custody_required. If a wallet policy at the provider refuses to sign, the operation ends failed with CUSTODY_POLICY_REFUSED. If the fee sponsor rejects the transaction during signing, the operation ends failed with SIGNING_REJECTED and no nextAction; retrying the same transaction will not help. Fee-payer lookup failures, sponsor authentication failures and unknown sponsor outcomes stay in recovery.",
      refresh:
        "Prepares a new unsigned transaction and terms before submission, including the new transaction's Solana network fee when available. It never signs, broadcasts or cancels anything. Pass the current actionId and version. Refreshing a deposit from an SDP custody wallet rechecks issuer eligibility. An ineligible wallet returns 409 CONFLICT with details.reason deposit_ineligible. If SDP cannot verify eligibility, refresh returns 503. To take another withdrawal route, add its id from terms.options as optionId; it's required while nextAction is select_option. Without optionId, a withdrawal keeps its route and returns 400 if that route has closed, never switching it for you. Review the returned action and sign it before you submit. After an accepted submit or a verified successful wallet broadcast, refresh returns 409 CONFLICT with details.reason operation_already_submitted, even after a definitive failure. Track that operation, and start a new deposit or withdrawal only after a known failure. Once the owner has a transaction to sign, refresh returns 409 with details.reason wallet_transaction_outcome_unknown, because SDP can't invalidate a transaction the owner already holds. A timeout, an expired blockhash or missing RPC history never permits a replacement. For 24 hours, replaying a successful refresh with the original Idempotency-Key returns the stored response without rebuilding. GET returns the current state. Requires earn.execute and a fresh admission check on the source.",
      cancel:
        "While canCancel is true before async dispatch or during pending custody approval, records cancelRequestedAt and wakes recovery to request cancellation at the custodian. SDP marks the operation cancelled when it confirms the request was never sent or the provider confirms cancellation. Otherwise keep polling for the final outcome. Cancellation can race broadcast. It is unavailable while dispatch is uncertain or execution is underway. For an undispatched preparation, cancels it immediately. Otherwise it returns 409 CONFLICT with one of three details.reason values. operation_already_submitted means SDP accepted a submit or verified a successful wallet broadcast, including while the operation is queued. wallet_transaction_outcome_unknown means the owner already has a transaction to sign, which SDP can't invalidate. operation_not_cancellable covers any other state. This route never cancels an onchain transaction, revokes a signature or stops a submitted queued withdrawal. Closing your own wallet's signing prompt needs no API call. Success either marks an undispatched preparation cancelled or records a pending async cancellation request. Requires earn.manage and current authority over the source.",
    };
    registry.registerPath({
      ...common,
      method: "post",
      path: `/v1/operations/{operationId}/${action}`,
      operationId: `${action}Operation`,
      summary:
        action === "cancel"
          ? "Cancel a preparation"
          : `${action[0]?.toUpperCase()}${action.slice(1)} an operation`,
      description: descriptions[action],
      request: {
        headers: declaredIdempotencyHeaders({
          key: "required",
          serverErrors: "rerun",
          committedServerErrors: "store",
        }),
        params: operationIdParamsSchema,
        body: {
          required: true,
          content: jsonContent(bodies[action]),
        },
      },
      responses: {
        ...(action === "cancel"
          ? {
              200: { description: "Cancelled preparation", content: jsonContent(response) },
            }
          : {
              202: {
                description:
                  action === "refresh"
                    ? "Rebuilt preparation. Review the returned transaction."
                    : "Submission accepted. Poll the operation for progress.",
                content: jsonContent(response),
              },
            }),
        ...errors,
      },
    });
  }
}
