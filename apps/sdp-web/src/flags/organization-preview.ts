import {
  isModuleOpenToOrganization,
  isSdpPreviewableModule,
  SDP_MODULES,
  SDP_RAMP_PROVIDER_MATURITY,
  type SdpModule,
  type SdpPreviewableModule,
} from "@sdp/types/release-channels";
import { dedupe } from "flags/next";
import { z } from "zod";
import { requestOnboardingStatus } from "@/lib/sdp-api";
import { getSdpAuth } from "@/lib/sdp-auth";
import { deploymentReleaseChannel, previewAllowlistIfNeeded } from "./release-channel";

const onboardingPreviewSchema = z.object({
  organization: z
    .object({
      settings: z
        .object({
          // A name this dashboard does not know (the API deployed ahead) drops alone.
          previewModules: z
            .array(z.string())
            .transform((names) => names.filter(isSdpPreviewableModule))
            .optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
});

/**
 * The signed-in organization's private preview allowlist (ADR 0005), from the request's one
 * onboarding status read (shared with the layout, with its timeout). The API is the authority:
 * the dashboard only hides or shows, the API refuses. A signed-out session, an organization not
 * yet linked, or a failed read is an empty allowlist, so a preview module stays hidden.
 */
export const organizationPreviewModules = dedupe(
  async (): Promise<readonly SdpPreviewableModule[]> => {
    const { userId, orgId } = await getSdpAuth();
    if (!userId || !orgId) return [];
    try {
      const status = onboardingPreviewSchema.parse(await requestOnboardingStatus());
      return status.organization?.settings?.previewModules ?? [];
    } catch (error) {
      console.warn("Could not read the organization's private preview allowlist", error);
      return [];
    }
  }
);

/**
 * A predicate for the modules the signed-in organization may use on this deployment: the
 * release channel's, plus any private preview its allowlist names. The allowlist is read only
 * when the deployment has a private preview at all.
 *
 * @param readAllowlist - Reads the organization's private preview allowlist; the API by default.
 */
export async function organizationModulePredicate(
  readAllowlist: () => Promise<readonly SdpPreviewableModule[]> = organizationPreviewModules
): Promise<(module: SdpModule) => boolean> {
  const channel = deploymentReleaseChannel();
  const previewModules = await previewAllowlistIfNeeded(channel, SDP_MODULES, readAllowlist);
  return (module) =>
    isModuleOpenToOrganization(channel, module, previewModules, SDP_RAMP_PROVIDER_MATURITY);
}

/**
 * Whether the signed-in organization may use `module` on this deployment: the same check the
 * API makes, with no Vercel flag over it. Every module gate (`./modules.ts`) starts here, so an
 * organization the API serves sees the module, and one it refuses never does.
 *
 * @param module - The module.
 * @param readAllowlist - Reads the organization's private preview allowlist; the API by default.
 */
export async function isModuleOpenToSignedInOrganization(
  module: SdpModule,
  readAllowlist: () => Promise<readonly SdpPreviewableModule[]> = organizationPreviewModules
): Promise<boolean> {
  const channel = deploymentReleaseChannel();
  // Only this module's preview needs the allowlist: Issuance on `stable` never waits on Earn's.
  const previewModules = await previewAllowlistIfNeeded(channel, [module], readAllowlist);
  return isModuleOpenToOrganization(channel, module, previewModules, SDP_RAMP_PROVIDER_MATURITY);
}
