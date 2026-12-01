import {
  UNIFIED_TRANSACTION_MODULE_CONTRACTS,
  UNIFIED_TRANSACTION_STATUSES,
  type UnifiedTransaction,
  type UnifiedTransactionModule,
  type UnifiedTransactionsListResponse,
} from "@sdp/types/unified-transactions";
import { z } from "zod";

const commonFields = {
  id: z.string(),
  moduleId: z.string(),
  status: z.enum(UNIFIED_TRANSACTION_STATUSES),
  organizationId: z.string(),
  projectId: z.string().nullable(),
  custodyWalletId: z.string().nullable(),
  custodyWalletLabel: z.string().nullable(),
  token: z.string().nullable(),
  amount: z.string().nullable(),
  counterpartyId: z.string().nullable(),
  signature: z.string().nullable(),
  createdAt: z.string(),
};

function transactionSchemaFor<
  Module extends UnifiedTransactionModule,
  const Kinds extends readonly string[],
  const Statuses extends readonly string[],
>(module: Module, kinds: Kinds, statuses: Statuses) {
  return z.object({
    ...commonFields,
    module: z.literal(module),
    kind: z.enum(kinds),
    moduleStatus: z.enum(statuses),
  });
}

const { payments, earn, dvp, private_channels, issuance, rings } =
  UNIFIED_TRANSACTION_MODULE_CONTRACTS;

const unifiedTransactionSchema = z.discriminatedUnion("module", [
  transactionSchemaFor("payments", payments.kinds, payments.moduleStatuses),
  transactionSchemaFor("earn", earn.kinds, earn.moduleStatuses),
  transactionSchemaFor("dvp", dvp.kinds, dvp.moduleStatuses),
  transactionSchemaFor("private_channels", private_channels.kinds, private_channels.moduleStatuses),
  transactionSchemaFor("issuance", issuance.kinds, issuance.moduleStatuses),
  transactionSchemaFor("rings", rings.kinds, rings.moduleStatuses),
]) satisfies z.ZodType<UnifiedTransaction>;

export const unifiedTransactionsListResponseSchema = z.object({
  transactions: z.array(unifiedTransactionSchema),
  nextCursor: z.string().nullable(),
}) satisfies z.ZodType<UnifiedTransactionsListResponse>;
