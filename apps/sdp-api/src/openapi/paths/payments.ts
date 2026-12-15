import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { RECURRING_PAYMENT_COLLECTION_CONFIG } from "@sdp/types/payments";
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
      "Retrieves balances for a custody wallet. Each SPL balance is what the wallet's associated token account for that mint holds; tokens in any other token account the wallet owns are not counted. If any SOL or SPL balance read fails, returns 503 instead of partial or zero balances. Optional minimumSlot requires confirmed account state at or after that Solana slot; the response acknowledges the bound in data.balanceReadContext.minimumSlot. Wallet lifecycle and provisioning are managed through /v1/wallets.",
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
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500, 503]),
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
      "Executes an on-chain transfer using the exact SDP Wallet ID (`id` from `/v1/wallets`) and server-side signing through the connected provider. Requires an Idempotency-Key: a retry with the same key and request returns the original transfer instead of sending a second one. A 200 may return a processing transfer with its signature when broadcast or confirmation is still being reconciled; do not create a replacement transfer for that payment. A native SOL transfer is refused with 409 `AMOUNT_BELOW_RENT_MINIMUM`, before anything is written or sent, when it pays less than the rent-exempt minimum to an address with no account or would leave the source wallet holding more than nothing but less than the minimum. When the source wallet's policy at its custody provider refuses to sign, the transfer fails with 422 `CUSTODY_POLICY_REFUSED` and nothing is signed or sent; the message names the provider whose policy to review. An SPL transfer spends only from the source wallet's associated token account for the mint, never from another token account it owns. When the source wallet holds less SOL, or less of the token in its associated token account, than the amount, the transfer fails with 400 `TRANSACTION_FAILED` and is recorded `failed` with that reason in `error`; a retry with the same Idempotency-Key returns the same error, so fund the wallet and send again with a new key. A source wallet with no associated token account for the token is refused earlier with 400 `BAD_REQUEST`.",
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
        description: "Transfer executed",
        content: jsonContent(transferResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503]),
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
      "Lists persisted payment transfers for the authenticated scope. Set custodyWalletId to select one exact SDP wallet; observed address history is opt-in with includeObserved=true.",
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
    description: "Retrieves details for a specific transfer.",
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
      "Requires a source wallet that supports synchronous signing. An async-only wallet returns 400 `BAD_REQUEST` with `details.reason` set to `async_custody_required`. Validates an exact-wallet transfer batch request and estimates transaction chunking and fees. `warnings` lists what would make the batch fail: a native SOL amount below the rent-exempt minimum sent to an address with no account, or a source wallet left below the minimum; execute refuses those with 409 `AMOUNT_BELOW_RENT_MINIMUM`. Returns 503 `ESTIMATE_NOT_AVAILABLE` when Solana RPC cannot price a chunk's fee; the estimate stores nothing, so retry it.",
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
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500, 503]),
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
      "Requires a source wallet that supports synchronous signing. An async-only wallet returns 400 `BAD_REQUEST` with `details.reason` set to `async_custody_required`. Executes an outbound transfer batch from one exact SDP Wallet ID, chunks recipients into Solana transactions, and returns the batch, recipient, and transfer records. Requires an Idempotency-Key: a retry with the same key and request returns the original batch without another on-chain submission. Recipient order does not change the request. A native SOL batch is refused with 409 `AMOUNT_BELOW_RENT_MINIMUM`, before anything is written or sent, when a recipient whose address has no account gets less than the rent-exempt minimum (`details.recipientIndexes`) or the source wallet would be left holding more than nothing but less than the minimum (`details.sourceRemainder`). A token batch is refused with 409 `SPONSORED_RENT_OVER_CAP` when one recipient's new token account costs more rent than the sponsor funds in a transaction (`details.recipientIndex`). A recipient's counterparty account archived while the batch is being prepared returns 404, and one whose address changed returns 409 `TRANSFER_BATCH_DESTINATION_CHANGED` (`details.counterpartyAccountIds`); either way nothing is written or sent, so the same request can be sent again. " +
      "A token batch pays every recipient from the source wallet's associated token account for the mint; a source wallet with no associated token account for it is refused with 400 `BAD_REQUEST` before anything is written or sent. " +
      "A chunk the source wallet cannot fund fails its recipients and transfer with the reason in `error` (the wallet does not have enough funds); the batch still returns 200. " +
      "An `externalId` already used by a batch on the same project and source wallet never pays again: the same request from the same credential returns that batch, and any other returns `409 TRANSFER_BATCH_RUN_EXISTS` with its `batchId` in `error.details`. " +
      "To finish a batch after a partial failure, call `POST /v1/payments/transfer-batches/{batchId}/retry`: it sends only the batch's `failed` recipients. Never resend the whole batch under a new Idempotency-Key, which pays the recipients that succeeded again.",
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
        description: "Transfer batch created",
        content: jsonContent(transferBatchResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503]),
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
      "Requires a source wallet that supports synchronous signing. An async-only wallet returns 400 `BAD_REQUEST` with `details.reason` set to `async_custody_required`. Sends the batch's `failed` recipients again, from the same source wallet, and no other recipient. A failed recipient was not paid: its transaction never reached the network or the network rejected it. Recipients still `pending` or `processing` may land and are never sent again. Each resent recipient keeps its row and links to its new chunk transfer.\n\n" +
      "Takes no body and requires an `Idempotency-Key`. A retry with the same key sends nothing again: while its response is stored, it returns that saved response, and after a server error or once the response has expired, the batch as it stands. Read the batch's current state with `GET /v1/payments/transfer-batches/{batchId}`, and use a new key for each retry you mean to send.\n\n" +
      "Any credential that may send from the batch's wallet can retry it. Each recipient is paid the address the batch recorded for it. Only recipients that are still `failed` are ever sent, so a retry under a new key never pays anyone twice.\n\n" +
      "Returns `409`, sending nothing: `TRANSFER_BATCH_NOTHING_TO_RETRY` when the batch has no failed recipients (while it is `processing`, its unsent recipients become `failed` only once its request can no longer send them), `TRANSFER_BATCH_RETRY_CLAIMED` when a concurrent retry claimed them first, and `TRANSFER_BATCH_DESTINATION_CHANGED` (`details.recipientIds`) when a failed recipient's counterparty account has changed its address since (send that recipient in a new batch). A native SOL retry is refused with `409` `AMOUNT_BELOW_RENT_MINIMUM`, as create is, when a failed recipient would still be paid less than the rent-exempt minimum at an address with no account; its recipients stay `failed`.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: movementKeyHeaders,
      params: paymentTransferBatchIdParamsSchema,
    },
    responses: {
      200: {
        description: "Failed recipients resent",
        content: jsonContent(transferBatchResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/transfer-batches",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.transferBatches,
    summary: "List transfer batches",
    operationId: "listPaymentTransferBatches",
    description: "Lists transfer batches for the authenticated organization or project scope.",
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
    description: "Retrieves a transfer batch with recipient rows and chunk transfer summaries.",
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
      "Requires a source wallet that supports synchronous signing. An async-only wallet returns 400 `BAD_REQUEST` with `details.reason` set to `async_custody_required`. Creates an outbound recurring payment intent from a custody wallet to a counterparty crypto-wallet account. This stores backend state only; activation and collection are added by follow-up endpoints.",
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
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/recurring-payments",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.recurringPayments,
    summary: "List recurring payments",
    operationId: "listPaymentRecurringPayments",
    description:
      "Lists outbound recurring payments for the authenticated organization or project scope.",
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
      "Updates a recurring payment. A new source wallet must support synchronous signing. An async-only source returns 400 `BAD_REQUEST` with `details.reason` set to `async_custody_required` before SDP saves the change. Pending records are updated directly. Active metadata and due-date edits are applied in place, while active term, source, destination, or token edits create a replacement Solana subscription, authorize it, cancel the old subscription, and then swap the recurring payment to the replacement records.\n\n" +
      "Send `expectedUpdatedAt` from the version you reviewed to make the edit apply to that version only: when the recurring payment has changed since, the edit returns `409` `RECURRING_PAYMENT_CHANGED` and changes nothing.\n\n" +
      "Requires an `Idempotency-Key`, because an edit can sign and broadcast a replacement subscription. A same-key retry of a completed edit replays its answer. A retry of an interrupted edit gets `409` `IDEMPOTENCY_KEY_IN_FLIGHT` with `Retry-After` until the attempt is stale, then resumes from the last step SDP recorded. If a step was sent but not yet recorded when the edit was interrupted, which is rare, the retry can fail or send that step again, so read the recurring payment with `GET` before editing it again.",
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
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503]),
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
      "Activates a pending recurring payment by creating the Solana subscriptions plan, authorizing the subscription, and storing the resulting on-chain identifiers and signatures.\n\n" +
      "A fresh activation signs the terms it read: when an edit lands while it runs, or `expectedUpdatedAt` names an earlier version, it returns `409` `RECURRING_PAYMENT_CHANGED` before claiming the schedule or signing.\n\n" +
      "Both the counterparty and its account must be active before a fresh activation; an unavailable recipient returns `404` before claiming the schedule or signing. Recovery can confirm saved transactions, but cannot sign a new step for an unavailable recipient.\n\n" +
      "The source wallet gives the Subscriptions program's authority for that token an approval of 0, and each collection approves exactly its own amount in the same transaction as the pull, so the token program's `Approve` instruction appears in activation and collection transactions. If your custody provider's wallet policy allowlists programs or instructions, allow `Approve` to that authority, or the provider refuses the collection and SDP pauses the recurring payment with `pausedReason` `custody_policy_refused`.",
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
        description: "Recurring payment activated",
        content: jsonContent(paymentRecurringPaymentResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503]),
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
      "Permanently stops an active or paused recurring payment by submitting the Solana subscriptions immediate cancellation, which ends its on-chain subscription at once rather than at the end of the billing period. A canceled recurring payment never collects or resumes again.\n\n" +
      "Every recurring payment from one wallet in one token relies on one token approval. When no other live recurring payment uses it, it is revoked right after the cancel; otherwise it stays for the schedules that still use it. The response's `tokenApproval` says which: `revoked`, `kept` with the recurring payments still using it in `sharedWith`, or `revoking` while a collection that was already processing settles, after which the background sweep revokes it. `GET` returns the same `tokenApproval` for a canceled recurring payment.",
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
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503]),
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
      "Creates a payment request: an amount of one token for a payer to send to a custody wallet in the caller's project, through the request's hosted payment link. Requires `payment_requests.manage`. `walletId` is the provider wallet ID (`walletId` from `GET /v1/wallets`), not the SDP Wallet ID transfers take; an unknown wallet, or one outside the project, returns 404. `amount` is a decimal string with at most the mint's decimals, so `0.05` and `0.050` are the same request; more decimals return 400. A native SOL request is refused with 409 `AMOUNT_BELOW_RENT_MINIMUM` when the wallet has no account and the amount is below the rent-exempt minimum. The response is the only one besides `GET /v1/payments/requests/{paymentRequestId}/link-token` that carries `publicToken`. Accepts an Idempotency-Key: a retry with the same key and request returns the original payment request instead of creating a second one.",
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
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 503]),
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
      "Lists the caller's project's payment requests, newest first. Requires `payment_requests.read`. An open request past its `expiresAt` reads as `expired`. Records never carry `publicToken`.",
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
      "Retrieves one payment request in the caller's project; another project's request returns 404. Requires `payment_requests.read`. An open request past its `expiresAt` reads as `expired`. The record never carries `publicToken`; use `GET /v1/payments/requests/{paymentRequestId}/link-token`.",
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
      "Returns the token behind a payment request's hosted payment link, `/pay/{publicToken}`. Anyone holding it can build the request's fee-sponsored payment transaction, so this route requires `payment_requests.manage`, not `payment_requests.read`. Another project's request returns 404. The token is returned whatever the request's status.",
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
      "Cancels an open payment request, so its payment link stops building and sponsoring transactions. Requires `payment_requests.manage`. Canceling a request that is already canceled returns it unchanged. A paid or expired request returns 409, and so does one whose fee-sponsored transaction can still land: retry once that transaction's blockhash expires. A payer who signed before the cancel can still land the payment; SDP records it as paid, with `paidLate` set when it landed after the cancel.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyAcceptedRerunHeaders,
      params: paymentRequestIdParamsSchema,
    },
    responses: {
      200: {
        description: "Payment request canceled",
        content: jsonContent(paymentRequestResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503]),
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
      "Manually starts a due active recurring payment collection, creating a linked payment transfer and collection attempt.\n\n" +
      "When admitting a new collection, SDP requires an active counterparty and account in the schedule's project. Archival that commits before admission prevents a new collection from signing. If either recipient record is archived or unavailable, the schedule pauses with `pausedReason` `destination_unavailable` and the request returns `409` without signing. That `409`, and every later collect or resume while the recipient stays unavailable, tells the caller to cancel the schedule and create a new one. A collection admitted earlier may still finish or recover.\n\n" +
      "If submission cannot be confirmed immediately, a `200` response returns the same transfer as `processing` with its known signature; reconciliation settles it, and the next due time advances only after exact on-chain confirmation.\n\n" +
      "When the source wallet cannot cover the amount, the request returns `400` `TRANSACTION_FAILED`, and the failed collection attempt and its transfer record the same reason in `error`, so the collection history shows why.",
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
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/payments/recurring-payments/{id}/resume",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.recurringPayments,
    summary: "Resume recurring payment",
    operationId: "resumePaymentRecurringPayment",
    description: `Resumes a paused recurring payment. SDP pauses a recurring payment when a due period fails ${RECURRING_PAYMENT_COLLECTION_CONFIG.maxFailedAttemptsBeforePause} times, at once when the custody provider's policy refuses to sign a collection, or before a new collection when its counterparty or account is archived or unavailable.\n\nResume requires both recipient records to be active; while either is archived or unavailable it returns 409, telling the caller to cancel the schedule and create a new one. Its on-chain subscription is still in place, so nothing is signed: the recurring payment returns to active, the failure count starts again, and a due period that has already ended moves to the next one. A canceled recurring payment cannot be resumed.`,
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
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/payments/recurring-payments/{id}",
    tags: ["Payments"],
    [DOCS_GROUP]: PAYMENT_GROUPS.recurringPayments,
    summary: "Get recurring payment",
    operationId: "getPaymentRecurringPayment",
    description: "Retrieves an outbound recurring payment record.",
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
      "Lists every collection attempt a recurring payment has made over its whole history, newest first: its current subscription and every subscription an edit replaced. A recurring payment that has not been activated has none.",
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
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500]),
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
      "Lists generated fiat-to-crypto on-ramp pairs and the providers that support each pair. Supports optional source, destination rail, and provider filters.",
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
      "Lists generated crypto-to-fiat off-ramp pairs and the providers that support each pair. Supports optional source rail, destination fiat, and provider filters.",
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
      "Creates an on-ramp quote with the provider you name, and the transfer that follows it. `quote.deliveryMode` says how to hand the customer to the provider: `hosted` returns a provider-hosted URL, and `session_widget` a provider session to mount.",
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
      "Sandbox-only, and unavailable for every ramp provider SDP integrates: none offers a simulated pay-in, so a transfer that passes the checks below gets `400`. To complete a sandbox on-ramp, pay in the provider's own hosted page or session with its test payment details.\n\n" +
      "After the action check (`403`) and body validation (`400`), the checks run in order: a project outside Sandbox gets `403`, an unknown transfer `404`, a transfer that isn't an on-ramp `400`, one that isn't `awaiting_payment` `409`, and one whose provider the project can't use `403` or `503`.",
    security: [{ apiKeyAuth: [] }],
    request: {
      body: {
        required: true,
        content: jsonContent(simulateSandboxTransferRequestSchema),
      },
    },
    responses: {
      ...errorResponses(errorResponseSchema, [401, 403, 404, 409, 500, 503]),
      400: {
        description:
          "An invalid body, a transfer that isn't an on-ramp, or one that passes every check: no ramp provider SDP integrates offers a simulated pay-in.",
        content: jsonContent(errorResponseSchema),
      },
    },
  });
}
