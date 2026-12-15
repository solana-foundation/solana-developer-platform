/**
 * API Key Types
 */

import type { Action } from "./actions";

export const SDP_ENVIRONMENTS = ["sandbox", "production"] as const;

export type SdpEnvironment = (typeof SDP_ENVIRONMENTS)[number];

export type ApiKeyEnvironment = SdpEnvironment;

export const API_KEY_STATUSES = ["active", "revoked", "expired", "deactivated"] as const;
export type ApiKeyStatus = (typeof API_KEY_STATUSES)[number];

/** What a person may do to a key. */
export const API_KEY_LIFECYCLE_ACTIONS = ["edit", "rotate", "revoke"] as const;
export type ApiKeyLifecycleAction = (typeof API_KEY_LIFECYCLE_ACTIONS)[number];

/**
 * The key lifecycle: the actions each status allows, for the API and the
 * dashboard alike. An expired key can be edited (a later expiry revives it) or
 * revoked, but not rotated: its replacement would copy the past expiry.
 */
export const API_KEY_ALLOWED_ACTIONS = {
  active: ["edit", "rotate", "revoke"],
  expired: ["edit", "revoke"],
  deactivated: [],
  revoked: [],
} as const satisfies Record<ApiKeyStatus, readonly ApiKeyLifecycleAction[]>;

export function apiKeyAllows(status: ApiKeyStatus, action: ApiKeyLifecycleAction): boolean {
  const allowed: readonly ApiKeyLifecycleAction[] = API_KEY_ALLOWED_ACTIONS[status];
  return allowed.includes(action);
}

/** Statuses a key never leaves: key lists leave them out. Expired keys stay listed. */
export const API_KEY_ENDED_STATUSES = [
  "revoked",
  "deactivated",
] as const satisfies readonly ApiKeyStatus[];

/** A row of a key's signing-wallet list: listed, or taken off it (soft deleted). */
export const API_KEY_SIGNING_WALLET_STATUSES = ["active", "archived"] as const;
export type ApiKeySigningWalletStatus = (typeof API_KEY_SIGNING_WALLET_STATUSES)[number];

export const API_KEY_WALLET_SCOPES = ["all", "selected"] as const;

/**
 * Which custody wallets an API key may sign with (HOO-2099): every wallet in
 * its project, or only the ones it lists. A selected key that lists none
 * signs with no custody wallet (the fee sponsor is outside wallet scope).
 */
export type ApiKeyWalletScope = (typeof API_KEY_WALLET_SCOPES)[number];

/** The most custody wallets one key may list. */
export const API_KEY_MAX_SIGNING_WALLETS = 100;

export interface ApiKey {
  id: string; // key_xxxxxxxxxxxx
  organizationId: string;
  projectId: string;
  createdBy: string;
  name: string;
  description: string | null;
  keyPrefix: string; // "sf_<key id>", for display
  keyHash: string; // HMAC-SHA-256 of the secret under API_KEY_PEPPER
  grants: Action[]; // Explicit grants; no role, no wildcard
  environment: ApiKeyEnvironment;
  allowedIps: string[] | null; // IPv4/IPv6 addresses or CIDR ranges for IP restriction
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  rotatedFrom: string | null; // Previous key ID if this was created via rotation
  walletScope: ApiKeyWalletScope;
  walletIds: string[]; // Custody wallet ids (`GET /v1/wallets` `id`) a selected key may sign with
  status: ApiKeyStatus;
  createdAt: string;
}

// API Request/Response types
export interface CreateApiKeyRequest {
  name: string;
  description?: string;
  grants: Action[];
  walletScope: ApiKeyWalletScope;
  walletIds?: string[]; // Custody wallet ids, for walletScope "selected"
  allowedIps?: string[]; // IPv4/IPv6 addresses or CIDR ranges for IP restriction
  expiresAt?: string; // ISO date string
}

export interface UpdateApiKeyRequest {
  name?: string;
  description?: string;
  walletScope?: ApiKeyWalletScope; // With walletIds, replaces the key's wallet scope
  walletIds?: string[];
  grants?: Action[]; // Replaces the key's grants
  allowedIps?: string[] | null; // null to remove IP restrictions
  expiresAt?: string | null; // null to remove expiration
}

export interface RotateApiKeyResponse {
  apiKey: {
    id: string;
    name: string;
    key: string; // Full new key, only shown once!
    keyPrefix: string;
    grants: Action[];
    environment: ApiKeyEnvironment;
    expiresAt: string | null;
    createdAt: string;
  };
  previousKey: {
    id: string;
    revokedAt: string; // Deactivated when the rotation committed
  };
}

export interface CreateApiKeyResponse {
  apiKey: {
    id: string;
    name: string;
    key: string; // Full key, only shown once!
    keyPrefix: string;
    grants: Action[];
    environment: ApiKeyEnvironment;
    expiresAt: string | null;
    createdAt: string;
  };
}

export interface ListApiKeysResponse {
  apiKeys: Array<{
    id: string;
    name: string;
    keyPrefix: string;
    grants: Action[];
    environment: ApiKeyEnvironment;
    status: ApiKeyStatus;
    walletScope: ApiKeyWalletScope;
    walletIds: string[];
    lastUsedAt: string | null;
    expiresAt: string | null;
    createdAt: string;
  }>;
}

export interface RevokeApiKeyRequest {
  confirmation?: string; // The key's name
  /** Also cancel the active recurring payments this key activated (the compromised-key path). */
  cancelRecurringPayments?: boolean;
}

export interface RevokeApiKeyResponse {
  success: boolean;
  revokedAt: string;
  /** Null unless the revoke asked to cancel the key's recurring payments. */
  recurringPayments: { canceled: string[]; failed: string[] } | null;
}
