import { resolveRampProviderClient } from "@sdp/payments/ramps";
import { isRampTransferType, type PaymentTransferType } from "@sdp/types/payments";
import type {
  PersistedRampProviderId,
  ProjectProviderAvailabilityEntry,
  RampProviderId,
} from "@sdp/types/provider-access";
import type { SdpModule, SdpRampProviderMaturity } from "@sdp/types/release-channels";
import type { Context, Next } from "hono";
import { forbidden, internalError } from "@/lib/errors";
import {
  isCustodyProviderOffered,
  isModuleAvailable,
  isRampProviderAvailable,
} from "@/lib/feature-flags";
import {
  isModuleInPrivatePreviewOn,
  isModuleOpenToRequest,
  moduleNotAvailable,
} from "@/lib/private-preview";
import { rampProviderSchema } from "@/routes/payments/ramps/schemas";
import type { Env } from "@/types/env";

type ReleaseChannelContext = Context<{ Bindings: Env }>;

/** The ramp provider maturity `createApp` runs the release channel against. */
function rampProviderMaturity(c: ReleaseChannelContext): SdpRampProviderMaturity {
  return c.get("rampProviderMaturity");
}

/** Whether the deployment's release channel includes ramp `provider`. */
export function isRampProviderInChannel(
  c: ReleaseChannelContext,
  provider: RampProviderId
): boolean {
  return isRampProviderAvailable(c.env, provider, rampProviderMaturity(c));
}

/** Refuses a request that names a ramp provider the release channel leaves out. */
export function assertRampProviderInChannel(
  c: ReleaseChannelContext,
  provider: RampProviderId
): void {
  if (!isRampProviderInChannel(c, provider)) {
    throw forbidden(`The ${provider} ramp provider is not available in this release channel.`);
  }
}

/**
 * Whether this request may use `module`: the deployment's release channel runs it, or it is a
 * private preview this request's organization is allowlisted for (`lib/private-preview.ts`).
 * Before authentication only the release channel counts.
 */
export function isModuleInChannel(c: ReleaseChannelContext, module: SdpModule): boolean {
  return isModuleOpenToRequest(c, module);
}

/**
 * Whether the deployment's release channel itself publishes `module`, never a private preview.
 * Public responses whose published schema lists only the channel's modules use this
 * (`GET /v1/integrations`, `GET /v1/transactions`; ADR 0005).
 */
export function isModulePublishedInChannel(c: ReleaseChannelContext, module: SdpModule): boolean {
  return isModuleAvailable(c.env, module, rampProviderMaturity(c));
}

/**
 * Whether the release channel runs a project availability entry's provider:
 * ramp providers by their own stage, custody providers when offered in some
 * custody mode, every other family by its module.
 */
export function isProjectProviderEntryInChannel(
  c: ReleaseChannelContext,
  entry: ProjectProviderAvailabilityEntry
): boolean {
  if (entry.family === "ramps") return isRampProviderInChannel(c, entry.provider);
  if (entry.family === "custody" && !isCustodyProviderOffered(c.env, entry.provider)) {
    return false;
  }
  return isModulePublishedInChannel(c, entry.family);
}

/** Refuses a request that names a module it may not use (see {@link isModuleInChannel}). */
export function assertModuleInChannel(c: ReleaseChannelContext, module: SdpModule): void {
  if (!isModuleInChannel(c, module)) {
    throw moduleNotAvailable(module);
  }
}

/**
 * Refuses a request about a stored ramp transfer whose provider the release channel
 * leaves out. A ramp transfer always has a provider, so a missing one is a data bug
 * and fails instead of skipping the gate. A retired provider's transfer answers 503
 * PROVIDER_NOT_CONFIGURED: it still reads, but nothing acts on it. Other transfer
 * types pass through.
 */
export function assertTransferRampProviderInChannel(
  c: ReleaseChannelContext,
  transfer: { type: PaymentTransferType; provider: PersistedRampProviderId | null }
): void {
  if (!isRampTransferType(transfer.type)) {
    return;
  }
  if (transfer.provider === null) {
    throw internalError("Ramp transfer has no provider.");
  }
  assertRampProviderInChannel(c, resolveRampProviderClient(transfer.provider).id);
}

/**
 * Refuses every request to a module the deployment's release channel leaves out.
 * Mount it ahead of auth so an excluded module answers the same to everyone.
 *
 * A private preview module passes here only to be decided by authentication: the request is
 * marked, and authentication refuses it unless the organization it records is allowlisted
 * (`assertPrivatePreviewAdmitted`). The module's router also mounts
 * `requireModuleForOrganization` after its authentication.
 */
export function requireModule(module: SdpModule) {
  return async (c: ReleaseChannelContext, next: Next) => {
    if (!isModuleAvailable(c.env, module, rampProviderMaturity(c))) {
      if (!isModuleInPrivatePreviewOn(c.env, module)) {
        throw moduleNotAvailable(module);
      }
      c.set("privatePreviewModule", module);
    }
    await next();
  };
}

/**
 * Refuses a ramp provider outside the release channel, read from a path parameter.
 * A name that is not a ramp provider passes through, so the route answers it as before.
 */
export function requireRampProviderParam(param: string) {
  return async (c: ReleaseChannelContext, next: Next) => {
    const provider = rampProviderSchema.safeParse(c.req.param(param));
    if (provider.success) {
      assertRampProviderInChannel(c, provider.data);
    }
    await next();
  };
}
