import { isModuleOpenToSignedInOrganization } from "./organization-preview";

/*
 * Module gates. A module shows in the dashboard exactly when the API serves it to the signed-in
 * organization: its maturity against the deployment's release channel, plus, on `stable`, a
 * private preview the organization's Clerk `previewModules` lists (ADR 0005). No Vercel flag sits
 * over them, so the dashboard and the API cannot disagree. Custody, Payments and Compliance read
 * the release channel directly (`isModuleInDeploymentReleaseChannel`); they have no preview.
 */

/**
 * A deployment switch the API also requires for the module (`apps/sdp-api/src/lib/feature-flags.ts`),
 * parsed the way the API parses it: on only for an explicit truthy value.
 */
function deploymentSwitchOn(envVar: string): boolean {
  const value = process.env[envVar]?.trim().toLowerCase();
  return value !== undefined && ["1", "true", "yes", "on"].includes(value);
}

export const issuance = () => isModuleOpenToSignedInOrganization("issuance");
/** Also needs `PRIVATE_CHANNELS_ENABLED`, as the API's Private Channels routes do. */
export const privateChannels = async () =>
  deploymentSwitchOn("PRIVATE_CHANNELS_ENABLED") &&
  (await isModuleOpenToSignedInOrganization("private_channels"));
/** Also needs `HELIUS_RINGS_ENABLED`, as the API's Helius Rings routes do. */
export const heliusRings = async () =>
  deploymentSwitchOn("HELIUS_RINGS_ENABLED") &&
  (await isModuleOpenToSignedInOrganization("helius_rings"));
/** Markets runs when Earn or DvP does. */
export const markets = () => isModuleOpenToSignedInOrganization("markets");
export const earn = () => isModuleOpenToSignedInOrganization("earn");
export const dvp = () => isModuleOpenToSignedInOrganization("dvp");
