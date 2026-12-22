import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { fireblocksProposalSummarySchema } from "@sdp/types/fireblocks";
import { z } from "zod";
import { errorResponseSchema, walletIdParamSchema } from "@/openapi/schemas/base";
import {
  createCustodyWalletRequestSchema,
  orgCustodyProviderSchema,
  signerCheckRequestSchema,
  updateCustodyWalletRequestSchema,
} from "@/openapi/schemas/custody";
import {
  cancelFireblocksProposalParams,
  listFireblocksProposalsSchema,
} from "@/routes/internal-custody/fireblocks/proposals/schemas";
import { declaredIdempotencyHeaders, errorResponses, jsonContent } from "./helpers";
import {
  custodySignerCheckResponse,
  custodyWalletAggregateResponse,
  custodyWalletByIdResponse,
  custodyWalletResponse,
  custodyWalletsResponse,
} from "./responses";

// Matches each route's `idempotent({ key: "accepted", serverErrors: "store" })`
// step (ADR 0009); spec.test.ts checks.
const keyAcceptedHeaders = declaredIdempotencyHeaders({
  key: "accepted",
  serverErrors: "store",
});
// Wallet create also mounts `replayFromRecord`: `recovery: "record"`, and its
// authorize step reruns a 5xx on a provider that dedupes on the request id.
const walletCreateKeyHeaders = declaredIdempotencyHeaders({
  key: "accepted",
  serverErrors: "store",
  recovery: "record",
  rerunsWhenProviderDedupes: true,
});

/** Dashboard-only custody administration: the public document, which an API key calls, omits it. */
export function registerCustodyAdministrationPaths(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: "get",
    path: "/internal/dashboard/custody/setup",
    tags: ["Wallets"],
    summary: "Get custody setup details",
    operationId: "getCustodySetup",
    description:
      "Returns this deployment’s outbound IP addresses for provider allowlists. Requires a dashboard session, a project and wallets.configure.",
    security: [{ clerkBearerAuth: [] }],
    responses: {
      200: {
        description: "Distinct IPv4 addresses in configuration order.",
        content: jsonContent(
          z.object({ data: z.object({ egressAddresses: z.array(z.ipv4()).min(1) }) })
        ),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500]),
    },
  });
  registry.registerPath({
    method: "get",
    path: "/internal/dashboard/custody/fireblocks/proposals",
    tags: ["Wallets"],
    summary: "List this wallet's Fireblocks proposals",
    operationId: "listFireblocksProposals",
    description:
      "Lists a wallet's signing requests or native transfers for dashboard admins. Results show the last known state if Fireblocks is unavailable. Use `canCancel` to check whether you can request cancellation.",
    security: [{ clerkBearerAuth: [] }],
    request: { query: listFireblocksProposalsSchema },
    responses: {
      200: {
        description:
          "Up to 20 proposals. Signing requests keep their original deadline. Native transfers don't expire by age.",
        content: jsonContent(
          z.object({
            data: z.object({
              proposals: z.array(fireblocksProposalSummarySchema),
              hasMore: z.boolean(),
            }),
          })
        ),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500]),
    },
  });
  registry.registerPath({
    method: "post",
    path: "/internal/dashboard/custody/fireblocks/proposals/{kind}/{proposalId}/cancel",
    tags: ["Wallets"],
    summary: "Request cancellation of a Fireblocks proposal",
    operationId: "cancelFireblocksProposal",
    description:
      "Requests cancellation in Fireblocks for a dashboard admin. A transfer can still complete while cancellation is pending. Check the final status before replacing it.",
    security: [{ clerkBearerAuth: [] }],
    request: {
      params: cancelFireblocksProposalParams,
      headers: declaredIdempotencyHeaders({
        key: "required",
        serverErrors: "store",
      }),
    },
    responses: {
      200: {
        description:
          "Acknowledges the request. SDP withholds late signatures for locally cancelled signing requests.",
        content: jsonContent(
          z.object({
            data: z.object({
              acknowledged: z.boolean(),
              proposal: fireblocksProposalSummarySchema,
            }),
          })
        ),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 429, 500, 502, 503]),
    },
  });
}

export function registerCustodyPaths(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: "post",
    path: "/v1/wallets",
    tags: ["Wallets"],
    summary: "Create wallet",
    operationId: "createWallet",
    description:
      "Creates a wallet with a managed provider or your custody connection. Set exactly one of `provider` or `connectionId`. Check [retry rules](/docs/developing-with-sdp/idempotency#creating-wallets) before retrying a timeout.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: walletCreateKeyHeaders,
      body: {
        required: true,
        content: jsonContent(createCustodyWalletRequestSchema),
      },
    },
    responses: {
      201: {
        description: "Wallet created",
        content: jsonContent(custodyWalletResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 404, 409, 422, 500, 503], {
        400: "Choose either a managed provider or a custody connection.",
        503: "The provider may have created the wallet. Check `GET /v1/wallets` and the provider account before retrying, even if you reuse the key.",
      }),
      403: {
        description:
          "For `custody_mode_not_allowed`, use `connectionId` in Production. Check provider access for `custody_provider_not_in_release_channel` or `provider_not_entitled`.",
        content: jsonContent(errorResponseSchema),
      },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/wallets",
    tags: ["Wallets"],
    summary: "List wallets",
    operationId: "listWallets",
    description:
      "Lists active wallets, oldest first. Wallets on inactive custody connections are excluded.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: z.object({
        provider: orgCustodyProviderSchema.optional(),
        includeBalances: z.boolean().optional(),
        view: z.enum(["summary"]).optional(),
      }),
    },
    responses: {
      200: {
        description: "Wallets",
        content: jsonContent(custodyWalletsResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 409, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/wallets/balances/aggregate",
    tags: ["Wallets"],
    summary: "Aggregate wallet balances",
    operationId: "aggregateWalletBalances",
    description:
      "Totals the tracked balances of active wallets visible to you. If any balance is unavailable, the request returns 503 rather than returning an incomplete total.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: z.object({
        provider: orgCustodyProviderSchema.optional(),
      }),
    },
    responses: {
      200: {
        description: "Aggregated wallet balances",
        content: jsonContent(custodyWalletAggregateResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 409, 500, 503]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/wallets/signer-check",
    tags: ["Wallets"],
    summary: "Check signer via simulated memo transaction",
    operationId: "checkWalletSigner",
    description:
      "Asks the provider to sign a test memo, verifies the signature and simulates the transaction. Nothing is broadcast and no sponsorship is spent. Approve within 75 seconds by default, up to 90 seconds.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: declaredIdempotencyHeaders({
        key: "accepted",
        serverErrors: "store",
        storesSigningRefusal: true,
      }),
      body: {
        required: true,
        content: jsonContent(signerCheckRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Signer check verified in simulation",
        content: jsonContent(custodySignerCheckResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 429, 500, 502, 503], {
        400: "For `async_custody_required`, choose a wallet that supports synchronous signing. Check its signing policy. After a timeout, confirm cancellation with the provider.",
      }),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/wallets/{walletId}",
    tags: ["Wallets"],
    summary: "Get wallet by ID",
    operationId: "getWalletById",
    description:
      "Returns the wallet's provider, public key, signing availability and SOL balance. Set `includeBalance=false` to skip the balance lookup.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        walletId: walletIdParamSchema,
      }),
      query: z.object({
        includeBalance: z.enum(["true", "false"]).optional().openapi({
          description:
            "Whether to resolve the current SOL balance. Defaults to true; false returns metadata without balance RPC or pricing calls.",
          example: "false",
        }),
      }),
    },
    responses: {
      200: {
        description: "Wallet details",
        content: jsonContent(custodyWalletByIdResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 409, 500, 503], {
        503: "The SOL balance is unavailable. Retry with `includeBalance=false` if you only need metadata.",
      }),
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/v1/wallets/{walletId}",
    tags: ["Wallets"],
    summary: "Update wallet",
    operationId: "updateWallet",
    description: "Changes the display label of an active wallet.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        walletId: walletIdParamSchema,
      }),
      headers: keyAcceptedHeaders,
      body: {
        required: true,
        content: jsonContent(updateCustodyWalletRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Wallet updated",
        content: jsonContent(custodyWalletResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500]),
    },
  });
}
