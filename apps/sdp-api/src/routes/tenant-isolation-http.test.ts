import { beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
import { app } from "@/index";
import { ALL_API_KEY_GRANTS } from "@/test/fixtures/api-keys";
import { seedProjectApiKey, testApiKey } from "@/test/helpers/api-keys";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { seedTestDatabase } from "@/test/mocks/db";

const TENANTS = [
  {
    org: "org_http_isolation_a",
    project: "prj_http_isolation_a",
    key: testApiKey("key_http_isolation_a"),
    counterparty: "ctp_http_isolation_a",
    displayName: "Alice A",
  },
  {
    org: "org_http_isolation_b",
    project: "prj_http_isolation_b",
    key: testApiKey("key_http_isolation_b"),
    counterparty: "ctp_http_isolation_b",
    displayName: "Bob B",
  },
] as const;

const USER_ID = "usr_http_isolation";

describe("tenant isolation through the HTTP stack", () => {
  beforeEach(async () => {
    await seedTestDatabase(env);

    const db = getDb(env);
    await db
      .prepare(
        `INSERT INTO users (id, email, email_verified, status)
         VALUES (?, 'http-isolation@example.com', 1, 'active')`
      )
      .bind(USER_ID)
      .run();

    for (const tenant of TENANTS) {
      await db
        .prepare(
          `INSERT INTO organizations (id, name, slug, tier, status)
           VALUES (?, ?, ?, 'individual', 'active')`
        )
        .bind(tenant.org, tenant.org, tenant.org.replaceAll("_", "-"))
        .run();
      await seedDefaultProjects(db, {
        organizationId: tenant.org,
        createdBy: USER_ID,
        members: [],
        ids: { sandbox: tenant.project, production: `${tenant.project}_production` },
      });
      await seedProjectApiKey(db, env, {
        key: tenant.key,
        organizationId: tenant.org,
        projectId: tenant.project,
        createdBy: USER_ID,
        grants: ALL_API_KEY_GRANTS,
      });
      await db
        .prepare(
          // provider_data is explicit: 0036 dropped its NOT NULL/DEFAULT, and
          // the repository rejects a NULL as invalid provider data.
          `INSERT INTO counterparties
             (id, organization_id, project_id, entity_type, display_name, status, provider_data)
           VALUES (?, ?, ?, 'individual', ?, 'active', '{}'::jsonb)`
        )
        .bind(tenant.counterparty, tenant.org, tenant.project, tenant.displayName)
        .run();
    }
  });

  const getCounterparty = (rawKey: string, counterpartyId: string) =>
    app.request(
      `/v1/counterparties/${counterpartyId}`,
      { headers: { Authorization: `Bearer ${rawKey}` } },
      env
    );

  it("serves each tenant its own records", async () => {
    for (const tenant of TENANTS) {
      const res = await getCounterparty(tenant.key.raw, tenant.counterparty);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data?: { displayName?: string } };
      expect(JSON.stringify(body)).toContain(tenant.displayName);
    }
  });

  it("denies one tenant's key access to another tenant's record", async () => {
    const [tenantA, tenantB] = TENANTS;

    const crossRead = await getCounterparty(tenantA.key.raw, tenantB.counterparty);
    expect(crossRead.status).toBe(404);

    const reverse = await getCounterparty(tenantB.key.raw, tenantA.counterparty);
    expect(reverse.status).toBe(404);
  });

  it("keeps tenant listings disjoint", async () => {
    const [tenantA, tenantB] = TENANTS;
    const res = await app.request(
      "/v1/counterparties",
      { headers: { Authorization: `Bearer ${tenantA.key.raw}` } },
      env
    );
    expect(res.status).toBe(200);
    const body = JSON.stringify(await res.json());
    expect(body).toContain(tenantA.displayName);
    expect(body).not.toContain(tenantB.displayName);
  });
});
