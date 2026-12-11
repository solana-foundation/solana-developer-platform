"use client";

import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { Button } from "@sdp/ui/button";
import { Combobox } from "@sdp/ui/combobox";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { SegmentedControl } from "@sdp/ui/segmented-control";
import { useRouter } from "next/navigation";
import { type FormEvent, useMemo, useState } from "react";
import { toast } from "sonner";
import { shortenAddress } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import { refreshIfOutcomeUnknown } from "@/app/(session)/dashboard/[projectId]/payments/recurring/recurring-payment-detail-state";
import { walletLabel } from "@/app/(session)/dashboard/[projectId]/payments/recurring/recurring-payments-shared";
import { recurringPaymentAssetOptions } from "@/app/(session)/dashboard/[projectId]/payments/recurring/use-recurring-payment-create";
import type { MessageKey } from "@/i18n/messages";
import { useTranslations } from "@/i18n/provider";
import { useZodForm } from "@/lib/use-zod-form";
import {
  createSubscriptionPlan,
  parseSubscriptionPlanDraftError,
  type SubscriptionCounterpartyAccountView,
  type SubscriptionPlanDraftError,
  type SubscriptionPlanDraftFields,
  subscriptionCounterpartyAccountLabel,
  subscriptionPlanDraftSchema,
} from "./subscriptions.data";

const DRAFT_ERROR_KEYS = {
  ownerWallet: "DashboardPayments.subscriptions.form.ownerWalletRequired",
  pullerWallet: "DashboardPayments.subscriptions.form.collectorRequired",
  token: "DashboardPayments.subscriptions.form.tokenRequired",
  amount: "DashboardPayments.subscriptions.form.amountInvalid",
  periodHours: "DashboardPayments.subscriptions.form.periodInvalid",
  destination: "DashboardPayments.subscriptions.form.destinationRequired",
} as const satisfies Record<SubscriptionPlanDraftError, MessageKey>;

const MINT_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const EMPTY_FIELDS: SubscriptionPlanDraftFields = {
  ownerWalletId: "",
  pullerWalletId: "",
  token: "",
  amount: "",
  periodHours: "720",
  destinationKind: "wallet",
  destinationWalletId: "",
  destinationCounterpartyAccountId: "",
};

/**
 * A draft plan's terms: who owns it on chain, what it charges and how often, where it pays,
 * and which wallet collects. Creating it changes nothing on chain; Activate does.
 */
export function SubscriptionPlanCreateForm({
  wallets,
  accounts,
  issuedTokenSymbolsByMint,
  onClose,
  onPendingChange,
}: {
  wallets: PaymentsDashboardWallet[];
  accounts: SubscriptionCounterpartyAccountView[];
  issuedTokenSymbolsByMint: Record<string, string>;
  onClose: () => void;
  /** Whether the create request is in flight, so the page holds the controls around the form. */
  onPendingChange: (pending: boolean) => void;
}) {
  const t = useTranslations();
  const router = useRouter();
  const schema = useMemo(() => subscriptionPlanDraftSchema(accounts), [accounts]);
  const form = useZodForm(schema, EMPTY_FIELDS, (message) =>
    t(DRAFT_ERROR_KEYS[parseSubscriptionPlanDraftError(message)])
  );
  const fields = form.values;
  const setField = form.setField;
  // The form shows one problem at a time: the first field, in the form's order, that is refused.
  const [error] = Object.values(form.errors);
  const [saving, setSavingState] = useState(false);
  const setSaving = (pending: boolean) => {
    setSavingState(pending);
    onPendingChange(pending);
  };

  // The subscriber pays, not the owner, so any token the project holds is offered, and a mint
  // can be pasted.
  const assetOptions = [
    ...new Map(
      wallets
        .flatMap((wallet) => recurringPaymentAssetOptions(wallet, issuedTokenSymbolsByMint, t))
        .map((option) => [option.value, { ...option, description: undefined }])
    ).values(),
  ];
  const walletOptions = wallets.map((wallet) => ({
    value: wallet.walletId,
    label: walletLabel(wallet, wallet.walletId),
    description: shortenAddress(wallet.publicKey),
  }));

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const result = form.validate();
    if (!result.ok) return;
    setSaving(true);
    try {
      await createSubscriptionPlan(result.data, t);
      toast.success(t("DashboardPayments.subscriptions.planCreated"), { position: "bottom-right" });
      onClose();
      router.refresh();
    } catch (cause) {
      refreshIfOutcomeUnknown(cause, () => router.refresh());
      toast.error(t("DashboardPayments.subscriptions.createPlanFailed"), {
        description: cause instanceof Error ? cause.message : undefined,
        position: "bottom-right",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-6 rounded-card border border-border-default p-5"
      onSubmit={(event) => void submit(event)}
      aria-label={t("DashboardPayments.subscriptions.newPlan")}
    >
      <div className="grid gap-6 md:grid-cols-2">
        <Combobox
          label={t("DashboardPayments.subscriptions.form.ownerWallet")}
          value={fields.ownerWalletId || null}
          // The collector is refused for matching the owner, so a new owner clears that too.
          onChange={(value) =>
            form.setFields({ ownerWalletId: value, pullerWalletId: fields.pullerWalletId })
          }
          options={walletOptions}
          placeholder={t("DashboardPayments.subscriptions.form.selectWallet")}
          searchPlaceholder={t("DashboardPayments.recurring.searchWallets")}
          disabled={saving || wallets.length === 0}
        />
        <Combobox
          label={t("DashboardPayments.subscriptions.form.collector")}
          value={fields.pullerWalletId || null}
          onChange={(value) => setField("pullerWalletId", value)}
          options={walletOptions.filter((option) => option.value !== fields.ownerWalletId)}
          placeholder={t("DashboardPayments.subscriptions.form.selectWallet")}
          searchPlaceholder={t("DashboardPayments.recurring.searchWallets")}
          disabled={saving || wallets.length === 0}
        />
      </div>
      <div className="grid gap-6 md:grid-cols-3">
        <div className="flex flex-col gap-2">
          <Label htmlFor="subscription-plan-amount">
            {t("DashboardPayments.subscriptions.form.amount")}
          </Label>
          <Input
            id="subscription-plan-amount"
            inputMode="decimal"
            autoComplete="off"
            className="tabular-nums"
            value={fields.amount}
            disabled={saving}
            onChange={(event) => setField("amount", event.currentTarget.value)}
            placeholder="0.00"
            size="xl"
          />
        </div>
        <Combobox
          label={t("DashboardPayments.payForm.token")}
          value={fields.token || null}
          onChange={(value) => setField("token", value)}
          options={assetOptions}
          placeholder={t("DashboardPayments.recurring.selectCurrency")}
          searchPlaceholder={t("DashboardPayments.subscriptions.form.searchOrPasteMint")}
          queryOption={(query) =>
            MINT_PATTERN.test(query) ? { value: query, label: shortenAddress(query) } : null
          }
          disabled={saving}
        />
        <div className="flex flex-col gap-2">
          <Label htmlFor="subscription-plan-period">
            {t("DashboardPayments.subscriptions.form.periodHours")}
          </Label>
          <Input
            id="subscription-plan-period"
            inputMode="numeric"
            autoComplete="off"
            className="tabular-nums"
            value={fields.periodHours}
            disabled={saving}
            onChange={(event) => setField("periodHours", event.currentTarget.value)}
            placeholder="720"
            size="xl"
          />
        </div>
      </div>
      <div className="flex flex-col gap-3">
        <span className="text-meta text-secondary">
          {t("DashboardPayments.subscriptions.form.paysInto")}
        </span>
        <SegmentedControl
          ariaLabel={t("DashboardPayments.subscriptions.form.paysInto")}
          value={fields.destinationKind}
          // Either destination's refusal clears once the kind changes.
          onChange={(value) =>
            form.setFields({
              destinationKind: value === "counterparty_account" ? value : "wallet",
              destinationWalletId: fields.destinationWalletId,
              destinationCounterpartyAccountId: fields.destinationCounterpartyAccountId,
            })
          }
          options={[
            { value: "wallet", label: t("DashboardPayments.subscriptions.form.projectWallet") },
            {
              value: "counterparty_account",
              label: t("DashboardPayments.subscriptions.form.contactAccount"),
            },
          ]}
          disabled={saving}
        />
        {fields.destinationKind === "wallet" ? (
          <Combobox
            label={t("DashboardPayments.subscriptions.form.destinationWallet")}
            value={fields.destinationWalletId || null}
            onChange={(value) => setField("destinationWalletId", value)}
            options={walletOptions}
            placeholder={t("DashboardPayments.subscriptions.form.selectWallet")}
            searchPlaceholder={t("DashboardPayments.recurring.searchWallets")}
            disabled={saving || wallets.length === 0}
          />
        ) : (
          <Combobox
            label={t("DashboardPayments.subscriptions.form.destinationAccount")}
            value={fields.destinationCounterpartyAccountId || null}
            onChange={(value) => setField("destinationCounterpartyAccountId", value)}
            options={accounts.map((account) => ({
              value: account.counterpartyAccountId,
              label: subscriptionCounterpartyAccountLabel(account),
              description: shortenAddress(account.address),
            }))}
            placeholder={
              accounts.length === 0
                ? t("DashboardPayments.subscriptions.form.noContactAccounts")
                : t("DashboardPayments.subscriptions.form.selectAccount")
            }
            searchPlaceholder={t("DashboardPayments.recurring.searchAccounts")}
            disabled={saving || accounts.length === 0}
          />
        )}
      </div>
      <p className="text-meta text-secondary">
        {t("DashboardPayments.subscriptions.form.draftNote")}
      </p>
      {error ? (
        <p role="alert" className="text-meta text-error">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-3">
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onClose}>
          {t("DashboardPayments.subscriptions.form.cancel")}
        </Button>
        <Button type="submit" size="sm" loading={saving}>
          {t("DashboardPayments.subscriptions.form.createDraft")}
        </Button>
      </div>
    </form>
  );
}
