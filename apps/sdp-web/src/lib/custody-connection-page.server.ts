import { auth } from "@clerk/nextjs/server";
import { type ByokCustodyProvider, isByokCustodyProvider } from "@sdp/types/custody";
import { isModuleInDeploymentReleaseChannel } from "@/flags/release-channel";
import { resolveDashboardAccess } from "@/lib/dashboard-access";
import { offersCustodyMode } from "@/lib/provider-availability";
import { fetchProjectProviderAvailability } from "@/lib/provider-availability.server";
import { createSdpApiClient, requestMemberRole } from "@/lib/sdp-api";

/**
 * Whether a custody provider's Add connection page opens for this request, and if not, why:
 * `not_found` (no BYOK provider by that id, custody outside this deployment's channel, or a
 * project that may not set it up in `byok` mode), `signed_out` (no organization), or
 * `not_permitted` (a member who cannot manage custody).
 */
export type CustodyConnectionPageGate =
  | { open: true; provider: ByokCustodyProvider }
  | { open: false; reason: "not_found" | "signed_out" | "not_permitted" };

/**
 * The Add connection page's gate, in the page's own order: the static checks first, then the
 * member's role, and only then the project's provider availability, the one API read. The page
 * turns a refusal into its 404 or redirect; a link to the page (Earn's Import wallets from
 * Fireblocks) shows only where it opens.
 *
 * @param provider - The provider id from the URL.
 * @param signal - Aborts the availability read, for a link that must not hold up its page.
 * @returns Open with the provider narrowed, or the reason it does not open.
 * @throws When the role or the availability read fails; a link treats that as closed.
 */
export async function custodyConnectionPageGate(
  provider: string,
  signal?: AbortSignal
): Promise<CustodyConnectionPageGate> {
  // Only a BYOK provider (each has a self-service credential install) has connections to add.
  if (!isByokCustodyProvider(provider) || !isModuleInDeploymentReleaseChannel("custody")) {
    return { open: false, reason: "not_found" };
  }
  const { orgId } = await auth();
  if (!orgId) return { open: false, reason: "signed_out" };
  if (!resolveDashboardAccess(await requestMemberRole()).capabilities.canManageCustody) {
    return { open: false, reason: "not_permitted" };
  }
  const client = await createSdpApiClient();
  if (
    !offersCustodyMode(await fetchProjectProviderAvailability(client, signal), provider, "byok")
  ) {
    return { open: false, reason: "not_found" };
  }
  return { open: true, provider };
}

/** How long a page waits on the gate's availability read before it hides the link. */
const LINK_GATE_TIMEOUT_MS = 3_000;

/**
 * Whether a link to a provider's Add connection page should show: the page's own gate, with a
 * failed or slow read taken as closed, so the link never holds up the page that draws it.
 *
 * @param provider - The custody provider.
 * @returns True only where the page opens.
 */
export async function custodyConnectionPageOpens(provider: string): Promise<boolean> {
  try {
    return (await custodyConnectionPageGate(provider, AbortSignal.timeout(LINK_GATE_TIMEOUT_MS)))
      .open;
  } catch (error) {
    console.error(`Failed to check the ${provider} connection page; its link stays hidden`, error);
    return false;
  }
}
