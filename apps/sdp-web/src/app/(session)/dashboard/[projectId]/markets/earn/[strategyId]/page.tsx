import { loadEarnProviderAccess } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-provider-access.server";
import { EarnStrategyRecord } from "@/app/(session)/dashboard/[projectId]/markets/earn/strategy-record/strategy-record-view";
import { custodyConnectionPageOpens } from "@/lib/custody-connection-page.server";

/** Provider access is organization-scoped and must be resolved per request. */
export const dynamic = "force-dynamic";

/** A strategy id as the URL carries it; a malformed escape is taken as written. */
function decodeStrategyId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * One Earn strategy's record page. The strategy comes from the shelves the Strategies tab
 * shares, so the page reads nothing on the server but provider access and whether the deposit
 * dialog may link the Fireblocks connection page.
 */
export default async function EarnStrategyRecordPage({
  params,
}: {
  params: Promise<{ strategyId: string }>;
}) {
  const [{ strategyId }, providerAccess, canImportFireblocks] = await Promise.all([
    params,
    loadEarnProviderAccess(),
    custodyConnectionPageOpens("fireblocks"),
  ]);
  return (
    <EarnStrategyRecord
      canImportFireblocks={canImportFireblocks}
      providerAccess={providerAccess}
      strategyId={decodeStrategyId(strategyId)}
    />
  );
}
