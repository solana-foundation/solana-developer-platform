/**
 * An organization's acceptance of the SDP Terms of Use, once per version (`SDP_TERMS`). The
 * dashboard asks an admin when the current version is not accepted; the API itself refuses nothing
 * over it, so an integration's API keys keep working while an admin has yet to accept.
 */
import { SDP_TERMS } from "@sdp/types/mainnet-access";
import type { DatabaseExecutor } from "@/db/client";
import { insertTermsAcceptance } from "@/db/repositories/organization-terms.repository";
import { conflict } from "@/lib/errors";

/** @throws CONFLICT when the admin read a version that is not the current one. */
export function assertCurrentTermsVersion(termsVersion: string): void {
  if (termsVersion !== SDP_TERMS.version) {
    throw conflict("The Terms and Conditions changed; review the current version and accept it", {
      currentTermsVersion: SDP_TERMS.version,
    });
  }
}

/**
 * Records that an admin accepted the current terms for their organization.
 *
 * @returns Whether this call recorded it; false when the organization already accepted them.
 */
export async function recordTermsAcceptance(
  tx: DatabaseExecutor,
  acceptance: { organizationId: string; userId: string; termsVersion: string }
): Promise<boolean> {
  assertCurrentTermsVersion(acceptance.termsVersion);
  return insertTermsAcceptance(tx, acceptance);
}
