import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import {
  cancelOperationSchema,
  OPERATION_FEATURES_HEADER,
  refreshOperationSchema,
  submitOperationSchema,
} from "@sdp/types/operations";
import { z } from "zod";
import { withOpenApi } from "@/openapi/schemas/base";
import {
  EARN_OPERATION_EXAMPLES,
  operationResponseExample,
} from "@/openapi/schemas/earn-operation-examples";
import { EARN_QUOTAS } from "@/routes/earn/quotas";
import {
  dashboardOperationsListQuerySchema,
  operationIdParamsSchema,
  operationsListQuerySchema,
} from "@/routes/operations/schemas";
import {
  depositRegionRefusal,
  earnDepositConflictResponse,
  earnErrorResponses,
  preparationRefusals,
} from "./earn-errors";
import { EARN_GROUPS } from "./earn-groups";
import { DOCS_GROUP, declaredIdempotencyHeaders, jsonContent } from "./helpers";

/** Shared lifecycle contract; publication follows the owning module's release channel. */
export function registerOperationsPaths(registry: OpenAPIRegistry, publicOnly = false) {
  const security: Array<Record<string, string[]>> = publicOnly
    ? [{ apiKeyAuth: [] }]
    : [{ apiKeyAuth: [] }, { clerkBearerAuth: [] }];
  // Operations track Earn's actions, so the reference nests them under Earn as their own group.
  const readHeaders = z.object({
    [OPERATION_FEATURES_HEADER]: z
      .string()
      .optional()
      .describe(
        "Comma-separated list of features. API keys receive nextAction.expiresAt for pending custody approvals when known. The custody-deadline token remains optional. Unknown features are ignored."
      ),
  });
  const transactionFailure =
    "For a failed submission, `error.code` is `TRANSACTION_EXPIRED` when SDP proves the transaction expired without landing. A finalized execution error returns `TRANSACTION_FAILED`, including a failed cancellation that leaves the original withdrawal request open. See [retry guidance](/docs/earn/integration-details#transaction-expiry).";
  const common = { tags: ["Earn"], [DOCS_GROUP]: EARN_GROUPS.operations, security };
  registry.registerPath({
    ...common,
    method: "get",
    path: "/v1/operations",
    operationId: "listOperations",
    summary: "List operations",
    description:
      "Lists deposits and withdrawals, newest first. By default, you see only custody wallets. Pass `ownerAddress` for an external wallet's [activity](/docs/earn/balances#activity).",
    request: {
      headers: readHeaders,
      query: publicOnly ? operationsListQuerySchema : dashboardOperationsListQuerySchema,
    },
    responses: {
      200: {
        description: `Filters apply before pagination. An operation may have advanced since it matched the filter. ${transactionFailure}`,
        content: jsonContent(operationResponseExample(EARN_OPERATION_EXAMPLES.list, publicOnly)),
      },
      ...earnErrorResponses([400, 401, 403, 404, 429, 500, 503], "ownerAddress"),
    },
  });
  registry.registerPath({
    ...common,
    method: "get",
    path: "/v1/operations/{operationId}",
    operationId: "getOperation",
    summary: "Get an operation",
    description:
      "Returns status and settlement details. Follow [the next action](/docs/earn/integration-details#next-actions). If a withdrawal is unresolved, [keep polling](/docs/earn/withdrawals#track-a-queued-request) without resubmitting.",
    request: { headers: readHeaders, params: operationIdParamsSchema },
    responses: {
      200: {
        description:
          "For a `delivered` withdrawal, use `result.settledPayout` for a [payout swap](/docs/earn/withdrawals#receive-another-stablecoin) and `result.settledAmount` otherwise. Leave `null` amounts unknown. Never substitute a quote. `recovered` means assets returned without a payout. For `CUSTODY_EXECUTION_REFUSED`, follow the [review steps](/docs/earn/integration-details#execution-outcomes). " +
          transactionFailure,
        content: jsonContent(operationResponseExample(EARN_OPERATION_EXAMPLES.get, publicOnly)),
      },
      ...earnErrorResponses([400, 401, 403, 404, 429, 500, 503], "operationId"),
    },
  });
  const bodies = {
    submit: withOpenApi(submitOperationSchema, {
      example: {
        actionId: EARN_OPERATION_EXAMPLES.deposit.actionId,
        version: EARN_OPERATION_EXAMPLES.deposit.version,
        signedTransaction: "AQ==",
      },
    }),
    refresh: withOpenApi(refreshOperationSchema, {
      example: {
        actionId: "opa_2c4e6a8b-0d1f-4b3a-95c7-e9a1b3d5f7c2",
        version: 1,
        optionId: "solver_queue",
      },
    }),
    cancel: withOpenApi(cancelOperationSchema, { example: {} }),
  };
  for (const action of ["submit", "refresh", "cancel"] as const) {
    const response = operationResponseExample(EARN_OPERATION_EXAMPLES[action], publicOnly);
    const errors = earnErrorResponses(
      [400, 401, 403, 404, 409, 413, 422, 429, 500, 501, 503],
      action === "submit" ? "signedTransaction" : "operationId",
      action === "refresh" ? EARN_QUOTAS.deposit : undefined
    );
    if (action === "submit") {
      errors[400].description +=
        " For a deposit refused with `catalogue_only`, check [strategy availability](/docs/earn/strategies#minimum-mainnet-vault-size) and `details.catalogueReason`.";
      errors[403].description = depositRegionRefusal;
      errors[409].description =
        "Use the same key or member that prepared the operation. For `stale_operation_action`, review the latest action. For `operation_not_cancellable`, check the original withdrawal. Keep polling if submission is in progress.";
    } else {
      const conflict =
        "Check `details.reason`. For `operation_already_submitted` or `wallet_transaction_outcome_unknown`, [track the original](/docs/earn/integration-details#refresh-and-cancel).";
      if (action === "refresh") {
        errors[400].description +=
          " The selected route may have closed. Without `optionId`, refresh keeps the current route." +
          preparationRefusals;
        errors[409] = {
          ...earnDepositConflictResponse,
          description: `${conflict} ${earnDepositConflictResponse.description}`,
        };
        errors[503].description = "SDP couldn't verify eligibility or prepare the new terms.";
      } else {
        errors[403].description =
          "Once a provider holds the withdrawal, cancelling takes `earn.execute` too.";
        errors[409].description = `${conflict} \`operation_not_cancellable\` means there's nothing to cancel right now, or the provider refused. Read the operation again and check \`canCancel\`.`;
      }
    }
    const descriptions = {
      submit:
        "Replace `AQ==` with the signed transaction in base64, even for a broadcast cancellation. For [custody](/docs/earn/integration-details#async-custody-execution), omit `signedTransaction`.",
      refresh:
        "Updates terms or selects a withdrawal route. Review the new custody `terms.transactionSummary`. You [can't refresh](/docs/earn/integration-details#refresh-and-cancel) once the owner has a transaction to sign.",
      cancel:
        "Cancels an operation whose `canCancel` is true. Once a provider holds the withdrawal, this instead returns a second operation, whose transaction [takes it back](/docs/earn/withdrawals#cancel-a-pending-withdrawal).",
    };
    registry.registerPath({
      ...common,
      method: "post",
      path: `/v1/operations/{operationId}/${action}`,
      operationId: `${action}Operation`,
      summary:
        action === "cancel"
          ? "Cancel an operation"
          : `${action[0]?.toUpperCase()}${action.slice(1)} an operation`,
      description: descriptions[action],
      request: {
        headers: declaredIdempotencyHeaders({
          key: "required",
          serverErrors: "rerun",
          committedServerErrors: "store",
          recovery: action === "cancel" ? "record" : undefined,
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
              200: {
                description:
                  "The operation you cancelled. Check `status`. A `cancelRequestedAt` timestamp alone doesn't confirm cancellation. The transaction could still execute.",
                content: jsonContent(response),
              },
              202: {
                description:
                  "A new operation that takes the withdrawal back from the provider and pays nothing out. Follow its `nextAction`, then poll the original until it's `cancelled`.",
                content: jsonContent(
                  operationResponseExample(EARN_OPERATION_EXAMPLES.cancelHeld, publicOnly)
                ),
              },
            }
          : {
              202: {
                description:
                  action === "refresh"
                    ? "Rebuilt preparation. Review the returned transaction."
                    : "Submission accepted. A signed transaction may already have landed, so SDP accepts it for tracking even after blockhash expiry. Poll the operation until it finishes. Follow the [retry rules](/docs/earn/integration-details#transaction-expiry) before preparing a replacement.",
                content: jsonContent(response),
              },
            }),
        ...errors,
      },
    });
  }
}
