import { type Context, Hono } from "hono";
import { expect } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { AppError } from "@/lib/errors";
import { kvStoreMiddleware } from "@/middleware/kv-store";
import { internalCustody } from "@/routes/internal-custody";
import { stubCredentialSecretStore } from "@/test/helpers/credential-secret-store";
import { type CustodyAdminScope, seedCustodyAdmin } from "@/test/helpers/custody-admin";
import { env } from "@/test/helpers/env";
import { setOrganizationProviderOverrides } from "@/test/helpers/provider-overrides";
import { required } from "@/test/helpers/required";
import { safeProxyBase, safeProxyRequest } from "@/test/helpers/safe-proxy";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";
import type { Env } from "@/types/env";

/** The organization, admin and sandbox project a Fireblocks BYOK suite connects under. */
export const FIREBLOCKS_BYOK_ADMIN: CustodyAdminScope = {
  organizationId: "org_fireblocks_byok",
  userId: "usr_fireblocks_byok",
  projectId: "prj_fireblocks_byok",
  tier: "enterprise",
};

/** A local deployment on experimental whose credential writes go to Secret Manager. */
export function fireblocksByokEnv(): Env {
  return {
    ...env,
    SDP_DEPLOYMENT_MODE: "local",
    SDP_RELEASE_CHANNEL: "experimental",
    CREDENTIAL_SECRET_STORE_BACKEND: "gcp_secret_manager",
    GCP_SECRET_MANAGER_PROJECT_ID: "sdp-test",
    CUSTODY_ENCRYPTION_KEY: Buffer.alloc(32, 11).toString("base64"),
  };
}

/** The secret version a stored credential's requests name to Safe Proxy. */
export async function credentialRef(providerCredentialId: string): Promise<string> {
  const row = z
    .object({ secret_version_ref: z.string() })
    .parse(
      await getDb(env).queryOne(
        "SELECT secret_version_ref FROM provider_credentials WHERE id = ?",
        [providerCredentialId]
      )
    );
  return row.secret_version_ref;
}

/** The Fireblocks path, without its query, of a request the API sent through Safe Proxy. */
export function fireblocksPath(input: string | URL | Request): string {
  const sent = required(safeProxyRequest(new Request(input)));
  return new URL(sent.path, safeProxyBase(sent.provider, sent.cluster)).pathname;
}

const connectedSchema = z.object({
  connectionId: z.string(),
  providerCredential: z.object({ id: z.string() }),
});

/**
 * The dashboard's custody routes as {@link FIREBLOCKS_BYOK_ADMIN} calls them, and the Fireblocks
 * credential it submits. `start()` runs before each test.
 */
export function fireblocksByokDashboard(testEnv: Env) {
  const { organizationId, projectId: sandboxProjectId } = FIREBLOCKS_BYOK_ADMIN;
  const fields = { apiKey: "", signingKeyId: "", vaultAccountId: "0" };
  const body = {
    provider: "fireblocks",
    fields: { credentialLabel: "Fireblocks treasury", scope: "project", ...fields },
    walletLabel: "Treasury",
  };
  /** The caller's bearer: the admin's Clerk session until a test swaps in an API key. */
  const session = { token: "" };
  let app: Hono<{ Bindings: Env }> | null = null;
  let context: Context<{ Bindings: Env }> | null = null;

  function projectRequest(
    path: string,
    payload: Record<string, unknown> | undefined,
    projectId: string,
    key: string
  ) {
    return required(app).request(
      `/internal/dashboard/custody${path}`,
      {
        method: payload === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "X-Project-ID": projectId,
          "Content-Type": "application/json",
          "Idempotency-Key": key,
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      },
      testEnv
    );
  }

  /** A request in the sandbox project under a fresh idempotency key. */
  function request(path: string, payload?: Record<string, unknown>) {
    return projectRequest(path, payload, sandboxProjectId, crypto.randomUUID());
  }

  async function newRegistration(projectId: string) {
    const response = await projectRequest("/fireblocks/csr", {}, projectId, crypto.randomUUID());
    expect(response.status, await response.clone().text()).toBe(201);
    const { data } = await response.json();
    return { ...fields, signingKeyId: z.string().parse(data.csr.id) };
  }

  /** Submits the credential and completes installation, attaching the vault as a wallet. */
  async function connect(projectId: string) {
    if (projectId !== sandboxProjectId)
      body.fields.signingKeyId = (await newRegistration(projectId)).signingKeyId;
    const submitted = await projectRequest(
      "/provider-credentials",
      body,
      projectId,
      crypto.randomUUID()
    );
    expect(submitted.status, await submitted.clone().text()).toBe(201);
    const { data } = await submitted.json();
    const completed = await projectRequest(
      `/connections/${data.connectionId}/complete-installation`,
      {},
      projectId,
      crypto.randomUUID()
    );
    expect(completed.status).toBe(200);
    expect((await completed.json()).data.completion.status).toBe("success");
    return connectedSchema.parse(data);
  }

  /**
   * A fresh database with the admin's organization allowed Fireblocks, credential writes held in
   * memory, and one Fireblocks CSR registered for the sandbox project.
   */
  async function start() {
    const secretManager = stubCredentialSecretStore(testEnv);
    await seedTestDatabase(env);
    await clearKVStores(env);
    session.token = await seedCustodyAdmin(testEnv, FIREBLOCKS_BYOK_ADMIN);
    await setOrganizationProviderOverrides(getDb(env), organizationId, {
      custody: { fireblocks: true },
    });
    fields.apiKey = `tenant-fireblocks-key-${crypto.randomUUID()}`;
    body.fields.apiKey = fields.apiKey;
    app = new Hono<{ Bindings: Env }>();
    app.use("*", kvStoreMiddleware());
    app.use("*", async (c, next) => {
      c.set("requestId", "req_fireblocks_byok");
      context = c;
      await next();
    });
    app.route("/internal/dashboard/custody", internalCustody);
    app.onError((error) => {
      if (error instanceof AppError)
        return Response.json(error.toResponse(), { status: error.statusCode });
      throw error;
    });
    fields.signingKeyId = (await newRegistration(sandboxProjectId)).signingKeyId;
    body.fields.signingKeyId = fields.signingKeyId;
    return secretManager;
  }

  return {
    session,
    fields,
    body,
    request,
    projectRequest,
    newRegistration,
    connect,
    start,
    /** The latest dashboard request's context, for a service call that audits as its caller. */
    lastContext: () => required(context),
  };
}
