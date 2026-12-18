/** Activity: the ledger across every module the dashboard shows. */
export const ACTIVITY_HREF = "/dashboard/activity";

/** The ledger's CSV export, an API path that takes the list's filters as its query. */
export const TRANSACTIONS_EXPORT_HREF = "/api/dashboard/payments/transactions/export";

/** Where the Transactions list lived; its links redirect to Payments' Activity tab. */
export const LEGACY_PAYMENT_TRANSACTIONS_HREF = "/dashboard/payments/transactions";

/** Payments' Activity tab: the ledger's Payments rows. */
export const PAYMENTS_ACTIVITY_HREF = "/dashboard/payments?tab=activity";

/**
 * Activity narrowed by the ledger's filters, as a list's "View all activity" opens it.
 *
 * @param filters - Ledger filters (`module`, `custodyWalletId`, `token`, `counterpartyId`, …).
 * @returns The Activity href.
 */
export function activityHref(filters: Readonly<Record<string, string>> = {}): string {
  const query = new URLSearchParams(filters).toString();
  return query ? `${ACTIVITY_HREF}?${query}` : ACTIVITY_HREF;
}

/**
 * Payments' Activity tab narrowed by the ledger's filters.
 *
 * @param filters - Ledger filters other than `module`, which the tab fixes.
 * @returns The tab's href.
 */
export function paymentsActivityHref(filters: Readonly<Record<string, string>> = {}): string {
  const query = new URLSearchParams(filters).toString();
  return query ? `${PAYMENTS_ACTIVITY_HREF}&${query}` : PAYMENTS_ACTIVITY_HREF;
}

/** One transaction's page, by its ledger id (a payment's is its transfer id). */
export function transactionHref(transactionId: string): string {
  return `${ACTIVITY_HREF}/${encodeURIComponent(transactionId)}`;
}

/** The Recurring payments list. */
export const PAYMENT_RECURRING_HREF = "/dashboard/payments/recurring";

/** The Requests list. */
export const PAYMENT_REQUESTS_HREF = "/dashboard/payments/requests";

/** One payment request's page. */
export function paymentRequestHref(requestId: string): string {
  return `${PAYMENT_REQUESTS_HREF}/${encodeURIComponent(requestId)}`;
}

/** The new-request page, which the list's "New" and its empty state lead to. */
export const PAYMENT_REQUEST_NEW_HREF = "/dashboard/payments/requests/new";
