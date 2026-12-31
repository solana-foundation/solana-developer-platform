import { EarnStrategyRecord } from "@/app/(session)/dashboard/[projectId]/markets/earn/strategy-record/strategy-record-view";
import { custodyConnectionPageOpens } from "@/lib/custody-connection-page.server";

/** The Fireblocks gate is member-scoped and must be resolved per request. */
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
 * shares, so the page reads nothing on the server but whether a deposit may link the Fireblocks
 * connection page. It never waits for that answer: a withdrawal opens here too.
 */
export default async function EarnStrategyRecordPage({
  params,
}: {
  params: Promise<{ strategyId: string }>;
}) {
  const { strategyId } = await params;
  return (
    <EarnStrategyRecord
      canImportFireblocksPromise={custodyConnectionPageOpens("fireblocks")}
      strategyId={decodeStrategyId(strategyId)}
    />
  );
}
