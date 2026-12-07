import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { AppError } from "@/lib/errors";
import { authorize } from "@/middleware/authorize";
import { requestIdMiddleware } from "@/middleware/request-id";
import { successResponseSchema } from "@/openapi/schemas/base";
import { organizationOnboardingSetupSchema } from "@/openapi/schemas/onboarding";
import { seedClerkIdentity } from "@/test/helpers/clerk";
import { seedTestPrivyConnection } from "@/test/helpers/custody-connections";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { seedTestDatabase } from "@/test/mocks/db";
import type { Env } from "@/types/env";
import { authorizeOnboardingSession } from "./access";
import { getOnboardingStatus } from "./handlers";

const ORGANIZATION_ID = "org_onboarding_test";
const CLERK_ORGANIZATION_ID = "org_clerk_onboarding_test";
const CLERK_USER_ID = "user_clerk_onboarding_test";
const USER_ID = "user_onboarding_test";
const PROJECT_ID = "project_onboarding_test";

function createApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.onError((error, c) => {
    if (error instanceof AppError) {
      return c.json(error.toResponse(), error.statusCode as ContentfulStatusCode);
    }
    return c.json({ error: { code: "INTERNAL_ERROR", message: error.message } }, 500);
  });
  app.use("*", requestIdMiddleware());
  app.use("*", async (c, next) => {
    c.set("clerkOnboarding", {
      clerkUserId: CLERK_USER_ID,
      clerkOrgId: CLERK_ORGANIZATION_ID,
      orgSlug: "onboarding-test",
      email: "onboarding@example.com",
      organizationId: ORGANIZATION_ID,
    });
    await next();
  });
  app.get("/status", authorize(authorizeOnboardingSession), getOnboardingStatus);
  return app;
}

async function seedOrganization() {
  await getDb(env).batch([
    getDb(env)
      .prepare(
        `INSERT INTO organizations (id, name, slug, tier, status)
         VALUES (?, 'Onboarding test', 'onboarding-test', 'enterprise', 'active')`
      )
      .bind(ORGANIZATION_ID),
    getDb(env)
      .prepare(
        `INSERT INTO users (id, email, email_verified, name, status)
         VALUES (?, 'onboarding@example.com', 1, 'Onboarding user', 'active')`
      )
      .bind(USER_ID),
  ]);
  await seedClerkIdentity(getDb(env), {
    userId: USER_ID,
    email: "onboarding@example.com",
    clerkUserId: CLERK_USER_ID,
    organizationId: ORGANIZATION_ID,
    clerkOrgId: CLERK_ORGANIZATION_ID,
    orgSlug: "onboarding-test",
    role: "admin",
  });
  await seedDefaultProjects(getDb(env), {
    organizationId: ORGANIZATION_ID,
    createdBy: USER_ID,
    members: [],
    ids: { sandbox: PROJECT_ID, production: `${PROJECT_ID}_production` },
  });
}

const statusResponseSchema = successResponseSchema(
  z.object({ setup: organizationOnboardingSetupSchema })
);

async function seedPrivyConnection(params: {
  connectionId: string;
  lastCheckStatus: "success" | "retry_unknown";
}) {
  const walletRecordId = `cw_${params.connectionId}`;
  const shared = {
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    connectionId: params.connectionId,
    credentialId: `pcred_${params.connectionId}`,
    createdBy: USER_ID,
    stored: { storageBackend: "encrypted_db" as const, encryptedSecretPayload: "test-ciphertext" },
    providerAccountFingerprint: `sha256:${params.connectionId}`,
    wallets: [
      {
        id: walletRecordId,
        walletId: `privy_${params.connectionId}`,
        publicKey: "11111111111111111111111111111111",
        label: null,
        purpose: null,
        status: "active" as const,
      },
    ],
  };
  await getDb(env).transaction(async (tx) => {
    if (params.lastCheckStatus === "success") {
      await seedTestPrivyConnection(tx, {
        ...shared,
        lastCheckStatus: "success",
        defaultCustodyWalletId: walletRecordId,
      });
    } else {
      await seedTestPrivyConnection(tx, { ...shared, lastCheckStatus: "retry_unknown" });
    }
  });
}

async function getSetup() {
  const response = await createApp().request("/status", {}, env);
  expect(response.status).toBe(200);
  return statusResponseSchema.parse(await response.json()).data.setup;
}

describe("organization onboarding handlers", () => {
  const original = {
    privyAppId: env.PRIVY_APP_ID,
    privyAppSecret: env.PRIVY_APP_SECRET,
    fireblocksApiKey: env.FIREBLOCKS_API_KEY,
    fireblocksApiSecret: env.FIREBLOCKS_API_SECRET,
  };

  afterEach(() => {
    env.PRIVY_APP_ID = original.privyAppId;
    env.PRIVY_APP_SECRET = original.privyAppSecret;
    env.FIREBLOCKS_API_KEY = original.fireblocksApiKey;
    env.FIREBLOCKS_API_SECRET = original.fireblocksApiSecret;
  });

  beforeEach(async () => {
    await seedTestDatabase(env);
    await seedOrganization();
  });

  it("starts a newly created organization at custody", async () => {
    expect(await getSetup()).toEqual({
      status: "not_started",
      currentStep: "custody",
      custodyProviders: [],
      completedAt: null,
      version: 1,
      canManage: true,
    });
  });

  it("moves to in progress once SDP provides a custody provider as Managed", async () => {
    env.PRIVY_APP_ID = "onboarding-privy-app";
    env.PRIVY_APP_SECRET = "onboarding-privy-secret";

    expect(await getSetup()).toEqual({
      status: "in_progress",
      currentStep: "custody",
      custodyProviders: ["privy"],
      completedAt: null,
      version: 1,
      canManage: true,
    });
  });

  it("moves to in progress on an active BYOK connection alone", async () => {
    await seedPrivyConnection({
      connectionId: "cconn_onboarding_active",
      lastCheckStatus: "success",
    });

    expect(await getSetup()).toEqual({
      status: "in_progress",
      currentStep: "custody",
      custodyProviders: ["privy"],
      completedAt: null,
      version: 1,
      canManage: true,
    });
  });

  it("lists Managed-provided and actively connected providers once each, in catalog order", async () => {
    env.FIREBLOCKS_API_KEY = "onboarding-fireblocks-key";
    env.FIREBLOCKS_API_SECRET = "onboarding-fireblocks-secret";
    await seedPrivyConnection({
      connectionId: "cconn_onboarding_active",
      lastCheckStatus: "success",
    });

    expect((await getSetup()).custodyProviders).toEqual(["fireblocks", "privy"]);
  });

  it("leaves out a connection that is not active", async () => {
    await seedPrivyConnection({
      connectionId: "cconn_onboarding_pending",
      lastCheckStatus: "retry_unknown",
    });

    expect(await getSetup()).toEqual({
      status: "not_started",
      currentStep: "custody",
      custodyProviders: [],
      completedAt: null,
      version: 1,
      canManage: true,
    });
  });
});
