"use client";

import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { parseTransactionFilters } from "@/app/(session)/dashboard/[projectId]/activity/transactions-query";
import { TransactionsWorkspace } from "@/app/(session)/dashboard/[projectId]/activity/transactions-workspace";
import type { TransactionsWorkspaceOptions } from "@/app/(session)/dashboard/[projectId]/activity/transactions-workspace-data";

/**
 * Payments' Activity tab: the ledger's Payments rows, filtered from the URL and read here, so a
 * switch to the tab (which only changes the URL) reads the list and nothing else.
 */
export function PaymentsActivityPanel({ options }: { options: TransactionsWorkspaceOptions }) {
  const searchParams = useSearchParams();
  const [initialFilters] = useState(() => ({
    ...parseTransactionFilters(Object.fromEntries(searchParams), options.modules),
    module: "payments" as const,
  }));
  return (
    <TransactionsWorkspace initialFilters={initialFilters} lockedModule="payments" {...options} />
  );
}
