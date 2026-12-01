import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { withDashboardPageTrace } from "@/lib/dashboard-page-trace";
import { DashboardReadSeeds } from "@/lib/dashboard-read-seed";
import { seedDashboardRead } from "@/lib/seed-dashboard-read";
import { readCounterpartyDirectory } from "./counterparty-page.data";
import { CounterpartyWorkspace } from "./counterparty-workspace";

export const dynamic = "force-dynamic";

/** The Contact list. The browser owns its read; the page only seeds it, unawaited. */
export default async function CounterpartyPage() {
  const { orgId } = await auth();
  if (!orgId) {
    redirect("/dashboard");
  }

  return withDashboardPageTrace("dashboard.counterparty.page", async ({ apiClient }) => {
    // Started last and never awaited: nothing after it can fail or wait, so the list reading
    // the key is always there to see how it ends.
    const directoryRead = readCounterpartyDirectory(apiClient.request);
    return (
      <DashboardReadSeeds
        seeds={[seedDashboardRead(paymentsQueryKeys.counterpartyDirectory(), directoryRead)]}
      >
        <CounterpartyWorkspace />
      </DashboardReadSeeds>
    );
  });
}
