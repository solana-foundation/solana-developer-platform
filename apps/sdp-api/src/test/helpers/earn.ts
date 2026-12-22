import { buildTransactionMessage } from "@sdp/solana/transaction-message";
import type { Action } from "@sdp/types/actions";
import type {
  EarnCustomerRouteStatus,
  EarnMovementDirection,
  EarnVaultDirectMovementStatus,
} from "@sdp/types/earn";
import type { OperationReference } from "@sdp/types/operations";
import type { EarnProviderId } from "@sdp/types/provider-access";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import {
  CLUSTER_BY_SDP_ENVIRONMENT,
  VEDA_DEVNET_USDC_SHARE_MINT,
  WELL_KNOWN_TOKENS,
} from "@sdp/types/well-known-tokens";
import {
  address,
  blockhash,
  compileTransaction,
  getBase64EncodedWireTransaction,
} from "@solana/kit";
import { onTestFinished } from "vitest";
import { type DatabaseExecutor, getDb } from "@/db/client";
import { createPostgresEarnWalletTransactionsRepository } from "@/db/repositories/earn-wallet-transactions.repository";
import type { OperationScope } from "@/db/repositories/operations.repository";
import { type TestApiKeyMaterial, testApiKey } from "@/test/helpers/api-keys";
import { authenticateTestClerkUser } from "@/test/helpers/clerk";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { type SeededApiKey, seedApiKeyRow } from "@/test/mocks/db";
import type { Env } from "@/types/env";

/** A decodable custody build for HTTP tests that stub the vault builder. */
export function unsignedEarnTransaction(owner: string) {
  const message = buildTransactionMessage({
    feePayer: address(owner),
    lifetime: {
      blockhash: blockhash("11111111111111111111111111111111"),
      lastValidBlockHeight: 100n,
    },
    instructions: [
      { programAddress: MEMO_PROGRAM_ADDRESS, data: new TextEncoder().encode("test") },
    ],
  });
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

export interface EarnTestApiKey extends TestApiKeyMaterial {
  grants: Action[];
}

export interface EarnAuthzTenant {
  org: {
    id: string;
    name: string;
    slug: string;
  };
  user: {
    id: string;
    email: string;
  };
  project: {
    id: string;
    slug: string;
  };
  token: string;
}

export async function seedEarnAuthzTenant(
  env: Env,
  tag: string,
  options: {
    environment: SeededApiKey["environment"];
  }
): Promise<EarnAuthzTenant> {
  const environment = options.environment;
  const tenant = {
    org: { id: `org_test_${tag}`, name: `Earn Authz ${tag}`, slug: `earn-authz-${tag}` },
    user: { id: `usr_test_${tag}`, email: `${tag}@earn-authz.example.com` },
    project: {
      id: `prj_${tag}_pinned`,
      slug: environment === "sandbox" ? "default-sandbox" : "default-production",
    },
  };
  const db = getDb(env);
  await db.batch([
    db
      .prepare(
        "INSERT INTO organizations (id, name, slug, tier, status, settings) VALUES (?, ?, ?, 'enterprise', 'active', '{}')"
      )
      .bind(tenant.org.id, tenant.org.name, tenant.org.slug),
    db
      .prepare("INSERT INTO users (id, email, email_verified, status) VALUES (?, ?, 1, 'active')")
      .bind(tenant.user.id, tenant.user.email),
  ]);
  await seedDefaultProjects(db, {
    organizationId: tenant.org.id,
    createdBy: tenant.user.id,
    members: [tenant.user.id],
    ids:
      environment === "sandbox"
        ? { sandbox: tenant.project.id, production: `prj_${tag}_production` }
        : { sandbox: `prj_${tag}_sandbox`, production: tenant.project.id },
  });
  const { token } = await authenticateTestClerkUser(env, db, {
    userId: tenant.user.id,
    email: tenant.user.email,
    clerkUserId: `clerk_user_${tag}`,
    organizationId: tenant.org.id,
    clerkOrgId: `clerk_org_${tag}`,
    orgSlug: tenant.org.slug,
    role: "admin",
  });
  return { ...tenant, token };
}

export async function seedEarnApiKey(
  env: Env,
  tenant: EarnAuthzTenant,
  key: {
    id: string;
    grants: Action[];
    environment: SeededApiKey["environment"];
  }
): Promise<EarnTestApiKey> {
  const material = testApiKey(key.id);
  const cached: SeededApiKey = {
    id: key.id,
    organizationId: tenant.org.id,
    projectId: tenant.project.id,
    grants: key.grants,
    environment: key.environment,
    allowedIps: null,
    status: "active",
    expiresAt: null,
  };
  await seedApiKeyRow(env, material, cached);
  await getDb(env)
    .prepare("UPDATE api_keys SET created_by = ?, name = ? WHERE id = ?")
    .bind(tenant.user.id, `Earn authz ${key.id}`, key.id)
    .run();
  return { ...material, grants: key.grants };
}

/**
 * Seed the operation and attempt that submitted an Earn build, for a suite that starts from the
 * build or its movement instead of the operation route.
 */
export async function seedEarnAttempt(
  db: DatabaseExecutor,
  attempt: OperationScope & { id: string; buildRef: OperationReference }
): Promise<void> {
  const { id, organizationId, projectId, environment } = attempt;
  const operationId = `op_${id}`;
  const buildRef = JSON.stringify(attempt.buildRef);
  await db.execute(
    `INSERT INTO operations
       (id, organization_id, project_id, environment, kind, status, intent, source, principal,
        action_principal, request_key, fingerprint, action_id, terms, build_ref)
     VALUES (?, ?, ?, ?, 'earn.deposit', 'submitted', '{"kind": "earn.deposit"}', '{}', '{}', '{}',
       ?, 'fingerprint', 'action', '{}', ?::jsonb)`,
    [operationId, organizationId, projectId, environment, id, buildRef]
  );
  await db.execute(
    `INSERT INTO operation_attempts
       (id, operation_id, organization_id, project_id, environment, action_id, action_version,
        principal, build_ref)
     VALUES (?, ?, ?, ?, ?, 'action', 1, '{}', ?::jsonb)`,
    [id, operationId, organizationId, projectId, environment, buildRef]
  );
}

export interface EarnCustomerInstrument {
  provider: EarnProviderId;
  vaultAddress: string;
  tokenMint: string;
  shareMint: string;
}

export const EARN_CUSTOMER_VAULT = {
  provider: "veda",
  vaultAddress: "customer-vault",
  tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
  shareMint: VEDA_DEVNET_USDC_SHARE_MINT,
} as const satisfies EarnCustomerInstrument;

interface EarnCustomerMovementSeed {
  direction: EarnMovementDirection;
  status: Extract<EarnVaultDirectMovementStatus, "submitted" | "finalized">;
  amount: string;
  payout: string | null;
}

export async function seedEarnCustomerMovement(
  env: Env,
  positionId: string,
  movement: EarnCustomerMovementSeed
): Promise<void> {
  const id = `earn_movement_${crypto.randomUUID()}`;
  const settled = movement.status === "finalized";
  const settledAt = settled ? "created_at" : "NULL";
  await getDb(env).execute(
    `INSERT INTO earn_movements
       (id, organization_id, project_id, environment, provider, execution_model, direction,
        position_id, status, confirmed_at, settled_at, denomination, amount_requested,
        amount_settled, token_amount_settled, shares_out, owner_address, vault_address, signature,
        signed_transaction, last_valid_block_height, request_id, idempotency_fingerprint,
        created_at, updated_at)
     SELECT ?, organization_id, project_id, environment, provider, kind, ?, id, ?,
            ${settledAt}, ${settledAt}, ${movement.direction === "deposit" ? "token_mint" : "share_mint"},
            ?, ?, ?, ?, owner_address, vault_address, ?, 'AQ==', 100, ?, ?, created_at, created_at
       FROM earn_positions WHERE id = ?`,
    [
      id,
      movement.direction,
      movement.status,
      movement.amount,
      settled ? movement.amount : null,
      movement.payout,
      settled && movement.direction === "deposit" ? movement.amount : null,
      `signature_${id}`,
      `request_${id}`,
      `fingerprint_${id}`,
      positionId,
    ]
  );
}

interface EarnCustomerPositionSeed {
  instrument: EarnCustomerInstrument;
  createdAt: string;
  closedAt: string | null;
  deposit: Pick<EarnCustomerMovementSeed, "status" | "amount">;
}

export async function seedEarnCustomerPosition(
  env: Env,
  scope: OperationScope,
  ownerAddress: string,
  overrides?: Partial<EarnCustomerPositionSeed>
): Promise<string> {
  const input: EarnCustomerPositionSeed = {
    instrument: EARN_CUSTOMER_VAULT,
    createdAt: "2026-02-01T00:00:00.000Z",
    closedAt: null,
    deposit: { status: "finalized", amount: "4" },
    ...overrides,
  };
  const id = `earn_position_${crypto.randomUUID()}`;
  const { provider, vaultAddress, tokenMint, shareMint } = input.instrument;
  await getDb(env).execute(
    `INSERT INTO earn_positions
       (id, organization_id, project_id, environment, provider, kind, owner_address, vault_address,
        token_mint, share_mint, label, activated_at, created_at, closed_at)
     VALUES (?, ?, ?, ?, ?, 'vault_direct', ?, ?, ?, ?, 'Customer holding', ?, ?, ?)`,
    [
      id,
      scope.organizationId,
      scope.projectId,
      scope.environment,
      provider,
      ownerAddress,
      vaultAddress,
      tokenMint,
      shareMint,
      input.createdAt,
      input.createdAt,
      input.closedAt,
    ]
  );
  await seedEarnCustomerMovement(env, id, {
    direction: "deposit",
    payout: null,
    ...input.deposit,
  });
  return id;
}

interface EarnCustomerWatchSeed {
  instrument: EarnCustomerInstrument;
  strategyId: string;
  preparedAt: string;
  status: EarnCustomerRouteStatus;
  observedHolding: boolean;
  buildLabel: string | null;
}

export async function seedEarnCustomerWatch(
  env: Env,
  scope: OperationScope,
  ownerAddress: string,
  overrides?: Partial<EarnCustomerWatchSeed>
): Promise<void> {
  const input: EarnCustomerWatchSeed = {
    instrument: EARN_CUSTOMER_VAULT,
    strategyId: "uncatalogued_strategy",
    preparedAt: "2026-02-01T00:00:00.000Z",
    status: "active",
    observedHolding: true,
    buildLabel: null,
    ...overrides,
  };
  const buildId = `earn_build_${crypto.randomUUID()}`;
  const { provider, vaultAddress, tokenMint, shareMint } = input.instrument;
  if (input.buildLabel !== null) {
    await createPostgresEarnWalletTransactionsRepository(getDb(env)).create({
      ...scope,
      ...input.instrument,
      id: buildId,
      direction: "deposit",
      ownerAddress,
      label: input.buildLabel,
      denomination: tokenMint,
      amountRequested: "4",
      createsShareAccount: false,
      unsignedTransaction: "AQ==",
      lastValidBlockHeight: "100",
    });
  }
  await getDb(env).execute(
    `INSERT INTO earn_customer_routes
       (build_id, organization_id, project_id, environment, owner_address, strategy_id, provider,
        vault_address, token_mint, share_mint, last_valid_block_height, status, prepared_at,
        observed_holding)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 100, ?, ?, ?)`,
    [
      buildId,
      scope.organizationId,
      scope.projectId,
      scope.environment,
      ownerAddress,
      input.strategyId,
      provider,
      vaultAddress,
      tokenMint,
      shareMint,
      input.status,
      input.preparedAt,
      input.observedHolding,
    ]
  );
}

export async function seedEarnCustomerReference(
  env: Env,
  scope: OperationScope,
  ownerAddress: string,
  reference: string
): Promise<void> {
  await getDb(env).execute(
    `INSERT INTO earn_customer_references
       (organization_id, project_id, environment, owner_address, external_id)
     VALUES (?, ?, ?, ?, ?)`,
    [scope.organizationId, scope.projectId, scope.environment, ownerAddress, reference]
  );
}

export async function seedEarnVaultTitle(
  env: Env,
  environment: OperationScope["environment"],
  { provider, vaultAddress }: EarnCustomerInstrument,
  title: string
): Promise<void> {
  const override = [provider, vaultAddress, CLUSTER_BY_SDP_ENVIRONMENT[environment]];
  onTestFinished(async () => {
    await getDb(env).execute(
      `DELETE FROM earn_strategy_title_overrides
        WHERE provider = ? AND provider_reference = ? AND host_cluster = ?`,
      override
    );
  });
  await getDb(env).execute(
    `INSERT INTO earn_strategy_title_overrides (provider, provider_reference, host_cluster, title)
     VALUES (?, ?, ?, ?)`,
    [...override, title]
  );
}
