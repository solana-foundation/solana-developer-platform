import {
  CUSTODY_CONNECTION_LIFECYCLES,
  CUSTODY_PROVIDERS,
  type CustodyConnectionLifecycle,
} from "@sdp/types/custody";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { AppError } from "@/lib/errors";
import { kvStoreMiddleware } from "@/middleware/kv-store";
import { seedProjectApiKey, testApiKey } from "@/test/helpers/api-keys";
import { seedCustodyAdmin } from "@/test/helpers/custody-admin";
import {
  insertTestCustodyConnection,
  insertTestStoredProviderCredential,
  seedUnreadPrivyWallet,
} from "@/test/helpers/custody-connections";
import { env } from "@/test/helpers/env";
import { syntheticAddress } from "@/test/helpers/parsed-transactions";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";
import type { Env } from "@/types/env";
import { internalCustody } from "./index";

const ORGANIZATION_ID = "org_custody_setup_status";
const PROJECT_ID = "prj_custody_setup_status";
const USER_ID = "usr_custody_setup_status";
const CREDENTIAL_ID = "pcred_setup_status_privy";

// Strict below the envelope: a key the route adds, such as a connection id, fails the parse.
const setupStatusSchema = z.object({
  data: z.strictObject({
    providers: z.array(
      z.strictObject({
        provider: z.enum(CUSTODY_PROVIDERS),
        managedProvided: z.boolean(),
        connectionCounts: z.record(z.string(), z.number()),
      })
    ),
  }),
});

let token: string;
const app = new Hono<{ Bindings: Env }>();
app.use("*", kvStoreMiddleware());
app.route("/internal/dashboard/custody", internalCustody);
app.onError((error) => {
  if (error instanceof AppError)
    return Response.json(error.toResponse(), { status: error.statusCode });
  throw error;
});

async function seedCredential(): Promise<void> {
  await insertTestStoredProviderCredential(getDb(env), {
    id: CREDENTIAL_ID,
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    provider: "privy",
    label: "Privy credential",
    credentialFingerprint: `sha256:${CREDENTIAL_ID}`,
    displayMetadata: {},
    status: "active",
    credentialVersion: 1,
    rotatedFromProviderCredentialId: null,
    lastValidatedAt: null,
    deactivatedAt: null,
    createdBy: USER_ID,
  });
}

async function seedUnfinishedConnection(
  id: string,
  status: Extract<CustodyConnectionLifecycle, "pending" | "failed">
): Promise<void> {
  await insertTestCustodyConnection(getDb(env), {
    id,
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    provider: "privy",
    credential: { id: CREDENTIAL_ID, projectId: PROJECT_ID },
    fireblocksVaultAccountId: null,
    status,
    setupMetadata: {},
    providerAccountFingerprint: null,
    lastCheckStatus: status === "failed" ? "failed" : null,
    lastCheckAt: status === "failed" ? "2026-08-05T00:00:00.000Z" : null,
    lastCheckFailureCode: null,
    activatedAt: null,
    deactivatedAt: null,
    createdBy: USER_ID,
    createdAt: "2026-08-05T00:00:00.000Z",
  });
}

async function seedActiveConnection(projectId: string, key: string): Promise<void> {
  await getDb(env).transaction((tx) =>
    seedUnreadPrivyWallet(tx, {
      organizationId: ORGANIZATION_ID,
      projectId,
      createdBy: USER_ID,
      custodyWalletId: `cwlt_setup_status_${key}`,
      walletId: `privy_setup_status_${key}`,
      publicKey: syntheticAddress(1),
    })
  );
}

async function fetchSetupStatus() {
  const response = await app.request(
    "/internal/dashboard/custody/providers",
    { headers: { Authorization: `Bearer ${token}`, "X-Project-ID": PROJECT_ID } },
    env
  );
  expect(response.status).toBe(200);
  return setupStatusSchema.parse(await response.json()).data;
}

async function privyStatus() {
  const status = (await fetchSetupStatus()).providers.find((entry) => entry.provider === "privy");
  if (!status) throw new Error("Setup status is missing privy");
  return status;
}

function connectionCounts(counts: Partial<Record<CustodyConnectionLifecycle, number>>) {
  return {
    ...Object.fromEntries(CUSTODY_CONNECTION_LIFECYCLES.map((lifecycle) => [lifecycle, 0])),
    ...counts,
  };
}

function fetchSetup(addresses: string | undefined, bearer: string) {
  return app.request(
    "/internal/dashboard/custody/setup",
    { headers: { Authorization: `Bearer ${bearer}`, "X-Project-ID": PROJECT_ID } },
    { ...env, SAFE_PROXY_EGRESS_ADDRESSES: addresses }
  );
}

describe("internal custody setup and providers", () => {
  beforeEach(async () => {
    await seedTestDatabase(env);
    token = await seedCustodyAdmin(env, {
      organizationId: ORGANIZATION_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      tier: "enterprise",
    });
  });

  afterEach(async () => {
    await clearKVStores(env);
  });

  it("returns only this deployment's outbound addresses, trimmed and in order", async () => {
    const response = await fetchSetup(" 192.0.2.20, 192.0.2.10 ", token);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await response.json()).toHaveProperty("data", {
      egressAddresses: ["192.0.2.20", "192.0.2.10"],
    });
  });

  it.each([undefined, " ", "192.0.2.10,", "::1", "192.0.2.300", "192.0.2.10, 192.0.2.10"])(
    "reports the configuration error without returning a partial list for %s",
    async (addresses) => {
      const response = await fetchSetup(addresses, token);
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({
        error: {
          code: "INTERNAL_ERROR",
          message: expect.stringContaining("SAFE_PROXY_EGRESS_ADDRESSES"),
        },
      });
    }
  );

  it("refuses a viewer before reading the deployment setting", async () => {
    await getDb(env).execute("UPDATE organization_members SET role = 'viewer' WHERE user_id = ?", [
      USER_ID,
    ]);
    expect((await fetchSetup(undefined, token)).status).toBe(403);
  });

  it("refuses even a project API key with wallet read access", async () => {
    const key = testApiKey("key_custody_setup");
    await seedProjectApiKey(getDb(env), env, {
      key,
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
      createdBy: USER_ID,
      grants: ["wallets.read"],
    });
    expect((await fetchSetup("192.0.2.10", key.raw)).status).toBe(403);
  });

  it("reports only Fireblocks and Privy, whose Managed credentials Safe Proxy holds, as provided while the deployment holds none", async () => {
    const status = await fetchSetupStatus();

    expect(
      status.providers.flatMap((entry) => (entry.managedProvided ? [entry.provider] : []))
    ).toEqual(["fireblocks", "privy"]);
    expect(status.providers.map((entry) => entry.connectionCounts)).toEqual(
      CUSTODY_PROVIDERS.map(() => connectionCounts({}))
    );
  });

  it("reports a provider as provided once the deployment holds its Managed credentials", async () => {
    const original = env.PARA_API_KEY;
    env.PARA_API_KEY = "setup-status-para-key";
    onTestFinished(() => {
      env.PARA_API_KEY = original;
    });

    const status = await fetchSetupStatus();

    expect(
      status.providers.flatMap((entry) => (entry.managedProvided ? [entry.provider] : []))
    ).toEqual(["fireblocks", "privy", "para"]);
  });

  it("counts connections by lifecycle without listing them", async () => {
    // The active seed passes through pending, and a project holds one unfinished Privy
    // connection at a time, so it settles before the pending one is seeded.
    await seedActiveConnection(PROJECT_ID, "own");
    await seedCredential();
    await seedUnfinishedConnection("ccon_setup_status_pending", "pending");
    await seedUnfinishedConnection("ccon_setup_status_failed", "failed");

    expect(await privyStatus()).toEqual({
      provider: "privy",
      managedProvided: true,
      connectionCounts: connectionCounts({ pending: 1, failed: 1, active: 1 }),
    });
  });

  it("counts no connection from another project", async () => {
    await seedActiveConnection(`${PROJECT_ID}_production`, "other_project");

    expect(await privyStatus()).toEqual({
      provider: "privy",
      managedProvided: true,
      connectionCounts: connectionCounts({}),
    });
  });

  it("creates nothing while reading", async () => {
    const countRows = async () =>
      getDb(env).queryOne<{ wallets: number; credentials: number; connections: number }>(
        `SELECT
           (SELECT COUNT(*)::int FROM custody_wallets WHERE organization_id = ?) AS wallets,
           (SELECT COUNT(*)::int FROM provider_credentials WHERE organization_id = ?) AS credentials,
           (SELECT COUNT(*)::int FROM custody_connections WHERE organization_id = ?) AS connections`,
        [ORGANIZATION_ID, ORGANIZATION_ID, ORGANIZATION_ID]
      );

    await fetchSetupStatus();
    await fetchSetupStatus();

    expect(await countRows()).toEqual({ wallets: 0, credentials: 0, connections: 0 });
  });
});
