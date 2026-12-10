import { SigningError } from "@sdp/custody/signing";
import type { MovementId } from "@sdp/types/movements";
import { getDb } from "@/db/client";
import { AppError } from "@/lib/errors";
import type { WalletSignerFactory } from "@/services/custody/signing/admitted-signer";
import type { ManagedScope } from "@/services/custody/signing/custody-runtime-target";
import { createManagedSigner } from "@/services/custody/signing/provider-adapter-factory";
import {
  assertCustodyProviderAvailable,
  assertCustodyProviderEnabled,
  assertManagedCustodyUseAllowed,
} from "@/services/provider-availability.service";
import type { Env } from "@/types/env";

async function assertManagedModeAdmitted(env: Env, scope: ManagedScope): Promise<void> {
  const { organizationId, projectId, provider } = scope;
  assertCustodyProviderAvailable(env, provider, "managed");
  await assertManagedCustodyUseAllowed(getDb(env), { organizationId, projectId, provider });
}

async function assertManagedProviderEnabled(env: Env, scope: ManagedScope): Promise<void> {
  const { organizationId, provider } = scope;
  try {
    await assertCustodyProviderEnabled(env, getDb(env), organizationId, provider);
  } catch (error) {
    if (error instanceof AppError) {
      throw new SigningError(error.message, "INVALID_REQUEST", error);
    }
    throw error;
  }
}

export async function assertManagedUseAdmitted(env: Env, scope: ManagedScope): Promise<void> {
  await assertManagedModeAdmitted(env, scope);
  await assertManagedProviderEnabled(env, scope);
}

export async function managedSignerFactory(
  env: Env,
  scope: ManagedScope & { movement: MovementId }
): Promise<WalletSignerFactory> {
  await assertManagedUseAdmitted(env, scope);
  return createManagedSigner(env, scope.provider, scope.movement);
}
