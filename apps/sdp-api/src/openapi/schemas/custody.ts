import {
  CUSTODY_PROVIDERS,
  PROVIDER_POLICY_REASONS,
  PROVIDER_POLICY_STATUSES,
} from "@sdp/types/custody";
import { z } from "zod";
import { CUSTODY_MODE_GATE, CUSTODY_PROVIDER_GATE } from "@/openapi/release-channel-values";
import {
  connectionWalletOwnerSchema as connectionWalletOwnerSchemaBase,
  createManagedWalletSchema as createManagedWalletSchemaBase,
  managedWalletOwnerSchema as managedWalletOwnerSchemaBase,
  signerCheckSchema as signerCheckSchemaBase,
  updateWalletSchema as updateWalletSchemaBase,
} from "@/routes/custody/schemas";
import { walletSigningFields } from "@/services/custody/wallet-signing-mode";
import { isoDateTimeSchema, solanaAddressSchema, walletIdParamSchema, withOpenApi } from "./base";

export const signerCheckRequestSchema = withOpenApi(signerCheckSchemaBase, {
  description:
    "walletId is the Provider wallet ID to check, required. Ambiguous Provider IDs are rejected; the check uses the resolved exact custody wallet record, and an API key may check only a wallet within its wallet scope.",
  example: { walletId: "privy_wallet_123" },
});

export const orgCustodyProviderSchema = z
  .enum(CUSTODY_PROVIDERS)
  .openapi({ description: "Wallet signing provider.", example: "privy" });

const managedWalletOwnerOpenApiSchema = managedWalletOwnerSchemaBase
  .omit({ connectionId: true })
  .extend({
    provider: orgCustodyProviderSchema.meta({ [CUSTODY_MODE_GATE]: "managed" }).openapi({
      description: "Managed provider that holds the new wallet in SDP's account.",
      example: "privy",
    }),
  });

const connectionWalletOwnerOpenApiSchema = connectionWalletOwnerSchemaBase
  .omit({ provider: true })
  .extend({
    signingMode: withOpenApi(
      walletSigningFields.signingMode.meta({ [CUSTODY_PROVIDER_GATE]: "privy" }),
      {
        description:
          "Privy BYOK signing mode. Approval requires a transfer wallet owned by a reviewer quorum and prevents direct signing and recurring payments. Direct signing, including when the mode is omitted, requires a verifiable spending limit on the wallet in Privy.",
      }
    ),
    privyOwnerId: withOpenApi(
      walletSigningFields.privyOwnerId.meta({ [CUSTODY_PROVIDER_GATE]: "privy" }),
      {
        description:
          "Required only for Privy approval wallets. The ID of the customer reviewer quorum that will own the wallet.",
      }
    ),
    connectionId: withOpenApi(connectionWalletOwnerSchemaBase.shape.connectionId, {
      description: "Custody Connection (BYOK) that owns the new wallet.",
      example: "cconn_123",
    }),
  });

const walletCreationFieldsOpenApi = {
  label: withOpenApi(createManagedWalletSchemaBase.shape.label, {
    description: "Optional label for the new wallet.",
    example: "Mint authority wallet",
  }),
  purpose: withOpenApi(createManagedWalletSchemaBase.shape.purpose, {
    description:
      "What the wallet is for. Defaults to `transfer`, the only purpose a payment, transfer batch or recurring payment can send from.",
    example: "mint_authority",
  }),
};

export const createCustodyWalletRequestSchema = z
  .union([
    managedWalletOwnerOpenApiSchema
      .extend(walletCreationFieldsOpenApi)
      .meta({ not: { required: ["connectionId"] } })
      .openapi({ description: "Create a Managed wallet with provider." }),
    connectionWalletOwnerOpenApiSchema
      .extend(walletCreationFieldsOpenApi)
      .meta({ not: { required: ["provider"] } })
      .openapi({ description: "Create a wallet under a Custody Connection." }),
  ])
  .openapi({
    description:
      "Create wallet request body. Names exactly one owner: provider (Managed) or connectionId (Custody Connection); a body naming both, or neither, is rejected with 400.",
    example: {
      provider: "privy",
      label: "Treasury wallet",
      purpose: "transfer",
    },
  });

export const updateCustodyWalletRequestSchema = updateWalletSchemaBase
  .extend({
    label: withOpenApi(updateWalletSchemaBase.shape.label, {
      description: "Optional wallet label. Set to null to clear the label.",
      example: "Treasury signer",
    }),
  })
  .openapi({ description: "Update wallet request body." });

const custodyWalletExample = {
  id: "cwlt_example",
  provider: "privy",
  isRuntimeExecutionAllowed: true,
  walletId: "privy_wallet_123",
  publicKey: "So11111111111111111111111111111111111111112",
  label: "Treasury wallet",
  purpose: "transfer",
  status: "active",
  createdAt: "2025-01-01T00:00:00.000Z",
};

const custodyWalletBaseSchema = z.object({
  id: z.string().openapi({ description: "Wallet record ID.", example: "cwlt_example" }),
  custodyConnectionId: z.string().optional().openapi({
    description:
      "Owning Custody Connection ID. Present for BYOK wallets; absent for Managed wallets.",
    example: "cconn_example",
  }),
  provider: orgCustodyProviderSchema.optional(),
  signingMode: withOpenApi(
    walletSigningFields.signingMode.meta({
      [CUSTODY_MODE_GATE]: "byok",
      [CUSTODY_PROVIDER_GATE]: "privy",
    }),
    {
      description:
        "Signing mode requested for this wallet, when set. The provider still decides whether to allow each operation.",
    }
  ),
  isRuntimeExecutionAllowed: z.boolean().openapi({
    description:
      "Whether SDP currently permits attempting runtime execution through this wallet's owner. This is request-time admission, not Provider health or a success guarantee.",
    example: true,
  }),
  walletId: walletIdParamSchema.openapi({
    description: "Provider wallet ID.",
    example: "privy_wallet_123",
  }),
  publicKey: solanaAddressSchema,
  label: z.string().nullable().openapi({
    description: "Optional wallet label.",
    example: "Treasury wallet",
  }),
  // Response shape, so it lists every purpose a wallet may actually carry —
  // including one only SDP mints. The CREATE schemas stay closed on purpose: a
  // caller must not be able to mint a wallet claiming to be a settlement
  // authority, which is why they are not simply kept in step with this.
  purpose: z
    .enum([
      "root",
      "mint_authority",
      "freeze_authority",
      "fee_payer",
      "transfer",
      "dvp_settlement_authority",
    ])
    .nullable()
    .openapi({ description: "Optional wallet purpose.", example: "transfer" }),
  status: z.enum(["active", "inactive"]).openapi({
    description: "Wallet status.",
    example: "active",
  }),
  createdAt: isoDateTimeSchema,
});

const custodyWalletTokenBalanceSchema = z
  .object({
    token: z.string().openapi({
      description: "Tracked token symbol.",
      example: "USDC",
    }),
    mint: solanaAddressSchema.openapi({
      description: "Tracked token mint address.",
      example: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
    }),
    amount: z.string().openapi({
      description: "Raw token amount as a string.",
      example: "1250000",
    }),
    uiAmount: z.string().openapi({
      description: "Human-readable token balance.",
      example: "1.25",
    }),
    decimals: z.number().int().nonnegative().openapi({
      description: "Token decimals.",
      example: 6,
    }),
    usdPrice: z.number().optional().openapi({
      description:
        "Display estimate of the USD price per token, when available. On devnet, only well-known tokens are priced, at their mainnet price.",
      example: 1,
    }),
    usdValue: z.number().optional().openapi({
      description:
        "Display estimate of this balance in USD, when pricing is available. On devnet, only well-known tokens are priced, at their mainnet price.",
      example: 125.5,
    }),
  })
  .openapi({ description: "Tracked fungible token balance." });

const custodyWalletSchema = custodyWalletBaseSchema
  .extend({
    balances: z.array(custodyWalletTokenBalanceSchema).optional().openapi({
      description:
        "Tracked token balances when requested and successfully observed. Omitted when the balance lookup is unavailable; an empty array is a successful zero-token result.",
    }),
  })
  .openapi({
    description: "Wallet details.",
    example: custodyWalletExample,
  });

const providerPolicySchema = z
  .object({
    status: z
      .enum(PROVIDER_POLICY_STATUSES)
      .describe(
        "`present` indicates a matching policy. `missing` means none matched or a transfer rule allows transfers without approvers. `unknown` means the check is unavailable or stale."
      ),
    reason: z.enum(PROVIDER_POLICY_REASONS),
    checkedAt: isoDateTimeSchema
      .nullable()
      .describe("When the policy was observed. Null if no observation is available."),
  })
  .optional();

export const custodyWalletCreateResponseSchema = z.object({
  wallet: custodyWalletSchema.extend({
    providerPolicy: providerPolicySchema.openapi({
      [CUSTODY_MODE_GATE]: "byok",
      description:
        "BYOK creation advisory except for approval wallets. Warn on missing or unknown. Creation requires no policy read. An attached policy does not guarantee signing permission.",
    }),
  }),
});

export const custodyWalletResponseSchema = z
  .object({
    wallet: custodyWalletSchema,
  })
  .openapi({ description: "Created wallet response payload." });

export const custodyWalletsResponseSchema = z
  .object({
    wallets: z.array(custodyWalletSchema).openapi({ description: "Wallets." }),
  })
  .openapi({ description: "Wallets list response payload." });

export const custodyWalletAggregateResponseSchema = z
  .object({
    aggregate: z
      .object({
        walletCount: z.number().int().nonnegative().openapi({
          description: "Number of wallets included in the aggregate.",
          example: 3,
        }),
        balances: z.array(custodyWalletTokenBalanceSchema).openapi({
          description: "Aggregated tracked token balances across the included wallets.",
        }),
      })
      .openapi({ description: "Aggregated wallet balance summary." }),
  })
  .openapi({ description: "Aggregated wallet balance response payload." });

export const custodyWalletByIdResponseSchema = z
  .object({
    wallet: custodyWalletBaseSchema
      .extend({
        providerPolicy: providerPolicySchema.openapi({
          [CUSTODY_MODE_GATE]: "byok",
          description:
            "Periodic BYOK policy observation. A detected policy does not guarantee signing permission. SDP checks Privy spending rules before direct signing, the quorum for approval requests and the active policy before each new vault submission.",
        }),
        provider: orgCustodyProviderSchema.openapi({
          description: "Wallet signing provider.",
          example: "privy",
        }),
        balance: z
          .object({
            token: z.literal("SOL").openapi({
              description: "Balance token symbol.",
              example: "SOL",
            }),
            mint: z.string().openapi({
              description: "Native SOL mint address.",
              example: "So11111111111111111111111111111111111111112",
            }),
            amount: z.string().openapi({
              description: "Raw lamports balance as a string.",
              example: "123456789",
            }),
            uiAmount: z.string().openapi({
              description: "Human-readable SOL balance.",
              example: "0.123456789",
            }),
            decimals: z.literal(9).openapi({
              description: "Token decimals for SOL.",
              example: 9,
            }),
          })
          .optional()
          .openapi({
            description:
              "Current SOL balance for the wallet public key. Omitted when includeBalance=false.",
          }),
      })
      .openapi({
        description: "Wallet details with provider and optional SOL balance.",
        example: custodyWalletExample,
      }),
  })
  .openapi({ description: "Wallet details by ID response payload." });

export const signerCheckResponseSchema = z
  .object({
    walletId: walletIdParamSchema.openapi({
      description: "Resolved signing wallet ID.",
      example: "privy_wallet_123",
    }),
    walletAddress: solanaAddressSchema.openapi({
      description: "Resolved signer address used for the check message.",
    }),
    feePayer: solanaAddressSchema.openapi({
      description:
        "Funded fee payer address used in the simulated message; nothing is spent from it.",
    }),
    memo: z.string().openapi({
      description: "Server-generated memo text in the simulated check message.",
      example: "SDP signer check 123e4567-e89b-42d3-a456-426614174000",
    }),
    signature: z.string().openapi({
      description:
        "The custody wallet's Ed25519 signature over the check message, base58. Verified server-side and exercised in RPC simulation only — the check never broadcasts, so this signature does not exist on chain.",
      example: "sig_example",
    }),
    simulated: z.literal(true).openapi({
      description: "Always true: signer checks run in simulation and cannot spend sponsorship.",
    }),
    checkedAt: isoDateTimeSchema.openapi({
      description: "Timestamp recorded after the simulation succeeded.",
      example: "2026-02-20T00:00:00.000Z",
    }),
  })
  .openapi({ description: "Signer check response payload." });
