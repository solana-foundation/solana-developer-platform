import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import { errorResponseSchema, successResponseSchema } from "@/openapi/schemas/base";
import {
  createPrivateChannelBodySchema,
  createPrivateChannelDepositBodySchema,
  createPrivateChannelTransferBodySchema,
  createPrivateChannelWithdrawalBodySchema,
  privateChannelBalanceQuerySchema,
  privateChannelBalanceSchema,
  privateChannelDeleteWalletParamSchema,
  privateChannelDepositIdParamSchema,
  privateChannelDepositListSchema,
  privateChannelDepositSchema,
  privateChannelEventListSchema,
  privateChannelEventReferencesSchema,
  privateChannelEventsQuerySchema,
  privateChannelHealthQuerySchema,
  privateChannelHealthSchema,
  privateChannelIdParamSchema,
  privateChannelInstanceInputSchema,
  privateChannelInstanceSchema,
  privateChannelInstanceUpdateSchema,
  privateChannelListSchema,
  privateChannelOverviewSchema,
  privateChannelProbeBodySchema,
  privateChannelProbeResultSchema,
  privateChannelSchema,
  privateChannelTokenEligibilityListSchema,
  privateChannelTransferChannelIdParamSchema,
  privateChannelTransferIdParamSchema,
  privateChannelTransferListQuerySchema,
  privateChannelTransferListSchema,
  privateChannelTransferRecipientListSchema,
  privateChannelTransferSchema,
  privateChannelVerifiedWalletListSchema,
  privateChannelVerifiedWalletSchema,
  privateChannelVerifyWalletBodySchema,
  privateChannelVerifyWalletParamSchema,
  privateChannelWithdrawalIdParamSchema,
  privateChannelWithdrawalListSchema,
  privateChannelWithdrawalSchema,
} from "@/openapi/schemas/private-channels";
import { errorResponses, jsonContent, requiredIdempotencyHeaders } from "./helpers";

const TAG = "Private Channels";
const movementConflict = {
  409: "Reusing an `Idempotency-Key` with a different request returns `CONFLICT`. Retry with the original request.",
};

export function registerPrivateChannelsPaths(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/instance-connection",
    tags: [TAG],
    summary: "Get the active Private Channels instance for the project",
    operationId: "getPrivateChannelInstance",
    description: "Returns the project's active instance or `null` if none is connected.",
    security: [{ apiKeyAuth: [] }],
    responses: {
      200: {
        description: "Active instance, or null when none is connected.",
        content: jsonContent(
          successResponseSchema(z.object({ instance: privateChannelInstanceSchema.nullable() }))
        ),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 500, 503]),
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/v1/private-channels/instance-connection",
    tags: [TAG],
    summary: "Update the active Private Channels instance",
    operationId: "updatePrivateChannelInstance",
    description:
      "Checks the gateway, authentication service and escrow deployment before replacing the active configuration.",
    security: [{ apiKeyAuth: [] }],
    request: {
      body: { content: jsonContent(privateChannelInstanceUpdateSchema) },
    },
    responses: {
      200: {
        description: "The updated active instance.",
        content: jsonContent(
          successResponseSchema(z.object({ instance: privateChannelInstanceSchema }))
        ),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500, 503]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/private-channels/instance-connection/connect",
    tags: [TAG],
    summary: "Connect a Private Channels instance",
    operationId: "connectPrivateChannelInstance",
    description:
      "Checks the gateway, RPC connection and escrow deployment before saving the instance. For a previously disconnected gateway, check `requiresReactivateConfirmation` on a 409 response.",
    security: [{ apiKeyAuth: [] }],
    request: {
      body: {
        content: jsonContent(privateChannelInstanceInputSchema),
      },
    },
    responses: {
      200: {
        description: "The newly active instance.",
        content: jsonContent(
          successResponseSchema(z.object({ instance: privateChannelInstanceSchema }))
        ),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 409, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/instance/overview",
    tags: [TAG],
    summary: "Get instance health and on-chain state",
    operationId: "getPrivateChannelOverview",
    description: "Returns gateway health and on-chain state for the active instance.",
    security: [{ apiKeyAuth: [] }],
    responses: {
      200: {
        description: "Current instance and health checks.",
        content: jsonContent(
          successResponseSchema(
            z.object({
              instance: privateChannelInstanceSchema,
              overview: privateChannelOverviewSchema,
            })
          )
        ),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500, 503]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/private-channels/instance-connection/disconnect",
    tags: [TAG],
    summary: "Disconnect the active Private Channels instance",
    operationId: "disconnectPrivateChannelInstance",
    description: "Marks the current instance inactive so you can reconnect it later.",
    security: [{ apiKeyAuth: [] }],
    responses: {
      200: {
        description: "The disconnected instance.",
        content: jsonContent(
          successResponseSchema(z.object({ instance: privateChannelInstanceSchema }))
        ),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500, 503]),
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/v1/private-channels/instance-connection",
    tags: [TAG],
    summary: "Delete the active Private Channels instance",
    operationId: "deletePrivateChannelInstance",
    description:
      "Permanently deletes the active instance and its dependent records. The project activity feed retains past events.",
    security: [{ apiKeyAuth: [] }],
    responses: {
      200: {
        description: "Deletion result.",
        content: jsonContent(successResponseSchema(z.object({ deleted: z.literal(true) }))),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500, 503]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/private-channels/instance-connection/probe",
    tags: [TAG],
    summary: "Test a Private Channels connection",
    operationId: "probePrivateChannelConnection",
    description:
      "Tests the gateway and project RPC connection. Supply both deployment addresses to check escrow too. Inspect the result even on a 200 response.",
    security: [{ apiKeyAuth: [] }],
    request: {
      body: { content: jsonContent(privateChannelProbeBodySchema) },
    },
    responses: {
      200: {
        description: "Full connect-time probe result.",
        content: jsonContent(successResponseSchema(privateChannelProbeResultSchema)),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/instance-connection/check-gateway-health",
    tags: [TAG],
    summary: "Probe a candidate gateway's health",
    operationId: "getPrivateChannelHealth",
    description:
      "Tests a gateway URL before connection. Inspect the response for `ready`, `degraded` or `unreachable`, even on a 200.",
    security: [{ apiKeyAuth: [] }],
    request: { query: privateChannelHealthQuerySchema },
    responses: {
      200: {
        description: "Gateway health probe result.",
        content: jsonContent(successResponseSchema(privateChannelHealthSchema)),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/balance",
    tags: [TAG],
    summary: "Read an owner's channel token balance",
    operationId: "getPrivateChannelBalance",
    description:
      "Returns the owner's token balance across channels, or zero if never credited. Pass a wallet ID, public key or address. The mint defaults to USDC. Wallet-scoped keys can only read their assigned wallets.",
    security: [{ apiKeyAuth: [] }, { clerkBearerAuth: [] }],
    request: { query: privateChannelBalanceQuerySchema },
    responses: {
      200: {
        description: "The owner's channel token balance.",
        content: jsonContent(successResponseSchema(privateChannelBalanceSchema)),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/token-eligibility",
    tags: [TAG],
    summary: "List token eligibility for the active instance",
    operationId: "listPrivateChannelTokenEligibility",
    description: "Lists registered tokens and whether the active instance allows each mint.",
    security: [{ apiKeyAuth: [] }],
    responses: {
      200: {
        description: "Registered tokens and their eligibility for the active instance.",
        content: jsonContent(successResponseSchema(privateChannelTokenEligibilityListSchema)),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500, 503]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/private-channels/deposits",
    tags: [TAG],
    summary: "Create a deposit into the channel escrow",
    operationId: "createPrivateChannelDeposit",
    description:
      "Requests the wallet provider's signature and sends a deposit to escrow. The recipient defaults to the depositor and must be verified. Poll for `credited` to confirm the channel balance changed.",
    security: [{ apiKeyAuth: [] }, { clerkBearerAuth: [] }],
    request: {
      headers: requiredIdempotencyHeaders,
      body: { content: jsonContent(createPrivateChannelDepositBodySchema) },
    },
    responses: {
      200: {
        description: "The created deposit, or the original one when the key is replayed.",
        content: jsonContent(successResponseSchema(privateChannelDepositSchema)),
      },
      ...errorResponses(
        errorResponseSchema,
        [400, 401, 403, 404, 409, 422, 500, 503],
        movementConflict
      ),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/deposits",
    tags: [TAG],
    summary: "List deposits for the project",
    operationId: "listPrivateChannelDeposits",
    description: "Lists the project's deposits, newest first.",
    security: [{ apiKeyAuth: [] }],
    responses: {
      200: {
        description: "Deposits",
        content: jsonContent(successResponseSchema(privateChannelDepositListSchema)),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/deposits/{id}",
    tags: [TAG],
    summary: "Get a deposit",
    operationId: "getPrivateChannelDeposit",
    description: "Returns a deposit's current status. Poll to track the credit.",
    security: [{ apiKeyAuth: [] }],
    request: { params: privateChannelDepositIdParamSchema },
    responses: {
      200: {
        description: "The deposit.",
        content: jsonContent(successResponseSchema(privateChannelDepositSchema)),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500, 503]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/private-channels/withdrawals",
    tags: [TAG],
    summary: "Create a withdrawal from the channel balance",
    operationId: "createPrivateChannelWithdrawal",
    description:
      "Requests the provider's signature to burn the channel balance. The burn is irreversible. Poll for `released` to confirm the operator sent USDC to the destination, which defaults to the owner.",
    security: [{ apiKeyAuth: [] }, { clerkBearerAuth: [] }],
    request: {
      headers: requiredIdempotencyHeaders,
      body: { content: jsonContent(createPrivateChannelWithdrawalBodySchema) },
    },
    responses: {
      200: {
        description: "The created withdrawal, or the original one when the key is replayed.",
        content: jsonContent(successResponseSchema(privateChannelWithdrawalSchema)),
      },
      ...errorResponses(
        errorResponseSchema,
        [400, 401, 403, 404, 409, 422, 500, 503],
        movementConflict
      ),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/withdrawals",
    tags: [TAG],
    summary: "List withdrawals for the project",
    operationId: "listPrivateChannelWithdrawals",
    description: "Lists the project's withdrawals, newest first.",
    security: [{ apiKeyAuth: [] }],
    responses: {
      200: {
        description: "Withdrawals",
        content: jsonContent(successResponseSchema(privateChannelWithdrawalListSchema)),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/withdrawals/{id}",
    tags: [TAG],
    summary: "Get a withdrawal",
    operationId: "getPrivateChannelWithdrawal",
    description: "Returns a withdrawal's current status. Poll to track the release.",
    security: [{ apiKeyAuth: [] }],
    request: { params: privateChannelWithdrawalIdParamSchema },
    responses: {
      200: {
        description: "The withdrawal.",
        content: jsonContent(successResponseSchema(privateChannelWithdrawalSchema)),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/channels/{channelId}/transfer-recipients",
    tags: [TAG],
    summary: "List eligible verified-wallet transfer recipients",
    operationId: "listPrivateChannelTransferRecipients",
    description:
      "Lists verified wallets in a channel the project's default principal can access. The project's own wallets appear first. The source and destination must differ.",
    security: [{ apiKeyAuth: [] }, { clerkBearerAuth: [] }],
    request: {
      params: privateChannelTransferChannelIdParamSchema,
    },
    responses: {
      200: {
        description: "Eligible recipient wallets, the caller's own listed first.",
        content: jsonContent(successResponseSchema(privateChannelTransferRecipientListSchema)),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500, 503]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/private-channels/channels/{channelId}/transfers",
    tags: [TAG],
    summary: "Transfer between verified wallets",
    operationId: "createPrivateChannelTransfer",
    description:
      "Requests the provider's signature and transfers funds between verified wallets. Use `recipientVerifiedWalletId` from the recipients list. A `submitted` transfer can still complete, so poll before retrying.",
    security: [{ apiKeyAuth: [] }, { clerkBearerAuth: [] }],
    request: {
      headers: requiredIdempotencyHeaders,
      params: privateChannelTransferChannelIdParamSchema,
      body: { content: jsonContent(createPrivateChannelTransferBodySchema) },
    },
    responses: {
      200: {
        description:
          "The stored transfer: confirmed, failed, still submitted, or the original one when the key is replayed.",
        content: jsonContent(successResponseSchema(privateChannelTransferSchema)),
      },
      ...errorResponses(
        errorResponseSchema,
        [400, 401, 403, 404, 409, 422, 500, 503],
        movementConflict
      ),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/transfers",
    tags: [TAG],
    summary: "List private-channel transfers for the project",
    operationId: "listPrivateChannelTransfers",
    description: "Lists up to 200 recent project transfers, newest first. Filter by channel ID.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: privateChannelTransferListQuerySchema,
    },
    responses: {
      200: {
        description: "Transfers",
        content: jsonContent(successResponseSchema(privateChannelTransferListSchema)),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/transfers/{id}",
    tags: [TAG],
    summary: "Get a private-channel transfer",
    operationId: "getPrivateChannelTransfer",
    description: "Returns a transfer and its current status within this project.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: privateChannelTransferIdParamSchema,
    },
    responses: {
      200: {
        description: "The transfer.",
        content: jsonContent(successResponseSchema(privateChannelTransferSchema)),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/channels",
    tags: [TAG],
    summary: "List channels for the connected instance",
    operationId: "listPrivateChannels",
    description:
      "Lists channels for the active instance, newest first. Creates the default channel if it's missing.",
    security: [{ apiKeyAuth: [] }],
    responses: {
      200: {
        description: "Channels",
        content: jsonContent(successResponseSchema(privateChannelListSchema)),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 500, 503]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/private-channels/channels",
    tags: [TAG],
    summary: "Create a channel",
    operationId: "createPrivateChannel",
    description:
      "Creates a named channel in the project's active instance. Names are unique per instance.",
    security: [{ apiKeyAuth: [] }],
    request: {
      body: { content: jsonContent(createPrivateChannelBodySchema) },
    },
    responses: {
      201: {
        description: "Created channel",
        content: jsonContent(successResponseSchema(privateChannelSchema)),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 409, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/channels/{id}",
    tags: [TAG],
    summary: "Get a channel",
    operationId: "getPrivateChannel",
    description: "Returns a channel by ID for the connected instance.",
    security: [{ apiKeyAuth: [] }],
    request: { params: privateChannelIdParamSchema },
    responses: {
      200: {
        description: "Channel",
        content: jsonContent(successResponseSchema(privateChannelSchema)),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/channels/{id}/events",
    tags: [TAG],
    summary: "List activity events for a channel",
    operationId: "listPrivateChannelEvents",
    description:
      "Lists channel activity and events for the active instance, newest first. Pass `nextCursor` as `before` for the next page.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: privateChannelIdParamSchema,
      query: privateChannelEventsQuerySchema,
    },
    responses: {
      200: {
        description: "Events page",
        content: jsonContent(successResponseSchema(privateChannelEventListSchema)),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/events/reference-labels",
    tags: [TAG],
    summary: "List display-name references for events",
    operationId: "listPrivateChannelEventReferences",
    description:
      "Maps event IDs and addresses to channel names, wallets, principals, tokens and gateways. Wallet labels require `wallets.read` and respect the key's wallet scope.",
    security: [{ apiKeyAuth: [] }],
    responses: {
      200: {
        description: "Reference dictionary",
        content: jsonContent(successResponseSchema(privateChannelEventReferencesSchema)),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/events",
    tags: [TAG],
    summary: "List activity events for the project",
    operationId: "listProjectPrivateChannelEvents",
    description:
      "Lists project events across all channels and instances, newest first. History includes deleted instances. Pass `nextCursor` as `before` to continue.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: privateChannelEventsQuerySchema,
    },
    responses: {
      200: {
        description: "Events page",
        content: jsonContent(successResponseSchema(privateChannelEventListSchema)),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/v1/private-channels/channels/{id}",
    tags: [TAG],
    summary: "Delete a channel",
    operationId: "deletePrivateChannel",
    description: "Deletes a channel. The auto-provisioned default channel cannot be deleted.",
    security: [{ apiKeyAuth: [] }],
    request: { params: privateChannelIdParamSchema },
    responses: {
      204: { description: "Deleted" },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/private-channels/verified-wallets",
    tags: [TAG],
    summary: "List the project's verified wallets",
    operationId: "listPrivateChannelVerifiedWallets",
    description:
      "Lists connected wallets that have completed SPC verification for the project's default principal.",
    security: [{ apiKeyAuth: [] }, { clerkBearerAuth: [] }],
    responses: {
      200: {
        description: "Verified wallets",
        content: jsonContent(successResponseSchema(privateChannelVerifiedWalletListSchema)),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 500, 503]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/private-channels/wallets/{walletId}/verify",
    tags: [TAG],
    summary: "Verify a connected wallet with the SPC auth service",
    operationId: "verifyPrivateChannelWallet",
    description:
      "Asks the provider to sign a fresh challenge and verifies the connected wallet. Records verification for the selected principal or the project's default principal.",
    security: [{ apiKeyAuth: [] }, { clerkBearerAuth: [] }],
    request: {
      params: privateChannelVerifyWalletParamSchema,
      body: { content: jsonContent(privateChannelVerifyWalletBodySchema) },
    },
    responses: {
      200: {
        description: "The verified wallet.",
        content: jsonContent(
          successResponseSchema(z.object({ wallet: privateChannelVerifiedWalletSchema }))
        ),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 503]),
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/v1/private-channels/verified-wallets/{pubkey}",
    tags: [TAG],
    summary: "Revoke a verified wallet",
    operationId: "deletePrivateChannelVerifiedWallet",
    description:
      "Revokes wallet verification for the project's default principal and removes the local record.",
    security: [{ apiKeyAuth: [] }, { clerkBearerAuth: [] }],
    request: { params: privateChannelDeleteWalletParamSchema },
    responses: {
      200: {
        description: "The wallet verification was revoked.",
        content: jsonContent(successResponseSchema(z.object({ deleted: z.boolean() }))),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500, 503]),
    },
  });
}
