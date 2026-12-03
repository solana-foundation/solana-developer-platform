import { EARN_STRATEGY_PARAM } from "@/lib/earn-routes";
import { findPublicSdpApiBaseUrl } from "@/lib/sdp-api-base-url";
import { loadEarnProviderAccess } from "./earn-provider-access.server";
import { EarnWorkspace } from "./earn-workspace";

/** Provider access is organization-scoped and must be resolved per request. */
export const dynamic = "force-dynamic";

/**
 * Earn: one page whose view tabs switch in the browser (`?tab=` is shallow), so the server
 * resolves once what any tab needs.
 *
 * @param props - The route props.
 * @param props.searchParams - The query, carrying the strategy the Integration tab opens on.
 * @returns The Earn workspace.
 */
export default async function EarnPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [query, providerAccess] = await Promise.all([searchParams, loadEarnProviderAccess()]);
  const strategy = query[EARN_STRATEGY_PARAM];
  // The guide's snippet is copied into a partner's codebase, so it names only an address their
  // environment can reach: `SDP_API_BASE_URL` may resolve just inside ours (e.g.
  // `http://sdp-api:8787` in the self-hosted compose).
  const apiBaseUrl = findPublicSdpApiBaseUrl({
    NEXT_PUBLIC_SDP_API_BASE_URL: process.env.NEXT_PUBLIC_SDP_API_BASE_URL,
    NEXT_PUBLIC_API_BASE_URL: process.env.NEXT_PUBLIC_API_BASE_URL,
  });
  return (
    <EarnWorkspace
      apiBaseUrl={apiBaseUrl}
      providerAccess={providerAccess}
      strategyId={typeof strategy === "string" && strategy !== "" ? strategy : undefined}
    />
  );
}
