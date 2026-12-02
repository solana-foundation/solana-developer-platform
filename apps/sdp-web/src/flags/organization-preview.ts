import {
  isModuleInPrivatePreview,
  isModuleOpenToOrganization,
  isSdpPreviewableModule,
  SDP_MODULES,
  SDP_RAMP_PROVIDER_MATURITY,
  type SdpModule,
  type SdpPreviewableModule,
} from "@sdp/types/release-channels";
import { dedupe } from "flags/next";
import { z } from "zod";
import { createOrgSdpApiClient } from "@/lib/sdp-api";
import { getSdpAuth } from "@/lib/sdp-auth";
import { deploymentReleaseChannel } from "./release-channel";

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
 * The signed-in organization's private preview allowlist (ADR 0005), read once per request from
 * the API, which is the authority: the dashboard only hides or shows, the API refuses. A
 * signed-out session, an organization not yet linked, or a failed read is an empty allowlist,
 * so a preview module stays hidden.
 */
export const organizationPreviewModules = dedupe(
  async (): Promise<readonly SdpPreviewableModule[]> => {
    const { userId, orgId } = await getSdpAuth();
    if (!userId || !orgId) return [];
    try {
      const client = await createOrgSdpApiClient();
      const status = onboardingPreviewSchema.parse(
        await client.fetch<unknown>("/v1/onboarding/status")
      );
      return status.organization?.settings?.previewModules ?? [];
    } catch {
      return [];
    }
  }
);

/**
 * A predicate for the modules the signed-in organization may use on this deployment: the
 * release channel's, plus any private preview its allowlist names. The allowlist is read only
 * when the deployment has a private preview at all.
 */
export async function organizationModulePredicate(): Promise<(module: SdpModule) => boolean> {
  const channel = deploymentReleaseChannel();
  const hasPreview = SDP_MODULES.some((module) => isModuleInPrivatePreview(channel, module));
  const previewModules = hasPreview ? await organizationPreviewModules() : [];
  return (module) =>
    isModuleOpenToOrganization(channel, module, previewModules, SDP_RAMP_PROVIDER_MATURITY);
}
