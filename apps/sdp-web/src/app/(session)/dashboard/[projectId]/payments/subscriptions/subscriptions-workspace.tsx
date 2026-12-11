"use client";

import {
  PAYMENT_SUBSCRIPTION_STATUSES,
  type PaymentSubscription,
  type PaymentSubscriptionPlan,
  type PaymentSubscriptionStatus,
  type PaymentsDashboardWallet,
} from "@sdp/types/payments";
import { ArrowPagination } from "@sdp/ui/arrow-pagination";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { FilterMenu, FilterMenuOptions } from "@sdp/ui/filter-menu";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { ListToolbar } from "@sdp/ui/list-toolbar";
import { StatusText } from "@sdp/ui/status-text";
import { TableCell } from "@sdp/ui/table";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Fragment, useState, useTransition } from "react";
import { toast } from "sonner";
import { z } from "zod";
import { shortenAddress } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import type { PaymentsIssuedTokenSymbol } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import {
  PAYMENTS_TABLE_CELL,
  PAYMENTS_TABLE_HEAD,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-table";
import { refreshIfOutcomeUnknown } from "@/app/(session)/dashboard/[projectId]/payments/recurring/recurring-payment-detail-state";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { RecordBlock, RecordStack } from "@/components/refresh-record";
import { useCanWrite } from "@/contexts/dashboard-workspace-context";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { formatDate } from "@/lib/date-format";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { SubscriptionPlanCreateForm } from "./subscription-plan-create-form";
import {
  activateSubscriptionPlan,
  archiveSubscriptionPlan,
  type SubscriptionCounterpartyAccountView,
  type SubscriptionsListState,
  subscriptionPlanActions,
  subscriptionPlanDestinationView,
} from "./subscriptions.data";
import { ConfirmPanel } from "./subscriptions-shared";
import {
  PLAN_STATUS_KEYS,
  PLAN_STATUS_TONES,
  SUBSCRIPTION_STATUS_KEYS,
  SUBSCRIPTION_STATUS_TONES,
  SUBSCRIPTIONS_HREF,
  subscriptionHref,
  subscriptionPlanTerms,
  subscriptionTokenLabel,
} from "./subscriptions-shared.utils";

type PlanAction = "activate" | "archive";

interface SubscriptionsWorkspaceProps {
  plans: PaymentSubscriptionPlan[];
  plansError?: string;
  subscriptions: PaymentSubscription[];
  subscriptionsTotal: number;
  subscriptionsError?: string;
  listState: SubscriptionsListState;
  wallets: PaymentsDashboardWallet[];
  accounts: SubscriptionCounterpartyAccountView[];
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
  issuedTokenSymbolsByMint: Record<string, string>;
  lookupError?: string;
}

function LoadError({ title, error }: { title: string; error: string }) {
  return (
    <div
      role="alert"
      className="rounded-card border border-error-border bg-error-bg p-4 text-body text-error"
    >
      <p className="font-medium">{title}</p>
      <p className="mt-1">{error}</p>
    </div>
  );
}

/** Writes the subscriptions list's page and status filter to the URL the server loads from. */
function useSubscriptionsListParams() {
  const router = useRouter();
  const projectHref = useProjectHref();
  const [isPending, startTransition] = useTransition();
  const apply = (updates: { page?: number; status?: PaymentSubscriptionStatus | null }) => {
    const params = new URLSearchParams(window.location.search);
    if (updates.page !== undefined) {
      if (updates.page === 1) params.delete("page");
      else params.set("page", String(updates.page));
    }
    if (updates.status !== undefined) {
      params.delete("page");
      if (updates.status === null) params.delete("status");
      else params.set("status", updates.status);
    }
    const search = params.toString();
    startTransition(() =>
      router.replace(projectHref(`${SUBSCRIPTIONS_HREF}${search ? `?${search}` : ""}`), {
        scroll: false,
      })
    );
  };
  return { apply, isPending };
}

/**
 * The plans, each with the action its state allows: Activate puts a draft on chain, Archive
 * stops new subscriptions and collections after asking first.
 */
function PlansTable({
  plans,
  wallets,
  accounts,
  issuedTokensByMint,
  held,
  onPendingChange,
}: {
  plans: PaymentSubscriptionPlan[];
  wallets: PaymentsDashboardWallet[];
  accounts: SubscriptionCounterpartyAccountView[];
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
  /** Another request on the page is in flight, so no plan action starts. */
  held: boolean;
  /** Reports an activate or archive in flight, so the page holds its other controls. */
  onPendingChange: (pending: boolean) => void;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const router = useRouter();
  const canWrite = useCanWrite();
  const [pending, setPending] = useState<{ planId: string; action: PlanAction } | null>(null);
  const [confirmingArchive, setConfirmingArchive] = useState<string | null>(null);

  const run = async (plan: PaymentSubscriptionPlan, action: PlanAction) => {
    setPending({ planId: plan.id, action });
    onPendingChange(true);
    try {
      if (action === "activate") {
        await activateSubscriptionPlan(plan.id, t);
        toast.success(t("DashboardPayments.subscriptions.planActivated"), {
          position: "bottom-right",
        });
      } else {
        await archiveSubscriptionPlan(plan.id, t);
        toast.success(t("DashboardPayments.subscriptions.planArchived"), {
          position: "bottom-right",
        });
      }
      router.refresh();
    } catch (cause) {
      if (action === "activate") {
        // A failed activation can still have moved the plan (sent but not yet read back, or
        // claimed by another activation), so the table rereads it either way.
        router.refresh();
      } else {
        refreshIfOutcomeUnknown(cause, () => router.refresh());
      }
      toast.error(
        action === "activate"
          ? t("DashboardPayments.subscriptions.activateFailed")
          : t("DashboardPayments.subscriptions.archiveFailed"),
        {
          description: cause instanceof Error ? cause.message : undefined,
          position: "bottom-right",
        }
      );
    } finally {
      setPending(null);
      onPendingChange(false);
      setConfirmingArchive(null);
    }
  };

  return (
    <div className="overflow-x-auto">
      <Table
        className="min-w-[47.5rem] table-fixed rounded-none border-0 [&_td:first-child]:ps-0 [&_td:last-child]:pe-0 [&_th:first-child]:ps-0 [&_th:last-child]:pe-0"
        data-subscription-plans-table
      >
        <TableHeader>
          <TableRow className="[&>th]:border-border-default">
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "w-[14%]")}>
              {t("DashboardPayments.status")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "w-[28%]")}>
              {t("DashboardPayments.subscriptions.plan")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "w-[24%]")}>
              {t("DashboardPayments.subscriptions.paysInto")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "w-[14%]")}>
              {t("DashboardPayments.subscriptions.activated")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "w-[20%] text-right")}>
              <span className="sr-only">{t("DashboardPayments.subscriptions.actions")}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {plans.map((plan) => {
            const destination = subscriptionPlanDestinationView(plan, wallets, accounts);
            const actions = subscriptionPlanActions(plan);
            const busy = pending?.planId === plan.id;
            return (
              <Fragment key={plan.id}>
                <TableRow className="[--table-cell-padding-y:--spacing(2.5)] [&>td]:align-top">
                  <TableCell className={cn(PAYMENTS_TABLE_CELL, "whitespace-nowrap")}>
                    <StatusText tone={PLAN_STATUS_TONES[plan.status]}>
                      {t(PLAN_STATUS_KEYS[plan.status])}
                    </StatusText>
                  </TableCell>
                  <TableCell className={cn(PAYMENTS_TABLE_CELL, "truncate text-primary")}>
                    {subscriptionPlanTerms(
                      plan,
                      subscriptionTokenLabel(plan.token, issuedTokensByMint, wallets),
                      locale,
                      t
                    )}
                  </TableCell>
                  <TableCell className={cn(PAYMENTS_TABLE_CELL, "truncate text-secondary")}>
                    {destination.kind === "none" ? (
                      <span className="text-tertiary">
                        {t("DashboardPayments.subscriptions.noDestination")}
                      </span>
                    ) : (
                      <span title={destination.address ?? undefined}>{destination.label}</span>
                    )}
                  </TableCell>
                  <TableCell
                    className={cn(
                      PAYMENTS_TABLE_CELL,
                      "whitespace-nowrap tabular-nums",
                      plan.activatedAt ? "text-primary" : "text-tertiary"
                    )}
                  >
                    {plan.activatedAt
                      ? formatDate(locale, timeZone, plan.activatedAt)
                      : t("DashboardPayments.subscriptions.notActivated")}
                  </TableCell>
                  <TableCell className={cn(PAYMENTS_TABLE_CELL, "text-right")}>
                    {canWrite ? (
                      <span className="inline-flex flex-wrap justify-end gap-2">
                        {actions.activate ? (
                          <Button
                            type="button"
                            size="sm"
                            disabled={held || (pending !== null && !busy)}
                            loading={busy && pending?.action === "activate"}
                            onClick={() => void run(plan, "activate")}
                          >
                            {t("DashboardPayments.subscriptions.activate")}
                          </Button>
                        ) : null}
                        {actions.archive ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={held || pending !== null}
                            aria-expanded={confirmingArchive === plan.id}
                            onClick={() =>
                              setConfirmingArchive((open) => (open === plan.id ? null : plan.id))
                            }
                          >
                            {t("DashboardPayments.subscriptions.archive")}
                          </Button>
                        ) : null}
                      </span>
                    ) : null}
                  </TableCell>
                </TableRow>
                {confirmingArchive === plan.id ? (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={5} className="ps-0 pe-0">
                      <ConfirmPanel
                        head={t("DashboardPayments.subscriptions.archiveConfirmHead")}
                        body={t("DashboardPayments.subscriptions.archiveConfirmBody")}
                        confirmLabel={t("DashboardPayments.subscriptions.archivePlan")}
                        busy={busy && pending?.action === "archive"}
                        held={pending !== null}
                        onKeep={() => setConfirmingArchive(null)}
                        onConfirm={() => void run(plan, "archive")}
                      />
                    </TableCell>
                  </TableRow>
                ) : null}
              </Fragment>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

function SubscriptionsTable({
  subscriptions,
  planById,
  wallets,
  issuedTokensByMint,
}: {
  subscriptions: PaymentSubscription[];
  planById: Map<string, PaymentSubscriptionPlan>;
  wallets: PaymentsDashboardWallet[];
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const router = useRouter();
  const projectHref = useProjectHref();
  return (
    <div className="overflow-x-auto">
      <Table
        className="min-w-[47.5rem] table-fixed rounded-none border-0 [&_td:first-child]:ps-0 [&_td:last-child]:pe-0 [&_th:first-child]:ps-0 [&_th:last-child]:pe-0"
        data-subscriptions-table
      >
        <TableHeader>
          <TableRow className="[&>th]:border-border-default">
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "w-[16%]")}>
              {t("DashboardPayments.status")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "w-[28%]")}>
              {t("DashboardPayments.subscriptions.subscriber")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "w-[34%]")}>
              {t("DashboardPayments.subscriptions.plan")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "w-[22%]")}>
              {t("DashboardPayments.subscriptions.nextCollection")}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {subscriptions.map((subscription) => {
            const href = projectHref(subscriptionHref(subscription.id));
            const plan = planById.get(subscription.planId);
            return (
              <TableRow
                key={subscription.id}
                className="cursor-pointer [--table-cell-padding-y:--spacing(2.5)] [&>td]:align-top"
                onClick={() => router.push(href)}
              >
                <TableCell className={cn(PAYMENTS_TABLE_CELL, "whitespace-nowrap")}>
                  <StatusText tone={SUBSCRIPTION_STATUS_TONES[subscription.status]}>
                    {t(SUBSCRIPTION_STATUS_KEYS[subscription.status])}
                  </StatusText>
                </TableCell>
                <TableCell className={PAYMENTS_TABLE_CELL}>
                  <Link
                    href={href}
                    title={subscription.subscriberAddress}
                    className="block truncate text-primary focus-visible:underline focus-visible:outline-none"
                    onClick={(event) => event.stopPropagation()}
                  >
                    {shortenAddress(subscription.subscriberAddress)}
                  </Link>
                </TableCell>
                <TableCell className={cn(PAYMENTS_TABLE_CELL, "truncate text-secondary")}>
                  {plan
                    ? subscriptionPlanTerms(
                        plan,
                        subscriptionTokenLabel(plan.token, issuedTokensByMint, wallets),
                        locale,
                        t
                      )
                    : t("DashboardPayments.subscriptions.planUnavailable")}
                </TableCell>
                <TableCell
                  className={cn(
                    PAYMENTS_TABLE_CELL,
                    "whitespace-nowrap tabular-nums",
                    subscription.nextCollectionDueAt ? "text-primary" : "text-tertiary"
                  )}
                >
                  {subscription.nextCollectionDueAt
                    ? formatDate(locale, timeZone, subscription.nextCollectionDueAt)
                    : t("DashboardPayments.subscriptions.nothingDue")}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

function SubscriptionsToolbar({
  status,
  onStatusChange,
  disabled,
}: {
  status: PaymentSubscriptionStatus | null;
  onStatusChange: (status: PaymentSubscriptionStatus | null) => void;
  disabled: boolean;
}) {
  const t = useTranslations();
  const label = (value: PaymentSubscriptionStatus) => t(SUBSCRIPTION_STATUS_KEYS[value]);
  return (
    <ListToolbar
      filters={
        <FilterMenu
          disabled={disabled}
          label={t("Shared.SharedComponents.filter")}
          searchPlaceholder={t("Shared.SharedComponents.filterBy")}
          sections={[
            {
              id: "status",
              label: t("DashboardPayments.status"),
              value: status === null ? undefined : label(status),
              content: (
                <FilterMenuOptions
                  value={status ?? undefined}
                  anyLabel={t("DashboardPayments.subscriptions.allStatuses")}
                  options={PAYMENT_SUBSCRIPTION_STATUSES.map((option) => ({
                    value: option,
                    label: label(option),
                  }))}
                  onChange={(value) => {
                    const parsed = z.enum(PAYMENT_SUBSCRIPTION_STATUSES).safeParse(value);
                    onStatusChange(parsed.success ? parsed.data : null);
                  }}
                />
              ),
            },
          ]}
        />
      }
    />
  );
}

/** The plans under the block's heading: their load error, an empty state, or the table. */
function PlansBody({
  plans,
  plansError,
  ...table
}: Omit<Parameters<typeof PlansTable>[0], "plans"> & {
  plans: PaymentSubscriptionPlan[];
  plansError?: string;
}) {
  const t = useTranslations();
  if (plansError) {
    return (
      <LoadError
        title={t("DashboardPayments.subscriptions.unableToLoadPlans")}
        error={plansError}
      />
    );
  }
  if (plans.length === 0) {
    return (
      <ListEmptyState
        message={t("DashboardPayments.subscriptions.noPlansTitle")}
        description={t("DashboardPayments.subscriptions.noPlansBody")}
      />
    );
  }
  return <PlansTable plans={plans} {...table} />;
}

/** The plans block: New plan opens the create form above the plans, their error, or none yet. */
function PlansBlock({
  plans,
  plansError,
  wallets,
  accounts,
  issuedTokensByMint,
  issuedTokenSymbolsByMint,
  createPending,
  onCreatePendingChange,
  planPending,
  onPlanPendingChange,
}: Pick<
  SubscriptionsWorkspaceProps,
  | "plans"
  | "plansError"
  | "wallets"
  | "accounts"
  | "issuedTokensByMint"
  | "issuedTokenSymbolsByMint"
> & {
  createPending: boolean;
  onCreatePendingChange: (pending: boolean) => void;
  planPending: boolean;
  onPlanPendingChange: (pending: boolean) => void;
}) {
  const t = useTranslations();
  const canWrite = useCanWrite();
  const [creating, setCreating] = useState(false);
  return (
    <RecordBlock
      title={t("DashboardPayments.subscriptions.plans")}
      aside={
        canWrite && !creating ? (
          <Button type="button" size="sm" disabled={planPending} onClick={() => setCreating(true)}>
            {t("DashboardPayments.subscriptions.newPlan")}
          </Button>
        ) : null
      }
    >
      {creating ? (
        <SubscriptionPlanCreateForm
          wallets={wallets}
          accounts={accounts}
          issuedTokenSymbolsByMint={issuedTokenSymbolsByMint}
          onClose={() => setCreating(false)}
          onPendingChange={onCreatePendingChange}
        />
      ) : null}
      <PlansBody
        plans={plans}
        plansError={plansError}
        wallets={wallets}
        accounts={accounts}
        issuedTokensByMint={issuedTokensByMint}
        held={createPending}
        onPendingChange={onPlanPendingChange}
      />
    </RecordBlock>
  );
}

/** One page of subscriptions under the status filter, with pages when there is more than one. */
function SubscriptionsList({
  subscriptions,
  subscriptionsTotal,
  listState,
  planById,
  wallets,
  issuedTokensByMint,
  held,
}: Pick<
  SubscriptionsWorkspaceProps,
  "subscriptions" | "subscriptionsTotal" | "listState" | "wallets" | "issuedTokensByMint"
> & {
  planById: Map<string, PaymentSubscriptionPlan>;
  /** Another request on the page is in flight, so the filter and pages hold. */
  held: boolean;
}) {
  const t = useTranslations();
  const { apply, isPending } = useSubscriptionsListParams();
  const pageCount = Math.max(1, Math.ceil(subscriptionsTotal / listState.pageSize));
  return (
    <div className="flex flex-col gap-5">
      <SubscriptionsToolbar
        status={listState.status}
        onStatusChange={(status) => apply({ status })}
        disabled={held || isPending}
      />
      {subscriptions.length === 0 ? (
        <p className="py-12 text-center text-body text-tertiary">
          {t("DashboardPayments.subscriptions.noMatches")}
        </p>
      ) : (
        <SubscriptionsTable
          subscriptions={subscriptions}
          planById={planById}
          wallets={wallets}
          issuedTokensByMint={issuedTokensByMint}
        />
      )}
      {listState.page === 1 && pageCount === 1 ? null : (
        <ArrowPagination
          page={listState.page}
          pageCount={pageCount}
          onPageChange={(next) => apply({ page: Math.min(next, pageCount) })}
          disabled={held || isPending}
        />
      )}
    </div>
  );
}

/**
 * Payments > Subscriptions (beta): the project's plans, created and activated here, and the
 * subscriptions customers authorized from their own wallets. Subscribers sign in their wallets,
 * so the page offers only the merchant's side.
 */
export function SubscriptionsWorkspace({
  plans,
  plansError,
  subscriptions,
  subscriptionsTotal,
  subscriptionsError,
  listState,
  wallets,
  accounts,
  issuedTokensByMint,
  issuedTokenSymbolsByMint,
  lookupError,
}: SubscriptionsWorkspaceProps) {
  const t = useTranslations();
  const planById = new Map(plans.map((plan) => [plan.id, plan]));
  // The create form's request and a plan's activate or archive, from their `onPendingChange`:
  // while either runs, nothing else on the page changes the lists they land in.
  const [createPending, setCreatePending] = useState(false);
  const [planPending, setPlanPending] = useState(false);

  return (
    <DashboardWorkspaceOverviewPanel>
      <RecordStack>
        {lookupError ? <p className="text-meta text-warning">{lookupError}</p> : null}
        <PlansBlock
          plans={plans}
          plansError={plansError}
          wallets={wallets}
          accounts={accounts}
          issuedTokensByMint={issuedTokensByMint}
          issuedTokenSymbolsByMint={issuedTokenSymbolsByMint}
          createPending={createPending}
          onCreatePendingChange={setCreatePending}
          planPending={planPending}
          onPlanPendingChange={setPlanPending}
        />

        <RecordBlock title={t("DashboardPayments.subscriptions.subscriptions")}>
          {subscriptionsError ? (
            <LoadError
              title={t("DashboardPayments.subscriptions.unableToLoadSubscriptions")}
              error={subscriptionsError}
            />
          ) : subscriptionsTotal === 0 && listState.status === null ? (
            <ListEmptyState
              message={t("DashboardPayments.subscriptions.noSubscriptionsTitle")}
              description={t("DashboardPayments.subscriptions.noSubscriptionsBody")}
            />
          ) : (
            <SubscriptionsList
              subscriptions={subscriptions}
              subscriptionsTotal={subscriptionsTotal}
              listState={listState}
              planById={planById}
              wallets={wallets}
              issuedTokensByMint={issuedTokensByMint}
              held={createPending || planPending}
            />
          )}
        </RecordBlock>
      </RecordStack>
    </DashboardWorkspaceOverviewPanel>
  );
}
