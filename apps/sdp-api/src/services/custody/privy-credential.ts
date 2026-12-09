import { checkPrivyCredential } from "@sdp/custody/providers/privy/credential";
import { type AppError, badRequest } from "@/lib/errors";
import { providerCheckSender } from "@/services/custody/signing/admitted-signer";
import type { Env } from "@/types/env";

const PRIVY_CREDENTIALS_REJECTED_MESSAGE =
  "The provider rejected these credentials. Check the credential fields, then connect again.";
const PRIVY_CREDENTIALS_UNCONFIRMED_MESSAGE =
  "Privy did not confirm these credentials, so nothing was saved. Try again.";

export async function privyCredentialRefusal(
  env: Env,
  secretVersionRef: string
): Promise<AppError | null> {
  const result = await checkPrivyCredential(
    await providerCheckSender(env, {
      provider: "privy",
      credential: { mode: "byok", ref: secretVersionRef },
    })
  );
  switch (result) {
    case "success":
      return null;
    case "failed":
      return badRequest(PRIVY_CREDENTIALS_REJECTED_MESSAGE, { reason: "invalid_credentials" });
    case "retry_unknown":
      return badRequest(PRIVY_CREDENTIALS_UNCONFIRMED_MESSAGE, { reason: "provider_unconfirmed" });
    default: {
      const unhandled: never = result;
      throw new Error(`Unhandled Privy credential check: ${String(unhandled)}`);
    }
  }
}
