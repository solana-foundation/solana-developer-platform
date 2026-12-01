import type { UnifiedTransaction } from "@sdp/types/unified-transactions";
import { act, type RenderResult, render } from "@testing-library/react";
import { type ComponentProps, Suspense } from "react";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import type { PaymentTransferDetail } from "@/app/(session)/dashboard/[projectId]/payments/transactions/transaction-detail.data";
import {
  type TransactionsPageResult,
  transactionsApiQuery,
} from "@/app/(session)/dashboard/[projectId]/payments/transactions/transactions-page.data";
import { TransactionsWorkspace } from "@/app/(session)/dashboard/[projectId]/payments/transactions/transactions-workspace";
import { DashboardReadSeeds } from "@/lib/dashboard-read-seed";
import { seedDashboardRead } from "@/lib/seed-dashboard-read";
import { EnglishI18n } from "./i18n";
import { ISSUED_TOKEN_MINT } from "./issued-tokens";
import { DashboardSWRCache } from "./swr";

/** A settled payment to a contact, as `/v1/transactions` lists it. */
export const LEDGER_PAYMENT = {
  id: "xfr_pay",
  module: "payments",
  kind: "pay",
  moduleId: "xfr_pay",
  moduleStatus: "confirmed",
  status: "succeeded",
  organizationId: "org_test",
  projectId: "prj_test",
  custodyWalletId: "cwlt_test",
  custodyWalletLabel: "Treasury",
  token: ISSUED_TOKEN_MINT,
  amount: "12.5",
  counterpartyId: "cpty_test",
  signature: "sig_pay",
  createdAt: "2026-09-15T10:00:00.000Z",
} satisfies Extract<UnifiedTransaction, { module: "payments" }>;

/** Another module's ledger row, with none of a payment's wallet, token or contact. */
export const LEDGER_DVP_LEG = {
  id: "dvp_trade:fund:a",
  module: "dvp",
  kind: "fund",
  moduleId: "dvp_trade",
  moduleStatus: "funded",
  status: "pending",
  organizationId: "org_test",
  projectId: "prj_test",
  custodyWalletId: null,
  custodyWalletLabel: null,
  token: null,
  amount: null,
  counterpartyId: null,
  signature: null,
  createdAt: "2026-09-14T10:00:00.000Z",
} satisfies UnifiedTransaction;

/** The transfer behind {@link LEDGER_PAYMENT}, as `/v1/payments/transfers/:id` returns it. */
export const PAYMENT_TRANSFER = {
  id: "xfr_pay",
  custodyWalletId: "cwlt_test",
  providerWalletId: "wallet_test",
  status: "confirmed",
  signature: "sig_pay",
  type: "transfer",
  rampsMemo: {},
} satisfies PaymentTransferDetail;

/** Mounts the transactions list as its page does, `page` seeding its first read. */
export function renderTransactionsWorkspace(
  props: ComponentProps<typeof TransactionsWorkspace>,
  page: TransactionsPageResult
): Promise<RenderResult> {
  const query = transactionsApiQuery(props.initialFilters);
  const seed = seedDashboardRead(
    paymentsQueryKeys.transactions({ query }),
    Promise.resolve({ query, page })
  );
  return act(async () =>
    render(
      <DashboardSWRCache>
        <EnglishI18n>
          <DashboardReadSeeds seeds={[seed]}>
            <Suspense fallback={null}>
              <TransactionsWorkspace {...props} />
            </Suspense>
          </DashboardReadSeeds>
        </EnglishI18n>
      </DashboardSWRCache>
    )
  );
}
