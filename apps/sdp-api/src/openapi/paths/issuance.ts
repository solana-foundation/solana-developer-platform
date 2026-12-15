import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { TOKEN_TRANSACTION_TYPES } from "@sdp/types/tokens";
import { z } from "zod";
import {
  allowlistEntryIdParamSchema,
  custodyWalletIdParamSchema,
  errorResponseSchema,
  pageQuerySchema,
  pageSizeQuerySchema,
  tokenIdParamSchema,
  tokenTransactionStatusQuerySchema,
  walletIdParamSchema,
} from "@/openapi/schemas/base";
import {
  addTokenAllowlistRequestSchema,
  burnRequestSchema,
  confirmDeployRequestSchema,
  createTokenRequestSchema,
  deployTokenRequestSchema,
  forceBurnRequestSchema,
  freezeAccountRequestSchema,
  getTokenQueryOpenApiSchema,
  listTokensQueryOpenApiSchema,
  mintRequestSchema,
  pauseTokenRequestSchema,
  removeTokenAllowlistQuerySchema,
  seizeRequestSchema,
  templateIdParamSchema,
  unfreezeAccountRequestSchema,
  updateAuthorityRequestSchema,
  updateTokenRequestSchema,
} from "@/openapi/schemas/issuance";
import { DOCS_GROUP, errorResponses, jsonContent, optionalIdempotencyHeaders } from "./helpers";
import {
  assetAuditListResponse,
  executeBurnResponse,
  executeForceBurnResponse,
  executeMintResponse,
  executePauseResponse,
  executeSeizeResponse,
  executeUnpauseResponse,
  executeUpdateAuthorityResponse,
  frozenAccountListResponse,
  frozenAccountResponse,
  issuanceTransactionsResponse,
  listTemplatesResponse,
  prepareBurnResponse,
  prepareDeployMetadataResponse,
  prepareDeployResponse,
  prepareForceBurnResponse,
  prepareMintResponse,
  prepareSeizeResponse,
  prepareUpdateAuthorityResponse,
  tokenAllowlistLabelsResponse,
  tokenAllowlistListResponse,
  tokenAllowlistResponse,
  tokenListFacetsResponse,
  tokenListResponse,
  tokenResponse,
  tokenTemplateResponse,
  tokenTransactionsResponse,
} from "./responses";

/** Where each Issuance operation sits in the API reference (`DOCS_GROUP`). */
export const ISSUANCE_GROUPS = {
  templates: "Templates",
  tokens: "Tokens",
  activity: "Activity",
  deploy: "Deploy",
  mintAndBurn: "Mint and burn",
  enforcement: "Enforcement",
  authority: "Authority",
  allowlist: "Allowlist",
  holders: "Holders",
} as const;

const tokenTransactionTypeQuerySchema = z
  .enum(TOKEN_TRANSACTION_TYPES)
  .openapi({ description: "Filter by token transaction type.", example: "burn" });

const allowlistSearchQuerySchema = z.string().openapi({
  description:
    "Contains-style search over the entry address and label. A blank value is treated as no search filter.",
  example: "So1",
});

const allowlistLabelQuerySchema = z.string().openapi({
  description: "Filter to entries with this exact label (values come from the labels endpoint).",
  example: "Treasury",
});

export function registerIssuancePaths(registry: OpenAPIRegistry) {
  // ═══════════════════════════════════════════════════════════════════════════
  // Templates
  // ═══════════════════════════════════════════════════════════════════════════

  registry.registerPath({
    method: "get",
    path: "/v1/issuance/templates",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.templates,
    summary: "List token templates",
    operationId: "listTokenTemplates",
    description: "Lists token templates with their defaults and supported extensions.",
    security: [{ apiKeyAuth: [] }],
    responses: {
      200: {
        description: "Template list",
        content: jsonContent(listTemplatesResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/issuance/templates/{templateId}",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.templates,
    summary: "Get token template",
    operationId: "getTokenTemplate",
    description:
      "Returns a template's default decimals, required extensions and available overrides.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        templateId: templateIdParamSchema,
      }),
    },
    responses: {
      200: {
        description: "Template details",
        content: jsonContent(tokenTemplateResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500]),
    },
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Tokens
  // ═══════════════════════════════════════════════════════════════════════════

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.tokens,
    summary: "Create token",
    operationId: "createToken",
    description: "Creates a token draft for later deployment to Solana.",
    security: [{ apiKeyAuth: [] }],
    request: {
      body: {
        required: true,
        content: jsonContent(createTokenRequestSchema),
      },
    },
    responses: {
      201: {
        description: "Token created",
        content: jsonContent(tokenResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 422, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/issuance/tokens",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.tokens,
    summary: "List tokens",
    operationId: "listTokens",
    description:
      "Lists tokens for the current project or organization. Search matches partial text. `meta.total` counts all matches, and the token ID breaks sorting ties.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: listTokensQueryOpenApiSchema,
    },
    responses: {
      200: {
        description: "Token list",
        content: jsonContent(tokenListResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/issuance/tokens/facets",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.tokens,
    summary: "List token filter facets",
    operationId: "listTokenFacets",
    description:
      "Returns the project's template IDs, token counts by lifecycle state and total token count. List filters don't affect these counts.",
    security: [{ apiKeyAuth: [] }],
    responses: {
      200: {
        description: "Token filter facets",
        content: jsonContent(tokenListFacetsResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/issuance/transactions",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.activity,
    summary: "List issuance transactions",
    operationId: "listIssuanceTransactions",
    description:
      "Lists issuance transactions across tokens. Repeat `type` to filter by several types. Use either `custodyWalletId` or `walletId`.",
    security: [{ apiKeyAuth: [] }],
    request: {
      query: z.object({
        custodyWalletId: custodyWalletIdParamSchema.optional().openapi({
          description:
            "Filter to transactions where this exact SDP wallet's address participated. This is participant history, not a signer-only filter.",
        }),
        walletId: walletIdParamSchema.optional().openapi({
          description: "Legacy Provider wallet ID filter. Cannot be combined with custodyWalletId.",
        }),
        type: z
          .array(tokenTransactionTypeQuerySchema)
          .optional()
          .openapi({
            description:
              "Filter by transaction type. Repeat this query parameter for multiple values, for example type=burn&type=force_burn.",
            example: ["burn", "force_burn"],
          }),
        status: tokenTransactionStatusQuerySchema.optional(),
        page: pageQuerySchema.optional(),
        pageSize: pageSizeQuerySchema.optional(),
      }),
    },
    responses: {
      200: {
        description: "Issuance transaction list",
        content: jsonContent(issuanceTransactionsResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/issuance/tokens/{tokenId}",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.tokens,
    summary: "Get token",
    operationId: "getToken",
    description:
      "Returns token details and optional authority lookups for selecting a signing wallet.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      query: getTokenQueryOpenApiSchema,
    },
    responses: {
      200: {
        description: "Token",
        content: jsonContent(tokenResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500, 502]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/issuance/tokens/{tokenId}/metadata.json",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.tokens,
    summary: "Get public token metadata JSON",
    operationId: "getTokenMetadataJson",
    description:
      "Returns public Token-2022 and Metaplex metadata for a deployed token. The on-chain metadata pointer uses this URL when the issuer omits a custom URI. Drafts return 404.",
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
    },
    responses: {
      200: {
        description: "Token metadata JSON",
        content: jsonContent(
          z
            .object({
              name: z.string(),
              symbol: z.string(),
              description: z.string().optional(),
              image: z.string().optional(),
            })
            .openapi("TokenMetadataJson")
        ),
      },
      ...errorResponses(errorResponseSchema, [404, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/supply/refresh",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.tokens,
    summary: "Refresh cached token supply",
    operationId: "refreshTokenSupply",
    description: "Reads the on-chain supply and updates the cached `totalSupply`.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
    },
    responses: {
      200: {
        description: "Token supply refreshed",
        content: jsonContent(tokenResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500, 502]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/issuance/tokens/{tokenId}/transactions",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.activity,
    summary: "List token transactions",
    operationId: "listTokenTransactions",
    description: "Lists token transactions for an issued token.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      query: z.object({
        type: tokenTransactionTypeQuerySchema.optional(),
        status: tokenTransactionStatusQuerySchema.optional(),
        page: pageQuerySchema.optional(),
        pageSize: pageSizeQuerySchema.optional(),
      }),
    },
    responses: {
      200: {
        description: "Token transactions",
        content: jsonContent(tokenTransactionsResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/issuance/tokens/{tokenId}/audit",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.activity,
    summary: "Get asset audit history",
    operationId: "getAssetAuditHistory",
    description:
      "Lists events for a token, its transactions, control list and frozen accounts, newest first. Filter by action type.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      query: z.object({
        action: z.string().optional().openapi({ description: "Filter by audit action." }),
        page: pageQuerySchema.optional(),
        pageSize: pageSizeQuerySchema.optional(),
      }),
    },
    responses: {
      200: {
        description: "Asset audit history",
        content: jsonContent(assetAuditListResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/v1/issuance/tokens/{tokenId}",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.tokens,
    summary: "Update token",
    operationId: "updateToken",
    description:
      "Updates stored token fields. For deployed tokens, metadata fields are also written on-chain through the current metadata authority.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      body: {
        required: true,
        content: jsonContent(updateTokenRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Token updated",
        content: jsonContent(tokenResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500], {
        400: "For a deployed token, include the changes to apply. A signer ID alone is insufficient.",
        409: "If you omit `signingCustodyWalletId`, exactly one accessible wallet must match the metadata authority.",
      }),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/deploy/execute",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.deploy,
    summary: "Deploy token",
    operationId: "deployToken",
    description: "Deploys the token to Solana using the connected provider for signing.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      headers: optionalIdempotencyHeaders,
      body: {
        required: false,
        content: jsonContent(deployTokenRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Token deployed",
        content: jsonContent(tokenResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/deploy/build-unsigned-transaction",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.deploy,
    summary: "Prepare token deploy transaction",
    operationId: "prepareDeployToken",
    description:
      "Builds an unsigned deployment transaction for your wallet to sign. SDP uses `signingWalletId` from the request or the token and keeps that wallet for confirmation and metadata updates.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
    },
    responses: {
      200: {
        description: "Prepared deploy transaction",
        content: jsonContent(prepareDeployResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500, 502], {
        400: "Set `signingWalletId` if the token has no deployment wallet. An API key has no default wallet.",
      }),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/deploy/confirm-submitted-transaction",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.deploy,
    summary: "Confirm a caller-signed deployment",
    operationId: "confirmDeploy",
    description:
      "Verifies your submitted transaction on-chain, records the mint and marks the token as deployed.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      body: {
        required: true,
        content: jsonContent(confirmDeployRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Token deployed",
        content: jsonContent(tokenResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500, 502]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/deploy/metadata/build-unsigned-transaction",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.deploy,
    summary: "Prepare metadata-URI follow-up transaction",
    operationId: "prepareDeployMetadata",
    description:
      "Builds a metadata URI transaction for the original deployment wallet to sign. Call after confirmation if `metadataUriFollowUp.required` is true. A matching URI returns a null transaction.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
    },
    responses: {
      200: {
        description: "Prepared metadata-URI follow-up transaction (or no-op)",
        content: jsonContent(prepareDeployMetadataResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500, 502], {
        400: "The token needs the signing wallet saved at deployment. A request body can't override that wallet.",
      }),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/mint/build-unsigned-transaction",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.mintAndBurn,
    summary: "Prepare mint transaction",
    operationId: "prepareMint",
    description:
      "Builds an unsigned mint transaction. The authority wallet signs and pays the network fee and any rent for a new destination token account.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      body: {
        required: true,
        content: jsonContent(mintRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Prepared mint",
        content: jsonContent(prepareMintResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/mint/execute",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.mintAndBurn,
    summary: "Execute mint",
    operationId: "executeMint",
    description: "Requests the provider's signature and submits the mint transaction.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      headers: optionalIdempotencyHeaders,
      body: {
        required: true,
        content: jsonContent(mintRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Mint executed",
        content: jsonContent(executeMintResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/burn/build-unsigned-transaction",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.mintAndBurn,
    summary: "Prepare burn transaction",
    operationId: "prepareBurn",
    description:
      "Builds an unsigned burn transaction. The authority wallet signs and pays the network fee.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      body: {
        required: true,
        content: jsonContent(burnRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Prepared burn",
        content: jsonContent(prepareBurnResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/burn/execute",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.mintAndBurn,
    summary: "Execute burn",
    operationId: "executeBurn",
    description: "Requests the provider's signature and submits the burn transaction.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      headers: optionalIdempotencyHeaders,
      body: {
        required: true,
        content: jsonContent(burnRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Burn executed",
        content: jsonContent(executeBurnResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/seize/build-unsigned-transaction",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.enforcement,
    summary: "Prepare seize transaction",
    operationId: "prepareSeize",
    description: "Builds a forced transfer for your wallet to sign.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      body: {
        required: true,
        content: jsonContent(seizeRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Prepared seize",
        content: jsonContent(prepareSeizeResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/seize/execute",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.enforcement,
    summary: "Execute seize",
    operationId: "executeSeize",
    description: "Forces a transfer using permanent delegate authority.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      headers: optionalIdempotencyHeaders,
      body: {
        required: true,
        content: jsonContent(seizeRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Seize executed",
        content: jsonContent(executeSeizeResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/force-burn/build-unsigned-transaction",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.enforcement,
    summary: "Prepare force burn transaction",
    operationId: "prepareForceBurn",
    description: "Builds a forced burn for your wallet to sign.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      body: {
        required: true,
        content: jsonContent(forceBurnRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Prepared force burn",
        content: jsonContent(prepareForceBurnResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/force-burn/execute",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.enforcement,
    summary: "Execute force burn",
    operationId: "executeForceBurn",
    description: "Burns tokens using permanent delegate authority.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      headers: optionalIdempotencyHeaders,
      body: {
        required: true,
        content: jsonContent(forceBurnRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Force burn executed",
        content: jsonContent(executeForceBurnResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/authority/update/build-unsigned-transaction",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.authority,
    summary: "Prepare authority update",
    operationId: "prepareUpdateAuthority",
    description: "Builds a token authority update for your wallet to sign.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      body: {
        required: true,
        content: jsonContent(updateAuthorityRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Prepared authority update",
        content: jsonContent(prepareUpdateAuthorityResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/authority/update/execute",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.authority,
    summary: "Execute authority update",
    operationId: "executeUpdateAuthority",
    description: "Updates token authorities using the connected provider for signing.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      headers: optionalIdempotencyHeaders,
      body: {
        required: true,
        content: jsonContent(updateAuthorityRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Authority updated",
        content: jsonContent(executeUpdateAuthorityResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/pause",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.enforcement,
    summary: "Pause token transfers",
    operationId: "pauseToken",
    description: "Pauses transfers for a token using the pause authority.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      headers: optionalIdempotencyHeaders,
      body: {
        required: true,
        content: jsonContent(pauseTokenRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Token paused",
        content: jsonContent(executePauseResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/unpause",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.enforcement,
    summary: "Unpause token transfers",
    operationId: "unpauseToken",
    description: "Resumes transfers for a token using the pause authority.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      headers: optionalIdempotencyHeaders,
      body: {
        required: true,
        content: jsonContent(pauseTokenRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Token unpaused",
        content: jsonContent(executeUnpauseResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/freeze-account",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.enforcement,
    summary: "Freeze account",
    operationId: "freezeAccount",
    description: "Freezes a token account to prevent transfers.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      headers: optionalIdempotencyHeaders,
      body: {
        required: true,
        content: jsonContent(freezeAccountRequestSchema),
      },
    },
    responses: {
      201: {
        description: "Account frozen",
        content: jsonContent(frozenAccountResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/unfreeze-account",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.enforcement,
    summary: "Unfreeze account",
    operationId: "unfreezeAccount",
    description: "Unfreezes a token account so it can be used again.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      headers: optionalIdempotencyHeaders,
      body: {
        required: true,
        content: jsonContent(unfreezeAccountRequestSchema),
      },
    },
    responses: {
      200: {
        description: "Account unfrozen",
        content: jsonContent(frozenAccountResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/issuance/tokens/{tokenId}/frozen-accounts",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.enforcement,
    summary: "List frozen accounts",
    operationId: "listFrozenAccounts",
    description: "Lists frozen accounts for a token.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      query: z.object({
        page: pageQuerySchema.optional(),
        pageSize: pageSizeQuerySchema.optional(),
      }),
    },
    responses: {
      200: {
        description: "Frozen accounts",
        content: jsonContent(frozenAccountListResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/issuance/tokens/{tokenId}/control-list",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.allowlist,
    summary: "List token control list",
    operationId: "listTokenAllowlist",
    description: "Lists entries in the token's allowlist or blocklist.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      query: z.object({
        page: pageQuerySchema.optional(),
        pageSize: pageSizeQuerySchema.optional(),
        search: allowlistSearchQuerySchema.optional(),
        label: allowlistLabelQuerySchema.optional(),
      }),
    },
    responses: {
      200: {
        description: "Allowlist entries",
        content: jsonContent(tokenAllowlistListResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/issuance/tokens/{tokenId}/control-list/labels",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.allowlist,
    summary: "List token control-list labels",
    operationId: "listTokenAllowlistLabels",
    description: "Lists distinct labels on active entries in the token's allowlist or blocklist.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
    },
    responses: {
      200: {
        description: "Distinct allowlist labels",
        content: jsonContent(tokenAllowlistLabelsResponse),
      },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/control-list",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.allowlist,
    summary: "Add token control-list entry",
    operationId: "addTokenAllowlistEntry",
    description: "Adds an entry to the token's allowlist or blocklist.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
      }),
      body: {
        required: true,
        content: jsonContent(addTokenAllowlistRequestSchema),
      },
    },
    responses: {
      201: {
        description: "Allowlist entry added",
        content: jsonContent(tokenAllowlistResponse),
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 422, 500]),
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/v1/issuance/tokens/{tokenId}/control-list/{entryId}",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.allowlist,
    summary: "Remove token control-list entry",
    operationId: "removeTokenAllowlistEntry",
    description: "Removes an entry from the token's allowlist or blocklist.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({
        tokenId: tokenIdParamSchema,
        entryId: allowlistEntryIdParamSchema,
      }),
      query: removeTokenAllowlistQuerySchema,
    },
    responses: {
      204: {
        description: "Allowlist entry removed",
      },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 409, 500]),
    },
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Verified holders
  // ═══════════════════════════════════════════════════════════════════════════

  const enrollHolderRequestSchema = z
    .object({
      walletAddress: z.string(),
      counterpartyId: z.string().nullish(),
      reviewMode: z.enum(["auto", "manual"]).optional(),
    })
    .openapi("EnrollHolderRequest");

  const envelope = (inner: z.ZodTypeAny, name: string) =>
    z.object({ data: inner, meta: z.record(z.string(), z.unknown()).optional() }).openapi(name);
  const holdersResponse = envelope(
    z.object({ holders: z.array(z.record(z.string(), z.unknown())) }),
    "HoldersResponse"
  );
  const holderResponse = envelope(
    z.object({ enrollment: z.record(z.string(), z.unknown()) }),
    "HolderResponse"
  );

  registry.registerPath({
    method: "get",
    path: "/v1/issuance/tokens/{tokenId}/holder-enrollments",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.holders,
    summary: "List holder enrollments",
    operationId: "listHolders",
    description: "Lists enrolled wallets with their KYC identities and enrollment status.",
    security: [{ apiKeyAuth: [] }],
    request: { params: z.object({ tokenId: tokenIdParamSchema }) },
    responses: {
      200: { description: "Enrolled holders", content: jsonContent(holdersResponse) },
      ...errorResponses(errorResponseSchema, [401, 403, 404, 500]),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/issuance/tokens/{tokenId}/holder-enrollments",
    tags: ["Issuance"],
    [DOCS_GROUP]: ISSUANCE_GROUPS.holders,
    summary: "Enroll a holder",
    operationId: "enrollHolder",
    description:
      "Creates or updates the wallet's KYC identity and activates its enrollment for this asset.",
    security: [{ apiKeyAuth: [] }],
    request: {
      params: z.object({ tokenId: tokenIdParamSchema }),
      body: { required: true, content: jsonContent(enrollHolderRequestSchema) },
    },
    responses: {
      201: { description: "Holder enrolled", content: jsonContent(holderResponse) },
      ...errorResponses(errorResponseSchema, [400, 401, 403, 404, 500]),
    },
  });
}
