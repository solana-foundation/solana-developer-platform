import { Context } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { DatabaseClient, DatabaseExecutor } from "@/db/client";
import type { KVStore } from "@/runtime/kv";
import type { Env } from "@/types/env";
import { AUDIT_LEDGER_CHECKPOINT_KEY, AuditPersistenceError, AuditService } from "./audit.service";

function createMemoryCheckpointStore(): KVStore {
  let value: string | null = null;
  return {
    get: vi.fn(async () => value) as KVStore["get"],
    put: vi.fn(async (_key: string, next: string) => {
      value = next;
    }),
    delete: vi.fn(async () => {
      value = null;
    }),
    compareAndSet: vi.fn(async (_key: string, expected: string | null, next: string) => {
      if (value !== expected) return false;
      value = next;
      return true;
    }),
    compareAndDelete: vi.fn(async (_key: string, expected: string) => {
      if (value !== expected) return false;
      value = null;
      return true;
    }),
    list: vi.fn(async () => ({ keys: [] })),
    admitSlidingWindow: vi.fn(),
  };
}

function hashForSequence(sequence: number): string {
  return sequence.toString(16).padStart(64, "0");
}

function createAuditWriter(
  options: {
    failAt?: number;
    returnNullAt?: number;
    commitFailAt?: number;
    initialCommittedSequence?: number;
    currentHeadValid?: boolean;
  } = {}
) {
  let committedSequence = options.initialCommittedSequence ?? 0;
  let pendingSequence: number | null = null;
  let commitFailAt = options.commitFailAt;
  const queryOne = vi.fn(async (query: string, params: readonly unknown[] = []) => {
    if (
      query.includes("FROM audit_logs") &&
      (query.includes("ORDER BY ledger_sequence DESC") ||
        query.includes("ORDER BY ledger.ledger_sequence DESC"))
    ) {
      return committedSequence === 0
        ? null
        : {
            ledger_sequence: committedSequence,
            previous_entry_hash:
              committedSequence === 1 ? null : hashForSequence(committedSequence - 1),
            entry_hash: hashForSequence(committedSequence),
            entry_hash_valid: options.currentHeadValid ?? true,
            anchor_matches: options.currentHeadValid ?? true,
          };
    }

    const attempt = committedSequence + 1;
    if (options.failAt === attempt) throw new Error("database unavailable");
    if (options.returnNullAt === attempt) return null;
    pendingSequence = attempt;
    return {
      ledger_sequence: attempt,
      previous_entry_hash: attempt === 1 ? null : hashForSequence(attempt - 1),
      entry_hash: hashForSequence(attempt),
      params,
    };
  });
  const execute = vi.fn(async () => 0);
  const db = {
    lockedTransactionWithPostCommit: vi.fn(
      async (
        _lockKey: string,
        callback: (tx: { queryOne: typeof queryOne; execute: typeof execute }) => Promise<unknown>,
        afterCommit: (result: unknown) => Promise<void>,
        afterRollback?: (result: unknown) => Promise<void>
      ) => {
        pendingSequence = null;
        const result = await callback({ queryOne, execute });
        if (pendingSequence !== null && commitFailAt === pendingSequence) {
          commitFailAt = undefined;
          pendingSequence = null;
          await afterRollback?.(result);
          throw new Error("commit unavailable");
        }
        if (pendingSequence !== null) {
          committedSequence = pendingSequence;
          pendingSequence = null;
        }
        await afterCommit(result);
        return result;
      }
    ),
  };
  return { db, queryOne, execute, checkpoint: createMemoryCheckpointStore() };
}

function unsupportedLedgerRead(): never {
  throw new Error("The audit ledger writes through queryOne and execute only");
}

function criticalIntentAudit() {
  const writer = createAuditWriter();
  const tx: DatabaseExecutor = {
    prepare: unsupportedLedgerRead,
    queryOne: async <T>(query: string, params?: readonly unknown[]) => {
      const row = await writer.queryOne(query, params);
      // SAFETY: the ledger write reads only the head and inserted-row columns createAuditWriter returns.
      return row as T | null;
    },
    queryMany: unsupportedLedgerRead,
    execute: writer.execute,
  };
  const db: DatabaseClient = {
    ...tx,
    batch: unsupportedLedgerRead,
    transaction: unsupportedLedgerRead,
    lockedTransactionWithPostCommit: async (_lockKey, callback, afterCommit) => {
      const result = await callback(tx);
      await afterCommit(result);
      return result;
    },
  };
  return {
    queryOne: writer.queryOne,
    audit: new AuditService(db, writer.checkpoint),
    context: new Context<{ Bindings: Env }>(new Request("https://audit.test/")),
  };
}

function insertedCalls(queryOne: ReturnType<typeof vi.fn>) {
  return queryOne.mock.calls.filter(([query]) => String(query).includes("INSERT INTO audit_logs"));
}

describe("AuditService", () => {
  it("lifts the idle-in-transaction timeout in the ledger transaction before it awaits Redis", async () => {
    const { db, execute, checkpoint } = createAuditWriter();
    const context = {
      get: (key: string) =>
        key === "apiKey" ? { id: "ak_123", organizationId: "org_123" } : "req_123",
      req: { header: () => null },
    };

    await new AuditService(db as never, checkpoint).log(context as never, {
      action: "validate_failed",
      resourceType: "provider_credential",
      resourceId: "pcred_123",
      status: "failure",
    });

    expect(execute).toHaveBeenCalledExactlyOnceWith(
      "SET LOCAL idle_in_transaction_session_timeout = 0"
    );
    const firstRedisCall = Math.min(
      ...vi.mocked(checkpoint.get).mock.invocationCallOrder,
      ...vi.mocked(checkpoint.compareAndSet).mock.invocationCallOrder
    );
    expect(execute.mock.invocationCallOrder[0]).toBeLessThan(firstRedisCall);
  });

  // Regression: "no API key and no session" also matched invite acceptance
  // and org signup, so those signed-in people lost their full IP. Only a writer
  // that marks its requester anonymous (/pay) coarsens it.
  it.each([
    [undefined, "203.0.113.77", "Payer Phone"],
    [true as const, "203.0.113.0/24", null],
  ])(
    "keeps the full IP unless the entry marks its requester anonymous (%s)",
    async (anonymousRequester, ip, userAgent) => {
      const { queryOne, audit } = criticalIntentAudit();
      // A request through a self-hosted ingress that sets the client address.
      const env: Env = {
        ENVIRONMENT: "development",
        API_VERSION: "v1",
        TRUST_PROXY_HEADERS: "true",
      };
      const context = new Context<{ Bindings: Env }>(
        new Request("https://audit.test/", {
          headers: { "x-forwarded-for": "203.0.113.77", "user-agent": "Payer Phone" },
        }),
        { env }
      );

      await audit.log(context, {
        anonymousRequester,
        action: "create",
        resourceType: "member",
        resourceId: "mem_123",
      });

      const params = insertedCalls(queryOne)[0]?.[1];
      expect([params?.[8], params?.[9]]).toEqual([ip, userAgent]);
    }
  );

  it("redacts credential-shaped metadata before persisting", async () => {
    const { db, queryOne, checkpoint } = createAuditWriter();
    const context = {
      get: (key: string) =>
        key === "apiKey" ? { id: "ak_123", organizationId: "org_123" } : "req_123",
      req: { header: () => null },
    };

    await new AuditService(db as never, checkpoint).log(context as never, {
      action: "validate_failed",
      resourceType: "provider_credential",
      resourceId: "pcred_123",
      metadata: {
        provider: "privy",
        appSecret: "privy-secret",
        nested: { authorization: "Bearer raw-token" },
      },
      status: "failure",
    });

    const metadata = String(insertedCalls(queryOne)[0]?.[1]?.[7]);
    expect(metadata).toContain('"provider":"privy"');
    expect(metadata).toContain('"appSecret":"[REDACTED]"');
    expect(metadata).toContain('"authorization":"[REDACTED]"');
    expect(metadata).not.toContain("privy-secret");
    expect(metadata).not.toContain("raw-token");
  });

  it("scrubs counterparty PII from metadata, masking the email so the row stays readable", async () => {
    const { db, queryOne, checkpoint } = createAuditWriter();
    const context = {
      get: (key: string) =>
        key === "apiKey" ? { id: "ak_123", organizationId: "org_123" } : "req_123",
      req: { header: () => null },
    };

    await new AuditService(db as never, checkpoint).log(context as never, {
      action: "create",
      resourceType: "counterparty",
      resourceId: "cp_123",
      // An over-eager caller passing the whole submitted payload is exactly the
      // mistake the ledger has to survive without a reviewer noticing.
      metadata: {
        entityType: "individual",
        email: "jane.doe@example.com",
        identity: { firstName: "Jane", dateOfBirth: "1988-04-02", phone: "+15551234567" },
        details: { accountNumber: "000123456789", routingNumber: "021000021" },
      },
      status: "success",
    });

    const metadata = String(insertedCalls(queryOne)[0]?.[1]?.[7]);
    // Masked, not dropped: an invitation or counterparty event whose subject is
    // unnamed is not an audit trail. The full address lives in its own table.
    expect(metadata).toContain('"email":"j***@example.com"');
    expect(metadata).toContain('"identity":"[REDACTED]"');
    expect(metadata).toContain('"accountNumber":"[REDACTED]"');
    expect(metadata).toContain('"entityType":"individual"');
    expect(metadata).not.toContain("jane.doe@example.com");
    expect(metadata).not.toContain("Jane");
    expect(metadata).not.toContain("1988-04-02");
    expect(metadata).not.toContain("000123456789");
    expect(metadata).not.toContain("021000021");
  });

  it("fails closed when an audit insert fails", async () => {
    const { db, checkpoint } = createAuditWriter({ failAt: 1 });

    await expect(
      new AuditService(db as never, checkpoint).logSystem({
        action: "submit",
        resourceType: "transaction",
        resourceId: "tx_123",
      })
    ).rejects.toMatchObject({ name: "AuditPersistenceError" });
  });

  it("rejects a zero-row audit write", async () => {
    const { db, checkpoint } = createAuditWriter({ returnNullAt: 1 });

    await expect(
      new AuditService(db as never, checkpoint).logSystem({
        action: "maintenance",
        resourceType: "audit_ledger",
      })
    ).rejects.toBeInstanceOf(AuditPersistenceError);
  });

  it("restores the exact checkpoint after a confirmed database rollback", async () => {
    const { db, queryOne, checkpoint } = createAuditWriter({ commitFailAt: 1 });
    const audit = new AuditService(db as never, checkpoint);

    await expect(
      audit.logSystem({
        action: "maintenance",
        resourceType: "audit_ledger",
      })
    ).rejects.toBeInstanceOf(AuditPersistenceError);

    expect(checkpoint.compareAndDelete).toHaveBeenCalledWith(
      AUDIT_LEDGER_CHECKPOINT_KEY,
      JSON.stringify({
        pending: true,
        previous: null,
        next: { sequence: 1, headHash: hashForSequence(1) },
      })
    );
    await expect(checkpoint.get(AUDIT_LEDGER_CHECKPOINT_KEY)).resolves.toBeNull();
    await expect(
      audit.logSystem({
        action: "maintenance",
        resourceType: "audit_ledger",
      })
    ).resolves.toBeUndefined();
    expect(insertedCalls(queryOne)).toHaveLength(2);
  });

  it("fails closed when the exact pending witness cannot be restored after rollback", async () => {
    const { db, checkpoint } = createAuditWriter({ commitFailAt: 1 });
    vi.mocked(checkpoint.compareAndDelete).mockResolvedValueOnce(false);

    await expect(
      new AuditService(db as never, checkpoint).logSystem({
        action: "maintenance",
        resourceType: "audit_ledger",
      })
    ).rejects.toBeInstanceOf(AuditPersistenceError);

    await expect(checkpoint.get(AUDIT_LEDGER_CHECKPOINT_KEY)).resolves.toContain('"pending":true');
  });

  it("restores a committed predecessor after a later database rollback", async () => {
    const { db, checkpoint } = createAuditWriter({ commitFailAt: 2 });
    const audit = new AuditService(db as never, checkpoint);
    await audit.logSystem({ action: "maintenance", resourceType: "audit_ledger" });

    await expect(
      audit.logSystem({ action: "maintenance", resourceType: "audit_ledger" })
    ).rejects.toBeInstanceOf(AuditPersistenceError);
    await expect(checkpoint.get(AUDIT_LEDGER_CHECKPOINT_KEY)).resolves.toBe(
      JSON.stringify({ sequence: 1, headHash: hashForSequence(1) })
    );

    await expect(
      audit.logSystem({ action: "maintenance", resourceType: "audit_ledger" })
    ).resolves.toBeUndefined();
    await expect(checkpoint.get(AUDIT_LEDGER_CHECKPOINT_KEY)).resolves.toBe(
      JSON.stringify({ sequence: 2, headHash: hashForSequence(2) })
    );
  });

  it("rolls back when the pending witness cannot be established and allows a safe retry", async () => {
    const { db, queryOne, checkpoint } = createAuditWriter();
    const audit = new AuditService(db as never, checkpoint);
    await audit.logSystem({ action: "maintenance", resourceType: "audit_ledger" });
    vi.mocked(checkpoint.compareAndSet).mockResolvedValueOnce(false);

    await expect(
      audit.logSystem({ action: "maintenance", resourceType: "audit_ledger" })
    ).rejects.toBeInstanceOf(AuditPersistenceError);
    await expect(
      audit.logSystem({ action: "maintenance", resourceType: "audit_ledger" })
    ).resolves.toBeUndefined();

    expect(insertedCalls(queryOne)).toHaveLength(3);
    expect(checkpoint.compareAndSet).toHaveBeenNthCalledWith(
      4,
      AUDIT_LEDGER_CHECKPOINT_KEY,
      JSON.stringify({ sequence: 1, headHash: hashForSequence(1) }),
      JSON.stringify({
        pending: true,
        previous: { sequence: 1, headHash: hashForSequence(1) },
        next: { sequence: 2, headHash: hashForSequence(2) },
      })
    );
    await expect(checkpoint.get(AUDIT_LEDGER_CHECKPOINT_KEY)).resolves.toBe(
      JSON.stringify({ sequence: 2, headHash: hashForSequence(2) })
    );
  });

  it("retries sequence one safely when its pending witness was not established", async () => {
    const { db, queryOne, checkpoint } = createAuditWriter();
    vi.mocked(checkpoint.compareAndSet).mockResolvedValueOnce(false);
    const audit = new AuditService(db as never, checkpoint);

    await expect(
      audit.logSystem({ action: "maintenance", resourceType: "audit_ledger" })
    ).rejects.toBeInstanceOf(AuditPersistenceError);
    await expect(
      audit.logSystem({ action: "maintenance", resourceType: "audit_ledger" })
    ).resolves.toBeUndefined();

    expect(insertedCalls(queryOne)).toHaveLength(2);
    expect(checkpoint.compareAndSet).toHaveBeenCalledTimes(3);
    await expect(checkpoint.get(AUDIT_LEDGER_CHECKPOINT_KEY)).resolves.toBe(
      JSON.stringify({ sequence: 1, headHash: hashForSequence(1) })
    );
  });

  it("bootstraps the checkpoint from a verified head when the external key is absent", async () => {
    const { db, queryOne, checkpoint } = createAuditWriter({ initialCommittedSequence: 2 });
    const audit = new AuditService(db as never, checkpoint);

    await expect(
      audit.logSystem({ action: "maintenance", resourceType: "audit_ledger" })
    ).resolves.toBeUndefined();

    expect(insertedCalls(queryOne)).toHaveLength(1);
    await expect(checkpoint.get(AUDIT_LEDGER_CHECKPOINT_KEY)).resolves.toBe(
      JSON.stringify({ sequence: 3, headHash: hashForSequence(3) })
    );
  });

  it("fails closed instead of repairing a checkpoint present but more than one row behind", async () => {
    const { db, queryOne, checkpoint } = createAuditWriter({ initialCommittedSequence: 2 });
    await checkpoint.put(
      AUDIT_LEDGER_CHECKPOINT_KEY,
      JSON.stringify({ sequence: 1, headHash: hashForSequence(1) })
    );

    await expect(
      new AuditService(db as never, checkpoint).logSystem({
        action: "maintenance",
        resourceType: "audit_ledger",
      })
    ).rejects.toBeInstanceOf(AuditPersistenceError);

    expect(insertedCalls(queryOne)).toHaveLength(0);
  });

  it("fails closed when the recoverable head does not match its seal and anchor", async () => {
    const { db, queryOne, checkpoint } = createAuditWriter({
      initialCommittedSequence: 1,
      currentHeadValid: false,
    });

    await expect(
      new AuditService(db as never, checkpoint).logSystem({
        action: "maintenance",
        resourceType: "audit_ledger",
      })
    ).rejects.toBeInstanceOf(AuditPersistenceError);

    expect(insertedCalls(queryOne)).toHaveLength(0);
    expect(checkpoint.compareAndSet).not.toHaveBeenCalled();
  });

  it("maps integrity verification results", async () => {
    const first = vi.fn(async () => ({
      valid: true,
      checked_entries: 42,
      first_invalid_sequence: null,
      head_hash: "abc123",
      unresolved_critical_intents: 0,
    }));
    const db = { prepare: vi.fn(() => ({ bind: () => ({ first }) })) };
    const checkpoint = createMemoryCheckpointStore();
    await checkpoint.put(
      "audit-ledger:checkpoint:v1",
      JSON.stringify({ sequence: 42, headHash: "abc123" })
    );

    await expect(new AuditService(db as never, checkpoint).verifyIntegrity()).resolves.toEqual({
      valid: true,
      checkedEntries: 42,
      firstInvalidSequence: null,
      headHash: "abc123",
      unresolvedCriticalIntents: 0,
      externalCheckpointMatches: true,
    });
  });

  it("persists a critical intent before appending its outcome", async () => {
    const { db, queryOne, checkpoint } = createAuditWriter();
    const context = {
      get: (key: string) =>
        key === "apiKey" ? { id: "ak_123", organizationId: "org_123" } : "req_123",
      req: { header: () => null },
    };
    const audit = new AuditService(db as never, checkpoint);

    const intent = await audit.beginCritical(context as never, {
      action: "mint",
      resourceType: "token_transaction",
      resourceId: "tx_123",
      metadata: { tokenId: "tok_123" },
    });
    await expect(
      audit.completeCritical(context as never, intent, {
        metadata: { signature: "sig_123" },
      })
    ).resolves.toBe(true);

    const writes = insertedCalls(queryOne);
    const intentMetadata = JSON.parse(String(writes[0]?.[1]?.[7])) as Record<string, unknown>;
    const outcomeMetadata = JSON.parse(String(writes[1]?.[1]?.[7])) as Record<string, unknown>;
    expect(intentMetadata).toMatchObject({
      auditPhase: "intent",
      target: { action: "mint", resourceId: "tx_123" },
    });
    expect(outcomeMetadata).toMatchObject({
      auditPhase: "outcome",
      auditIntentId: intent.id,
      tokenId: "tok_123",
      signature: "sig_123",
    });
  });

  it("refuses a critical intent naming another organization than the authenticated caller's", async () => {
    const { audit, context, queryOne } = criticalIntentAudit();
    context.set("apiKey", {
      id: "ak_123",
      organizationId: "org_123",
      projectId: "project_123",
      grants: [],
      environment: "sandbox",
      walletAccess: { scope: "all" },
    });

    await expect(
      audit.beginCritical(context, {
        organizationId: "org_other",
        action: "sign",
        resourceType: "payment_request",
        resourceId: "pr_123",
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    expect(insertedCalls(queryOne)).toHaveLength(0);
  });

  it("files an unauthenticated caller's critical intent under the entry's organization", async () => {
    const { audit, context, queryOne } = criticalIntentAudit();

    await audit.beginCritical(context, {
      organizationId: "org_pay",
      action: "sign",
      resourceType: "payment_request",
      resourceId: "pr_456",
    });

    const writes = insertedCalls(queryOne);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.[1]?.[1]).toBe("org_pay");
  });

  it("keeps a completed operation successful when its durable intent exists", async () => {
    const { db, checkpoint } = createAuditWriter({ failAt: 2 });
    const context = {
      get: () => null,
      req: { header: () => null },
    };
    const audit = new AuditService(db as never, checkpoint);
    const intent = await audit.beginCritical(context as never, {
      action: "freeze",
      resourceType: "token_transaction",
      resourceId: "tx_456",
    });

    await expect(audit.completeCritical(context as never, intent)).resolves.toBe(false);
  });

  it("finds a durable critical outcome for replay repair", async () => {
    const first = vi.fn(async () => ({
      status: "success",
      metadata: JSON.stringify({
        auditPhase: "outcome",
        auditIntentId: "aint_123",
        signature: "sig_123",
      }),
    }));
    const bind = vi.fn(() => ({ first }));
    const db = { prepare: vi.fn(() => ({ bind })) };

    await expect(
      new AuditService(db as never).findCriticalOutcome({
        organizationId: "org_123",
        action: "mint",
        resourceType: "token_transaction",
        resourceId: "ttx_123",
      })
    ).resolves.toEqual({
      status: "success",
      metadata: {
        auditPhase: "outcome",
        auditIntentId: "aint_123",
        signature: "sig_123",
      },
    });
    expect(bind).toHaveBeenCalledWith("org_123", "mint", "token_transaction", "ttx_123");
  });

  describe("getForAsset", () => {
    const rows = [
      {
        id: "aud_1",
        user_id: "u1",
        api_key_id: null,
        action: "freeze",
        resource_type: "frozen_account",
        resource_id: "fa_1",
        metadata: JSON.stringify({ tokenId: "tok_1" }),
        status: "success",
        created_at: "2026-07-19T00:00:00Z",
        api_key_name: null,
        user_name: "Jordan Lee",
        user_email: "jordan@example.com",
      },
      {
        id: "aud_2",
        user_id: null,
        api_key_id: "ak_1",
        action: "mint",
        resource_type: "token_transaction",
        resource_id: "tx_1",
        metadata: JSON.stringify({ tokenId: "tok_1" }),
        status: "success",
        created_at: "2026-07-18T00:00:00Z",
        api_key_name: "CI key",
        user_name: null,
        user_email: null,
      },
      {
        id: "aud_3",
        user_id: null,
        api_key_id: null,
        action: "pause",
        resource_type: "token_transaction",
        resource_id: "tx_2",
        metadata: null,
        status: "success",
        created_at: "2026-07-17T00:00:00Z",
        api_key_name: null,
        user_name: null,
        user_email: null,
      },
    ];

    function mockDb(results: unknown[]) {
      const all = vi.fn(async () => ({ results }));
      const bind = vi.fn((..._values: unknown[]) => ({ all }));
      const prepare = vi.fn((_query: string) => ({ bind }));
      return { db: { prepare } as never, prepare, bind };
    }

    it("aggregates events by token id (resource_id or metadata.tokenId) and resolves actors", async () => {
      const { db, prepare, bind } = mockDb(rows);

      const events = await new AuditService(db).getForAsset("org_1", "tok_1");

      const sql = String(prepare.mock.calls[0]?.[0]);
      expect(sql).toContain("audit_logs");
      expect(sql).toContain("a.resource_id = ?");
      expect(sql).toContain("->> 'tokenId'");
      // org + tokenId (resource_id) + tokenId (metadata) + limit + offset
      expect(bind).toHaveBeenCalledWith("org_1", "tok_1", "tok_1", 50, 0);

      expect(events[0]).toMatchObject({ actorType: "user", actorLabel: "Jordan Lee" });
      expect(events[1]).toMatchObject({ actorType: "api_key", actorLabel: "CI key" });
      expect(events[2]).toMatchObject({ actorType: "system", actorLabel: "SDP" });
      expect(events[0]?.metadata).toEqual({ tokenId: "tok_1" });
      expect(events[2]?.metadata).toBeNull();
    });

    it("falls back to email then a generic label for users without a name", async () => {
      const { db } = mockDb([
        { ...rows[0], user_name: null, user_email: "jordan@example.com" },
        { ...rows[0], id: "aud_x", user_name: null, user_email: null },
      ]);

      const events = await new AuditService(db).getForAsset("org_1", "tok_1");
      expect(events[0]?.actorLabel).toBe("jordan@example.com");
      expect(events[1]?.actorLabel).toBe("Team member");
    });

    it("does not print an unsubstituted Clerk placeholder as the actor", async () => {
      const placeholder = "{{user.primary_email_address.email_address}}";
      const { db } = mockDb([
        { ...rows[0], user_name: null, user_email: placeholder },
        { ...rows[0], id: "aud_y", user_name: placeholder, user_email: "jordan@example.com" },
      ]);

      const events = await new AuditService(db).getForAsset("org_1", "tok_1");
      // Something was recorded but is unusable, which is a data fault rather than an
      // ordinary nameless user, so it must not read as one.
      expect(events[0]?.actorLabel).toBe("Unknown user");
      // A corrupted name must not shadow an email that is still good.
      expect(events[1]?.actorLabel).toBe("jordan@example.com");
    });

    it("separates an unusable identity from one that was never recorded", async () => {
      const { db } = mockDb([
        { ...rows[0], user_name: null, user_email: null },
        { ...rows[0], id: "aud_z", user_name: "  ", user_email: "{{user.primary_email_address}}" },
      ]);

      const events = await new AuditService(db).getForAsset("org_1", "tok_1");
      expect(events[0]?.actorLabel).toBe("Team member");
      expect(events[1]?.actorLabel).toBe("Unknown user");
    });

    it("applies the action filter and pagination bounds", async () => {
      const { db, prepare, bind } = mockDb([]);

      await new AuditService(db).getForAsset("org_1", "tok_1", {
        action: "freeze",
        limit: 10,
        offset: 5,
      });

      const sql = String(prepare.mock.calls[0]?.[0]);
      expect(sql).toContain("a.action = ?");
      expect(sql).toContain("ORDER BY a.ledger_sequence DESC");
      expect(bind).toHaveBeenCalledWith("org_1", "tok_1", "tok_1", "freeze", 10, 5);
    });

    it("applies the status filter as a bound parameter", async () => {
      const { db, prepare, bind } = mockDb([]);

      await new AuditService(db).getForAsset("org_1", "tok_1", { status: "failure" });

      const sql = String(prepare.mock.calls[0]?.[0]);
      expect(sql).toContain("a.status = ?");
      expect(bind).toHaveBeenCalledWith("org_1", "tok_1", "tok_1", "failure", 50, 0);
    });

    it("maps the actorType filter to id-presence predicates without bound params", async () => {
      const cases = [
        { actorType: "user" as const, clause: "a.user_id IS NOT NULL" },
        { actorType: "api_key" as const, clause: "a.user_id IS NULL AND a.api_key_id IS NOT NULL" },
        { actorType: "system" as const, clause: "a.user_id IS NULL AND a.api_key_id IS NULL" },
      ];

      for (const { actorType, clause } of cases) {
        const { db, prepare, bind } = mockDb([]);
        await new AuditService(db).getForAsset("org_1", "tok_1", { actorType });

        const sql = String(prepare.mock.calls[0]?.[0]);
        expect(sql).toContain(clause);
        // actorType is derived, not stored, so it adds no bound parameter.
        expect(bind).toHaveBeenCalledWith("org_1", "tok_1", "tok_1", 50, 0);
      }
    });

    it("combines filters in a stable parameter order", async () => {
      const { db, bind } = mockDb([]);

      await new AuditService(db).getForAsset("org_1", "tok_1", {
        action: "freeze",
        status: "success",
        actorType: "user",
        limit: 10,
        offset: 5,
      });

      // org, tokenId x2, then action, status (actorType adds no param), then limit, offset.
      expect(bind).toHaveBeenCalledWith("org_1", "tok_1", "tok_1", "freeze", "success", 10, 5);
    });
  });
});
