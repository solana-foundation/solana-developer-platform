import { fetchTransactionsPage } from "./transactions-page.data";
import { parseTransactionFilters } from "./transactions-query";
import { TransactionsWorkspace } from "./transactions-workspace";
import { readTransactionsWorkspaceOptions } from "./transactions-workspace-options";

/** Activity: the ledger's workspace across every module, read on the server from the URL. */
export async function TransactionsWorkspaceData({
  params,
}: {
  params: Record<string, string | string[] | undefined>;
}) {
  const { apiClient, ...options } = await readTransactionsWorkspaceOptions();
  const filters = parseTransactionFilters(params, options.modules);
  const result = await fetchTransactionsPage(apiClient, filters);
  return <TransactionsWorkspace initialFilters={filters} initialResult={result} {...options} />;
}
