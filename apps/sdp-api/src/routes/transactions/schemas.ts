import {
  UNIFIED_TRANSACTION_MODULE_CONTRACTS,
  UNIFIED_TRANSACTION_MODULES,
  UNIFIED_TRANSACTION_STATUSES,
} from "@sdp/types/unified-transactions";
import { z } from "zod";

export const unifiedTransactionsQuerySchema = z
  .object({
    module: z.enum(UNIFIED_TRANSACTION_MODULES).optional(),
    kind: z.string().optional(),
    status: z.enum(UNIFIED_TRANSACTION_STATUSES).optional(),
    custodyWalletId: z.string().max(128).optional(),
    counterpartyId: z.string().max(128).optional(),
    token: z.string().max(128).optional(),
    search: z
      .string()
      .trim()
      .min(3)
      .max(200)
      .describe(
        "Prefix match against transaction id, module id, or signature — not a substring search."
      )
      .optional(),
    createdAtFrom: z.string().datetime().optional(),
    createdAtTo: z.string().datetime().optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .superRefine((query, context) => {
    if (query.kind === undefined) return;
    if (query.module === undefined) {
      context.addIssue({ code: "custom", message: "kind requires module", path: ["kind"] });
      return;
    }
    const kinds: readonly string[] = UNIFIED_TRANSACTION_MODULE_CONTRACTS[query.module].kinds;
    if (!kinds.includes(query.kind)) {
      context.addIssue({ code: "custom", message: "kind is not valid for module", path: ["kind"] });
    }
  });

export type UnifiedTransactionsQuery = z.infer<typeof unifiedTransactionsQuerySchema>;
