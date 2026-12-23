import { buildTransactionMessage } from "@sdp/solana/transaction-message";
import type { Action } from "@sdp/types/actions";
import type { OperationReference } from "@sdp/types/operations";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import {
  address,
  blockhash,
  compileTransaction,
  getBase64EncodedWireTransaction,
} from "@solana/kit";
import { type DatabaseExecutor, getDb } from "@/db/client";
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
