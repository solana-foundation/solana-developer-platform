"use client";

import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { parseTransactionFilters } from "@/app/(session)/dashboard/[projectId]/activity/transactions-query";
import { TransactionsWorkspace } from "@/app/(session)/dashboard/[projectId]/activity/transactions-workspace";
import type { TransactionsWorkspaceOptions } from "@/app/(session)/dashboard/[projectId]/activity/transactions-workspace-options";

/**
 * Payments' Activity tab: the ledger's Payments rows, filtered from the URL and read here, so a
 * switch to the tab (which only changes the URL) reads the list and nothing else.
 */
export function PaymentsActivityPanel({ options }: { options: TransactionsWorkspaceOptions }) {
  const searchParams = useSearchParams();
  // The module is fixed before parsing, so a kind the URL names (View all batches) is read as
  // a Payments kind, and another module's kind is dropped. Payments has no
  // customer scope picker, so a copied Customers URL must not hide every payment.
  const [initialFilters] = useState(() => {
    const filters = parseTransactionFilters(
      { ...Object.fromEntries(searchParams), module: "payments" },
      options.modules
    );
    return filters.scope === "customers"
      ? { ...filters, scope: undefined, cursor: undefined, cursors: [] }
      : filters;
  });
  return (
    <TransactionsWorkspace initialFilters={initialFilters} lockedModule="payments" {...options} />
  );
}
