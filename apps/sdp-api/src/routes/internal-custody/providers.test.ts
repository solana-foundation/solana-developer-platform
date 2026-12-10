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
    stored: { storageBackend: "encrypted_db", encryptedSecretPayload: "encrypted-test-payload" },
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

describe("internal custody providers", () => {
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

  it("reports no custody provider as provided while the deployment holds no Managed credentials", async () => {
    const status = await fetchSetupStatus();

    expect(status.providers).toEqual(
      CUSTODY_PROVIDERS.map((provider) => ({
        provider,
        managedProvided: false,
        connectionCounts: connectionCounts({}),
      }))
    );
  });

  it("reports a provider as provided once the deployment holds its Managed credentials", async () => {
    const original = { appId: env.PRIVY_APP_ID, appSecret: env.PRIVY_APP_SECRET };
    env.PRIVY_APP_ID = "setup-status-privy-app";
    env.PRIVY_APP_SECRET = "setup-status-privy-secret";
    onTestFinished(() => {
      env.PRIVY_APP_ID = original.appId;
      env.PRIVY_APP_SECRET = original.appSecret;
    });

    const status = await fetchSetupStatus();

    expect(
      status.providers.flatMap((entry) => (entry.managedProvided ? [entry.provider] : []))
    ).toEqual(["privy"]);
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
      managedProvided: false,
      connectionCounts: connectionCounts({ pending: 1, failed: 1, active: 1 }),
    });
  });

  it("counts no connection from another project", async () => {
    await seedActiveConnection(`${PROJECT_ID}_production`, "other_project");

    expect(await privyStatus()).toEqual({
      provider: "privy",
      managedProvided: false,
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
