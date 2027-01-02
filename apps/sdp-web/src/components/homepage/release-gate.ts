import {
  isModuleInReleaseChannel,
  SDP_RAMP_PROVIDER_MATURITY,
  type SdpModule,
} from "@sdp/types/release-channels";
import { isModuleInDeploymentReleaseChannel } from "@/flags/release-channel";
import { EARN_PAGE_PATH, homepageSectionHref, type SitePage } from "./homepage-links";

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
 * Whether this deployment serves the Earn page. Promoting Earn to `stable` is what publishes the
 * page on production.
 *
 * @returns True when the deployment's release channel runs Earn.
 */
export function servesEarnPage(): boolean {
  return isModuleInDeploymentReleaseChannel("earn");
}

/**
 * Whether production serves the Earn page, whichever deployment asks.
 *
 * @returns True once production's release channel, `stable`, runs Earn.
 */
export function productionServesEarnPage(): boolean {
  return isModuleInReleaseChannel("stable", "earn", SDP_RAMP_PROVIDER_MATURITY);
}

/**
 * The markets link of the bar and the footer: the Earn page where this deployment serves it, the
 * homepage's Markets section elsewhere.
 *
 * @param page - The page the link stands on.
 * @returns The link, and which of the two it is, as their copy names them.
 */
export function marketsLink(page: SitePage) {
  return servesEarnPage()
    ? ({ module: "earn", href: EARN_PAGE_PATH, current: page === "earn" } as const)
    : ({ module: "markets", href: homepageSectionHref(page, "markets"), current: false } as const);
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
