import { SigningError } from "@sdp/custody/signing";
import { redactCredentialString } from "@sdp/redaction/credentials";
import type { InitializeSigningResponse } from "@sdp/types/custody";
import { getDb } from "@/db/client";
import { requireProjectId } from "@/lib/auth";
import { AppError, badRequest } from "@/lib/errors";
import { created } from "@/lib/response";
import { getRequestTenantScope } from "@/lib/tenant-scope";
import type { ValidatedBodyContext } from "@/middleware/validate";
import { type AppContext, resolveActor } from "@/routes/custody/context";
import { clearWalletCaches } from "@/routes/custody/handlers/wallets";
import type { InitializeSigningRequest, initializeSigningSchema } from "@/routes/custody/schemas";
import { AuditService } from "@/services/audit.service";
import { createSigningService } from "@/services/custody/signing.service";
import { assertCustodySetupAdmitted } from "@/services/provider-availability.service";

type SigningInitializationResult = {
  configId: string;
  publicKey: string;
  walletId: string;
};

export const initializeSigning = async (
  c: ValidatedBodyContext<typeof initializeSigningSchema>
) => {
  const actor = resolveActor(c);
  const projectId = requireProjectId(c);

  const body = c.req.valid("json");

  const signingService = createSigningService(c.env, getRequestTenantScope(c));

  try {
    const result = await initializeProviderConnection(
      signingService,
      c.env,
      actor.organizationId,
      await resolveOrganizationSlug(c, actor.organizationId),
      projectId,
      body
    );

    const auditService = new AuditService(getDb(c.env));
    await auditService.log(c, {
      action: "create",
      resourceType: "custody_config",
      resourceId: result.configId,
      metadata: {
        event: "provider_connected",
        provider: body.provider,
        projectId,
      },
    });

    clearWalletCaches();

    return created(c, toInitializeSigningResponse(result));
  } catch (error) {
    handleSigningInitializationError(error);
  }
};

async function initializeProviderConnection(
  signingService: ReturnType<typeof createSigningService>,
  env: AppContext["env"],
  organizationId: string,
  organizationSlug: string,
  projectId: string,
  request: InitializeSigningRequest
): Promise<SigningInitializationResult> {
  await assertCustodySetupAdmitted(env, getDb(env), {
    organizationId,
    projectId,
    provider: request.provider,
    mode: "managed",
  });
  switch (request.provider) {
    case "local":
      return signingService.initializeLocalSigning(organizationId, projectId, {
        walletLabel: request.walletLabel,
      });
    case "fireblocks":
      return signingService.initializeFireblocksSigning(organizationId, projectId, {
        orgSlug: organizationSlug,
        walletLabel: request.walletLabel,
      });
    case "privy":
      return signingService.initializePrivySigning(organizationId, projectId, {
        walletLabel: request.walletLabel,
      });
    case "coinbase_cdp":
      return signingService.initializeCoinbaseCdpSigning(organizationId, projectId, {
        accountPolicy: request.accountPolicy,
        walletLabel: request.walletLabel,
      });
    case "para":
      return signingService.initializeParaSigning(organizationId, projectId, {
        walletLabel: request.walletLabel,
      });
    case "turnkey":
      return signingService.initializeTurnkeySigning(organizationId, projectId, {
        walletLabel: request.walletLabel,
      });
    case "dfns":
      return signingService.initializeDfnsSigning(organizationId, projectId, {
        walletLabel: request.walletLabel,
      });
    case "ibm_haven":
      return signingService.initializeIbmHavenSigning(organizationId, projectId, {
        walletLabel: request.walletLabel,
      });
    case "utila":
      return signingService.initializeUtilaSigning(organizationId, projectId, {
        walletLabel: request.walletLabel,
      });
    default:
      throw badRequest("Unsupported provider");
  }
}

async function resolveOrganizationSlug(c: AppContext, organizationId: string): Promise<string> {
  const row = await getDb(c.env)
    .prepare("SELECT slug FROM organizations WHERE id = ? LIMIT 1")
    .bind(organizationId)
    .first<{ slug: string | null }>();

  return row?.slug?.trim() || organizationId;
}

function toInitializeSigningResponse(
  result: SigningInitializationResult
): InitializeSigningResponse {
  return {
    configId: result.configId,
    publicKey: result.publicKey,
    walletId: result.walletId,
  };
}

function handleSigningInitializationError(error: unknown): never {
  if (error instanceof SigningError) {
    if (error.code === "ALREADY_INITIALIZED") {
      throw new AppError("CONFLICT", redactCredentialString(error.message));
    }
    if (error.code === "NETWORK_ERROR" || error.code === "PROVIDER_NOT_CONFIGURED") {
      throw badRequest("Provider setup failed. Check provider configuration and try again.");
    }
    throw badRequest(redactCredentialString(error.message));
  }

  throw error;
}
