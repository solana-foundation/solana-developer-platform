import { readTransactionsWorkspaceOptions } from "@/app/(session)/dashboard/[projectId]/activity/transactions-workspace-options";
import { PaymentsActivityPanel } from "./payments-activity-panel";

/** The filter options Payments' Activity tab offers, read on the server; its rows load on the tab. */
export async function PaymentsActivityOptions() {
  const { apiClient: _apiClient, ...options } = await readTransactionsWorkspaceOptions("payments");
  return <PaymentsActivityPanel options={options} />;
}
