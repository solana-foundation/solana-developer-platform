"use client";

import type {
  PaymentSubscription,
  PaymentSubscriptionCollectionAttempt,
  PaymentSubscriptionPauseReason,
  PaymentSubscriptionPlan,
  PaymentsDashboardWallet,
} from "@sdp/types/payments";
import { ArrowPagination } from "@sdp/ui/arrow-pagination";
import { Button } from "@sdp/ui/button";
import { ArrowUpRightIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Fragment, useState, useTransition } from "react";
import { toast } from "sonner";
import { shortenAddress } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import type { PaymentsIssuedTokenSymbol } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import { formatDateTime } from "@/app/(session)/dashboard/[projectId]/payments/payments-presentation";
import { RecurringPaymentRunHistory } from "@/app/(session)/dashboard/[projectId]/payments/recurring/recurring-payment-collection-history";
import { refreshIfOutcomeUnknown } from "@/app/(session)/dashboard/[projectId]/payments/recurring/recurring-payment-detail-state";
import type { Translate } from "@/app/(session)/dashboard/[projectId]/payments/recurring/recurring-payments-shared";
import { WalletMetadataCopyButton } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-address-copy-button";
import { DashboardPageTitle } from "@/components/dashboard-page-title";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import {
  RecordBlock,
  RecordColumns,
  RecordLine,
  RecordStack,
  StateBand,
  type StateBandTone,
} from "@/components/refresh-record";
import { useCanWrite } from "@/contexts/dashboard-workspace-context";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { explorerAddressUrl, explorerTxUrl } from "@/lib/explorer";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { useSolanaCluster } from "@/lib/use-solana-cluster";
import type { SubscriptionMerchantAction } from "./subscription-merchant-actions";
import {
  COLLECTION_ATTEMPTS_PAGE_SIZE,
  latestCollectionAttempt,
  runSubscriptionAction,
  type SubscriptionCollectOutcome,
  type SubscriptionCounterpartyAccountView,
  type SubscriptionPlanDestinationView,
  subscriptionMerchantActions,
  subscriptionPlanDestinationView,
} from "./subscriptions.data";
import { ConfirmPanel } from "./subscriptions-shared";
import {
  SUBSCRIPTION_STATUS_KEYS,
  SUBSCRIPTIONS_HREF,
  subscriptionPlanTerms,
  subscriptionTokenLabel,
} from "./subscriptions-shared.utils";

const COLLECT_OUTCOME_KEYS = {
  collected: "DashboardPayments.subscriptions.outcome.collected",
  already_collected: "DashboardPayments.subscriptions.outcome.alreadyCollected",
  skipped: "DashboardPayments.subscriptions.outcome.skipped",
  ended: "DashboardPayments.subscriptions.outcome.ended",
  failed: "DashboardPayments.subscriptions.outcome.failed",
} as const satisfies Record<SubscriptionCollectOutcome, MessageKey>;

const ACTION_LABEL_KEYS = {
  collect: "DashboardPayments.subscriptions.collectNow",
  unpause: "DashboardPayments.subscriptions.unpause",
  cancel: "DashboardPayments.subscriptions.cancel",
} as const satisfies Record<SubscriptionMerchantAction, MessageKey>;

const ACTION_DONE_KEYS = {
  collect: "DashboardPayments.subscriptions.outcome.collected",
  unpause: "DashboardPayments.subscriptions.unpaused",
  cancel: "DashboardPayments.subscriptions.canceled",
} as const satisfies Record<SubscriptionMerchantAction, MessageKey>;

interface Band {
  tone: StateBandTone;
  body: string;
  detail?: string | null;
}

/** The subscription's state on its band, in the words of what happens next. */
function statusBand({
  subscription,
  lastFailure,
  locale,
  timeZone,
  t,
}: {
  subscription: PaymentSubscription;
  lastFailure: string | null;
  locale: string;
  timeZone: string;
  t: Translate;
}): Band {
  const next = formatDateTime(subscription.nextCollectionDueAt, locale, timeZone);
  switch (subscription.status) {
    case "pending_authorization":
      return { tone: "warn", body: t("DashboardPayments.subscriptions.band.pending") };
    case "authorizing":
      return { tone: "info", body: t("DashboardPayments.subscriptions.band.authorizing") };
    case "active":
      if (lastFailure !== null) {
        return {
          tone: "error",
          body: t("DashboardPayments.subscriptions.band.lastFailed"),
          detail: lastFailure,
        };
      }
      return {
        tone: "ok",
        body: next
          ? t("DashboardPayments.subscriptions.band.active", { date: next })
          : t("DashboardPayments.subscriptions.band.activeNothingDue"),
      };
    case "paused":
      return {
        tone: "warn",
        body: t(pausedBandKey(subscription.pausedReason)),
        detail: lastFailure,
      };
    case "canceling":
      return {
        tone: "info",
        body: t("DashboardPayments.subscriptions.band.canceling", {
          date:
            formatDateTime(subscription.cancelAt, locale, timeZone) ||
            t("DashboardPayments.subscriptions.periodEnd"),
        }),
      };
    case "canceled":
      return { tone: "neutral", body: t("DashboardPayments.subscriptions.band.canceled") };
    case "expired":
      return { tone: "neutral", body: t("DashboardPayments.subscriptions.band.expired") };
    default: {
      const exhaustive: never = subscription.status;
      throw new Error(`Unhandled subscription status: ${exhaustive}`);
    }
  }
}

/** The paused band's words for why SDP paused it; a pause with no reason reads plainly. */
function pausedBandKey(reason: PaymentSubscriptionPauseReason | null): MessageKey {
  if (reason === null) return "DashboardPayments.subscriptions.band.paused";
  switch (reason) {
    case "failed_attempts":
      return "DashboardPayments.subscriptions.band.pausedFailedAttempts";
    case "custody_policy_refused":
      return "DashboardPayments.subscriptions.band.pausedCustodyPolicy";
    case "custody_approval_required":
      return "DashboardPayments.subscriptions.band.pausedCustodyApproval";
    case "destination_unavailable":
      return "DashboardPayments.subscriptions.band.pausedDestination";
    default: {
      const exhaustive: never = reason;
      throw new Error(`Unhandled pause reason: ${exhaustive}`);
    }
  }
}

function CopyableId({ value, label }: { value: string; label: string }) {
  return (
    <span className="-my-0.5 inline-flex min-w-0 items-center gap-1.5">
      <span className="truncate" title={value}>
        {shortenAddress(value)}
      </span>
      <WalletMetadataCopyButton value={value} label={label} />
    </span>
  );
}

function ExplorerLink({ href, label }: { href: string; label: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      aria-label={label}
      className="inline-flex items-center gap-1 text-secondary hover:text-primary focus-visible:underline focus-visible:outline-none"
    >
      {label}
      <ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
    </a>
  );
}

/** Runs one merchant action, says how it went, and reloads the record. */
function useSubscriptionAction(subscriptionId: string) {
  const t = useTranslations();
  const router = useRouter();
  const [pendingAction, setPendingAction] = useState<SubscriptionMerchantAction | null>(null);
  const [confirmingCancel, setConfirmingCancel] = useState(false);

  const submit = async (action: SubscriptionMerchantAction) => {
    setPendingAction(action);
    try {
      const result = await runSubscriptionAction(subscriptionId, action, t);
      const message =
        result.outcome === null
          ? t(ACTION_DONE_KEYS[action])
          : t(COLLECT_OUTCOME_KEYS[result.outcome]);
      if (result.outcome === "failed") {
        toast.error(message, { position: "bottom-right" });
      } else {
        toast.success(message, { position: "bottom-right" });
      }
      router.refresh();
    } catch (cause) {
      refreshIfOutcomeUnknown(cause, () => router.refresh());
      toast.error(t("DashboardPayments.subscriptions.actionFailed"), {
        description: cause instanceof Error ? cause.message : undefined,
        position: "bottom-right",
      });
    } finally {
      setPendingAction(null);
      setConfirmingCancel(false);
    }
  };

  return { pendingAction, confirmingCancel, setConfirmingCancel, submit };
}

/** The merchant's actions, with Cancel set apart and asking first. */
function SubscriptionActions({
  actions,
  state,
}: {
  actions: SubscriptionMerchantAction[];
  /** The page's action state, which also holds the history's pages while one runs. */
  state: ReturnType<typeof useSubscriptionAction>;
}) {
  const t = useTranslations();
  const { pendingAction, confirmingCancel, setConfirmingCancel, submit } = state;
  return (
    <div className="flex flex-col gap-4 border-t border-border-default pt-4">
      <div className="flex flex-wrap items-center gap-3">
        {actions.map((action, index) => {
          const isCancel = action === "cancel";
          return (
            <Fragment key={action}>
              {isCancel && index > 0 ? <span className="flex-1" /> : null}
              <Button
                type="button"
                variant={isCancel ? "outline" : "default"}
                size="sm"
                disabled={pendingAction !== null && pendingAction !== action}
                loading={!isCancel && pendingAction === action}
                aria-expanded={isCancel ? confirmingCancel : undefined}
                onClick={() =>
                  isCancel ? setConfirmingCancel((open) => !open) : void submit(action)
                }
              >
                {t(ACTION_LABEL_KEYS[action])}
              </Button>
            </Fragment>
          );
        })}
      </div>
      {confirmingCancel ? (
        <ConfirmPanel
          head={t("DashboardPayments.subscriptions.cancelConfirmHead")}
          body={t("DashboardPayments.subscriptions.cancelConfirmBody")}
          confirmLabel={t("DashboardPayments.subscriptions.cancelSubscription")}
          busy={pendingAction === "cancel"}
          held={pendingAction !== null}
          onKeep={() => setConfirmingCancel(false)}
          onConfirm={() => void submit("cancel")}
        />
      ) : null}
    </div>
  );
}

function DestinationValue({
  destination,
}: {
  destination: SubscriptionPlanDestinationView | null;
}) {
  const t = useTranslations();
  if (destination === null || destination.kind === "none") {
    return (
      <span className="text-tertiary">{t("DashboardPayments.subscriptions.noDestination")}</span>
    );
  }
  return (
    <>
      <span className="min-w-0 truncate">{destination.label}</span>
      {destination.address ? (
        <CopyableId
          value={destination.address}
          label={t("DashboardPayments.subscriptions.paysInto")}
        />
      ) : null}
    </>
  );
}

/** What the subscription collects, from whom, into where, and when next. */
function WhatItCollectsBlock({
  subscription,
  terms,
  destination,
  counterpartyLabel,
}: {
  subscription: PaymentSubscription;
  terms: string;
  destination: SubscriptionPlanDestinationView | null;
  counterpartyLabel: string;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const projectHref = useProjectHref();
  return (
    <RecordBlock title={t("DashboardPayments.subscriptions.whatItCollects")}>
      <dl>
        <RecordLine label={t("DashboardPayments.subscriptions.plan")}>{terms}</RecordLine>
        <RecordLine label={t("DashboardPayments.subscriptions.subscriber")}>
          <CopyableId
            value={subscription.subscriberAddress}
            label={t("DashboardPayments.subscriptions.subscriber")}
          />
        </RecordLine>
        <RecordLine label={t("DashboardPayments.subscriptions.contact")}>
          <Link
            href={projectHref(
              `/dashboard/payments/counterparty/${encodeURIComponent(subscription.counterpartyId)}`
            )}
            className="min-w-0 truncate hover:underline focus-visible:underline focus-visible:outline-none"
          >
            {counterpartyLabel}
          </Link>
        </RecordLine>
        <RecordLine label={t("DashboardPayments.subscriptions.paysInto")}>
          <DestinationValue destination={destination} />
        </RecordLine>
        <RecordLine label={t("DashboardPayments.subscriptions.nextCollection")}>
          {subscription.nextCollectionDueAt ? (
            formatDateTime(subscription.nextCollectionDueAt, locale, timeZone)
          ) : (
            <span className="text-tertiary">{t("DashboardPayments.subscriptions.nothingDue")}</span>
          )}
        </RecordLine>
        {subscription.cancelAt || subscription.canceledAt ? (
          <RecordLine label={t("DashboardPayments.subscriptions.ends")}>
            {formatDateTime(subscription.canceledAt ?? subscription.cancelAt, locale, timeZone)}
          </RecordLine>
        ) : null}
      </dl>
    </RecordBlock>
  );
}

/** The collections the subscription has made, newest first, with how many there are. */
function CollectionsBlock({
  subscription,
  collectionAttempts,
  collectionAttemptsTotal,
  collectionAttemptsPage,
  collectionAttemptsError,
  tokenLabelForMint,
  held,
}: {
  subscription: PaymentSubscription;
  collectionAttempts: PaymentSubscriptionCollectionAttempt[];
  collectionAttemptsTotal: number;
  collectionAttemptsPage: number;
  collectionAttemptsError?: string;
  tokenLabelForMint: (mint: string) => string;
  /** A merchant action is running, so the pages wait for it. */
  held: boolean;
}) {
  const t = useTranslations();
  const router = useRouter();
  const projectHref = useProjectHref();
  const [isPending, startTransition] = useTransition();
  const pageCount = Math.max(1, Math.ceil(collectionAttemptsTotal / COLLECTION_ATTEMPTS_PAGE_SIZE));
  const openPage = (page: number) => {
    const search = page === 1 ? "" : `?attempts=${page}`;
    startTransition(() =>
      router.replace(
        projectHref(`${SUBSCRIPTIONS_HREF}/${encodeURIComponent(subscription.id)}${search}`),
        { scroll: false }
      )
    );
  };
  return (
    <RecordBlock
      title={t("DashboardPayments.subscriptions.collections")}
      aside={
        collectionAttempts.length > 0 && !collectionAttemptsError ? (
          <span className="text-body text-secondary tabular-nums">
            {t("DashboardPayments.subscriptions.showingAttempts", {
              shown: collectionAttempts.length,
              total: collectionAttemptsTotal,
            })}
          </span>
        ) : null
      }
    >
      <RecurringPaymentRunHistory
        attempts={collectionAttempts}
        error={collectionAttemptsError}
        tokenLabelForMint={tokenLabelForMint}
        pendingActivation={subscription.status === "pending_authorization"}
      />
      {collectionAttemptsError || (collectionAttemptsPage === 1 && pageCount === 1) ? null : (
        <ArrowPagination
          page={collectionAttemptsPage}
          pageCount={pageCount}
          onPageChange={(next) => openPage(Math.min(next, pageCount))}
          disabled={held || isPending}
        />
      )}
    </RecordBlock>
  );
}

/** The subscription's ids, on-chain account, authorization and timestamps. */
function SubscriptionRecordDetails({ subscription }: { subscription: PaymentSubscription }) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const cluster = useSolanaCluster();
  const notSet = (
    <span className="text-tertiary">{t("DashboardPayments.subscriptions.notSet")}</span>
  );
  return (
    <RecordBlock title={t("DashboardPayments.subscriptions.details")}>
      <RecordColumns>
        <dl>
          <RecordLine label={t("DashboardPayments.subscriptions.subscriptionId")}>
            <CopyableId
              value={subscription.id}
              label={t("DashboardPayments.subscriptions.subscriptionId")}
            />
          </RecordLine>
          <RecordLine label={t("DashboardPayments.subscriptions.onChainAccount")}>
            {subscription.subscriptionPda ? (
              <>
                <CopyableId
                  value={subscription.subscriptionPda}
                  label={t("DashboardPayments.subscriptions.onChainAccount")}
                />
                <ExplorerLink
                  href={explorerAddressUrl(subscription.subscriptionPda, cluster)}
                  label={t("DashboardPayments.subscriptions.open")}
                />
              </>
            ) : (
              notSet
            )}
          </RecordLine>
          <RecordLine label={t("DashboardPayments.subscriptions.authorization")}>
            {subscription.authorizationSignature ? (
              <ExplorerLink
                href={explorerTxUrl(subscription.authorizationSignature, cluster)}
                label={t("DashboardPayments.subscriptions.open")}
              />
            ) : (
              notSet
            )}
          </RecordLine>
        </dl>
        <dl>
          <RecordLine label={t("DashboardPayments.subscriptions.created")}>
            {formatDateTime(subscription.createdAt, locale, timeZone)}
          </RecordLine>
          <RecordLine label={t("DashboardPayments.subscriptions.updated")}>
            {formatDateTime(subscription.updatedAt, locale, timeZone)}
          </RecordLine>
        </dl>
      </RecordColumns>
    </RecordBlock>
  );
}

export interface SubscriptionDetailWorkspaceProps {
  subscription: PaymentSubscription;
  plan: PaymentSubscriptionPlan | null;
  counterpartyLabel: string;
  wallets: PaymentsDashboardWallet[];
  accounts: SubscriptionCounterpartyAccountView[];
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
  collectionAttempts: PaymentSubscriptionCollectionAttempt[];
  collectionAttemptsTotal: number;
  /** The history page shown, from the URL; the status reads the latest attempt only on page 1. */
  collectionAttemptsPage: number;
  collectionAttemptsError?: string;
  /** When the server read the subscription, so server and browser offer the same actions. */
  renderedAt: number;
}

/**
 * One direct subscription: its state, what it collects and where, the collections it has made,
 * and the merchant's actions its state allows. The subscriber's authorize, cancel and resume
 * are signed in the customer's wallet, never here.
 */
export function SubscriptionDetailWorkspace({
  subscription,
  plan,
  counterpartyLabel,
  wallets,
  accounts,
  issuedTokensByMint,
  collectionAttempts,
  collectionAttemptsTotal,
  collectionAttemptsPage,
  collectionAttemptsError,
  renderedAt,
}: SubscriptionDetailWorkspaceProps) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const canWrite = useCanWrite();
  const actionState = useSubscriptionAction(subscription.id);

  const tokenLabelForMint = (mint: string) =>
    subscriptionTokenLabel(mint, issuedTokensByMint, wallets);
  const terms = plan
    ? subscriptionPlanTerms(plan, tokenLabelForMint(plan.token), locale, t)
    : t("DashboardPayments.subscriptions.planUnavailable");
  const destination = plan ? subscriptionPlanDestinationView(plan, wallets, accounts) : null;
  const lastAttempt =
    collectionAttemptsPage === 1 ? latestCollectionAttempt(collectionAttempts) : null;
  const lastFailure = lastAttempt?.status === "failed" ? (lastAttempt.error ?? "") : null;
  const band = statusBand({ subscription, lastFailure, locale, timeZone, t });
  // The API answers a recurring payment's subscription 404 here, so this page is always direct.
  const actions =
    canWrite && plan !== null ? subscriptionMerchantActions(subscription, plan, renderedAt) : [];

  return (
    <DashboardWorkspaceOverviewPanel>
      <DashboardPageTitle
        title={t("DashboardPayments.subscriptions.detailTitle", {
          subscriber: shortenAddress(subscription.subscriberAddress),
        })}
      />
      <div className="flex flex-col gap-6" data-subscription-detail={subscription.status}>
        <StateBand tone={band.tone} state={t(SUBSCRIPTION_STATUS_KEYS[subscription.status])}>
          {band.body}
          {band.detail ? (
            <span className="mt-1 block break-words text-secondary">{band.detail}</span>
          ) : null}
        </StateBand>

        <RecordStack>
          <WhatItCollectsBlock
            subscription={subscription}
            terms={terms}
            destination={destination}
            counterpartyLabel={counterpartyLabel}
          />
          <CollectionsBlock
            subscription={subscription}
            collectionAttempts={collectionAttempts}
            collectionAttemptsTotal={collectionAttemptsTotal}
            collectionAttemptsPage={collectionAttemptsPage}
            collectionAttemptsError={collectionAttemptsError}
            tokenLabelForMint={tokenLabelForMint}
            held={actionState.pendingAction !== null}
          />
          <SubscriptionRecordDetails subscription={subscription} />
        </RecordStack>

        {actions.length > 0 ? <SubscriptionActions actions={actions} state={actionState} /> : null}
      </div>
    </DashboardWorkspaceOverviewPanel>
  );
}
