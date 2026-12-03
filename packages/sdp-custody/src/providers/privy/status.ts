import { z } from "zod";
import type { Failed } from "#/outcome";
import type { ProviderResponse } from "#/provider";

/**
 * Privy's error body for a request its policy engine denied. Only the code is read, never the
 * message. https://docs.privy.io/basics/troubleshooting/error-handling/api-errors
 */
const privyPolicyRefusalSchema = z.object({ code: z.literal("policy_violation") });

/**
 * Privy's verdict on a sign it refused, or null when the answer carries no verdict: a signature,
 * or an error that is not a policy refusal.
 */
export function privySignRefusal(response: ProviderResponse): Failed | null {
  if (response.status < 400) return null;
  const refusal = privyPolicyRefusalSchema.safeParse(response.body);
  if (!refusal.success) return null;
  return { phase: "failed", reason: "policy", providerStatus: refusal.data.code };
}
