import type { CustomerTotals } from "@sdp/types/earn-core";
import { OPERATION_NETWORK_FEE_KIND } from "@sdp/types/operations";
import { Hono } from "hono";
import { getDb } from "@/db/client";
import {
  type CustomerNetworkFeeTotals,
  type CustomerSettlementTotals,
  sumCustomerNetworkFees,
  sumCustomerSettlements,
} from "@/db/repositories/earn-customer-totals.repository";
import { forbidden } from "@/lib/errors";
import { success } from "@/lib/response";
import { requireAction } from "@/middleware/require-action";
import { type ValidatedContext, validateQuery } from "@/middleware/validate";
import { earnOperationActor } from "@/routes/earn/core/prepare";
import type { Env } from "@/types/env";
import { customerTotalsQuerySchema } from "./schemas";

function customerTotals(
  settlements: CustomerSettlementTotals[],
  fees: CustomerNetworkFeeTotals[]
): CustomerTotals {
  const sol = (
    basis: CustomerNetworkFeeTotals["basis"],
    payer: keyof typeof OPERATION_NETWORK_FEE_KIND
  ) =>
    fees.find((fee) => fee.basis === basis && fee.kind === OPERATION_NETWORK_FEE_KIND[payer])
      ?.sol ?? "0";
  const paidBy = (payer: keyof typeof OPERATION_NETWORK_FEE_KIND) => ({
    actual: sol("actual", payer),
    quoted: sol("quoted", payer),
  });
  const transactions = (basis: CustomerNetworkFeeTotals["basis"]) =>
    fees.reduce((sum, fee) => (fee.basis === basis ? sum + fee.transaction_count : sum), 0);
  return {
    totalsByToken: settlements.map((row) => ({
      tokenMint: row.token_mint,
      deposits: row.deposits,
      withdrawals: row.withdrawals,
    })),
    networkFees: {
      wallet: paidBy("wallet"),
      partner: paidBy("partner"),
      sponsored: paidBy("sponsored"),
    },
    coverage: {
      unknownAmountCount: settlements.reduce((sum, row) => sum + row.unvalued_count, 0),
      quotedFeeCount: transactions("quoted"),
      unknownFeeCount: transactions("unknown"),
      undatedFeeCount: transactions("undated"),
    },
  };
}

/** Database only: changing the dates never reads the chain or the positions summary. */
async function getCustomerTotals(c: ValidatedContext<{ query: typeof customerTotalsQuerySchema }>) {
  const actor = earnOperationActor(c);
  if (actor.auth.authType !== "clerk") throw forbidden("Dashboard session required");
  const period = c.req.valid("query");
  const db = getDb(c.env);
  const [settlements, fees] = await Promise.all([
    sumCustomerSettlements(db, actor, period),
    sumCustomerNetworkFees(db, actor, period),
  ]);
  return success(c, customerTotals(settlements, fees));
}

export const customerTotalsRoutes = new Hono<{ Bindings: Env }>();
customerTotalsRoutes.get(
  "/",
  requireAction("earn.read"),
  validateQuery(customerTotalsQuerySchema),
  getCustomerTotals
);
