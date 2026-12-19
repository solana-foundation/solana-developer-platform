import type { UnifiedTransactionStatus } from "@sdp/types/unified-transactions";

export interface UnifiedTransactionSourceHelpers {
  moduleStatusesOf(status: UnifiedTransactionStatus): readonly string[];
}

export interface UnifiedTransactionSource {
  sql(helpers: UnifiedTransactionSourceHelpers): string;
  /**
   * The source selects `ledger_kind` beside `kind`: a kind newer than the previous API revision
   * parses goes in `ledger_kind`, and `kind` keeps the one that revision knows, so a view
   * replaced while it still serves (or after a rollback to it) lists every row. Without it,
   * `ledger_kind` is `kind`.
   */
  ledgerKind?: true;
}
