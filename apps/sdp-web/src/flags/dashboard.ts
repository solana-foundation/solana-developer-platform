import type { SdpReleaseChannel } from "@sdp/types/release-channels";
import { sandboxOnBeta } from "@/flags";
import { dvp, earn, issuance, markets } from "@/flags/modules";
import {
  deploymentReleaseChannel,
  isModuleInDeploymentReleaseChannel,
} from "@/flags/release-channel";
import { isModuleOpenToSignedInOrganization } from "./organization-preview";
import { isRampsEnabled } from "./ramps";

export type DashboardFlags = {
  custody: boolean;
  dvp: boolean;
  earn: boolean;
  issuance: boolean;
  markets: boolean;
  payments: boolean;
  ramps: boolean;
  /** Direct subscriptions (beta) show where the release channel runs them or the organization's preview names them. */
  subscriptions: boolean;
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
    dvpEnabled,
    earnEnabled,
    issuanceEnabled,
    marketsEnabled,
    rampsEnabled,
    sandboxOnBetaEnabled,
    subscriptionsEnabled,
  ] = await Promise.all([
    dvp(),
    earn(),
    issuance(),
    markets(),
    isRampsEnabled(),
    sandboxOnBeta(),
    isModuleOpenToSignedInOrganization("subscriptions"),
  ]);

  return {
    // Custody and Payments are `stable` and have no flag of their own: the release channel alone decides (HOO-1956).
    custody: isModuleInDeploymentReleaseChannel("custody"),
    dvp: dvpEnabled,
    earn: earnEnabled,
    issuance: issuanceEnabled,
    markets: marketsEnabled,
    payments: isModuleInDeploymentReleaseChannel("payments"),
    ramps: rampsEnabled,
    // Subscriptions has no flag of its own: the release channel and the private preview decide, as the API does.
    subscriptions: subscriptionsEnabled,
    sandboxOnBeta: sandboxOnBetaEnabled,
    releaseChannel: deploymentReleaseChannel(),
  };
}
