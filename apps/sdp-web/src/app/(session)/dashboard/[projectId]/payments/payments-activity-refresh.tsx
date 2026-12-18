"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { PaymentsTransactionsPageSkeleton } from "./payments-route-skeletons";

/**
 * Payments' Activity tab opened by a tab switch, which only changes the URL: the page reads
 * again for it, so the server renders the tab's ledger with the URL's filters.
 */
export function PaymentsActivityRefresh() {
  const router = useRouter();
  useEffect(() => router.refresh(), [router]);
  return <PaymentsTransactionsPageSkeleton />;
}
