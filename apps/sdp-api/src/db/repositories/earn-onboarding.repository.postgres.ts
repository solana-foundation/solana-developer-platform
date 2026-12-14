import { z } from "zod";
import type { DatabaseExecutor } from "@/db/client";
import { rowColumns } from "@/db/row-columns";
import {
  type EarnOnboardingRepository,
  type EarnOnboardingScope,
  earnOnboardingCustomerSchema,
} from "./earn-onboarding.repository";

const scopeWhere =
  "organization_id = ? AND project_id = ? AND environment = ? AND provider = ? AND counterparty_id = ?";
const scopeValues = (scope: EarnOnboardingScope) => [
  scope.organizationId,
  scope.projectId,
  scope.environment,
  scope.provider,
  scope.counterpartyId,
];

/** Prove the exact connected wallet and business are active in the same project. */
export async function hasActiveConnectedOnboardingScope(
  db: DatabaseExecutor,
  scope: EarnOnboardingScope,
  wallet: { custodyWalletId: string; owner: string },
  lock: boolean
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT w.id FROM projects p
         JOIN organizations o ON o.id = p.organization_id AND o.status = 'active'
         JOIN counterparties c ON c.organization_id = p.organization_id AND c.project_id = p.id
         JOIN custody_wallets w ON w.organization_id = p.organization_id AND w.project_id = p.id
         JOIN custody_connections cc ON cc.id = w.custody_connection_id
           AND cc.organization_id = p.organization_id AND cc.project_id = p.id
           AND cc.provider = w.provider AND cc.status = 'active'
         WHERE p.organization_id = ? AND p.id = ? AND p.environment = ? AND p.status = 'active'
           AND c.id = ? AND c.entity_type = 'business' AND c.status = 'active'
           AND w.id = ? AND w.public_key = ? AND w.environment = p.environment
           AND w.status = 'active'
         ${lock ? "FOR SHARE OF o, p, w, cc FOR NO KEY UPDATE OF c" : ""}`
    )
    .bind(
      scope.organizationId,
      scope.projectId,
      scope.environment,
      scope.counterpartyId,
      wallet.custodyWalletId,
      wallet.owner
    )
    .first<{ id: string }>();
  return row !== null;
}

export function createPostgresEarnOnboardingRepository(
  db: DatabaseExecutor
): EarnOnboardingRepository {
  return {
    async get(scope) {
      // Only the live row: released claims stay as archived history (a scope
      // may hold many), and the partial unique index guarantees at most one
      // live row per scope.
      const row = await db
        .prepare(
          `SELECT ${rowColumns("earn_onboarding_customers")} FROM earn_onboarding_customers WHERE ${scopeWhere} AND status <> 'archived'`
        )
        .bind(...scopeValues(scope))
        .first<Record<string, unknown>>();
      return row === null ? null : earnOnboardingCustomerSchema.parse(row);
    },
    async claim(scope, input) {
      const row = await db
        .prepare(`INSERT INTO earn_onboarding_customers
        (id, organization_id, project_id, environment, provider, counterparty_id, moderator_guid, entity_type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING ${rowColumns("earn_onboarding_customers")}`)
        .bind(
          `earn_customer_${crypto.randomUUID()}`,
          ...scopeValues(scope),
          input.moderatorGuid,
          input.entityType
        )
        .first<Record<string, unknown>>();
      return row === null ? null : earnOnboardingCustomerSchema.parse(row);
    },
    async link(scope, input) {
      const row = await db
        .prepare(`UPDATE earn_onboarding_customers
        SET organization_guid = ?, person_guid = ?, status = 'linked', updated_at = sdp_iso_now()
        WHERE ${scopeWhere} AND moderator_guid = ? AND status = 'claimed'
        AND organization_guid IS NULL AND person_guid IS NULL RETURNING ${rowColumns("earn_onboarding_customers")}`)
        .bind(input.organizationGuid, input.personGuid, ...scopeValues(scope), input.moderatorGuid)
        .first<Record<string, unknown>>();
      return row === null ? null : earnOnboardingCustomerSchema.parse(row);
    },
    async releaseClaim(scope) {
      // Soft delete only: archiving the unverified claim keeps its history
      // while freeing the scope for a corrected retry. A linked customer is
      // confirmed and is never released.
      await db
        .prepare(`UPDATE earn_onboarding_customers SET status = 'archived', updated_at = sdp_iso_now()
        WHERE ${scopeWhere} AND status = 'claimed'`)
        .bind(...scopeValues(scope))
        .run();
    },
    async claimWallet(scope, owner) {
      const row = await db
        .prepare(`INSERT INTO earn_onboarding_wallets
        (id, organization_id, project_id, environment, provider, counterparty_id, owner_address)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING owner_address`)
        .bind(`earn_wallet_${crypto.randomUUID()}`, ...scopeValues(scope), owner)
        .first();
      return row !== null;
    },
    async releaseWallet(scope, owner) {
      // Soft delete only: archiving an unverified claim frees the globally
      // shared address for the real owner while keeping the row's history. A
      // linked registration is confirmed and is never released.
      await db
        .prepare(`UPDATE earn_onboarding_wallets SET status = 'archived', updated_at = sdp_iso_now()
        WHERE ${scopeWhere} AND owner_address = ? AND status = 'claimed'`)
        .bind(...scopeValues(scope), owner)
        .run();
    },
    async linkWallet(scope, owner) {
      const row = await db
        .prepare(`UPDATE earn_onboarding_wallets SET status = 'linked'
        WHERE ${scopeWhere} AND owner_address = ? AND status = 'claimed' RETURNING owner_address`)
        .bind(...scopeValues(scope), owner)
        .first();
      return row !== null;
    },
    async findByWallet(scope, owner) {
      const row = await db
        .prepare(`SELECT ${rowColumns("earn_onboarding_customers", "c")} FROM earn_onboarding_customers c
        JOIN earn_onboarding_wallets w USING (organization_id, project_id, environment, provider, counterparty_id)
        JOIN counterparties p ON p.id = c.counterparty_id AND p.organization_id = c.organization_id AND p.project_id = c.project_id
        WHERE c.organization_id = ? AND c.project_id = ? AND c.environment = ? AND c.provider = ?
          AND w.owner_address = ? AND w.status = 'linked' AND c.status = 'linked'
          AND p.status = 'active' AND p.entity_type = c.entity_type AND c.organization_guid IS NOT NULL`)
        .bind(scope.organizationId, scope.projectId, scope.environment, scope.provider, owner)
        .first<Record<string, unknown>>();
      return row === null ? null : earnOnboardingCustomerSchema.parse(row);
    },
    async saveDocument(scope, encryptedReference) {
      const id = `earn_document_${crypto.randomUUID()}`;
      await db
        .prepare(`INSERT INTO earn_onboarding_documents
        (id, organization_id, project_id, environment, provider, counterparty_id, encrypted_reference)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, ...scopeValues(scope), encryptedReference)
        .run();
      return id;
    },
    async getDocument(scope, documentId) {
      const row = await db
        .prepare(`SELECT encrypted_reference FROM earn_onboarding_documents
        WHERE id = ? AND ${scopeWhere} AND status = 'active'`)
        .bind(documentId, ...scopeValues(scope))
        .first<Record<string, unknown>>();
      if (row === null) return null;
      return z.object({ encrypted_reference: z.string() }).parse(row).encrypted_reference;
    },
  };
}
