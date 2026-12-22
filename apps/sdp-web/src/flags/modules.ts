import { isModuleOpenToSignedInOrganization } from "./organization-preview";

/*
 * Module gates. A module shows in the dashboard exactly when the API serves it to the signed-in
 * organization: its maturity against the deployment's release channel, plus, on `stable`, a
 * private preview the organization's Clerk `previewModules` lists (ADR 0005). No Vercel flag sits
 * over them, so the dashboard and the API cannot disagree. Custody and Payments read the release
 * channel directly (`isModuleInDeploymentReleaseChannel`); they have no preview.
 */

export const issuance = () => isModuleOpenToSignedInOrganization("issuance");
/** Markets runs when Earn or DvP does. */
export const markets = () => isModuleOpenToSignedInOrganization("markets");
export const earn = () => isModuleOpenToSignedInOrganization("earn");
export const dvp = () => isModuleOpenToSignedInOrganization("dvp");
