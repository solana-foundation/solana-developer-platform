import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { successResponseSchema, withOpenApi } from "@/openapi/schemas/base";
import {
  earnCorePositionDetailSchema,
  earnDashboardPositionsResponseSchema,
  earnDiscoveryResponseSchema,
  earnPositionsResponseSchema,
} from "@/openapi/schemas/earn-core";
import {
  EARN_DEVNET_USDC_MINT,
  EARN_EXAMPLE_IDS,
  EARN_OWNER_ADDRESS_EXAMPLE,
  EARN_POSITION_DETAIL_EXAMPLE,
} from "@/openapi/schemas/earn-examples";
import {
  EARN_OPERATION_EXAMPLES,
  operationResponseExample,
} from "@/openapi/schemas/earn-operation-examples";
import {
  earnDashboardDiscoveryQuerySchema,
  earnDashboardPositionsQuerySchema,
  earnDiscoveryQuerySchema,
  earnPositionParamsSchema,
  earnPositionQuerySchema,
  earnPositionsQuerySchema,
} from "@/routes/earn/core/read-schemas";
import { prepareEarnDepositSchema, prepareEarnWithdrawalSchema } from "@/routes/earn/core/schemas";
import { EARN_QUOTAS } from "@/routes/earn/quotas";
import {
  depositRegionRefusal,
  earnDepositConflictResponse,
  earnErrorResponses,
  earnPreparationExamples,
  outageRetry,
  preparationRefusals,
} from "./earn-errors";
import { EARN_GROUPS } from "./earn-groups";
import { DOCS_GROUP, declaredIdempotencyHeaders, jsonContent } from "./helpers";

/** Shared core contract; publication follows Earn's release channel. */
export function registerEarnCorePaths(registry: OpenAPIRegistry, publicOnly = false) {
  const security: Array<Record<string, string[]>> = publicOnly
    ? [{ apiKeyAuth: [] }]
    : [{ apiKeyAuth: [] }, { clerkBearerAuth: [] }];
  const common = {
    tags: ["Earn"],
    [DOCS_GROUP]: EARN_GROUPS.core,
    security,
  };
  registry.registerPath({
    ...common,
    method: "get",
    path: "/v1/earn/discovery",
    operationId: "discoverEarnStrategies",
    summary: "Discover strategies",
    description:
      "Lists strategies and their rates. Deposit only where `capabilities.deposit` is `true`. See [choosing a strategy](/docs/earn/strategies#pick-one-that-accepts-deposits).",
    request: {
      query: publicOnly ? earnDiscoveryQuerySchema : earnDashboardDiscoveryQuerySchema,
    },
    responses: {
      200: {
        description: "One page of strategies. A missing rate means the APY is unknown.",
        content: jsonContent(earnDiscoveryResponseSchema),
      },
      ...earnErrorResponses([400, 401, 403, 429, 500, 503], "depositMint"),
    },
  });
  const positionErrors = earnErrorResponses(
    [400, 401, 403, 404, 429, 500, 502, 503],
    "ownerAddress",
    EARN_QUOTAS.positions
  );
  positionErrors[404].description =
    "The custody wallet is missing or inaccessible, or an `afterMovementIds` entry doesn't match the selected scope.";
  positionErrors[503].description =
    "SDP couldn't confirm an `afterMovementIds` entry. Retry later.";
  registry.registerPath({
    ...common,
    method: "get",
    path: "/v1/earn/positions",
    operationId: "listEarnCorePositions",
    summary: "List positions",
    description:
      "Lists open positions you can access, newest first. Set `includeSummary=true` for [totals and earnings](/docs/earn/balances#totals-and-earnings) across all matching positions.",
    request: { query: publicOnly ? earnPositionsQuerySchema : earnDashboardPositionsQuerySchema },
    responses: {
      200: {
        description:
          "One page of holdings. Track shares in a pending withdrawal through its operation.",
        content: jsonContent(
          publicOnly ? earnPositionsResponseSchema : earnDashboardPositionsResponseSchema
        ),
      },
      ...positionErrors,
    },
  });
  const positionDetailErrors = earnErrorResponses(
    [400, 401, 403, 404, 429, 500, 502, 503],
    "positionId",
    EARN_QUOTAS.positions
  );
  positionDetailErrors[404].description =
    "The position or an `afterMovementIds` entry is missing or inaccessible. A closed position needs `afterMovementIds`.";
  positionDetailErrors[503].description =
    "SDP couldn't confirm an `afterMovementIds` entry, or read a discovered holding's balance. Retry later.";
  registry.registerPath({
    ...common,
    method: "get",
    path: "/v1/earn/positions/{positionId}",
    operationId: "getEarnPosition",
    summary: "Get a position",
    description:
      "Returns one position and its latest available balances. Pass `afterMovementIds` to [include a recent deposit or withdrawal](/docs/earn/balances#read-one-position) in the balance.",
    request: {
      params: earnPositionParamsSchema,
      query: earnPositionQuerySchema,
    },
    responses: {
      200: {
        description: "A position with its available balances. An unavailable balance is omitted.",
        content: jsonContent(
          successResponseSchema(
            withOpenApi(earnCorePositionDetailSchema, { example: EARN_POSITION_DETAIL_EXAMPLE })
          )
        ),
      },
      ...positionDetailErrors,
    },
  });
  for (const direction of ["deposit", "withdraw"] as const) {
    const response = operationResponseExample(EARN_OPERATION_EXAMPLES[direction], publicOnly);
    const errors = earnErrorResponses(
      [400, 401, 403, 404, 409, 413, 422, 429, 500, 501, 502, 503],
      "amount.value",
      direction === "deposit" ? EARN_QUOTAS.deposit : undefined
    );
    errors[400].description += preparationRefusals;
    if (direction === "deposit") {
      errors[403].description = depositRegionRefusal;
      errors[409] = {
        ...earnDepositConflictResponse,
        description: `${earnDepositConflictResponse.description} If the wallet already has a different \`externalId\`, omit it or repeat the original one. For \`PARTNER_DEPOSIT_LIMIT\` in \`error.code\` (API keys, \`source.ownerAddress\`), wait for [project capacity](/docs/earn/deposits#project-limits), then retry with the same key and body. For \`VAULT_EXPOSURE_CAP\` in \`error.code\`, deposit less or wait for [vault capacity](/docs/earn/deposits#vault-exposure-cap).`,
      };
      errors[503].description =
        "The provider or Solana RPC is unavailable, or SDP couldn't verify eligibility, limits or a swap route." +
        outageRetry;
    } else {
      errors[409].description =
        "Usually an earlier withdrawal request from this wallet is still being prepared, pending or closing. Submit it or wait for it to finish, then retry. For other conflicts, follow `error.message`.";
      errors[503].description =
        "The provider or Solana RPC is unavailable, or SDP couldn't verify a withdrawal route." +
        outageRetry;
    }
    registry.registerPath({
      ...common,
      method: "post",
      path: `/v1/earn/${direction}`,
      operationId: direction === "deposit" ? "prepareEarnDeposit" : "prepareEarnWithdrawal",
      summary: direction === "deposit" ? "Prepare a deposit" : "Prepare a withdrawal",
      description:
        direction === "deposit"
          ? "Builds a deposit without signing or sending it. Review `terms`, then follow `nextAction`. If you [broadcast it yourself](/docs/earn/deposits#broadcast-from-your-wallet), keep the memo."
          : "Builds a withdrawal without signing or sending it. Review `terms`, then follow `nextAction`. If you [broadcast it yourself](/docs/earn/withdrawals#broadcast-an-instant-withdrawal), keep the memo.",
      request: {
        headers: declaredIdempotencyHeaders({
          key: "required",
          serverErrors: "rerun",
          committedServerErrors: "store",
          recovery: "record",
        }),
        body: {
          required: true,
          content: jsonContent(
            withOpenApi(
              direction === "deposit" ? prepareEarnDepositSchema : prepareEarnWithdrawalSchema,
              {
                example:
                  direction === "deposit"
                    ? {
                        strategyId: EARN_EXAMPLE_IDS.strategy,
                        source: { ownerAddress: EARN_OWNER_ADDRESS_EXAMPLE },
                        amount: {
                          mint: EARN_DEVNET_USDC_MINT,
                          value: "100",
                        },
                      }
                    : { positionId: EARN_EXAMPLE_IDS.position, amount: { kind: "all" } },
              }
            )
          ),
        },
      },
      responses: {
        200: {
          description: "Current state recovered from the original preparation.",
          content: jsonContent(response),
        },
        202: {
          description:
            "For `sign_transaction`, sign with the owner's wallet and submit. For `submit`, [review `terms.transactionSummary`](/docs/earn/integration-details#review-a-custody-transaction), then submit without `signedTransaction`. On a replay, read the operation before [acting](/docs/earn/integration-details#next-actions).",
          content: jsonContent(response),
        },
        ...errors,
        400: {
          ...errors[400],
          content: {
            "application/json": {
              ...errors[400].content["application/json"],
              examples: earnPreparationExamples(direction),
            },
          },
        },
      },
    });
  }
}
