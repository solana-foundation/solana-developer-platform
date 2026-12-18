import { Hono } from "hono";
import { unifiedAuthMiddleware } from "@/middleware/auth";
import { meteredQuota } from "@/middleware/metered-quota";
import { projectContextMiddleware } from "@/middleware/project-context";
import { requireAction } from "@/middleware/require-action";
import { validateQuery } from "@/middleware/validate";
import type { Env } from "@/types/env";
import { listUnifiedTransactions, summarizeUnifiedTransactions } from "./handlers";
import { unifiedTransactionsQuerySchema, unifiedTransactionsSummaryQuerySchema } from "./schemas";

// The list fans out across every module's money table in one view; the quota
// bounds how much of that shared read cost one credential can drive.
const UNIFIED_TRANSACTIONS_QUOTA = {
  name: "unified-transactions",
  actorMax: 60,
  orgMax: 240,
};

export const transactions = new Hono<{ Bindings: Env }>();

transactions.use("*", unifiedAuthMiddleware());
transactions.use("*", projectContextMiddleware());
transactions.get(
  "/",
  requireAction("transactions.read"),
  validateQuery(unifiedTransactionsQuerySchema),
  meteredQuota(UNIFIED_TRANSACTIONS_QUOTA),
  listUnifiedTransactions
);
// One quota for both reads: a summary costs about what a page does.
transactions.get(
  "/summary",
  requireAction("transactions.read"),
  validateQuery(unifiedTransactionsSummaryQuerySchema),
  meteredQuota(UNIFIED_TRANSACTIONS_QUOTA),
  summarizeUnifiedTransactions
);
