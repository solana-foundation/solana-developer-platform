"use client";

import { PAYMENT_TRANSFER_STATUSES, type PaymentTransferStatus } from "@sdp/types/payments";
import type {
  UnifiedTransaction,
  UnifiedTransactionKind,
  UnifiedTransactionModule,
  UnifiedTransactionStatus,
} from "@sdp/types/unified-transactions";
import type { StatusTone } from "@sdp/ui/status-text";
import { statusMessageKey } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import { PAYMENT_STATUS_TONE } from "@/app/(session)/dashboard/[projectId]/payments/payments-presentation";
import type { MessageKey } from "@/i18n/messages";
import { useTranslations } from "@/i18n/provider";

const UNIFIED_STATUS_TONE = {
  pending: "attention",
  succeeded: "positive",
  failed: "critical",
  canceled: "neutral",
} as const satisfies Record<UnifiedTransactionStatus, StatusTone>;

export function isPaymentTransferStatus(status: string): status is PaymentTransferStatus {
  return PAYMENT_TRANSFER_STATUSES.some((candidate) => candidate === status);
}

/**
 * A row's status in words and tone. Payments rows keep their own state ("Settling",
 * "Awaiting payment"); other modules read by the ledger's four-way status, since their module
 * states have no copy here.
 */
export function useTransactionStatus() {
  const t = useTranslations();
  return (transaction: UnifiedTransaction): { label: string; tone: StatusTone } =>
    transaction.module === "payments" && isPaymentTransferStatus(transaction.moduleStatus)
      ? {
          label: t(statusMessageKey(transaction.moduleStatus)),
          tone: PAYMENT_STATUS_TONE[transaction.moduleStatus],
        }
      : {
          label: t(`DashboardPayments.transactions.statuses.${transaction.status}` as MessageKey),
          tone: UNIFIED_STATUS_TONE[transaction.status],
        };
}

/**
 * The catalog key that names one of a module's ledger kinds.
 *
 * @param module - The ledger module.
 * @param kind - One of that module's kinds.
 * @returns The kind's message key.
 */
export function kindMessageKey<Module extends UnifiedTransactionModule>(
  module: Module,
  kind: UnifiedTransactionKind<Module>
): MessageKey {
  // SAFETY: the English catalog names every kind of every module's contract
  // (`transactions-copy.unit.test.ts` pins it), so the built key always exists.
  return `DashboardPayments.transactions.kinds.${module}.${kind}` as MessageKey;
}

export function kindLabel(t: ReturnType<typeof useTranslations>, transaction: UnifiedTransaction) {
  return t(kindMessageKey(transaction.module, transaction.kind));
}
