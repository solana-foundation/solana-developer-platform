import type { SdpModule } from "@sdp/types/release-channels";
import { isModuleInDeploymentReleaseChannel } from "@/flags/release-channel";

/**
 * The module that decides each homepage surface a release channel can hold back. Markets follows
 * its derived module, in when Earn or DvP is.
 */
const GATED_SURFACE_MODULES = {
  issuance: "issuance",
  markets: "markets",
  ramps: "ramps",
  subscriptions: "subscriptions",
} as const satisfies Record<string, SdpModule>;

export type GatedSurface = keyof typeof GATED_SURFACE_MODULES;

/**
 * Whether this deployment serves the Earn page, so the bar and the footer may link it. Promoting
 * Earn to `stable` is what publishes the page on production.
 *
 * @returns True when the deployment's release channel runs Earn.
 */
export function servesEarnPage(): boolean {
  return isModuleInDeploymentReleaseChannel("earn");
}

/**
 * Whether the deployment's release channel holds `surface` back, so the homepage marks it
 * "Coming soon" instead of presenting it as live.
 *
 * @param surface - The homepage surface.
 * @returns True when the surface's module is outside the deployment's release channel.
 */
export function isComingSoon(surface: GatedSurface): boolean {
  return !isModuleInDeploymentReleaseChannel(GATED_SURFACE_MODULES[surface]);
}
