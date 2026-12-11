import { SDP_RAMP_PROVIDER_MATURITY } from "@sdp/types/release-channels";
import { describe, expect, it } from "vitest";
import type { DatabaseClient, PreparedStatement, QueryManyResult } from "@/db/client";
import type { ApiKeyLifecycleColumns } from "@/lib/api-key-rotation";
import { createTenantScope } from "@/lib/tenant-scope";
import { ApiKeyService } from "./api-key.service";
import type { ApiKeyGrantChannel } from "./api-key-scope.service";

const TEST_SCOPE = createTenantScope({ organizationId: "org_1", projectId: "prj_1" });
const EXPERIMENTAL: ApiKeyGrantChannel = {
  releaseChannel: "experimental",
  rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY,
  previewModules: undefined,
};
const STABLE: ApiKeyGrantChannel = {
  releaseChannel: "stable",
  rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY,
  previewModules: undefined,
};

type RunCall = { sql: string; values: unknown[] };

class RecordingStatement implements PreparedStatement {
  constructor(
    private readonly runs: RunCall[],
    private readonly sql: string,
    private readonly values: unknown[] = []
  ) {}

  bind(...values: unknown[]): PreparedStatement {
    return new RecordingStatement(this.runs, this.sql, values);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    return null;
  }

  async all<T = Record<string, unknown>>(): Promise<QueryManyResult<T>> {
    return { results: [], rows: [] };
  }

  async run(): Promise<number> {
    this.runs.push({ sql: this.sql, values: this.values });
    return 1;
  }
}

class RecordingDb implements DatabaseClient {
  readonly runs: RunCall[] = [];

  /** @param heldGrants - The grants the key row stores, for an update's read. */
  constructor(private readonly heldGrants: string[] = []) {}

  prepare(query: string): PreparedStatement {
    return new RecordingStatement(this.runs, query);
  }

  async queryOne<T = Record<string, unknown>>(): Promise<T | null> {
    const row: ApiKeyLifecycleColumns & { grants: string[] } = {
      grants: this.heldGrants,
      status: "active",
      expires_at: null,
      rotation_deadline: null,
    };
    // SAFETY: the only queryOne an update issues locks the key's row and reads
    // its grants and lifecycle columns; this answers with a live key.
    return row as T;
  }

  queryMany<T = Record<string, unknown>>(): Promise<T[]> {
    throw new Error("not implemented");
  }

  execute(): Promise<number> {
    throw new Error("not implemented");
  }

  batch(): Promise<number[]> {
    throw new Error("not implemented");
  }

  transaction<T>(): Promise<T> {
    throw new Error("not implemented");
  }
}

describe("ApiKeyService.createApiKey grant guard", () => {
  it("refuses an action no API key may hold before touching the database", async () => {
    const db = new RecordingDb();
    const service = new ApiKeyService(db, TEST_SCOPE);

    await expect(
      service.createApiKey({
        organizationId: "org_1",
        projectId: "prj_1",
        actorRole: "admin",
        grantChannel: EXPERIMENTAL,
        createdByUserId: "usr_1",
        name: "escalated",
        grants: ["api_keys.manage"],
        walletScope: { scope: "all" },
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    expect(db.runs).toHaveLength(0);
  });

  it("refuses a member granting an action their role lacks", async () => {
    const db = new RecordingDb();
    const service = new ApiKeyService(db, TEST_SCOPE);

    await expect(
      service.createApiKey({
        organizationId: "org_1",
        projectId: "prj_1",
        actorRole: "member",
        grantChannel: EXPERIMENTAL,
        createdByUserId: "usr_1",
        name: "escalated",
        grants: ["issuance.authority"],
        walletScope: { scope: "all" },
      })
    ).rejects.toMatchObject({ code: "INSUFFICIENT_PERMISSIONS" });

    expect(db.runs).toHaveLength(0);
  });
});

describe("ApiKeyService grants outside the release channel", () => {
  it("refuses a create granting a module the channel does not run, naming it", async () => {
    const db = new RecordingDb();
    const service = new ApiKeyService(db, TEST_SCOPE);

    await expect(
      service.createApiKey({
        organizationId: "org_1",
        projectId: "prj_1",
        actorRole: "admin",
        grantChannel: STABLE,
        createdByUserId: "usr_1",
        name: "out of channel",
        grants: ["transfers.read", "issuance.execute", "earn.execute"],
        walletScope: { scope: "all" },
      })
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message:
        "Grants outside this deployment's stable release channel: issuance.execute, earn.execute",
    });

    expect(db.runs).toHaveLength(0);
  });

  it("lets an organization allowlisted for a private preview grant its actions, and nothing more", async () => {
    const db = new RecordingDb();
    const service = new ApiKeyService(db, TEST_SCOPE);

    await expect(
      service.createApiKey({
        organizationId: "org_1",
        projectId: "prj_1",
        actorRole: "admin",
        grantChannel: { ...STABLE, previewModules: ["earn"] },
        createdByUserId: "usr_1",
        name: "earn preview",
        grants: ["transfers.read", "issuance.execute", "earn.execute"],
        walletScope: { scope: "all" },
      })
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Grants outside this deployment's stable release channel: issuance.execute",
    });
  });

  it("refuses an update adding one, and writes nothing", async () => {
    const db = new RecordingDb(["transfers.read"]);
    const service = new ApiKeyService(db, TEST_SCOPE);

    await expect(
      service.updateApiKey({
        keyId: "key_1",
        organizationId: "org_1",
        projectId: "prj_1",
        actorRole: "admin",
        grantChannel: STABLE,
        grants: ["transfers.read", "dvp.read"],
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", details: { actions: ["dvp.read"] } });

    expect(db.runs).toHaveLength(0);
  });

  it("keeps one the key already held when an edit sends it back", async () => {
    const db = new RecordingDb(["transfers.read", "dvp.read"]);
    const service = new ApiKeyService(db, TEST_SCOPE);

    await service.updateApiKey({
      keyId: "key_1",
      organizationId: "org_1",
      projectId: "prj_1",
      actorRole: "admin",
      grantChannel: STABLE,
      grants: ["transfers.read", "transfers.execute", "dvp.read"],
    });

    expect(db.runs).toHaveLength(1);
    expect(db.runs[0].values[0]).toEqual(["transfers.read", "transfers.execute", "dvp.read"]);
  });
});

describe("ApiKeyService.updateApiKey", () => {
  const base = {
    keyId: "key_1",
    organizationId: "org_1",
    projectId: "prj_1",
    grantChannel: EXPERIMENTAL,
  };

  it("refuses a grant no API key may hold", async () => {
    const db = new RecordingDb();
    const service = new ApiKeyService(db, TEST_SCOPE);

    await expect(
      service.updateApiKey({
        ...base,
        actorRole: "admin",
        grants: ["wallets.configure"],
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    expect(db.runs).toHaveLength(0);
  });

  it("scopes the update to organization and project", async () => {
    const db = new RecordingDb();
    const service = new ApiKeyService(db, TEST_SCOPE);

    await service.updateApiKey({
      ...base,
      actorRole: "admin",
      name: "renamed",
    });

    expect(db.runs).toHaveLength(1);
    expect(db.runs[0].sql).toContain("WHERE id = ? AND organization_id = ? AND project_id = ?");
    expect(db.runs[0].values).toEqual(["renamed", "key_1", "org_1", "prj_1"]);
  });

  it("normalizes the expiry before writing an update", async () => {
    const db = new RecordingDb();
    const service = new ApiKeyService(db, TEST_SCOPE);

    await service.updateApiKey({
      ...base,
      actorRole: "admin",
      expiresAt: "2099-01-01T04:30:00+05:30",
    });

    expect(db.runs[0].values).toEqual(["2098-12-31T23:00:00.000Z", "key_1", "org_1", "prj_1"]);
  });

  it("stores replaced grants in registry order, deduplicated", async () => {
    const db = new RecordingDb();
    const service = new ApiKeyService(db, TEST_SCOPE);

    await service.updateApiKey({
      ...base,
      actorRole: "member",
      grants: ["transfers.execute", "transfers.read", "transfers.execute"],
    });

    expect(db.runs).toHaveLength(1);
    expect(db.runs[0].values).toEqual([
      ["transfers.read", "transfers.execute"],
      "key_1",
      "org_1",
      "prj_1",
    ]);
  });

  it("throws when there are no fields to update", async () => {
    const db = new RecordingDb();
    const service = new ApiKeyService(db, TEST_SCOPE);

    await expect(
      service.updateApiKey({
        ...base,
        actorRole: "admin",
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    expect(db.runs).toHaveLength(0);
  });
});
