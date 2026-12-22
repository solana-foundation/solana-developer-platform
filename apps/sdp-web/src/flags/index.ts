import { vercelAdapter } from "@flags-sdk/vercel";
import { SDP_RAMP_PROVIDER_MATURITY } from "@sdp/types/release-channels";
import { dedupe } from "flags/next";
import { getSdpAuth } from "@/lib/sdp-auth";
import {
  type DashboardFlagEntities,
  defineDashboardFlags,
  sessionFlagEntities,
} from "./definitions";
import { deploymentReleaseChannel } from "./release-channel";

/**
 * Resolves the entities Vercel Flags targeting rules match against: the
 * signed-in user's email and the organization the session is in. Signed-out
 * sessions resolve to none. A Clerk instance whose session token lacks the
 * `email` custom claim (Clerk Dashboard → Sessions → Customize session token)
 * resolves no user, so email-targeted rules skip and each flag serves its
 * environment fallthrough or `defaultValue`.
 *
 * @returns The targeting entities for the current request.
 */
const identifyDashboardEntities = dedupe(async (): Promise<DashboardFlagEntities> => {
  const { userId, orgId, sessionClaims } = await getSdpAuth();

  if (!userId) {
    return {};
  }

  const email =
    typeof sessionClaims.email === "string" && sessionClaims.email.length > 0
      ? sessionClaims.email
      : null;
  if (email === null) {
    console.warn(
      "Clerk session token has no `email` claim; email-targeted flag rules will not match. Add it under Clerk Dashboard → Sessions → Customize session token."
    );
  }

  return sessionFlagEntities({ email, organizationId: orgId ?? null });
});

// Only flag definitions may be exported here: the flags discovery endpoint serves this module wholesale.
const flags = defineDashboardFlags({
  releaseChannel: deploymentReleaseChannel,
  rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY,
  vercel: () => vercelAdapter<boolean, DashboardFlagEntities>(),
  identify: identifyDashboardEntities,
});

export const {
  homepageOpenSignup,
  sandboxOnBeta,
  betaLabel,
  termsAcceptanceGate,
  rampProviderMoonpay,
  rampProviderStripe,
} = flags;
