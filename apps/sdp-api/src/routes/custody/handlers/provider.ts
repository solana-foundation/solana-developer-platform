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
import { recordManagedProviderConnected } from "@/services/custody/provider-connected-audit";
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
      c,
      actor.organizationId,
      projectId,
      body
    );

    clearWalletCaches();

    return created(c, toInitializeSigningResponse(result));
  } catch (error) {
    handleSigningInitializationError(error);
  }
};

async function initializeProviderConnection(
  signingService: ReturnType<typeof createSigningService>,
  c: AppContext,
  organizationId: string,
  projectId: string,
  request: InitializeSigningRequest
): Promise<SigningInitializationResult> {
  await assertCustodySetupAdmitted(c.env, getDb(c.env), {
    organizationId,
    projectId,
    provider: request.provider,
    mode: "managed",
  });
  return signingService.initializeLocalSigning(organizationId, projectId, {
    walletLabel: request.walletLabel,
    recordProviderConnected: recordManagedProviderConnected(c, {
      provider: request.provider,
      projectId,
    }),
  });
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
