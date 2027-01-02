import type { EarnPositionsResponse } from "@sdp/types/earn-core";

/**
 * The last page of a positions read, complete as the API sends it: the dashboard refuses a page
 * that is missing a field.
 *
 * @param positions - The positions it lists.
 * @param changes - The fields a test sets, such as a cursor, the summary or a read context.
 * @returns The page.
 */
export function testPositionsPage(
  positions: EarnPositionsResponse["positions"],
  changes: Partial<EarnPositionsResponse> = {}
): EarnPositionsResponse {
  return {
    positions,
    hasMore: false,
    nextCursor: null,
    coverage: "sdp_tracked_positions",
    ...changes,
  };
}
