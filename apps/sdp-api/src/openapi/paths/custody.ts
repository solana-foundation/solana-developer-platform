import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { fireblocksProposalSummarySchema } from "@sdp/types/fireblocks";
import { z } from "zod";
import { errorResponseSchema, walletIdParamSchema } from "@/openapi/schemas/base";
import {
  createCustodyWalletRequestSchema,
  custodyPublicKeyResponseSchema,
  deleteWalletRequestSchema,
  initializeSigningRequestSchema,
  initializeSigningResponseSchema,
  orgCustodyProviderSchema,
  signerCheckRequestSchema,
  updateCustodyWalletRequestSchema,
} from "@/openapi/schemas/custody";
import {
  cancelAnchorageProposalParams,
  listAnchorageProposalsSchema,
} from "@/routes/internal-custody/anchorage-proposal-schemas";
import {
  cancelFireblocksProposalParams,
  listFireblocksProposalsSchema,
} from "@/routes/internal-custody/fireblocks/proposals/schemas";
import { declaredIdempotencyHeaders, errorResponses, jsonContent } from "./helpers";
import {
  custodyConfigsResponse,
  custodyDeleteWalletResponse,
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

/**
 * Custody setup, which takes `wallets.configure`: an API key can never hold a
 * `configure` action, so the public document, which an API key calls, omits
 * it.
 */
export function registerCustodyAdministrationPaths(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: "post",
    path: "/v1/wallets/managed-signing/initialize-with-wallet",
    tags: ["Wallets"],
    summary: "Initialize wallet signing",
    operationId: "initializeWalletSigning",
    description:
      "Sets up local signing for the project by generating and storing its key, then creating its first wallet. `local` is the only provider this accepts: every other Managed provider is set up by its first POST /v1/wallets. Takes `wallets.configure`, which only a signed-in person holds: the dashboard calls it, and an API key gets 403 INSUFFICIENT_PERMISSIONS. Production projects use BYOK only: there this returns 403 with details.reason custody_mode_not_allowed, and wallets are created in a Custody Connection with POST /v1/wallets and connectionId.",
    security: [{ clerkBearerAuth: [] }],
    request: {
      headers: keyAcceptedHeaders,
      body: {
        required: true,
        content: jsonContent(initializeSigningRequestSchema),
      },
    },
    responses: {
      201: {
        description: "Wallet signing initialized",
        content: jsonContent(initializeSigningResponseSchema),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 404, 409, 422, 500]),
      403: {
        description:
          "Forbidden: the caller lacks the route's action or the API key is wallet-scoped, or custody setup was refused. A refusal's details.reason names the failed check: custody_mode_not_allowed when a Production project names Managed custody (Production is BYOK only), custody_provider_not_in_release_channel, or provider_not_entitled.",
        content: jsonContent(errorResponseSchema),
      },
      503: {
        description:
          "PROVIDER_NOT_CONFIGURED: the deployment holds no credentials for the provider in the project's environment (details.reason provider_not_configured).",
        content: jsonContent(errorResponseSchema),
      },
    },
  });
  registry.registerPath({
    method: "get",
    path: "/internal/dashboard/custody/fireblocks/proposals",
    tags: ["Wallets"],
    summary: "List this wallet's Fireblocks proposals",
    operationId: "listFireblocksProposals",
    description:
      "Dashboard administrators only. Lists signing requests or native transfers for an exact project wallet, 20 per page. Pending status reads are throttled to 15 seconds per proposal; unavailable provider reads preserve the last known state. Independent background reconciliation is scheduled every 30 seconds for transfers and signing requests, without resuming timed-out signing. Sign-only requests retain their original signing deadline; reconciliation requests cancellation after that deadline and withholds late signatures. Native-transfer approvals have no age-based expiry. canCancel comes from the recorded proposal stage. No Solana RPC is used.",
    security: [{ clerkBearerAuth: [] }],
    request: { query: listFireblocksProposalsSchema },
    responses: {
      200: {
        description: "Proposal page",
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
      "Dashboard administrators only. Checks project and wallet access before idempotency replay. Uses the proposal's stored connection, vault and external ID, including when execution is disabled. Acknowledgement is not confirmed cancellation: Fireblocks can still complete a racing transfer. A locally cancelled signing request cannot deliver a late signature. Unknown outcomes remain pending; inspect the final status before replacing a transaction.",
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
        description: "Cancellation acknowledgement and last known proposal state",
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
  registry.registerPath({
    method: "get",
    path: "/internal/dashboard/custody/anchorage/proposals",
    tags: ["Wallets"],
    summary: "List this wallet's Anchorage proposals",
    operationId: "listAnchorageProposals",
    description:
      "Dashboard administrators only. Lists this project's wallet-bound Anchorage withdrawals, 20 per page. Unavailable reads preserve the last known state. Background reconciliation continues without the dashboard; approvals have no age-based expiry. No Solana RPC is used.",
    security: [{ clerkBearerAuth: [] }],
    request: { query: listAnchorageProposalsSchema },
    responses: {
      200: {
        description: "Proposal page",
        content: jsonContent(
          z.object({
            data: z.object({
              proposals: z.array(
                fireblocksProposalSummarySchema.extend({ kind: z.literal("transfer") })
              ),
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
    path: "/internal/dashboard/custody/anchorage/proposals/transfer/{proposalId}/cancel",
    tags: ["Wallets"],
    summary: "Request cancellation of an Anchorage proposal",
    operationId: "cancelAnchorageProposal",
    description:
      "Dashboard administrators only. Authorizes the exact project and wallet before idempotency replay. Uses retained, account-bound credentials to request rejection, including after execution is disabled. Acknowledgement is not confirmed cancellation: execution can win the race. Only the final provider read settles the payment.",
    security: [{ clerkBearerAuth: [] }],
    request: {
      params: cancelAnchorageProposalParams,
      headers: declaredIdempotencyHeaders({
        key: "required",
        serverErrors: "store",
      }),
    },
    responses: {
      200: {
        description: "Cancellation acknowledgement and last known proposal state",
        content: jsonContent(
          z.object({
            data: z.object({
              acknowledged: z.boolean(),
              proposal: fireblocksProposalSummarySchema.extend({ kind: z.literal("transfer") }),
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
      "Provisions a new wallet under exactly one provider account: the project's Managed config for `provider`, or the Custody Connection named by `connectionId`. A body naming both, or neither, is rejected with `400`. The project's first create for a Managed provider also sets up that provider's Managed config, under the same checks setup runs.\n\n" +
      "With an `Idempotency-Key`, SDP never records a second wallet for one key: a retry returns the wallet an earlier attempt recorded, even after the 24-hour key window. A provider that accepts a request id also receives one derived from the key.\n\n" +
      "On a provider that dedupes on the request id, a `5xx` is not stored: a same-key retry runs again and gets back the wallet the first attempt made, even when SDP failed to record it, for as long as the provider keeps the request id (permanently, or for 24 hours; the Idempotency guide lists each provider). On any other provider a failure is stored as a `503`, and a new key is a new provider request. A `503` can mean the provider created the wallet before the error. With a provider that accepts no request id, a failure that left no SDP wallet row makes even the same key a new provider request after 24 hours. Before any retry after an ambiguous failure, whatever the key, check `GET /v1/wallets` and, if the wallet is not there, the provider account.\n\n" +
      "The provider request id and the recorded-wallet lookup both include the credential. After an API key rotation, once the key's 24-hour record has expired, the same key under the new credential is a new provider request and can create a second wallet: list wallets with `GET /v1/wallets` and check the provider account before retrying a create.",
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
      ...errorResponses(errorResponseSchema, [400, 401, 404, 409, 422, 500, 503]),
      403: {
        description:
          "Forbidden: the caller lacks the route's action or the API key is wallet-scoped, or the provider account was refused. A refusal's details.reason names the failed check: custody_mode_not_allowed when provider names a Managed config in a Production project (Production is BYOK only: create the wallet in a Custody Connection with connectionId), custody_provider_not_in_release_channel, or provider_not_entitled.",
        content: jsonContent(errorResponseSchema),
      },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/v1/wallets",
    tags: ["Wallets"],
    summary: "Delete wallet",
    operationId: "deleteWallet",
    description:
      "Deletes the wallet from its exact owning provider account when that Provider supports wallet deletion. Provider, when supplied, is a consistency assertion.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyAcceptedHeaders,
      body: {
        required: true,
        content: jsonContent(deleteWalletRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Wallet deleted",
        content: jsonContent(custodyDeleteWalletResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/wallets/managed-signing/configurations",
    tags: ["Wallets"],
    summary: "List managed signing configurations",
    operationId: "listWalletConfigs",
    description:
      "Returns the active Config-owned wallet signing configurations for the requested scope, one per provider.",
    security: [{ apiKeyAuth: [] }],
    responses: {
      200: {
        description: "Wallet signing configurations",
        content: jsonContent(custodyConfigsResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/wallets",
    tags: ["Wallets"],
    summary: "List wallets",
    operationId: "listWallets",
    description:
      "Lists active wallets under active Config and Connection owners, oldest first. Provider narrows the list to one custody provider.",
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
      "Aggregates tracked balances for active wallets under the same owner-aware inclusion rules as the wallet list, without exposing one aggregate-level owner or runtime-admission value. Returns 503 if any included wallet balance cannot be read, rather than returning an incomplete total.",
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
    method: "get",
    path: "/v1/wallets/public-key",
    tags: ["Wallets"],
    summary: "Get wallet public key",
    operationId: "getWalletPublicKey",
    description:
      "Returns the persisted public key for an exact active walletId. walletId is required (400 without it); an API key with selected wallets gets 404 for a wallet it does not list. Resolution is DB-backed only.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: z.object({
        walletId: walletIdParamSchema,
      }),
    },
    responses: {
      200: {
        description: "Wallet public key",
        content: jsonContent(custodyPublicKeyResponseSchema),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/wallets/signer-check",
    tags: ["Wallets"],
    summary: "Check signer via simulated memo transaction",
    operationId: "checkWalletSigner",
    description:
      "Signs a server-authored memo transaction with the named wallet, verifies the signature, and simulates the transaction. Authorize transaction signing in the custody provider's policy and complete any approval within the bounded signing window (75 seconds by default, capped at 90). Timeout triggers best-effort cancellation of a provider-side signing proposal, not confirmation that the proposal was cancelled. Nothing is broadcast and no sponsorship is spent. The wallet is the only readonly signer and the request cannot supply memo text.",
    security: [{ apiKeyAuth: [] }],
    request: {
      headers: keyAcceptedHeaders,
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
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 429, 500, 502, 503]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/wallets/{walletId}",
    tags: ["Wallets"],
    summary: "Get wallet by ID",
    operationId: "getWalletById",
    description:
      "Returns active wallet metadata, exact Config or Connection ownership, runtime execution admission, Provider, public key, and by default the current SOL balance. If the balance read fails, returns 503 instead of a zero balance. Set includeBalance=false for a metadata-only read.",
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
      ...errorResponses(errorResponseSchema, [401, 403, 404, 409, 500, 503]),
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/v1/wallets/{walletId}",
    tags: ["Wallets"],
    summary: "Update wallet",
    operationId: "updateWallet",
    description:
      "Updates the display label of an active wallet under its exact Config or Connection owner.",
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
