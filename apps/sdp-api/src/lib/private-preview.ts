/**
 * Private preview: a `beta` module a `stable` deployment serves only to the organizations an
 * operator allowlisted in Clerk (`private_metadata.sdp.previewModules`, ADR 0005). Everything
 * here fails closed: a request whose organization authentication never recorded, or whose
 * allowlist does not name the module, is refused exactly as a module outside the release
 * channel is, with the same 403.
 */
import {
  isModuleInPrivatePreview,
  isModuleOpenToOrganization,
  resolveSdpReleaseChannel,
  type SdpModule,
} from "@sdp/types/release-channels";
import type { Context, Next } from "hono";
import { forbidden } from "@/lib/errors";
import { isEarnEnabled, isSubscriptionsEnabled } from "@/lib/feature-flags";
import type { Env } from "@/types/env";

type PreviewContext = Context<{ Bindings: Env }>;

/** The refusal for a module this request may not use, whether out of channel or not allowlisted. */
export function moduleNotAvailable(module: SdpModule) {
  return forbidden(`The ${module} module is not available in this release channel.`);
}

/** Whether this deployment serves `module` to allowlisted organizations only. */
export function isModuleInPrivatePreviewOn(
  env: Pick<Env, "SDP_RELEASE_CHANNEL">,
  module: SdpModule
): boolean {
  return isModuleInPrivatePreview(resolveSdpReleaseChannel(env.SDP_RELEASE_CHANNEL), module);
}

/**
 * Whether this deployment serves Earn to anyone: its release channel runs it, or it is a private
 * preview there. Earn's crons and its deposit guard key off this one answer.
 */
export function isEarnServed(env: Pick<Env, "SDP_RELEASE_CHANNEL">): boolean {
  return isEarnEnabled(env) || isModuleInPrivatePreviewOn(env, "earn");
}

/**
 * Whether this deployment serves direct subscriptions to anyone: its release channel runs them,
 * or they are a private preview there. Money admission still refuses each collection for an
 * organization the allowlist does not name.
 */
export function isSubscriptionsServed(env: Pick<Env, "SDP_RELEASE_CHANNEL">): boolean {
  return isSubscriptionsEnabled(env) || isModuleInPrivatePreviewOn(env, "subscriptions");
}

/**
 * Whether this request may use `module`: the release channel runs it for everyone, or it is in
 * private preview and the organization authentication recorded allowlists it. Before
 * authentication (no entitlements recorded) only the release channel counts.
 */
export function isModuleOpenToRequest(c: PreviewContext, module: SdpModule): boolean {
  return isModuleOpenToOrganization(
    resolveSdpReleaseChannel(c.env.SDP_RELEASE_CHANNEL),
    module,
    c.get("organizationEntitlements")?.previewModules,
    c.get("rampProviderMaturity")
  );
}

/**
 * Called by authentication right after it records the organization's entitlements: refuses the
 * request when the router it reached is a private preview the organization is not allowlisted
 * for. Every authenticated path enforces the preview this way, whatever router it serves.
 */
export function assertPrivatePreviewAdmitted(c: PreviewContext): void {
  const module = c.get("privatePreviewModule");
  if (module !== undefined && !isModuleOpenToRequest(c, module)) {
    throw moduleNotAvailable(module);
  }
}

/**
 * Mounted in a preview module's router right after its authentication: refuses unless the
 * request may use `module`. It catches what {@link assertPrivatePreviewAdmitted} cannot: a
 * session that authenticated without an organization, which records no entitlements.
 */
export function requireModuleForOrganization(module: SdpModule) {
  return async (c: PreviewContext, next: Next) => {
    if (!isModuleOpenToRequest(c, module)) {
      throw moduleNotAvailable(module);
    }
    await next();
  };
}
