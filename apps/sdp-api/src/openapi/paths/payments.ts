import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import { errorResponseSchema } from "@/openapi/schemas/base";

import {
  activateRecurringPaymentRequestSchema,
  createOnrampQuoteRequestSchema,
  createPaymentRequestRequestSchema,
  createRecurringPaymentRequestSchema,
  createSubscriptionPlanRequestSchema,
  createSubscriptionRequestSchema,
  createTransferBatchRequestSchema,
  createTransferRequestSchema,
  estimateTransferBatchRequestSchema,
  paymentListRecurringPaymentsQuerySchema,
  paymentListRequestsQuerySchema,
  paymentListSubscriptionCollectionAttemptsQuerySchema,
  paymentListSubscriptionPlansQuerySchema,
  paymentListSubscriptionsQuerySchema,
  paymentListTransferBatchesQuerySchema,
  paymentListTransfersQuerySchema,
  paymentOfframpCurrenciesQuerySchema,
  paymentOnrampCurrenciesQuerySchema,
  paymentRecurringPaymentIdParamsSchema,
  paymentRequestIdParamsSchema,
  paymentSubscriptionIdParamsSchema,
  paymentSubscriptionPlanIdParamsSchema,
  paymentTransferBatchIdParamsSchema,
  paymentTransferIdParamsSchema,
  paymentWalletIdParamsSchema,
  prepareSubscriptionAuthorizationRequestSchema,
  prepareSubscriptionCollectionRequestSchema,
  prepareSubscriptionLifecycleRequestSchema,
  prepareSubscriptionPlanCreateRequestSchema,
  simulateSandboxTransferRequestSchema,
  updateRecurringPaymentRequestSchema,
  updateSubscriptionPlanRequestSchema,
} from "@/openapi/schemas/payments";
import { walletBalancesQuerySchema } from "@/routes/payments/wallet-balances/schemas";
import {
  DOCS_GROUP,
  declaredIdempotencyHeaders,
  errorResponses,
  type IdempotencyDocumentation,
  jsonContent,
} from "./helpers";
import {
  createdPaymentRequestResponse,
  offrampCurrenciesResponse,
  onrampCurrenciesResponse,
  onrampQuoteResponse,
  paymentRecurringPaymentCollectionResponse,
  paymentRecurringPaymentListResponse,
  paymentRecurringPaymentResponse,
  paymentRequestLinkResponse,
  paymentRequestListResponse,
  paymentRequestResponse,
  paymentSubscriptionCollectionAttemptListResponse,
  paymentSubscriptionListResponse,
  paymentSubscriptionPlanListResponse,
  paymentSubscriptionPlanResponse,
  paymentSubscriptionResponse,
  preparePaymentSubscriptionAuthorizationResponse,
  preparePaymentSubscriptionCollectionResponse,
  preparePaymentSubscriptionLifecycleResponse,
  preparePaymentSubscriptionPlanResponse,
  transferBatchEstimateResponse,
  transferBatchListResponse,
  transferBatchResponse,
  transferListResponse,
  transferResponse,
  walletBalancesResponse,
} from "./responses";

/** Where each Payments operation sits in the API reference (`DOCS_GROUP`). */
export const PAYMENT_GROUPS = {
  balances: "Balances and transactions",
  transfers: "Transfers",
  transferBatches: "Transfer batches",
  recurringPayments: "Recurring payments",
  paymentRequests: "Payment requests",
  subscriptionPlans: "Subscription plans",
  subscriptions: "Subscriptions",
  ramps: "Ramps",
} as const;

const synchronousWalletRequired =
  "For `async_custody_required`, use a wallet that supports synchronous signing.";

// Each matches the route's `idempotent()` step (ADR 0009); spec.test.ts checks.
// Transfers and batches store any answer once their row is written.
const movementPolicy = {
  key: "required",
  serverErrors: "rerun",
  recovery: "record",
  storesAnswerAfterRecord: true,
  storesSigningRefusal: true,
} satisfies IdempotencyDocumentation;
const transferKeyHeaders = declaredIdempotencyHeaders({
  ...movementPolicy,
  committedServerErrors: "recover",
});
const batchKeyHeaders = declaredIdempotencyHeaders(movementPolicy);
const recurringPolicy = {
  key: "required",
  serverErrors: "rerun",
  recovery: "record",
} satisfies IdempotencyDocumentation;
const keyRequiredRerunHeaders = declaredIdempotencyHeaders(recurringPolicy);
const recurringSigningHeaders = declaredIdempotencyHeaders({
  ...recurringPolicy,
  storesSigningRefusal: true,
});
const keyAcceptedHeaders = declaredIdempotencyHeaders({
  key: "accepted",
  serverErrors: "store",
});
const keyAcceptedRerunHeaders = declaredIdempotencyHeaders({
  key: "accepted",
  serverErrors: "rerun",
});

export function registerPaymentsPaths(registry: OpenAPIRegistry) {
  // ═══════════════════════════════════════════════════════════════════════════
  // Wallet Controls (custody-backed)
  // ═══════════════════════════════════════════════════════════════════════════

  registry.registerPath({
    method: "get",
    path: "/v1/payments/wallets/{walletId}/balances",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.balances,
    summary: "Get wallet balances",
    operationId: "getPaymentWalletBalances",
    description:
      "Returns SOL and token balances for a custody wallet. Each token balance covers only the wallet's associated token account for that mint.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: paymentWalletIdParamsSchema,
      query: walletBalancesQuerySchema,
    },
    responses: {
      200: {
        description: "Wallet balances",
        content: jsonContent(
          walletBalancesResponse.extend({
            data: walletBalancesResponse.shape.data.extend({
              balanceReadContext: z
                .object({
                  minimumSlot: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
                })
                .optional(),
            }),
          })
        ),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500, 503], {
        503: "A balance read failed. SDP returns no partial totals or zero substitutes.",
      }),
    },
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Transfers
  // ═══════════════════════════════════════════════════════════════════════════

  registry.registerPath({
    method: "post",
    path: "/v1/payments/transfers/execute",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.transfers,
    summary: "Execute a provider-signed transfer",
    operationId: "executePaymentTransfer",
    description:
      "Sends a transfer from a custody wallet. Track a `processing` transfer by ID, including during [provider approval](/docs/payments/concepts#transfer-execution). Sending a replacement could pay twice.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: transferKeyHeaders,
      body: {
        required: true,
        content: jsonContent(createTransferRequestSchema),
      },
    },
    responses: {
      200: {
        description:
          "Check the transfer status. A `processing` transfer may already have a signature.",
        content: jsonContent(transferResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503], {
        400: `A source wallet without an associated token account for the mint returns \`BAD_REQUEST\`. For \`TRANSACTION_FAILED\` due to insufficient funds, fund the source wallet and use a new key after confirming failure. ${synchronousWalletRequired}`,
        409: "`AMOUNT_BELOW_RENT_MINIMUM` means the SOL payment would leave a new recipient or the source with a positive balance below the rent minimum. Nothing was sent.",
        422: "For `CUSTODY_POLICY_REFUSED`, the provider declined to sign. Check the named provider's wallet policy. For `IDEMPOTENCY_KEY_REUSED`, restore the original request.",
      }),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/transfers",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.transfers,
    summary: "List transfers",
    operationId: "listPaymentTransfers",
    description:
      "Lists recorded transfers, including deposits SDP recorded (`kind: deposit`). Filter by `custodyWalletId` for one wallet or set `includeObserved=true` for on-chain activity SDP has not recorded.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: paymentListTransfersQuerySchema,
    },
    responses: {
      200: {
        description: "Transfer list",
        content: jsonContent(transferListResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/transfers/{transferId}",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.transfers,
    summary: "Get transfer",
    operationId: "getPaymentTransfer",
    description: "Returns a transfer's status, signature and any error.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: paymentTransferIdParamsSchema,
    },
    responses: {
      200: {
        description: "Transfer details",
        content: jsonContent(transferResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/transfer-batches/estimate",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.transferBatches,
    summary: "Estimate transfer batch",
    operationId: "estimatePaymentTransferBatch",
    description:
      "Estimates the number of transactions and network fees for a batch without sending it. Check `warnings` for SOL balances below the rent minimum.",
    security: [{ apiKeyAuth: [] }],
    request: {
      body: {
        required: true,
        content: jsonContent(estimateTransferBatchRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Transfer batch estimate",
        content: jsonContent(transferBatchEstimateResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500, 503], {
        400: synchronousWalletRequired,
        503: "For `ESTIMATE_NOT_AVAILABLE`, retry the estimate. SDP couldn't price every transaction.",
      }),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/transfer-batches/execute",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.transferBatches,
    summary: "Execute a provider-signed transfer batch",
    operationId: "executePaymentTransferBatch",
    description:
      "Pays multiple recipients from one wallet in one or more provider-signed transactions. Check each recipient's status and [retry only failures](/docs/payments/send-payouts#recovering-from-a-partial-failure).",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: batchKeyHeaders,
      body: {
        required: true,
        content: jsonContent(createTransferBatchRequestSchema),
      },
    },
    responses: {
      200: {
        description:
          "The batch can include failed payments. Check each recipient’s status and `error`, even on a successful response.",
        content: jsonContent(transferBatchResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503], {
        400: `${synchronousWalletRequired} Token payments require the source wallet's associated token account for the mint.`,
        404: "Check that every counterparty account is active and belongs to the project.",
        409: "Check `error.details` for the [payout run](/docs/payments/send-payouts#one-batch-per-payout-run) or affected recipients. Look for `TRANSFER_BATCH_RUN_EXISTS`, `TRANSFER_BATCH_DESTINATION_CHANGED`, `AMOUNT_BELOW_RENT_MINIMUM` or `SPONSORED_RENT_OVER_CAP`.",
      }),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/transfer-batches/{batchId}/retry",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.transferBatches,
    summary: "Retry a transfer batch's failed recipients",
    operationId: "retryPaymentTransferBatch",
    description:
      "Resends only failed payments to the addresses recorded in the batch. Use a new key for each deliberate retry. Reuse that key if the response is lost.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: batchKeyHeaders,
      params: paymentTransferBatchIdParamsSchema,
    },
    responses: {
      200: {
        description:
          "Resent recipients link to their new transfers. Pending and processing payments may still land and are excluded.",
        content: jsonContent(transferBatchResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503], {
        400: synchronousWalletRequired,
        409: "For `TRANSFER_BATCH_NOTHING_TO_RETRY` or `TRANSFER_BATCH_RETRY_CLAIMED`, read the batch again. For `TRANSFER_BATCH_DESTINATION_CHANGED`, review `details.recipientIds` before paying separately. Check SOL amounts for `AMOUNT_BELOW_RENT_MINIMUM`.",
      }),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/transfer-batches",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.transferBatches,
    summary: "List transfer batches",
    operationId: "listPaymentTransferBatches",
    description: "Lists transfer batches for the current project or organization.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: paymentListTransferBatchesQuerySchema,
    },
    responses: {
      200: {
        description: "Transfer batch list",
        content: jsonContent(transferBatchListResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/transfer-batches/{batchId}",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.transferBatches,
    summary: "Get transfer batch",
    operationId: "getPaymentTransferBatch",
    description: "Returns a batch with each recipient's status and a summary of each transfer.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: paymentTransferBatchIdParamsSchema,
    },
    responses: {
      200: {
        description: "Transfer batch details",
        content: jsonContent(transferBatchResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/recurring-payments",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.recurringPayments,
    summary: "Create recurring payment",
    operationId: "createPaymentRecurringPayment",
    description:
      "Saves a schedule for payments from a custody wallet to a counterparty's wallet. Activate it before collecting payments.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyRequiredRerunHeaders,
      body: {
        required: true,
        content: jsonContent(createRecurringPaymentRequestSchema),
      },
    },
    responses: {
      201: {
        description: "Recurring payment created",
        content: jsonContent(paymentRecurringPaymentResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 503], {
        400: synchronousWalletRequired,
      }),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/recurring-payments",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.recurringPayments,
    summary: "List recurring payments",
    operationId: "listPaymentRecurringPayments",
    description: "Lists outgoing recurring payments for the current project or organization.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: paymentListRecurringPaymentsQuerySchema,
    },
    responses: {
      200: {
        description: "Recurring payment list",
        content: jsonContent(paymentRecurringPaymentListResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/v1/payments/recurring-payments/{id}",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.recurringPayments,
    summary: "Update recurring payment",
    operationId: "updatePaymentRecurringPayment",
    description:
      "Updates a recurring payment. Changing an active schedule's terms, wallet, recipient or token replaces its on-chain subscription. Metadata and due dates update in place.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: recurringSigningHeaders,
      params: paymentRecurringPaymentIdParamsSchema,
      body: {
        required: true,
        content: jsonContent(updateRecurringPaymentRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Recurring payment updated",
        content: jsonContent(paymentRecurringPaymentResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503], {
        400: synchronousWalletRequired,
        409: "For `RECURRING_PAYMENT_CHANGED`, read the current schedule and review it again. For `IDEMPOTENCY_KEY_IN_FLIGHT`, wait for `Retry-After` and reuse the key.",
        503: "After an interrupted edit, read the schedule before retrying with the same key. SDP resumes from the last recorded step. An unrecorded step may run again.",
      }),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/recurring-payments/{id}/activate",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.recurringPayments,
    summary: "Activate recurring payment",
    operationId: "activatePaymentRecurringPayment",
    description:
      "Creates the on-chain plan and authorizes a pending recurring payment. Allow the token program's `Approve` instruction in the wallet policy for activation and collection.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: recurringSigningHeaders,
      params: paymentRecurringPaymentIdParamsSchema,
      body: {
        required: false,
        content: jsonContent(activateRecurringPaymentRequestSchema),
      },
    },
    responses: {
      200: {
        description:
          "Activation approves zero tokens. Each collection approves only its own amount in the same transaction as the transfer.",
        content: jsonContent(paymentRecurringPaymentResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503], {
        400: synchronousWalletRequired,
        404: "Both the counterparty and its account must be active. A missing recipient blocks new signatures. Previously submitted transactions can still confirm.",
        409: "If activation is already processing, poll the schedule for its outcome. For `RECURRING_PAYMENT_CHANGED`, review the updated terms. If the account address changed (`CONFLICT`), cancel the schedule and create one for the new address.",
      }),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/recurring-payments/{id}/cancel",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.recurringPayments,
    summary: "Cancel recurring payment",
    operationId: "cancelPaymentRecurringPayment",
    description:
      "Permanently stops a pending, active or paused schedule. Pending schedules cancel off chain. Check `tokenApproval` to see whether another schedule still uses the approval.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: recurringSigningHeaders,
      params: paymentRecurringPaymentIdParamsSchema,
    },
    responses: {
      200: {
        description: "Recurring payment canceled",
        content: jsonContent(paymentRecurringPaymentResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503], {
        400: synchronousWalletRequired,
      }),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/requests",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.paymentRequests,
    summary: "Create payment request",
    operationId: "createPaymentRequest",
    description:
      "Creates a hosted link for a payment to a custody wallet. Use the provider's `walletId` from `GET /v1/wallets`. Save `publicToken` to share the link.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyAcceptedHeaders,
      body: {
        required: true,
        content: jsonContent(createPaymentRequestRequestSchema),
      },
    },
    responses: {
      201: {
        description: "Payment request created",
        content: jsonContent(createdPaymentRequestResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 503], {
        400: "Use a positive decimal amount with at most the token's precision.",
        404: "The provider wallet ID is unknown or outside this project.",
        409: "`AMOUNT_BELOW_RENT_MINIMUM` means the SOL request would fund a new account below the rent minimum.",
      }),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/requests",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.paymentRequests,
    summary: "List payment requests",
    operationId: "listPaymentRequests",
    description:
      "Lists the project's payment requests, newest first. Expired links show `expired`. Use the link token endpoint to retrieve `publicToken`.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: paymentListRequestsQuerySchema,
    },
    responses: {
      200: {
        description: "Payment request list",
        content: jsonContent(paymentRequestListResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/requests/{paymentRequestId}",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.paymentRequests,
    summary: "Get payment request",
    operationId: "getPaymentRequest",
    description:
      "Returns a payment request and its current status. Use the link token endpoint to retrieve `publicToken`.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: paymentRequestIdParamsSchema,
    },
    responses: {
      200: {
        description: "Payment request",
        content: jsonContent(paymentRequestResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/requests/{paymentRequestId}/link-token",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.paymentRequests,
    summary: "Get payment request link token",
    operationId: "getPaymentRequestLinkToken",
    description:
      "Returns the token for a hosted payment link, even after expiry. Anyone with the token can build a sponsored payment while the request is open.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: paymentRequestIdParamsSchema,
    },
    responses: {
      200: {
        description: "Payment request link token",
        content: jsonContent(paymentRequestLinkResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/requests/{paymentRequestId}/cancel",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.paymentRequests,
    summary: "Cancel payment request",
    operationId: "cancelPaymentRequest",
    description:
      "Closes a payment link to new transactions. A previously signed payment can still land. If it does, the request shows `paid` with `paidLate` set.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyAcceptedRerunHeaders,
      params: paymentRequestIdParamsSchema,
    },
    responses: {
      200: {
        description: "The payment link is closed. Cancelling again returns the same request.",
        content: jsonContent(paymentRequestResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503], {
        409: "Paid or expired requests can't be cancelled. If a sponsored transaction could still land, wait for its blockhash to expire and check the request again.",
      }),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/recurring-payments/{id}/collect",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.recurringPayments,
    summary: "Collect recurring payment",
    operationId: "collectPaymentRecurringPayment",
    description:
      "Starts a collection for a payment that's due. Track the returned transfer if it's still `processing`. The next due date advances only after confirmation.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: recurringSigningHeaders,
      params: paymentRecurringPaymentIdParamsSchema,
    },
    responses: {
      200: {
        description: "Recurring payment collection result",
        content: jsonContent(paymentRecurringPaymentCollectionResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503], {
        400: `For \`TRANSACTION_FAILED\` due to insufficient funds, check \`error\` on the attempt and transfer, then fund the wallet. ${synchronousWalletRequired}`,
        409: "Poll collection attempts while a collection is processing. If `pausedReason` is `destination_unavailable`, cancel the schedule and create one with an active recipient. SDP signs no new collection while paused. An earlier one may still settle.",
      }),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/recurring-payments/{id}/resume",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.recurringPayments,
    summary: "Resume recurring payment",
    operationId: "resumePaymentRecurringPayment",
    description:
      "Resumes a paused schedule without signing again. This resets the failure count and skips billing periods that have ended. Cancelled schedules can't resume.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyRequiredRerunHeaders,
      params: paymentRecurringPaymentIdParamsSchema,
    },
    responses: {
      200: {
        description: "Recurring payment resumed",
        content: jsonContent(paymentRecurringPaymentResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503], {
        400: synchronousWalletRequired,
        409: "Resume requires an active counterparty and account with the original `destinationAddress`. To pay a new address, cancel the schedule and create a new one.",
      }),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/recurring-payments/{id}",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.recurringPayments,
    summary: "Get recurring payment",
    operationId: "getPaymentRecurringPayment",
    description: "Returns a recurring payment's schedule and status.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: paymentRecurringPaymentIdParamsSchema,
    },
    responses: {
      200: {
        description: "Recurring payment",
        content: jsonContent(paymentRecurringPaymentResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/recurring-payments/{id}/collection-attempts",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.recurringPayments,
    summary: "List recurring payment collection attempts",
    operationId: "listPaymentRecurringPaymentCollectionAttempts",
    description:
      "Lists collection attempts, newest first, including those from replaced subscriptions. A schedule has no attempts before activation.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: paymentRecurringPaymentIdParamsSchema,
      query: paymentListSubscriptionCollectionAttemptsQuerySchema,
    },
    responses: {
      200: {
        description: "Collection attempt list",
        content: jsonContent(paymentSubscriptionCollectionAttemptListResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/subscription-plans",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptionPlans,
    summary: "Create subscription plan",
    operationId: "createPaymentSubscriptionPlan",
    description:
      "Saves the plan in SDP. Build, sign and submit the plan creation transaction to create it on-chain.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyAcceptedHeaders,
      body: {
        required: true,
        content: jsonContent(createSubscriptionPlanRequestSchema),
      },
    },
    responses: {
      201: {
        description: "Subscription plan created",
        content: jsonContent(paymentSubscriptionPlanResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/subscription-plans",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptionPlans,
    summary: "List subscription plans",
    operationId: "listPaymentSubscriptionPlans",
    description: "Lists subscription plans.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: paymentListSubscriptionPlansQuerySchema,
    },
    responses: {
      200: {
        description: "Subscription plan list",
        content: jsonContent(paymentSubscriptionPlanListResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/subscription-plans/{planId}/create/build-unsigned-transaction",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptionPlans,
    summary: "Build unsigned subscription plan creation transaction",
    operationId: "buildPaymentSubscriptionPlanCreateUnsignedTransaction",
    description:
      "Builds an unsigned transaction to create the plan on-chain. SDP saves the plan address. Your app must sign and submit the transaction.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: paymentSubscriptionPlanIdParamsSchema,
      body: {
        required: false,
        content: jsonContent(prepareSubscriptionPlanCreateRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Subscription plan creation prepared",
        content: jsonContent(preparePaymentSubscriptionPlanResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/subscription-plans/{planId}",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptionPlans,
    summary: "Get subscription plan",
    operationId: "getPaymentSubscriptionPlan",
    description: "Returns a subscription plan and its on-chain identifiers.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: paymentSubscriptionPlanIdParamsSchema,
    },
    responses: {
      200: {
        description: "Subscription plan",
        content: jsonContent(paymentSubscriptionPlanResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/v1/payments/subscription-plans/{planId}",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptionPlans,
    summary: "Update subscription plan",
    operationId: "updatePaymentSubscriptionPlan",
    description: "Updates mutable subscription plan fields and on-chain identifiers.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyAcceptedHeaders,
      params: paymentSubscriptionPlanIdParamsSchema,
      body: {
        required: true,
        content: jsonContent(updateSubscriptionPlanRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Subscription plan updated",
        content: jsonContent(paymentSubscriptionPlanResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/subscriptions",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptions,
    summary: "Create subscription",
    operationId: "createPaymentSubscription",
    description:
      "Creates a subscription for a counterparty. The subscriber must still sign the authorization. For a wallet in your organization, use a recurring payment instead.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyAcceptedHeaders,
      body: {
        required: true,
        content: jsonContent(createSubscriptionRequestSchema),
      },
    },
    responses: {
      201: {
        description: "Subscription created",
        content: jsonContent(paymentSubscriptionResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500], {
        409: "Use a recurring payment for a subscriber wallet managed by your organization in SDP.",
      }),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/subscriptions",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptions,
    summary: "List subscriptions",
    operationId: "listPaymentSubscriptions",
    description:
      "Lists subscriptions. Use `dueBefore` to include payments due at or before a given time.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: paymentListSubscriptionsQuerySchema,
    },
    responses: {
      200: {
        description: "Subscription list",
        content: jsonContent(paymentSubscriptionListResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/subscriptions/{subscriptionId}/authorize/build-unsigned-transaction",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptions,
    summary: "Build unsigned subscription authorization transaction",
    operationId: "buildPaymentSubscriptionAuthorizationUnsignedTransaction",
    description:
      "Builds an unsigned transaction to authorize the subscription and join the plan. The subscriber signs it and your app submits it.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: paymentSubscriptionIdParamsSchema,
      body: {
        required: true,
        content: jsonContent(prepareSubscriptionAuthorizationRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Subscription authorization prepared",
        content: jsonContent(preparePaymentSubscriptionAuthorizationResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500, 503], {
        409: "Use a recurring payment for a subscriber wallet managed by your organization in SDP.",
      }),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/subscriptions/{subscriptionId}/cancel/build-unsigned-transaction",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptions,
    summary: "Build unsigned subscription cancellation transaction",
    operationId: "buildPaymentSubscriptionCancelUnsignedTransaction",
    description:
      "Builds an unsigned transaction to cancel a subscription. The subscriber signs it and your app submits it.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: paymentSubscriptionIdParamsSchema,
      body: {
        required: false,
        content: jsonContent(prepareSubscriptionLifecycleRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Subscription cancellation prepared",
        content: jsonContent(preparePaymentSubscriptionLifecycleResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500, 503]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/subscriptions/{subscriptionId}/resume/build-unsigned-transaction",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptions,
    summary: "Build unsigned subscription resume transaction",
    operationId: "buildPaymentSubscriptionResumeUnsignedTransaction",
    description:
      "Builds an unsigned transaction to resume a cancelled subscription before revocation. The subscriber signs it and your app submits it.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: paymentSubscriptionIdParamsSchema,
      body: {
        required: false,
        content: jsonContent(prepareSubscriptionLifecycleRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Subscription resume prepared",
        content: jsonContent(preparePaymentSubscriptionLifecycleResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500, 503], {
        409: "Cancelling a recurring payment is final. Its underlying subscription can't resume.",
      }),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/subscriptions/{subscriptionId}/collect/build-unsigned-transaction",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptions,
    summary: "Build unsigned subscription collection transaction",
    operationId: "buildPaymentSubscriptionCollectionUnsignedTransaction",
    description:
      "Builds an unsigned transaction to collect from an active subscription. The collector signs and submits it with the fee payer.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: paymentSubscriptionIdParamsSchema,
      body: {
        required: true,
        content: jsonContent(prepareSubscriptionCollectionRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Subscription collection prepared",
        content: jsonContent(preparePaymentSubscriptionCollectionResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500, 503], {
        409: "For an organization wallet or a subscription tied to a recurring payment, collect through the recurring payment.",
      }),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/subscriptions/{subscriptionId}",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptions,
    summary: "Get subscription",
    operationId: "getPaymentSubscription",
    description: "Returns a subscription and its current status.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: paymentSubscriptionIdParamsSchema,
    },
    responses: {
      200: {
        description: "Subscription",
        content: jsonContent(paymentSubscriptionResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/subscriptions/{subscriptionId}/collection-attempts",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptions,
    summary: "List subscription collection attempts",
    operationId: "listPaymentSubscriptionCollectionAttempts",
    description: "Lists collection attempts for a subscription.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: paymentSubscriptionIdParamsSchema,
      query: paymentListSubscriptionCollectionAttemptsQuerySchema,
    },
    responses: {
      200: {
        description: "Collection attempt list",
        content: jsonContent(paymentSubscriptionCollectionAttemptListResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/ramps/onramp/supported-pairs",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.ramps,
    summary: "List supported on-ramp pairs",
    operationId: "listPaymentOnrampSupportedPairs",
    description:
      "Lists fiat-to-crypto pairs and their providers. Filter by source currency, destination rail or provider.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: paymentOnrampCurrenciesQuerySchema,
    },
    responses: {
      200: {
        description: "On-ramp currency support",
        content: jsonContent(onrampCurrenciesResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/ramps/offramp/supported-pairs",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.ramps,
    summary: "List supported off-ramp pairs",
    operationId: "listPaymentOfframpSupportedPairs",
    description:
      "Lists crypto-to-fiat pairs and their providers. Filter by source rail, destination currency or provider.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: paymentOfframpCurrenciesQuerySchema,
    },
    responses: {
      200: {
        description: "Off-ramp currency support",
        content: jsonContent(offrampCurrenciesResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/ramps/onramp/start",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.ramps,
    summary: "Start on-ramp",
    operationId: "startPaymentOnramp",
    description:
      "Creates an on-ramp quote and transfer. Check `quote.deliveryMode` to open the provider's hosted URL or embed its session widget.",
    security: [{ apiKeyAuth: [] }],
    request: {
      body: {
        required: true,
        content: jsonContent(createOnrampQuoteRequestSchema),
      },
    },
    responses: {
      200: {
        description: "On-ramp quote created",
        content: jsonContent(onrampQuoteResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 429, 500, 502, 503]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/ramps/sandbox/simulate",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.ramps,
    summary: "Simulate sandbox transfer",
    operationId: "simulateSandboxTransfer",
    description:
      "Checks a sandbox on-ramp for simulated payment support. No current provider supports simulation. Use the provider's test payment details on its hosted page or in its widget.",
    security: [{ apiKeyAuth: [] }],
    request: {
      body: {
        required: true,
        content: jsonContent(simulateSandboxTransferRequestSchema),
      },
    },
    responses: {
      ...errorResponses(errorResponseSchema, [401, 403, 404, 409, 500, 503], {
        403: "Use a Sandbox project with access to the selected provider.",
        404: "The transfer doesn't exist in this project.",
        409: "The transfer must be `awaiting_payment`.",
        503: "The provider is unavailable for this project.",
      }),
      400: {
        description:
          "The body is invalid, the transfer is not an on-ramp or the provider does not support simulation.",
        content: jsonContent(errorResponseSchema),
      },
    },
  });
}
