import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { EARN_PAYOUT_SWAP_CAUSES } from "@sdp/types/earn";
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
      "Lists strategies and rates. `sourceKind=rwa` includes Veda's mainnet PRIME vaults. Check `fundable` and `capabilities.deposit`. Veda skips the [mainnet TVL floor](/docs/earn/strategies#minimum-mainnet-vault-size).",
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
    [400, 401, 403, 404, 429, 500, 503],
    "ownerAddress",
    EARN_QUOTAS.positions
  );
  positionErrors[404].description =
    "The custody wallet is missing or inaccessible, or an `afterMovementIds` entry doesn't match the selected scope.";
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
      ...earnErrorResponses(
        [400, 401, 403, 404, 429, 500, 503],
        "positionId",
        EARN_QUOTAS.positions
      ),
    },
  });
  for (const direction of ["deposit", "withdraw"] as const) {
    const response = operationResponseExample(EARN_OPERATION_EXAMPLES[direction], publicOnly);
    const errors = earnErrorResponses(
      [400, 401, 403, 404, 409, 413, 422, 429, 500, 501, 503],
      "amount.value",
      direction === "deposit" ? EARN_QUOTAS.deposit : undefined
    );
    errors[400].description +=
      " For `invalid_signing_address`, use a signing wallet. Omit `feePayer` for `transaction_too_large`.";
    if (direction === "deposit") {
      errors[400].description +=
        " Check `source.ownerAddress`, `amount.mint`, precision and [deposit limits](/docs/earn/deposits#prepare). For `catalogue_only`, check `details.catalogueReason`. For `insufficient_token_balance`, fund `details.mint` (including `missing_token_account`). For `deposit_limit_exceeded`, deposit less.";
      errors[403].description = depositRegionRefusal;
      errors[409] = {
        ...earnDepositConflictResponse,
        description: `${earnDepositConflictResponse.description} If the wallet already has a different \`externalId\`, omit it or repeat the original reference. For \`PARTNER_DEPOSIT_LIMIT\` on API-key deposits from \`source.ownerAddress\`, retry with the same key and body once [project capacity](/docs/earn/deposits#project-limits) returns. For \`VAULT_EXPOSURE_CAP\`, try a smaller deposit or wait for [vault capacity](/docs/earn/deposits#vault-exposure-cap).`,
      };
      errors[503].description =
        "SDP couldn't verify eligibility, limits or a swap route, or the provider is unavailable. Retry with the same key and body.";
    } else {
      errors[400].description +=
        " For `withdrawal_limit_exceeded`, reduce the amount. Keep intermediate mints unchanged. For shares or tokens, consider [all shares](/docs/earn/withdrawals#withdrawal-limits). For `withdrawal_route_unavailable`, check `details.routes`. For `payout_swap_unavailable`, withdraw the deposit token. Check `details.cause` (" +
        EARN_PAYOUT_SWAP_CAUSES.map((cause) => `\`${cause}\``).join(", ") +
        ").";
      errors[503].description =
        "SDP couldn't verify a withdrawal route. Retry with the same key and body.";
    }
    errors[400].description += preparationRefusals;
    registry.registerPath({
      ...common,
      method: "post",
      path: `/v1/earn/${direction}`,
      operationId: direction === "deposit" ? "prepareEarnDeposit" : "prepareEarnWithdrawal",
      summary: direction === "deposit" ? "Prepare a deposit" : "Prepare a withdrawal",
      description:
        direction === "deposit"
          ? "Veda skips the [mainnet TVL floor](/docs/earn/strategies#minimum-mainnet-vault-size). Review `terms.providerFee` and follow `nextAction`. Keep the memo for [direct broadcasts](/docs/earn/deposits#broadcast-from-your-wallet)."
          : "Prepares a withdrawal net of fees and queue discounts. To take one back later, [cancel it](/docs/earn/withdrawals#cancel-a-pending-withdrawal). Keep the memo for [direct broadcasts](/docs/earn/withdrawals#broadcast-an-instant-withdrawal).",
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
            "On a replay, read the latest operation before following [`nextAction`](/docs/earn/integration-details#next-actions). Sign with the owner's wallet for `sign_transaction`. For `submit`, [review `terms.transactionSummary`](/docs/earn/integration-details#review-a-custody-transaction) with the amounts, then omit `signedTransaction`. SDP requests signing through the connected provider.",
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
