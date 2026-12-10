import { checkPrivyCredential } from "@sdp/custody/providers/privy/credential";
import { type AppError, badRequest } from "@/lib/errors";
import { providerCheckSender } from "@/services/custody/signing/admitted-signer";
import type { Env } from "@/types/env";

const PRIVY_CREDENTIALS_REJECTED_MESSAGE =
  "The provider rejected these credentials. Check the credential fields, then connect again.";
const PRIVY_CREDENTIALS_UNCONFIRMED_MESSAGE =
  "Privy did not confirm these credentials, so nothing was saved. Try again.";

export class PrivyCheckError extends Error {
  constructor(cause: unknown) {
    super("The Privy credential check failed", { cause });
    this.name = "PrivyCheckError";
  }
}

export async function privyCredentialRefusal(
  env: Env,
  secretVersionRef: string
): Promise<AppError | null> {
  let result: Awaited<ReturnType<typeof checkPrivyCredential>>;
  try {
    result = await checkPrivyCredential(
      await providerCheckSender(env, {
        provider: "privy",
        credential: { mode: "byok", ref: secretVersionRef },
      })
    );
  } catch (error) {
    throw new PrivyCheckError(error);
  }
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
