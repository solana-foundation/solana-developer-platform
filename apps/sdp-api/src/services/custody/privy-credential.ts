import { checkPrivyCredential } from "@sdp/custody/providers/privy/credential";
import { hashString } from "@sdp/payments/hash";
import { badRequest } from "@/lib/errors";
import { createUnstoredCandidateSender } from "@/services/custody/signing/unstored-candidate-sender";

const PRIVY_CREDENTIALS_REJECTED_MESSAGE =
  "The provider rejected these credentials. Check the credential fields, then connect again.";
const PRIVY_CREDENTIALS_UNCONFIRMED_MESSAGE =
  "Privy did not confirm these credentials, so nothing was saved. Try again.";

export interface PrivyCredentialAuthentication {
  appId: string;
  appSecret: string;
}

export async function getPrivyProviderAccountFingerprint(appId: string): Promise<string> {
  return `sha256:${await hashString(appId.trim())}`;
}

/** Checks a Privy credential before it is stored, so nothing is saved for one Privy refuses. */
export async function assertPrivyCredentialAccepted(
  credential: PrivyCredentialAuthentication
): Promise<void> {
  const result = await checkPrivyCredential(
    await createUnstoredCandidateSender({ provider: "privy", ...credential })
  );
  if (result === "failed") {
    throw badRequest(PRIVY_CREDENTIALS_REJECTED_MESSAGE, { reason: "invalid_credentials" });
  }
  if (result === "retry_unknown") {
    throw badRequest(PRIVY_CREDENTIALS_UNCONFIRMED_MESSAGE, { reason: "provider_unconfirmed" });
  }
}
