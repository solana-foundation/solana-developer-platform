import { auth } from "@clerk/nextjs/server";
import type { NextResponse } from "next/server";
import { z } from "zod";
import { BASE58_ADDRESS_PATTERN } from "@/app/(session)/dashboard/[projectId]/markets/base58-address";
import { KAMINO_ALLOCATIONS_MAX_VAULTS } from "@/app/(session)/dashboard/[projectId]/markets/treasury-solutions/kamino-allocations-schema";
import { dashboardJson } from "@/lib/dashboard-response";
import { readVaultsAllocations } from "./kamino-allocations-store";

/** Authenticated compatibility seam for the table-wide composition read.
 * All figures come from SDP discovery's shared database cache. No provider I/O.
 * Requests explicitly name mainnet and at most one page of valid vault addresses.
 */
const allocationsQuerySchema = z.object({
  cluster: z.literal("mainnet-beta"),
  vaults: z
    .string()
    .transform((value) => [...new Set(value.split(","))])
    .pipe(
      z.array(z.string().regex(BASE58_ADDRESS_PATTERN)).min(1).max(KAMINO_ALLOCATIONS_MAX_VAULTS)
    ),
});

function jsonError(status: number, message: string): NextResponse {
  return dashboardJson(
    { error: { message } },
    // Public market data, but per-request: freshness is the cache's job.
    { status }
  );
}

export async function GET(request: Request) {
  const { userId } = await auth();
  if (!userId) {
    return jsonError(401, "Authentication required");
  }

  const params = new URL(request.url).searchParams;
  const query = allocationsQuerySchema.safeParse({
    cluster: params.get("cluster"),
    vaults: params.get("vaults"),
  });
  if (!query.success) {
    return jsonError(
      400,
      query.error.issues.some((issue) => issue.path[0] === "cluster")
        ? "Vault allocations are available for mainnet-beta vaults only"
        : `vaults must list 1 to ${KAMINO_ALLOCATIONS_MAX_VAULTS} Solana public keys`
    );
  }

  try {
    // The body IS the contract, with no envelope around it: `dashboardFetch`
    // hands the parsed JSON straight to the SWR hook, which re-parses it with
    // the same schema module the store parsed upstream with. Upstream and
    // catalogue failures are already folded into the batch as absent vaults.
    const payload = await readVaultsAllocations(query.data.vaults);
    return dashboardJson(payload);
  } catch {
    // The reason is deliberately not surfaced: the dashboard renders the same
    // placeholder for every failure, and raw internals never belong in a
    // dashboard response.
    return jsonError(502, "Vault allocations could not be read");
  }
}
