import {
  CUSTODY_CONNECTION_FAILURE_CODES,
  CUSTODY_PROVIDERS,
  type CustodyProvider,
} from "@sdp/types/custody";
import { Hono } from "hono";
import { z } from "zod";
import { getDb } from "@/db/client";
import { getAuth, requireProjectId } from "@/lib/auth";
import { badRequest, badRequestParams } from "@/lib/errors";
import { created, success } from "@/lib/response";
import { credentialAdminAuthMiddleware } from "@/middleware/credential-admin-auth";
import { idempotencyKeyMiddleware } from "@/middleware/idempotency-key";
import { enforceMeteredQuota } from "@/middleware/metered-quota";
import { projectContextMiddleware } from "@/middleware/project-context";
import { requireAction } from "@/middleware/require-action";
import { fireblocksCustody } from "@/routes/internal-custody/fireblocks";
import { byokRegistrationSchema } from "@/services/custody/byok-credential";
import { isCustodyConnectionRuntimeAvailable } from "@/services/custody/signing/custody-runtime-target";
import { safeProxyEgressAddresses } from "@/services/custody/signing/safe-proxy-sender";
import { getCustodySetupStatus } from "@/services/custody-setup-status.service";
import {
  getProviderAvailability,
  isCustodyProviderEntitled,
} from "@/services/provider-availability.service";
import {
  cancelProviderCredentialInstallation,
  completeProviderCredentialInstallation,
  deactivateCustodyConnection,
  getProviderCredentialInstallation,
} from "@/services/provider-credential-installation.service";
import {
  completeRotationCandidate,
  deactivateProviderCredential,
  getProviderCredentialLifecycle,
  rollbackProviderCredential,
  rotateProviderCredential,
} from "@/services/provider-credential-lifecycle.service";
import {
  storeCustodyCredentials,
  validateCustodySetupPayload,
} from "@/services/provider-setup-registry";
import {
  getPendingWalletLabel,
  ProviderCredentialStore,
} from "@/services/stores/provider-credential.store";
import type { Env } from "@/types/env";

const connectionParamsSchema = z.object({ connectionId: z.string().trim().min(1) }).strict();
const credentialParamsSchema = z.object({ credentialId: z.string().trim().min(1) }).strict();
const rotationQuota = { name: "credential-rotation", actorMax: 5, orgMax: 20 };
// Rotation retries must not consume the budget for rollback or candidate cancellation.
const recoveryQuota = { name: "credential-recovery", actorMax: 5, orgMax: 20 };

export const internalCustody = new Hono<{ Bindings: Env }>();

internalCustody.use("*", credentialAdminAuthMiddleware());
internalCustody.use("*", projectContextMiddleware());
internalCustody.use("*", idempotencyKeyMiddleware());

internalCustody.route("/fireblocks", fireblocksCustody);

// Reload-safe view of setup: which connections exist for this project, where
// each sits in its lifecycle, and the safe credential columns. This is what
// lets the dashboard resume a pending or failed install without ever asking
// for the secret again. Bounded, newest first; never secret material.
internalCustody.get("/connections", requireAction("wallets.configure"), async (c) => {
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  const limit = Math.min(Math.max(Math.trunc(Number(c.req.query("limit") ?? 20) || 20), 1), 50);
  // `|| 0` catches NaN but not Infinity, and a finite value past
  // MAX_SAFE_INTEGER would still overflow the bigint the SQL OFFSET binds to,
  // so finite offsets are clamped on both ends.
  const rawOffset = Number(c.req.query("offset") ?? 0);
  const offset = Number.isFinite(rawOffset)
    ? Math.min(Math.max(Math.trunc(rawOffset), 0), Number.MAX_SAFE_INTEGER)
    : 0;

  // Narrowing to one provider belongs here, with the count and the slice, not
  // in a caller that pages over every provider and filters afterwards: that
  // caller drops this provider's older connections as soon as the project holds
  // more than it reads, and still presents what is left as the whole inventory.
  // An unrecognised value is refused rather than ignored — silently widening a
  // filter is how a page ends up showing another provider's connections.
  const rawProvider = c.req.query("provider");
  if (rawProvider !== undefined && !CUSTODY_PROVIDERS.includes(rawProvider as never)) {
    throw badRequestParams({ errors: { provider: ["Unknown custody provider"] } });
  }
  const provider = rawProvider as CustodyProvider | undefined;

  const store = new ProviderCredentialStore(getDb(c.env));
  const [{ connections, total }, availability] = await Promise.all([
    store.listProjectConnectionsPage(auth.organizationId, projectId, { limit, offset, provider }),
    getProviderAvailability(c.env, getDb(c.env), auth.organizationId, {
      rampProviderMaturity: c.get("rampProviderMaturity"),
    }),
  ]);

  return success(c, {
    connections: connections.map((row) => ({
      id: row.id,
      provider: row.provider,
      label: row.credential_label,
      status: row.connection_status,
      isRuntimeExecutionAllowed:
        isCustodyConnectionRuntimeAvailable(c.env, row.provider, row) &&
        isCustodyProviderEntitled(availability, row.provider),
      createdAt: row.created_at,
      activatedAt: row.activated_at,
      lastCheck: row.last_check_status
        ? {
            status: row.last_check_status,
            at: row.last_check_at,
            failureCode:
              CUSTODY_CONNECTION_FAILURE_CODES.find(
                (code) => code === row.last_check_failure_code
              ) ?? null,
          }
        : null,
      pendingWalletLabel: getPendingWalletLabel(row.setup_metadata) ?? null,
    })),
    pagination: { limit, offset, total },
  });
});

internalCustody.get("/setup", requireAction("wallets.configure"), (c) => {
  c.header("Cache-Control", "private, no-store");
  return success(c, { egressAddresses: safeProxyEgressAddresses(c.env) });
});

// Per provider for this scope: whether SDP provides it as Managed custody, and
// connection lifecycle counts. Internal
// on purpose — it drives dashboard setup flows only, so it commits to no public
// OpenAPI or API-key authorization contract while the setup model evolves.
internalCustody.get("/providers", requireAction("wallets.configure"), async (c) => {
  const auth = getAuth(c);
  return success(
    c,
    await getCustodySetupStatus(c.env, getDb(c.env), {
      organizationId: auth.organizationId,
      projectId: requireProjectId(c),
    })
  );
});

internalCustody.post("/provider-credentials", requireAction("wallets.configure"), async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = validateCustodySetupPayload(body);
  if (!parsed.success) {
    throw badRequest("Invalid request body", {
      errors: z.flattenError(parsed.error).fieldErrors,
    });
  }

  const idempotencyKey = c.req.header("Idempotency-Key");
  if (!idempotencyKey) {
    throw badRequest("Idempotency-Key is required");
  }

  const result = await storeCustodyCredentials({
    context: c,
    payload: parsed.data,
    idempotencyKey,
  });
  return created(c, result);
});

internalCustody.post(
  "/connections/:connectionId/provider-credentials",
  requireAction("wallets.configure"),
  async (c) => {
    const params = connectionParamsSchema.safeParse(c.req.param());
    if (!params.success) {
      throw badRequestParams({ errors: z.flattenError(params.error).fieldErrors });
    }

    const body = await c.req.json().catch(() => null);
    const parsed = validateCustodySetupPayload(body);
    if (!parsed.success) {
      throw badRequest("Invalid request body", {
        errors: z.flattenError(parsed.error).fieldErrors,
      });
    }

    const idempotencyKey = c.req.header("Idempotency-Key");
    if (!idempotencyKey) {
      throw badRequest("Idempotency-Key is required");
    }

    return created(
      c,
      await storeCustodyCredentials({
        context: c,
        connectionId: params.data.connectionId,
        payload: parsed.data,
        idempotencyKey,
      })
    );
  }
);

internalCustody.get("/connections/:connectionId", requireAction("wallets.configure"), async (c) => {
  const params = connectionParamsSchema.safeParse(c.req.param());
  if (!params.success) {
    throw badRequestParams({ errors: z.flattenError(params.error).fieldErrors });
  }
  return success(c, await getProviderCredentialInstallation(c, params.data.connectionId));
});

internalCustody.get(
  "/connections/:connectionId/provider-credential/lifecycle",
  requireAction("wallets.configure"),
  async (c) => {
    const params = connectionParamsSchema.safeParse(c.req.param());
    if (!params.success) {
      throw badRequestParams({ errors: z.flattenError(params.error).fieldErrors });
    }
    return success(c, await getProviderCredentialLifecycle(c, params.data.connectionId));
  }
);

internalCustody.post(
  "/connections/:connectionId/deactivate",
  requireAction("wallets.configure"),
  async (c) => {
    const params = connectionParamsSchema.safeParse(c.req.param());
    if (!params.success) {
      throw badRequestParams({ errors: z.flattenError(params.error).fieldErrors });
    }
    await enforceMeteredQuota(c, recoveryQuota);
    return success(c, await deactivateCustodyConnection(c, params.data.connectionId));
  }
);

internalCustody.post(
  "/provider-credentials/:credentialId/rotate",
  requireAction("wallets.configure"),
  async (c) => {
    const params = credentialParamsSchema.safeParse(c.req.param());
    if (!params.success) {
      throw badRequestParams({ errors: z.flattenError(params.error).fieldErrors });
    }
    const body = byokRegistrationSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      throw badRequest("Invalid request body", {
        errors: z.flattenError(body.error).fieldErrors,
      });
    }
    const idempotencyKey = c.req.header("Idempotency-Key");
    if (!idempotencyKey) throw badRequest("Idempotency-Key is required");
    await enforceMeteredQuota(c, rotationQuota);
    return success(
      c,
      await rotateProviderCredential(c, params.data.credentialId, body.data, idempotencyKey)
    );
  }
);

internalCustody.post(
  "/provider-credentials/:credentialId/complete-rotation",
  requireAction("wallets.configure"),
  async (c) => {
    const params = credentialParamsSchema.safeParse(c.req.param());
    if (!params.success) {
      throw badRequestParams({ errors: z.flattenError(params.error).fieldErrors });
    }
    await enforceMeteredQuota(c, rotationQuota);
    return success(c, await completeRotationCandidate(c, params.data.credentialId));
  }
);

internalCustody.post(
  "/provider-credentials/:credentialId/rollback-rotation",
  requireAction("wallets.configure"),
  async (c) => {
    const params = credentialParamsSchema.safeParse(c.req.param());
    if (!params.success) {
      throw badRequestParams({ errors: z.flattenError(params.error).fieldErrors });
    }
    await enforceMeteredQuota(c, recoveryQuota);
    return success(c, await rollbackProviderCredential(c, params.data.credentialId));
  }
);

internalCustody.post(
  "/provider-credentials/:credentialId/deactivate",
  requireAction("wallets.configure"),
  async (c) => {
    const params = credentialParamsSchema.safeParse(c.req.param());
    if (!params.success) {
      throw badRequestParams({ errors: z.flattenError(params.error).fieldErrors });
    }
    await enforceMeteredQuota(c, recoveryQuota);
    return success(c, await deactivateProviderCredential(c, params.data.credentialId));
  }
);

internalCustody.post(
  "/connections/:connectionId/complete-installation",
  requireAction("wallets.configure"),
  async (c) => {
    const params = connectionParamsSchema.safeParse(c.req.param());
    if (!params.success) {
      throw badRequestParams({ errors: z.flattenError(params.error).fieldErrors });
    }
    return success(c, await completeProviderCredentialInstallation(c, params.data.connectionId));
  }
);

internalCustody.post(
  "/connections/:connectionId/cancel-installation",
  requireAction("wallets.configure"),
  async (c) => {
    const params = connectionParamsSchema.safeParse(c.req.param());
    if (!params.success) {
      throw badRequestParams({ errors: z.flattenError(params.error).fieldErrors });
    }
    return success(c, await cancelProviderCredentialInstallation(c, params.data.connectionId));
  }
);
