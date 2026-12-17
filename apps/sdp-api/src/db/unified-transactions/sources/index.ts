import type { UnifiedTransactionModule } from "@sdp/types/unified-transactions";
import { dvpUnifiedTransactionSource } from "./dvp";
import { earnUnifiedTransactionSource } from "./earn";
import { issuanceUnifiedTransactionSource } from "./issuance";
import { paymentsUnifiedTransactionSource } from "./payments";
import type { UnifiedTransactionSource } from "./types";

export const UNIFIED_TRANSACTION_SOURCES = {
  payments: paymentsUnifiedTransactionSource,
  earn: earnUnifiedTransactionSource,
  dvp: dvpUnifiedTransactionSource,
  issuance: issuanceUnifiedTransactionSource,
} as const satisfies Record<UnifiedTransactionModule, UnifiedTransactionSource>;
