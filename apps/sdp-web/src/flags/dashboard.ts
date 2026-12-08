import type { SdpReleaseChannel } from "@sdp/types/release-channels";
import { assetProfiles, heliusRings, issuance, privateChannels, sandboxOnBeta } from "@/flags";
import { isModuleOpenToSignedInOrganization } from "@/flags/organization-preview";
import {
  deploymentReleaseChannel,
  isModuleInDeploymentReleaseChannel,
} from "@/flags/release-channel";
import { isRampsEnabled } from "./ramps";

export type DashboardFlags = {
  assetProfiles: boolean;
  /** Compliance integrations show whenever the deployment's release channel runs the Compliance module. */
  compliance: boolean;
  custody: boolean;
  dvp: boolean;
  earn: boolean;
  heliusRings: boolean;
  issuance: boolean;
  markets: boolean;
  payments: boolean;
  privateChannels: boolean;
  ramps: boolean;
  /** The workspace switcher links to the hosted sandbox (the `sandbox-on-beta` flag). */
  sandboxOnBeta: boolean;
  /** This deployment's release channel; the API playground offers only its modules. */
  releaseChannel: SdpReleaseChannel;
};

/**
 * Evaluates every flag the dashboard layout consumes in one request-scoped
 * pass, so the layout awaits a single snapshot instead of separate flag reads.
 *
 * Lives beside the definitions instead of in index.ts because the flags
 * discovery endpoint serves that module wholesale and accepts only flag
 * definitions as exports.
 *
 * @returns The resolved dashboard flag values for the current request.
 */
export async function getDashboardFlags(): Promise<DashboardFlags> {
  const [
    assetProfilesEnabled,
    dvpEnabled,
    earnEnabled,
    heliusRingsEnabled,
    issuanceEnabled,
    marketsEnabled,
    privateChannelsEnabled,
    rampsEnabled,
    sandboxOnBetaEnabled,
  ] = await Promise.all([
    assetProfiles(),
    isModuleOpenToSignedInOrganization("dvp"),
    isModuleOpenToSignedInOrganization("earn"),
    heliusRings(),
    issuance(),
    isModuleOpenToSignedInOrganization("markets"),
    privateChannels(),
    isRampsEnabled(),
    sandboxOnBeta(),
  ]);

  return {
    assetProfiles: assetProfilesEnabled,
    compliance: isModuleInDeploymentReleaseChannel("compliance"),
    // Custody and Payments are `stable` and have no flag of their own: the release channel alone decides (HOO-1956).
    custody: isModuleInDeploymentReleaseChannel("custody"),
    dvp: dvpEnabled,
    earn: earnEnabled,
    heliusRings: heliusRingsEnabled,
    issuance: issuanceEnabled,
    markets: marketsEnabled,
    payments: isModuleInDeploymentReleaseChannel("payments"),
    privateChannels: privateChannelsEnabled,
    ramps: rampsEnabled,
    sandboxOnBeta: sandboxOnBetaEnabled,
    releaseChannel: deploymentReleaseChannel(),
  };
}
