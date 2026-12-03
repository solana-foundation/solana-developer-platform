import { SigningError } from "@sdp/custody/signing";
import { redactCredentialString } from "@sdp/redaction/credentials";
import type { InitializeSigningResponse } from "@sdp/types/custody";
import { getDb } from "@/db/client";
import { requireProjectId } from "@/lib/auth";
import { badRequest, conflict } from "@/lib/errors";
import { created } from "@/lib/response";
import { getRequestTenantScope } from "@/lib/tenant-scope";
import type { ValidatedBodyContext } from "@/middleware/validate";
import { type AppContext, resolveActor } from "@/routes/custody/context";
import { clearWalletCaches } from "@/routes/custody/handlers/wallets";
import type { InitializeSigningRequest, initializeSigningSchema } from "@/routes/custody/schemas";
import { logManagedProviderConnected } from "@/services/custody/provider-connected-audit";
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
      projectId,
      body
    );

    await logManagedProviderConnected(c, {
      configId: result.configId,
      provider: body.provider,
      projectId,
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
    case "privy":
      return signingService.initializePrivySigning(organizationId, projectId, {
        walletLabel: request.walletLabel,
      });
    case "coinbase_cdp":
      return signingService.initializeCoinbaseCdpSigning(organizationId, projectId, {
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
      throw conflict(redactCredentialString(error.message));
    }
    if (error.code === "NETWORK_ERROR" || error.code === "PROVIDER_NOT_CONFIGURED") {
      throw badRequest("Provider setup failed. Check provider configuration and try again.");
    }
    throw badRequest(redactCredentialString(error.message));
  }

  throw error;
}
