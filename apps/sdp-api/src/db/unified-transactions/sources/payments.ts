import { PAYMENT_TRANSACTION_KIND_SQL } from "@/db/repositories/payments.kind";
import type { UnifiedTransactionSource } from "./types";

/**
 * What the API revision before 0319 lists each newer Payments kind as (`ledgerKind`): a send
 * signed outside SDP as `pay`, a move between the project's wallets as `deposit`.
 */
const KIND_FOR_PREVIOUS_REVISION = `CASE k.ledger_kind
    WHEN 'external_send' THEN 'pay'
    WHEN 'internal_transfer' THEN 'deposit'
    ELSE k.ledger_kind
  END`;

export const paymentsUnifiedTransactionSource = {
  ledgerKind: true,
  sql: () => `SELECT
  pt.id,
  pt.id AS module_id,
  ${KIND_FOR_PREVIOUS_REVISION} AS kind,
  k.ledger_kind,
  pt.status AS module_status,
  pt.organization_id,
  pt.project_id,
  pt.custody_wallet_id,
  pt.token,
  pt.amount,
  pt.counterparty_id,
  pt.signature,
  pt.created_at
FROM payment_transfers pt
CROSS JOIN LATERAL (SELECT ${PAYMENT_TRANSACTION_KIND_SQL} AS ledger_kind) k`,
} as const satisfies UnifiedTransactionSource;
