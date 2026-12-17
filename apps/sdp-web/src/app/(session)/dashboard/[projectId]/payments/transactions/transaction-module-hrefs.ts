import type { UnifiedTransactionModule } from "@sdp/types/unified-transactions";
import { earnMovementHref } from "@/lib/earn-routes";
import { transactionHref } from "@/lib/payments-routes";

export const TRANSACTION_MODULE_HREFS = {
  payments: transactionHref,
  earn: earnMovementHref,
  dvp: (id) => `/dashboard/markets/dvp/${encodeURIComponent(id)}`,
  issuance: (id) => `/dashboard/issuance?transaction=${encodeURIComponent(id)}`,
} as const satisfies Record<UnifiedTransactionModule, (id: string) => string>;

/** Dashboard detail route for a custody wallet. */
export function walletHref(custodyWalletId: string): string {
  return `/dashboard/wallets/${encodeURIComponent(custodyWalletId)}`;
}
