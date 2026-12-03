import type { CustodyProvider } from "@sdp/types/custody";
import type { MovementId } from "@sdp/types/movements";
import { conflict } from "@/lib/errors";
import { assertMovementAdmitted, type MoneyAdmissionDecision } from "@/lib/money-admission";
import { getLogger } from "@/runtime/logger";

/**
 * The BYOK credential a Connection signer was built from: the Connection, the
 * credential row it pointed at, and that credential's version and secret
 * version.
 */
export interface SignerCredentialBinding {
  connectionId: string;
  providerCredentialId: string;
  credentialVersion: number;
  secretVersionRef: string | null;
}

export interface AdmissionContext {
  movement: MovementId;
  organizationId: string;
  projectId: string;
  custodyWalletId: string;
  provider: CustodyProvider;
  /**
   * For a Connection (BYOK) wallet: the credential the signer was built from,
   * and a read of the Connection's current usable credential (null when it has
   * none). Null for Managed and Config wallets.
   */
  credential: {
    bound: SignerCredentialBinding;
    readCurrent: () => Promise<SignerCredentialBinding | null>;
  } | null;
}

export function assertWalletMovementAdmitted(
  decision: MoneyAdmissionDecision,
  ids: { movement: MovementId; organizationId: string; projectId: string; custodyWalletId: string }
): void {
  assertMovementAdmitted(decision, {
    surface: "signer",
    movement: ids.movement,
    organizationId: ids.organizationId,
    projectId: ids.projectId,
    subjectId: ids.custodyWalletId,
  });
}

function isSameCredential(
  bound: SignerCredentialBinding,
  current: SignerCredentialBinding | null
): boolean {
  return (
    current !== null &&
    current.connectionId === bound.connectionId &&
    current.providerCredentialId === bound.providerCredentialId &&
    current.credentialVersion === bound.credentialVersion &&
    current.secretVersionRef === bound.secretVersionRef
  );
}

/**
 * The check a custody signer runs before each signature, for one movement
 * (HOO-1955, HOO-2099). It decides admission again, from live rows, and refuses what
 * is no longer admitted: a start the organization may no longer make, or any
 * movement, exits included, the ambient credential may no longer make with
 * this wallet (revoked, out of its wallet scope). An exit never depends on the
 * organization, so a suspended one can always unwind. A flow that holds a
 * signer across slow calls (Private Channels' gateway reads, retries)
 * therefore cannot sign after a suspension or revocation landed in between.
 *
 * Deciding at signing rather than at resolution also keeps work that only
 * confirms an earlier signature working: several flows resolve a signer before
 * they know whether they still need one.
 *
 * A Connection signer also holds the BYOK credential it was built from, and
 * each signature checks that the Connection still uses that exact credential.
 * A signer resolved before the tenant rotated or revoked it at SDP refuses to
 * sign rather than keep using the old secret, which SDP cannot invalidate at
 * the provider.
 */
export function admissionCheck(
  decide: () => Promise<MoneyAdmissionDecision>,
  context: AdmissionContext
): () => Promise<void> {
  const assertCredentialUnchanged = async () => {
    const credential = context.credential;
    if (!credential) return;
    if (isSameCredential(credential.bound, await credential.readCurrent())) return;
    getLogger().warn(
      {
        organizationId: context.organizationId,
        projectId: context.projectId,
        provider: context.provider,
        connectionId: credential.bound.connectionId,
        custodyWalletId: context.custodyWalletId,
        movement: context.movement,
      },
      "custody_signer_credential_changed"
    );
    throw conflict("Custody Connection credential changed after the signer was resolved", {
      reason: "runtime_execution_unavailable",
    });
  };
  return async () => {
    // Both reads are by primary key and independent, so they run together.
    const [decision] = await Promise.all([decide(), assertCredentialUnchanged()]);
    assertWalletMovementAdmitted(decision, context);
  };
}
