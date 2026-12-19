import type { PaymentTransactionKind } from "@sdp/types/unified-transactions";
import type { PaymentTransferDirection } from "./payments.repository";

/**
 * A payment row's kind. Recorded movements (observed, signed outside SDP; ADR 0015) are
 * `internal_transfer` when they moved between two wallets of the project, whatever their status
 * now (recorded inbound by the receiving wallet, or outbound by the sender when the receiver's
 * sync would not record it), `external_send` when they left for an address outside it, and
 * `deposit` otherwise.
 */
export const PAYMENT_TRANSACTION_KIND_SQL = `CASE
  WHEN pt.type = 'onramp' THEN 'onramp'
  WHEN pt.type = 'offramp' THEN 'offramp'
  WHEN pt.type = 'transfer_batch' THEN 'batch_pay'
  WHEN pt.type = 'transfer_confidential' THEN 'confidential_pay'
  WHEN EXISTS (SELECT 1 FROM payment_subscription_collection_attempts psca WHERE psca.transfer_id = pt.id) THEN 'recurring_pay'
  WHEN EXISTS (SELECT 1 FROM payment_requests pr WHERE pr.fulfilled_by_transfer_id = pt.id) THEN 'request_deposit'
  WHEN pt.observed_at IS NOT NULL AND pt.direction = 'inbound' AND EXISTS (
    SELECT 1 FROM custody_wallets cw
     WHERE cw.organization_id = pt.organization_id AND cw.project_id = pt.project_id
       AND cw.public_key = pt.source_address) THEN 'internal_transfer'
  WHEN pt.observed_at IS NOT NULL AND pt.direction = 'outbound' AND EXISTS (
    SELECT 1 FROM custody_wallets cw
     WHERE cw.organization_id = pt.organization_id AND cw.project_id = pt.project_id
       AND cw.public_key = pt.destination_address) THEN 'internal_transfer'
  WHEN pt.observed_at IS NOT NULL AND pt.direction = 'outbound' THEN 'external_send'
  WHEN pt.direction = 'inbound' THEN 'deposit'
  ELSE 'pay'
END`;

export function observedTransferKind(direction: PaymentTransferDirection): PaymentTransactionKind {
  return direction === "inbound" ? "deposit" : "pay";
}
