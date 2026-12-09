import type { ApiKeyStatus } from "@sdp/types/api-keys";
import { createCustodyProposalState } from "@sdp/types/custody-proposals";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { createPostgresCustodyProposalsRepository } from "@/db/repositories/custody-proposals.repository.postgres";
import { app } from "@/index";
import { createTenantScope } from "@/lib/tenant-scope";
import { scheduleApiKeyLastUsedUpdate } from "@/middleware/auth";
import {
  apiKeyResponseSchema,
  listApiKeysResponseSchema,
  revokeApiKeyResponseSchema,
  rotateApiKeyResponseSchema,
} from "@/openapi/schemas/api-keys";
import { successResponseSchema } from "@/openapi/schemas/base";
import type { apiKeyUpdateSchema } from "@/routes/api-keys/schemas";
import { getLogger } from "@/runtime/logger";
import { ApiKeyService } from "@/services/api-key.service";
import { authenticateTestClerkUser } from "@/test/helpers/clerk";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { env } from "@/test/helpers/env";
import { seedFireblocksTransfer, seedFireblocksWallet } from "@/test/helpers/fireblocks-transfers";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";

/**
 * Key lifecycle rules (HOO-2099): rotation and revocation of one key serialize
 * on its row, rotation deactivates the old key as it commits, a dead
 * predecessor is never revived, and every lifecycle change commits with its
 * audit record or not at all.
 */
const ORGANIZATION_ID = "org_api_key_lifecycle";
const PROJECT_ID = "prj_api_key_lifecycle";
const USER_ID = "usr_api_key_lifecycle";
const TARGET_KEY_ID = "key_lifecycle_target";
const REPLACEMENT_KEY_ID = "key_lifecycle_replacement";
const AUDIT_FAILURE_CONSTRAINT = "sdp_test_fail_api_key_audit";
const RECOVERY_FAILURE_CONSTRAINT = "sdp_test_fail_key_recovery_wake";

let headers: Record<string, string>;

const errorBody = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const NO_LONGER_ACTIVE = {
  code: "CONFLICT",
  message: "This API key is no longer active, so it can't be rotated; create a new key instead",
};

function alreadyRotated(replacementKeyId: string) {
  return {
    error: {
      code: "CONFLICT",
      message: `This API key was already rotated; its replacement is ${replacementKeyId}. If that rotation's response was lost, revoke the replacement and create a new key.`,
      details: { replacementKeyId },
    },
    meta: { requestId: expect.any(String) },
  };
}

interface KeyRow {
  id: string;
  status: ApiKeyStatus;
  grants: string[];
  allowed_ips: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  rotated_from: string | null;
}

async function insertKey(
  overrides: Partial<KeyRow> & { id: string; keyHash?: string; rotationDeadline?: string }
): Promise<void> {
  await getDb(env).execute(
    `INSERT INTO api_keys
       (id, organization_id, project_id, created_by, name, key_prefix, key_hash, grants, allowed_ips, status, expires_at,
        rotated_from, rotation_deadline)
     VALUES (?, ?, ?, ?, 'Lifecycle key', 'sk_test_lif', ?, ?, ?, ?, ?, ?, ?)`,
    [
      overrides.id,
      ORGANIZATION_ID,
      PROJECT_ID,
      USER_ID,
      overrides.keyHash ?? `hash_${overrides.id}`,
      overrides.grants ?? [],
      overrides.allowed_ips ?? null,
      overrides.status ?? "active",
      overrides.expires_at ?? null,
      overrides.rotated_from ?? null,
      overrides.rotationDeadline ?? null,
    ]
  );
}

async function seedPendingKeyTransfer(): Promise<void> {
  const db = getDb(env);
  const custodyWalletId = "cwlt_key_recovery";
  await seedFireblocksWallet(db, {
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    createdBy: USER_ID,
    custodyWalletId,
  });
  await seedFireblocksTransfer(db, {
    id: "trf_key_recovery",
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    custodyWalletId,
    principal: { kind: "api_key", apiKeyId: TARGET_KEY_ID },
    state: {
      ...createCustodyProposalState(),
      providerPhase: "pending",
      providerTransactionId: "fireblocks_pending",
      providerStatus: "PENDING_AUTHORIZATION",
      providerSubStatus: "private_provider_detail_do_not_log",
      submissionStartedAt: "2026-01-01T00:00:00.000Z",
    },
    createdAt: "2026-01-01T00:00:00.000Z",
  });
}

async function readKey(id: string): Promise<KeyRow | null> {
  return getDb(env).queryOne<KeyRow>(
    `SELECT id, status, grants, allowed_ips, expires_at,
            revoked_at, rotated_from
       FROM api_keys WHERE id = ?`,
    [id]
  );
}

async function replacementsOf(id: string): Promise<KeyRow[]> {
  return getDb(env).queryMany<KeyRow>(
    `SELECT id, status, grants, allowed_ips, expires_at,
            revoked_at, rotated_from
       FROM api_keys WHERE rotated_from = ? ORDER BY created_at, id`,
    [id]
  );
}

async function recoveryRecheck(): Promise<{ recheck_requested_at: string | null } | null> {
  return getDb(env).queryOne(
    "SELECT recheck_requested_at FROM custody_proposals WHERE payment_transfer_id = 'trf_key_recovery'"
  );
}

async function apiKeyAudits(): Promise<
  Array<{ action: string; resource_id: string; metadata: string }>
> {
  return getDb(env).queryMany(
    `SELECT action, resource_id, metadata FROM audit_logs
      WHERE resource_type = 'api_key' ORDER BY ledger_sequence`
  );
}

function rotate(keyId: string, body?: string) {
  return app.request(`/v1/api-keys/${keyId}/rotate`, { method: "POST", headers, body }, env);
}

async function rotated(keyId: string) {
  const response = await rotate(keyId);
  expect(response.status).toBe(201);
  return successResponseSchema(rotateApiKeyResponseSchema).parse(await response.json()).data;
}

async function createKey(): Promise<{ id: string; key: string }> {
  const response = await app.request(
    "/v1/api-keys",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Lifecycle key",
        grants: ["organizations.read"],
        walletScope: "all",
      }),
    },
    env
  );
  expect(response.status).toBe(201);
  return successResponseSchema(apiKeyResponseSchema).parse(await response.json()).data.apiKey;
}

function edit(keyId: string, body: z.input<typeof apiKeyUpdateSchema>) {
  return app.request(
    `/v1/api-keys/${keyId}`,
    { method: "PATCH", headers, body: JSON.stringify(body) },
    env
  );
}

function revoke(keyId: string) {
  return app.request(
    `/v1/api-keys/${keyId}`,
    { method: "DELETE", headers, body: JSON.stringify({ confirmation: "Lifecycle key" }) },
    env
  );
}

/**
 * Waits until a statement containing `fragment` is blocked on a lock in this
 * worker's database. Matching the statement text, not any lock waiter, keeps
 * an unrelated wait from satisfying it.
 */
async function untilWaitingOn(fragment: string): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt++) {
    const waiting = await getDb(env).queryOne<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM pg_stat_activity
        WHERE wait_event_type = 'Lock'
          AND datname = current_database()
          AND pid <> pg_backend_pid()
          AND position($1 in query) > 0`,
      [fragment]
    );
    if (!waiting) throw new Error("COUNT(*) returned no row");
    if (waiting.count > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`No statement containing ${fragment} started waiting on a lock`);
}

/**
 * Waits until a statement in this worker's database is blocked by the session
 * running a statement containing `fragment`, whichever lock it queues on.
 */
async function untilQueuedBehind(fragment: string): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt++) {
    const queued = await getDb(env).queryOne<{ count: number }>(
      `SELECT COUNT(*)::int AS count
         FROM pg_stat_activity waiter
         JOIN pg_stat_activity blocker ON blocker.pid = ANY(pg_blocking_pids(waiter.pid))
        WHERE waiter.datname = current_database()
          AND position($1 in blocker.query) > 0`,
      [fragment]
    );
    if (!queued) throw new Error("COUNT(*) returned no row");
    if (queued.count > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`No statement queued behind one containing ${fragment}`);
}

/**
 * Holds the target key's row lock in a transaction of its own while `queue`
 * sends requests, so they wait behind it in a chosen order. The lock is
 * released when `queue` settles, whether or not it threw.
 */
async function withKeyRowHeld<T>(keyId: string, queue: () => Promise<T>): Promise<T> {
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let locked: () => void = () => {};
  const holding = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const transaction = getDb(env).transaction(async (tx) => {
    await tx.execute("SELECT id FROM api_keys WHERE id = ? FOR UPDATE", [keyId]);
    locked();
    await released;
  });
  await holding;
  try {
    return await queue();
  } finally {
    release();
    await transaction;
  }
}

describe("API key lifecycle", () => {
  beforeEach(async () => {
    await seedTestDatabase(env);
    await clearKVStores(env);
    const db = getDb(env);
    await db.batch([
      db
        .prepare(
          "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, 'Lifecycle', 'api-key-lifecycle', 'individual', 'active')"
        )
        .bind(ORGANIZATION_ID),
      db
        .prepare(
          "INSERT INTO users (id, email, email_verified, status) VALUES (?, 'lifecycle@example.com', 1, 'active')"
        )
        .bind(USER_ID),
    ]);
    const session = await authenticateTestClerkUser(env, db, {
      userId: USER_ID,
      email: "lifecycle@example.com",
      clerkUserId: `clerk_${USER_ID}`,
      organizationId: ORGANIZATION_ID,
      clerkOrgId: `clerk_${ORGANIZATION_ID}`,
      orgSlug: "api-key-lifecycle",
      role: "admin",
    });
    headers = session.headers(PROJECT_ID);
    await seedDefaultProjects(db, {
      organizationId: ORGANIZATION_ID,
      createdBy: USER_ID,
      members: [USER_ID],
      ids: { sandbox: PROJECT_ID, production: `${PROJECT_ID}_production` },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await getDb(env).execute(
      `ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS ${AUDIT_FAILURE_CONSTRAINT}`
    );
    await getDb(env).execute(
      `ALTER TABLE custody_proposals DROP CONSTRAINT IF EXISTS ${RECOVERY_FAILURE_CONSTRAINT}`
    );
  });

  it("commits a pending proposal recovery request with the key revocation", async () => {
    await insertKey({ id: TARGET_KEY_ID });
    const db = getDb(env);
    await seedPendingKeyTransfer();
    const revokeWithin = async () =>
      db.transaction(async (tx) => {
        const result = await new ApiKeyService(
          tx,
          createTenantScope({
            organizationId: ORGANIZATION_ID,
            projectId: PROJECT_ID,
          })
        ).revokeApiKey(TARGET_KEY_ID, ORGANIZATION_ID, PROJECT_ID);
        expect(result).toMatchObject({ alreadyRevoked: false });
        expect(
          await tx.queryOne(
            "SELECT recheck_requested_at FROM custody_proposals WHERE payment_transfer_id = 'trf_key_recovery'"
          )
        ).toEqual({ recheck_requested_at: expect.any(String) });
        throw new Error("authority write rolled back");
      });
    await expect(revokeWithin()).rejects.toThrow("authority write rolled back");
    expect((await readKey(TARGET_KEY_ID))?.status).toBe("active");
    expect(await recoveryRecheck()).toEqual({ recheck_requested_at: null });

    await db.transaction((tx) =>
      new ApiKeyService(
        tx,
        createTenantScope({
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
        })
      ).revokeApiKey(TARGET_KEY_ID, ORGANIZATION_ID, PROJECT_ID)
    );
    expect((await readKey(TARGET_KEY_ID))?.status).toBe("deactivated");
    expect(await recoveryRecheck()).toEqual({ recheck_requested_at: expect.any(String) });
  });

  it("keeps a key revocable when the proposal recovery wake fails", async () => {
    await insertKey({ id: TARGET_KEY_ID });
    const db = getDb(env);
    await seedPendingKeyTransfer();
    await db.execute(
      `ALTER TABLE custody_proposals ADD CONSTRAINT ${RECOVERY_FAILURE_CONSTRAINT}
         CHECK (recheck_requested_at IS NULL)`
    );
    const error = vi.spyOn(getLogger(), "error");

    expect((await revoke(TARGET_KEY_ID)).status).toBe(200);
    expect(required(await readKey(TARGET_KEY_ID)).status).toBe("deactivated");
    expect(await apiKeyAudits()).toEqual([
      expect.objectContaining({ action: "delete", resource_id: TARGET_KEY_ID }),
    ]);
    expect(await recoveryRecheck()).toEqual({ recheck_requested_at: null });
    expect(error).toHaveBeenCalledWith(
      {
        event: "proposal_recovery_wake_failed",
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
        principal: `api_key:${TARGET_KEY_ID}`,
        sqlstate: "23514",
      },
      expect.any(String)
    );
    expect(JSON.stringify(error.mock.calls)).not.toContain("private_provider_detail_do_not_log");

    // Once the fault is repaired, the ordinary sweep finds this payment
    // without a wake flag or a second revocation.
    await db.execute(
      `ALTER TABLE custody_proposals DROP CONSTRAINT IF EXISTS ${RECOVERY_FAILURE_CONSTRAINT}`
    );
    const now = new Date().toISOString();
    expect(
      (
        await createPostgresCustodyProposalsRepository(db).claimDue({
          environment: "sandbox",
          now,
          limit: 50,
        })
      ).map((proposal) => proposal.payment_transfer_id)
    ).toEqual(["trf_key_recovery"]);
  });

  it.each([
    "SAVEPOINT custody_proposal_recovery_wake",
    "ROLLBACK TO SAVEPOINT custody_proposal_recovery_wake",
    "RELEASE SAVEPOINT custody_proposal_recovery_wake",
  ])("propagates a failed %s instead of committing an unsafe transaction", async (command) => {
    await insertKey({ id: TARGET_KEY_ID });
    await seedPendingKeyTransfer();
    const db = getDb(env);
    await db.execute(
      `ALTER TABLE custody_proposals ADD CONSTRAINT ${RECOVERY_FAILURE_CONSTRAINT}
         CHECK (recheck_requested_at IS NULL)`
    );
    await expect(
      db.transaction(async (tx) => {
        const execute = tx.execute.bind(tx);
        vi.spyOn(tx, "execute").mockImplementation(async (query, params) => {
          if (query === command) throw new Error("Savepoint connection failed");
          return execute(query, params);
        });
        await new ApiKeyService(
          tx,
          createTenantScope({ organizationId: ORGANIZATION_ID, projectId: PROJECT_ID })
        ).revokeApiKey(TARGET_KEY_ID, ORGANIZATION_ID, PROJECT_ID);
      })
    ).rejects.toThrow("Savepoint connection failed");
    expect((await readKey(TARGET_KEY_ID))?.status).toBe("active");
    expect(await recoveryRecheck()).toEqual({ recheck_requested_at: null });
  });

  describe("rotation", () => {
    it("refuses the old key on its next request and authenticates the replacement", async () => {
      const original = await createKey();
      const asKey = (key: string) =>
        app.request(
          `/v1/organizations/${ORGANIZATION_ID}`,
          { headers: { Authorization: `Bearer ${key}` } },
          env
        );
      expect((await asKey(original.key)).status).toBe(200);

      const rotation = await rotated(original.id);

      const refused = await asKey(original.key);
      expect(refused.status).toBe(401);
      expect(errorBody.parse(await refused.json()).error.code).toBe("REVOKED_API_KEY");
      expect((await asKey(rotation.apiKey.key)).status).toBe(200);
    });

    it("answers with the replacement and the old key's deactivation, and lists only the replacement", async () => {
      await insertKey({ id: TARGET_KEY_ID });

      const response = await rotate(TARGET_KEY_ID);

      expect(response.status).toBe(201);
      const body = await response.json();
      const { data } = successResponseSchema(rotateApiKeyResponseSchema).parse(body);
      const target = required(await readKey(TARGET_KEY_ID));
      expect(target.status).toBe("deactivated");
      expect(body).toEqual({
        data: {
          apiKey: {
            id: data.apiKey.id,
            name: "Lifecycle key",
            key: expect.stringMatching(/^sf_[0-9a-f]{16}_/),
            keyPrefix: expect.stringMatching(/^sf_[0-9a-f]{16}$/),
            grants: [],
            environment: "sandbox",
            expiresAt: null,
            createdAt: expect.any(String),
          },
          previousKey: { id: TARGET_KEY_ID, revokedAt: required(target.revoked_at) },
        },
        meta: { requestId: expect.any(String), timestamp: expect.any(String) },
      });
      const list = await app.request("/v1/api-keys", { headers }, env);
      expect(
        successResponseSchema(listApiKeysResponseSchema)
          .parse(await list.json())
          .data.apiKeys.map((key) => key.id)
      ).toEqual([data.apiKey.id]);
    });

    // Every other rotation here sends no body at all.
    it("rotates on an empty JSON object", async () => {
      await insertKey({ id: TARGET_KEY_ID });

      expect((await rotate(TARGET_KEY_ID, "{}")).status).toBe(201);
    });

    it("refuses a requested grace period and leaves the key working", async () => {
      await insertKey({ id: TARGET_KEY_ID });

      const response = await rotate(TARGET_KEY_ID, JSON.stringify({ gracePeriodHours: 24 }));

      expect(response.status).toBe(400);
      expect(errorBody.parse(await response.json()).error.message).toContain(
        'Unrecognized key: "gracePeriodHours"'
      );
      expect(required(await readKey(TARGET_KEY_ID)).status).toBe("active");
      expect(await replacementsOf(TARGET_KEY_ID)).toEqual([]);
    });

    it("asks pending proposal recovery to recheck the old key's payments", async () => {
      await insertKey({ id: TARGET_KEY_ID });
      await seedPendingKeyTransfer();
      expect(await recoveryRecheck()).toEqual({ recheck_requested_at: null });

      await rotated(TARGET_KEY_ID);

      expect(await recoveryRecheck()).toEqual({ recheck_requested_at: expect.any(String) });
    });

    it("copies the target's fields and wallet scope from the locked row", async () => {
      await insertKey({
        id: TARGET_KEY_ID,
        grants: ["transfers.read"],
        allowed_ips: JSON.stringify(["203.0.113.0/24"]),
        expires_at: "2999-01-01T00:00:00.000Z",
      });
      await seedManagedCustodyWallet(getDb(env), {
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
        provider: "local",
        id: "cwlt_lifecycle",
        walletId: "wallet_lifecycle",
      });
      await getDb(env).execute("UPDATE api_keys SET wallet_scope = 'selected' WHERE id = ?", [
        TARGET_KEY_ID,
      ]);
      await getDb(env).execute(
        `INSERT INTO api_key_signing_wallets (api_key_id, custody_wallet_id)
         VALUES (?, 'cwlt_lifecycle')`,
        [TARGET_KEY_ID]
      );

      const response = await rotate(TARGET_KEY_ID);

      expect(response.status).toBe(201);
      const [replacement] = await replacementsOf(TARGET_KEY_ID);
      expect(replacement).toMatchObject({
        status: "active",
        grants: ["transfers.read"],
        allowed_ips: JSON.stringify(["203.0.113.0/24"]),
        expires_at: "2999-01-01T00:00:00.000Z",
      });
      expect(
        await getDb(env).queryMany(
          `SELECT ak.wallet_scope, s.custody_wallet_id
             FROM api_keys ak JOIN api_key_signing_wallets s ON s.api_key_id = ak.id
            WHERE ak.id = ?`,
          [replacement?.id]
        )
      ).toEqual([{ wallet_scope: "selected", custody_wallet_id: "cwlt_lifecycle" }]);
    });

    it("keeps a key that predates grants unmarked through rotation, until grants are set", async () => {
      await insertKey({ id: TARGET_KEY_ID });
      await getDb(env).execute("UPDATE api_keys SET grants_assigned = false WHERE id = ?", [
        TARGET_KEY_ID,
      ]);
      const grantsAssigned = async (id: string | undefined) =>
        (
          await getDb(env).queryOne<{ grants_assigned: boolean }>(
            "SELECT grants_assigned FROM api_keys WHERE id = ?",
            [id]
          )
        )?.grants_assigned;

      expect((await rotate(TARGET_KEY_ID)).status).toBe(201);
      const [replacement] = await replacementsOf(TARGET_KEY_ID);
      expect(await grantsAssigned(replacement?.id)).toBe(false);

      const response = await edit(required(replacement).id, { grants: ["transfers.read"] });
      expect(response.status).toBe(200);
      expect(await grantsAssigned(replacement?.id)).toBe(true);
    });

    it("refuses to rotate an expired key", async () => {
      await insertKey({ id: TARGET_KEY_ID, expires_at: "2020-01-01T00:00:00.000Z" });

      const response = await rotate(TARGET_KEY_ID);

      expect(response.status).toBe(409);
      expect(errorBody.parse(await response.json()).error).toEqual({
        code: "CONFLICT",
        message: "This API key has expired and cannot be rotated; create a new key instead",
      });
      expect(await replacementsOf(TARGET_KEY_ID)).toEqual([]);
    });

    it("answers a retry of a committed rotation with its replacement, and mints nothing", async () => {
      await insertKey({ id: TARGET_KEY_ID });
      const { apiKey } = await rotated(TARGET_KEY_ID);

      const repeat = await rotate(TARGET_KEY_ID);

      expect(repeat.status).toBe(409);
      expect(await repeat.json()).toEqual(alreadyRotated(apiKey.id));
      expect((await replacementsOf(TARGET_KEY_ID)).map((key) => key.id)).toEqual([apiKey.id]);
    });

    it("refuses to rotate a still-active key that has a live replacement, and mints nothing", async () => {
      await insertKey({ id: TARGET_KEY_ID, rotationDeadline: "2999-01-01T00:00:00.000Z" });
      await insertKey({ id: REPLACEMENT_KEY_ID, rotated_from: TARGET_KEY_ID });

      const response = await rotate(TARGET_KEY_ID);

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual(alreadyRotated(REPLACEMENT_KEY_ID));
      expect((await replacementsOf(TARGET_KEY_ID)).map((key) => key.id)).toEqual([
        REPLACEMENT_KEY_ID,
      ]);
    });

    it("refuses to rotate a rotated key once its replacement is revoked", async () => {
      await insertKey({ id: TARGET_KEY_ID });
      const { apiKey } = await rotated(TARGET_KEY_ID);
      expect((await revoke(apiKey.id)).status).toBe(200);

      const response = await rotate(TARGET_KEY_ID);

      expect(response.status).toBe(409);
      expect(errorBody.parse(await response.json()).error).toEqual(NO_LONGER_ACTIVE);
      expect(
        (await replacementsOf(TARGET_KEY_ID)).map(({ id, status }) => ({ id, status }))
      ).toEqual([{ id: apiKey.id, status: "deactivated" }]);
    });

    it("mints one replacement when two rotations queue on the key, and refuses the second", async () => {
      await insertKey({ id: TARGET_KEY_ID });

      const queued = await withKeyRowHeld(TARGET_KEY_ID, async () => {
        const first = rotate(TARGET_KEY_ID);
        await untilWaitingOn("FOR UPDATE OF ak");
        const second = rotate(TARGET_KEY_ID);
        await untilQueuedBehind("FOR UPDATE OF ak");
        return [first, second] as const;
      });

      const responses = await Promise.all(queued);
      const created = required(responses.find((response) => response.status === 201));
      const refused = required(responses.find((response) => response.status === 409));
      const { apiKey } = successResponseSchema(rotateApiKeyResponseSchema).parse(
        await created.json()
      ).data;
      expect(await refused.json()).toEqual(alreadyRotated(apiKey.id));
      expect(
        (await replacementsOf(TARGET_KEY_ID)).map(({ id, status }) => ({ id, status }))
      ).toEqual([{ id: apiKey.id, status: "active" }]);
      expect(required(await readKey(TARGET_KEY_ID)).status).toBe("deactivated");
    });
  });

  describe("revocation", () => {
    it("answers a deactivation of a rotated key with the rotation's time, and leaves the replacement", async () => {
      await insertKey({ id: TARGET_KEY_ID });
      const rotation = await rotated(TARGET_KEY_ID);

      const response = await revoke(TARGET_KEY_ID);

      expect(response.status).toBe(200);
      expect(
        successResponseSchema(revokeApiKeyResponseSchema).parse(await response.json()).data
      ).toEqual({
        success: true,
        revokedAt: rotation.previousKey.revokedAt,
        recurringPayments: null,
      });
      expect(required(await readKey(rotation.apiKey.id)).status).toBe("active");
      expect((await apiKeyAudits()).map((audit) => audit.action)).toEqual(["update"]);
    });

    it("answers a repeat revocation with the time it was revoked", async () => {
      await insertKey({ id: TARGET_KEY_ID });
      const first = await revoke(TARGET_KEY_ID);
      const second = await revoke(TARGET_KEY_ID);

      const revokedAt = z.object({ data: z.object({ revokedAt: z.string() }) });
      expect(revokedAt.parse(await second.json()).data.revokedAt).toBe(
        revokedAt.parse(await first.json()).data.revokedAt
      );
    });

    it("refuses to report a revocation for an expired key that was never revoked", async () => {
      await insertKey({ id: TARGET_KEY_ID, status: "expired" });

      expect((await revoke(TARGET_KEY_ID)).status).toBe(409);
      expect((await readKey(TARGET_KEY_ID))?.status).toBe("expired");
    });

    // Both requests run through their real handlers (rotation inside the
    // audit ledger's transaction) and queue on the key's row lock in order.
    it("revokes only the predecessor when a rotation queued first", async () => {
      await insertKey({ id: TARGET_KEY_ID });

      const [rotation, revocation] = await withKeyRowHeld(TARGET_KEY_ID, async () => {
        const rotation = rotate(TARGET_KEY_ID);
        await untilWaitingOn("FOR UPDATE OF ak");
        const revocation = revoke(TARGET_KEY_ID);
        await untilWaitingOn("SET status = 'deactivated'");
        return [rotation, revocation] as const;
      });

      expect((await rotation).status).toBe(201);
      expect((await revocation).status).toBe(200);
      expect((await readKey(TARGET_KEY_ID))?.status).toBe("deactivated");
      expect((await replacementsOf(TARGET_KEY_ID)).map((key) => key.status)).toEqual(["active"]);
    });

    it("refuses a rotation queued behind a revocation, and mints nothing", async () => {
      await insertKey({ id: TARGET_KEY_ID });

      const [revocation, rotation] = await withKeyRowHeld(TARGET_KEY_ID, async () => {
        const revocation = revoke(TARGET_KEY_ID);
        await untilWaitingOn("SET status = 'deactivated'");
        const rotation = rotate(TARGET_KEY_ID);
        await untilWaitingOn("FOR UPDATE OF ak");
        return [revocation, rotation] as const;
      });

      expect((await revocation).status).toBe(200);
      const refused = await rotation;
      expect(refused.status).toBe(409);
      expect(errorBody.parse(await refused.json()).error).toEqual(NO_LONGER_ACTIVE);
      expect(await replacementsOf(TARGET_KEY_ID)).toEqual([]);
    });
  });

  describe("audit", () => {
    async function failApiKeyAudits(): Promise<void> {
      await getDb(env).execute(
        `ALTER TABLE audit_logs ADD CONSTRAINT ${AUDIT_FAILURE_CONSTRAINT}
           CHECK (resource_type IS DISTINCT FROM 'api_key') NOT VALID`
      );
    }

    it("writes each lifecycle change with its audit record", async () => {
      const created = await createKey();
      const rotation = await rotated(created.id);
      expect((await revoke(rotation.apiKey.id)).status).toBe(200);

      const audits = await apiKeyAudits();
      expect(audits.map(({ action, resource_id }) => [action, resource_id])).toEqual([
        ["create", created.id],
        ["update", created.id],
        ["delete", rotation.apiKey.id],
      ]);
      expect(JSON.parse(required(audits[1]).metadata)).toEqual({
        action: "rotate",
        newKeyId: rotation.apiKey.id,
        revokedAt: rotation.previousKey.revokedAt,
      });
    });

    it("creates no key and returns no secret when the audit write fails", async () => {
      await failApiKeyAudits();

      const response = await app.request(
        "/v1/api-keys",
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Unaudited key",
            grants: ["transfers.read"],
            walletScope: "all",
          }),
        },
        env
      );

      expect(response.status).toBe(500);
      expect(await response.text()).not.toMatch(/sf_[0-9a-f]{16}_/);
      expect(
        await getDb(env).queryMany("SELECT id FROM api_keys WHERE name = 'Unaudited key'")
      ).toEqual([]);
    });

    it("rolls a rotation back and returns no secret when the audit write fails", async () => {
      await insertKey({ id: TARGET_KEY_ID });
      await failApiKeyAudits();

      const response = await rotate(TARGET_KEY_ID);

      expect(response.status).toBe(500);
      expect(await response.text()).not.toMatch(/sf_[0-9a-f]{16}_/);
      expect(await replacementsOf(TARGET_KEY_ID)).toEqual([]);
      expect(required(await readKey(TARGET_KEY_ID)).status).toBe("active");
    });

    // A reduction of authority never waits on the ledger: the key is revoked
    // and the missing record is reported to operators.
    it("revokes the key even when the audit write fails, and reports it", async () => {
      await insertKey({ id: TARGET_KEY_ID });
      await failApiKeyAudits();
      const error = vi.spyOn(getLogger(), "error");

      expect((await revoke(TARGET_KEY_ID)).status).toBe(200);
      expect((await readKey(TARGET_KEY_ID))?.status).toBe("deactivated");
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "sdp_audit_reduction_unaudited",
          resourceId: TARGET_KEY_ID,
        }),
        expect.any(String)
      );
    });

    it("leaves the key unchanged when the update's audit write fails", async () => {
      await insertKey({ id: TARGET_KEY_ID });
      await failApiKeyAudits();

      const response = await edit(TARGET_KEY_ID, { allowedIps: ["203.0.113.0/24"] });

      expect(response.status).toBe(500);
      expect((await readKey(TARGET_KEY_ID))?.allowed_ips).toBeNull();
    });
  });

  describe("editing", () => {
    it("refuses an edit of a revoked key and leaves the key as it was", async () => {
      await insertKey({ id: TARGET_KEY_ID, status: "deactivated" });

      const response = await edit(TARGET_KEY_ID, { allowedIps: ["203.0.113.0/24"] });

      expect(response.status).toBe(409);
      expect(errorBody.parse(await response.json()).error).toEqual({
        code: "CONFLICT",
        message: "This API key is no longer active, so it can't be edited.",
      });
      expect(required(await readKey(TARGET_KEY_ID))).toMatchObject({
        status: "deactivated",
        allowed_ips: null,
      });
      expect(await apiKeyAudits()).toEqual([]);
    });

    it("extends the expiry of a key that has expired", async () => {
      await insertKey({ id: TARGET_KEY_ID, expires_at: "2020-01-01T00:00:00.000Z" });

      const response = await edit(TARGET_KEY_ID, { expiresAt: "2999-01-01T00:00:00.000Z" });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: { success: true },
        meta: { requestId: expect.any(String), timestamp: expect.any(String) },
      });
      expect(required(await readKey(TARGET_KEY_ID))).toMatchObject({
        status: "active",
        expires_at: "2999-01-01T00:00:00.000Z",
      });
    });
  });

  it("reports a used key's creation and last use as ISO 8601 UTC", async () => {
    const created = await app.request(
      "/v1/api-keys",
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Timestamped key",
          grants: ["counterparties.read"],
          walletScope: "all",
        }),
      },
      env
    );
    expect(created.status).toBe(201);
    const { apiKey } = z
      .object({ data: z.object({ apiKey: z.object({ id: z.string(), key: z.string() }) }) })
      .parse(await created.json()).data;
    const used = await app.request(
      "/v1/counterparties",
      { headers: { Authorization: `Bearer ${apiKey.key}` } },
      env
    );
    expect(used.status).toBe(200);
    // The request records its use in the background; this joins that write.
    await scheduleApiKeyLastUsedUpdate(getDb(env), apiKey.id);

    const detail = await app.request(`/v1/api-keys/${apiKey.id}`, { headers }, env);

    expect(detail.status).toBe(200);
    const timestamps = z.object({
      data: z.object({ createdAt: z.iso.datetime(), lastUsedAt: z.iso.datetime() }),
    });
    expect(timestamps.safeParse(await detail.json()).error).toBeUndefined();
  });

  it.each([
    ["role", "api_developer"],
    ["permissions", ["payments:read"]],
    ["allowedOperations", ["payment"]],
  ])(
    "refuses an update naming the retired %s field and leaves the key as it was",
    async (field, value) => {
      await insertKey({ id: TARGET_KEY_ID, grants: ["transfers.execute"] });

      const response = await app.request(
        `/v1/api-keys/${TARGET_KEY_ID}`,
        { method: "PATCH", headers, body: JSON.stringify({ name: "ci", [field]: value }) },
        env
      );

      expect(response.status).toBe(400);
      expect(errorBody.parse(await response.json()).error.message).toContain(
        `${field} is no longer accepted: send grants`
      );
      expect((await readKey(TARGET_KEY_ID))?.grants).toEqual(["transfers.execute"]);
    }
  );

  it.each(["projects.read", "organizations.read"])(
    "refuses to create a key holding %s, and stores none",
    async (grant) => {
      const response = await app.request(
        "/v1/api-keys",
        {
          method: "POST",
          headers,
          body: JSON.stringify({ name: "Forbidden reader", grants: [grant], walletScope: "all" }),
        },
        env
      );

      expect(response.status).toBe(400);
      const body = z
        .object({ error: z.object({ message: z.string() }) })
        .parse(await response.json());
      expect(body.error.message).toContain(`API keys cannot hold: ${grant}`);
      expect(
        await getDb(env).queryMany("SELECT id FROM api_keys WHERE name = 'Forbidden reader'")
      ).toEqual([]);
    }
  );
});
