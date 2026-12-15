import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import { errorResponseSchema } from "@/openapi/schemas/base";

import {
  activateRecurringPaymentRequestSchema,
  activateSubscriptionPlanRequestSchema,
  buildSubscriptionTransactionRequestSchema,
  cancelSubscriptionRequestSchema,
  collectSubscriptionRequestSchema,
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
  simulateSandboxTransferRequestSchema,
  submitSubscriptionTransactionRequestSchema,
  updateRecurringPaymentRequestSchema,
  updateSubscriptionPlanRequestSchema,
} from "@/openapi/schemas/payments";
import { walletBalancesQuerySchema } from "@/routes/payments/wallet-balances/schemas";
import { DOCS_GROUP, declaredIdempotencyHeaders, errorResponses, jsonContent } from "./helpers";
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
  paymentSubscriptionCollectionResponse,
  paymentSubscriptionListResponse,
  paymentSubscriptionPlanListResponse,
  paymentSubscriptionPlanResponse,
  paymentSubscriptionPreparedTransactionResponse,
  paymentSubscriptionResponse,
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
const movementKeyHeaders = declaredIdempotencyHeaders({
  key: "required",
  serverErrors: "rerun",
  recovery: "record",
  storesAnswerAfterRecord: true,
});
const keyRequiredRerunHeaders = declaredIdempotencyHeaders({
  key: "required",
  serverErrors: "rerun",
  recovery: "record",
});
const keyAcceptedHeaders = declaredIdempotencyHeaders({
  key: "accepted",
  serverErrors: "store",
});
const keyAcceptedRerunHeaders = declaredIdempotencyHeaders({
  key: "accepted",
  serverErrors: "rerun",
});

// Plan activation and subscriber submit recover from their own row, so a retry reruns them.
const keyRequiredRowRerunHeaders = declaredIdempotencyHeaders({
  key: "required",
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
      headers: movementKeyHeaders,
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
      "Lists recorded transfers. Filter by `custodyWalletId` for one wallet or set `includeObserved=true` to include transfers observed on-chain.",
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
      headers: movementKeyHeaders,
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
      headers: movementKeyHeaders,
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
      headers: keyRequiredRerunHeaders,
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
      headers: keyRequiredRerunHeaders,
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
      headers: keyRequiredRerunHeaders,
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
      headers: keyRequiredRerunHeaders,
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
      "Creates a `draft` subscription plan: its owner wallet, token, amount, period, and optionally its destination (an address-book entry), collector wallet and metadata. A draft changes nothing on chain. Activate it to create it on chain.",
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
    description:
      "Lists the project's direct subscription plans. A plan a recurring payment created is not listed.",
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
    path: "/v1/payments/subscription-plans/{planId}/activate",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptionPlans,
    summary: "Activate subscription plan",
    operationId: "activatePaymentSubscriptionPlan",
    description:
      "Creates the draft plan on chain, signed by its owner wallet with SDP sponsoring the fee, and makes it `active` once SDP reads the plan back with the same terms, destination and collector. The plan needs a destination and a collecting wallet (`pullerWalletId`) other than its owner first: the owner wallet's signatures stay approved by people, while the collecting wallet signs each period, so its custody needs a rule that signs Subscriptions program collections without approval. An `active` plan answers as it is, so a retry is safe; while an earlier activation is still landing the answer is 409, and you retry once it settles.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyRequiredRowRerunHeaders,
      params: paymentSubscriptionPlanIdParamsSchema,
      body: {
        required: false,
        content: jsonContent(activateSubscriptionPlanRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Subscription plan active",
        content: jsonContent(paymentSubscriptionPlanResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 429, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/subscription-plans/{planId}",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptionPlans,
    summary: "Get subscription plan",
    operationId: "getPaymentSubscriptionPlan",
    description:
      "Retrieves a direct subscription plan. A plan a recurring payment created answers 404.",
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
    description:
      "Changes a `draft` plan's destination, collector wallet or metadata, or archives a plan. An `active` plan's terms are fixed on chain, so it accepts only `status: \"archived\"`. A plan being activated (`activating` or `activation_sent`) may still land on chain, so archiving it answers 409 until that activation settles. A plan a recurring payment created answers 404.",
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
      "Creates a direct subscription to an `active` plan, tied to a counterparty. The customer must still sign the Solana subscription authorization transaction. The subscriber must be the customer's own wallet: a subscriber that is one of the organization's SDP wallets answers 409, because to pay on a schedule from an SDP wallet you create a recurring payment, which keeps the wallet's token approval bounded.",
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
      "Lists the project's direct subscriptions. A subscription a recurring payment owns is not listed. `dueBefore` includes subscriptions whose next collection is due at or before that instant.",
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
      "Builds the transaction the subscriber signs to authorize the subscription: it sets up the subscriber's per-mint authority when they have none, then subscribes to the plan. SDP derives every account and pays the fee and rent, so the subscriber needs no SOL. The plan must be `active` and the subscription `pending_authorization`. While the build's blockhash is live, the same build is answered again. A subscriber that is one of the organization's SDP wallets answers 409: pay from an SDP wallet through a recurring payment.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyAcceptedHeaders,
      params: paymentSubscriptionIdParamsSchema,
      body: {
        required: false,
        content: jsonContent(buildSubscriptionTransactionRequestSchema),
      },
    },
    responses: {
      201: {
        description: "Authorization transaction built",
        content: jsonContent(paymentSubscriptionPreparedTransactionResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 429, 500, 503]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/subscriptions/{subscriptionId}/prepared-transactions/{transactionId}/submit",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptions,
    summary: "Submit subscriber transaction",
    operationId: "submitPaymentSubscriptionTransaction",
    description:
      "Submits a prepared transaction the subscriber signed. SDP checks it is exactly the built transaction with a valid subscriber signature, adds its fee-payer signature, broadcasts it and waits briefly for it to confirm. Once an authorization confirms and SDP reads the subscription back from chain, the subscription is `active` and its first collection is due. A transaction still landing when the wait ends stays `submitted`, and SDP finishes it in the background. Resubmitting the same signed bytes answers the build as it stands. A build whose blockhash passed answers 409: build again.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyRequiredRowRerunHeaders,
      params: z.object({
        subscriptionId: z.string().openapi({ example: "psub_example" }),
        transactionId: z.string().openapi({ example: "pspt_example" }),
      }),
      body: {
        required: true,
        content: jsonContent(submitSubscriptionTransactionRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Transaction submitted",
        content: jsonContent(paymentSubscriptionPreparedTransactionResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 429, 500, 503]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/subscriptions/{subscriptionId}/cancel/build-unsigned-transaction",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptions,
    summary: "Build unsigned subscription cancel transaction",
    operationId: "buildPaymentSubscriptionCancelUnsignedTransaction",
    description:
      "Builds the transaction the subscriber signs to cancel an `active` or `paused` subscription; submit it like an authorization, and SDP pays the fee. The cancel takes effect at the end of the current period: until then SDP may still collect that period and the subscriber may resume, and the subscription is `canceling`. After it, the subscription is `canceled` and the subscriber cannot subscribe to the plan again. A subscription a recurring payment owns answers 404.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyAcceptedHeaders,
      params: paymentSubscriptionIdParamsSchema,
      body: {
        required: false,
        content: jsonContent(buildSubscriptionTransactionRequestSchema),
      },
    },
    responses: {
      201: {
        description: "Subscriber cancel transaction built",
        content: jsonContent(paymentSubscriptionPreparedTransactionResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 429, 500, 503]),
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
      "Builds the transaction the subscriber signs to resume a `canceling` subscription before its cancel takes effect; submit it like an authorization. Once the period has ended the program refuses a resume, and this answers 409. A subscription a recurring payment owns answers 404.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyAcceptedHeaders,
      params: paymentSubscriptionIdParamsSchema,
      body: {
        required: false,
        content: jsonContent(buildSubscriptionTransactionRequestSchema),
      },
    },
    responses: {
      201: {
        description: "Subscriber resume transaction built",
        content: jsonContent(paymentSubscriptionPreparedTransactionResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 429, 500, 503]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/subscriptions/{subscriptionId}/cancel",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptions,
    summary: "Cancel subscription",
    operationId: "cancelPaymentSubscription",
    description:
      "Stops the subscription for the merchant: SDP never collects from it again, and any build not yet submitted expires. It signs nothing: the subscriber's delegation stays on chain until they cancel it, and the program still lets the plan's owner wallet or its collector wallet pull from it, though SDP sends no collection for a canceled subscription. A canceled subscription answers as it is. A subscription a recurring payment owns answers 404.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyAcceptedHeaders,
      params: paymentSubscriptionIdParamsSchema,
      body: {
        required: false,
        content: jsonContent(cancelSubscriptionRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Subscription canceled",
        content: jsonContent(paymentSubscriptionResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/subscriptions/{subscriptionId}/collect",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptions,
    summary: "Collect subscription",
    operationId: "collectPaymentSubscription",
    description:
      "Collects the subscription's due period now, the same pull SDP's collection job makes on schedule: the plan's collector wallet signs, SDP sponsors the fee, and the program pulls at most the plan amount into the plan's destination. Only a due `active` or `canceling` subscription can be collected; a `canceling` one until its cancel takes effect. A period that went uncollected is gone, not owed. Requires an Idempotency-Key: a retry is answered from the attempt it wrote and never pulls a second period. A subscription a recurring payment owns, or one paid from an SDP wallet, answers 409.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyRequiredRerunHeaders,
      params: paymentSubscriptionIdParamsSchema,
      body: {
        required: false,
        content: jsonContent(collectSubscriptionRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Collect result",
        content: jsonContent(paymentSubscriptionCollectionResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 429, 500, 503]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/subscriptions/{subscriptionId}/unpause",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptions,
    summary: "Unpause subscription",
    operationId: "unpausePaymentSubscription",
    description:
      "Resumes collections on a subscription SDP paused. Its `pausedReason` says why: `failed_attempts` (five failed collections in a row, across periods, until one succeeds), `custody_policy_refused` (the collector's custody policy refused to sign), `custody_approval_required` (the same limit, reached when the collector's custody did not sign in time because it was waiting for a person to approve) or `destination_unavailable` (the plan's destination was archived). One paused for its destination answers 409 while that destination stays unavailable: archive the plan and create a new one. The next collection is due at once. An `active` subscription answers as it is. A subscription the subscriber canceled is not paused; it cannot be unpaused.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyAcceptedRerunHeaders,
      params: paymentSubscriptionIdParamsSchema,
      body: {
        required: false,
        content: jsonContent(cancelSubscriptionRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Subscription active",
        content: jsonContent(paymentSubscriptionResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/subscriptions/{subscriptionId}",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.subscriptions,
    summary: "Get subscription",
    operationId: "getPaymentSubscription",
    description:
      "Retrieves a direct subscription. A subscription a recurring payment owns answers 404.",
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
    description:
      "Lists a direct subscription's collection attempts. A subscription a recurring payment owns answers 404.",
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
