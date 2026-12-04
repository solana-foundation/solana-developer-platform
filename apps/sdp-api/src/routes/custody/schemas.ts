/**
 * Wallet API Schemas
 */

import { CUSTODY_PROVIDERS, WALLET_FAUCET_ASSETS } from "@sdp/types/custody";
import { z } from "zod";

const custodyProviderSchema = z.enum(CUSTODY_PROVIDERS);

// Provider API endpoints are deployment configuration, not tenant input.
// Keep initialize payloads limited to wallet-scoped choices.

// ═══════════════════════════════════════════════════════════════════════════
// Initialize Signing
// ═══════════════════════════════════════════════════════════════════════════

// Local is the one Managed provider with a setup step: it generates and stores the
// project's key. Every other Managed provider is set up by its first wallet create.
export const initializeSigningSchema = z.strictObject({
  provider: z.literal("local"),
  walletLabel: z.string().max(100).optional(),
});

export type InitializeSigningRequest = z.infer<typeof initializeSigningSchema>;

// ═══════════════════════════════════════════════════════════════════════════
// Create Wallet
// ═══════════════════════════════════════════════════════════════════════════

// A wallet lives under exactly one provider account: the provider's Managed
// config (a project holds one per provider) or a BYOK connection. Each variant
// forbids the other's key, so a body naming both, or neither, matches no variant.
export const managedWalletOwnerSchema = z.object({
  provider: custodyProviderSchema,
  connectionId: z.never().optional(),
});

export const connectionWalletOwnerSchema = z.object({
  connectionId: z.string().min(1),
  provider: z.never().optional(),
});

const CUSTODY_WALLET_OWNER_ERROR =
  "Name exactly one of provider (Managed) or connectionId (BYOK); custody defaults were removed";

const walletCreationFields = {
  label: z.string().max(100).optional(),
  purpose: z
    .enum(["transfer", "mint_authority", "freeze_authority", "fee_payer"])
    .default("transfer"),
};

export const createManagedWalletSchema = managedWalletOwnerSchema.extend(walletCreationFields);

const createConnectionWalletSchema = connectionWalletOwnerSchema.extend(walletCreationFields);

export const createWalletSchema = z.union(
  [createManagedWalletSchema, createConnectionWalletSchema],
  { error: CUSTODY_WALLET_OWNER_ERROR }
);

export const updateWalletSchema = z.object({
  label: z.string().max(100).nullable().optional(),
});

// ═══════════════════════════════════════════════════════════════════════════
// Delete Wallet
// ═══════════════════════════════════════════════════════════════════════════

export const deleteWalletSchema = z.object({
  provider: custodyProviderSchema.optional(),
  walletId: z.string().min(1),
});

// ═══════════════════════════════════════════════════════════════════════════
// Signer Check
// ═══════════════════════════════════════════════════════════════════════════

export const signerCheckSchema = z.object({
  walletId: z.string().trim().min(1),
});

// ═══════════════════════════════════════════════════════════════════════════
// Devnet Faucet
// ═══════════════════════════════════════════════════════════════════════════

export const walletIdParamsSchema = z.object({
  walletId: z.string().trim().min(1),
});

// The asset is the caller's, the amount the server's: a body naming one is refused. No body
// (or no asset) asks for SOL.
export const walletFaucetSchema = z
  .object({ asset: z.enum(WALLET_FAUCET_ASSETS).default("sol") })
  .strict();
