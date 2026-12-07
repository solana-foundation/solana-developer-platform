"use client";

import { compareDecimalAmounts } from "@sdp/solana/amount";
import { ANCHORAGE_WITHDRAWAL_PURPOSES } from "@sdp/types/anchorage";
import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { cn } from "@sdp/ui/cn";
import { Combobox } from "@sdp/ui/combobox";
import { DetailList, DetailRow } from "@sdp/ui/detail-list";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { ArrowUpRightIcon, LandmarkIcon, PlusIcon } from "lucide-react";
import Link from "next/link";
import { useMemo } from "react";
import { PRIVATE_CHANNELS_OVERVIEW_PATH } from "@/app/(session)/dashboard/[projectId]/integrations/private-channels/private-channels-routes";
import { NewSolanaAddressForm } from "@/app/(session)/dashboard/[projectId]/payments/counterparty/new-solana-address-form";
import { isFireblocksByokWallet } from "@/app/(session)/dashboard/[projectId]/payments/fireblocks-wallet";
import {
  formatTokenAmount,
  shortenAddress,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import type { OnchainSendWizard } from "@/app/(session)/dashboard/[projectId]/payments/ramps/hooks/use-onchain-send-wizard";
import { walletComboboxOptions } from "@/app/(session)/dashboard/[projectId]/payments/ramps/wallet-options";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { ContactCombobox, type ContactControls } from "./contact-combobox";
import { FireblocksTransferPolicy } from "./fireblocks-transfer-policy";
import { OnchainSendResult } from "./onchain-send-result";
import { AmountFields, SourceWalletField } from "./payment-form-fields";

/** Whether this project can send privately, for the "Send privately" row; null hides it. */
export interface PrivateSendStatus {
  /** The Private Channels feature is on. */
  enabled: boolean;
  /** The project has an active private channel instance. */
  connected: boolean;
}

export type OnchainSendContactControls = ContactControls;

type Translate = ReturnType<typeof useTranslations>;

interface StepProps {
  wizard: OnchainSendWizard;
  counterpartyName: string;
  /** The contact picker at the top of the details step; omitted when the contact is fixed. */
  contact?: OnchainSendContactControls;
  privateSend?: PrivateSendStatus | null;
  /** Switches the payment to a bank payout through a provider. */
  onPayByBank?: () => void;
}

function NoAssetsHint({ walletId, assetCount }: { walletId: string; assetCount: number }) {
  const t = useTranslations();
  if (walletId === "" || assetCount > 0) {
    return null;
  }
  return <p className="text-sm text-error">{t("DashboardPayments.onchainSend.noAssets")}</p>;
}

function sourceWalletName(wallet: PaymentsDashboardWallet | null): string {
  if (wallet === null) {
    return "—";
  }
  if (wallet.label === null) {
    return wallet.walletId;
  }
  return wallet.label;
}

function DestinationOptions(wizard: OnchainSendWizard) {
  return wizard.cryptoAccounts.map((account) => {
    const destination = typeof account.details.address === "string" ? account.details.address : "";
    const short = shortenAddress(destination);
    return {
      value: account.id,
      label: account.label ? `${account.label} · ${short}` : short,
    };
  });
}

/**
 * The design's "Send privately" row. A transfer from this form cannot be private (the transfer
 * API has no such option; private sends go member to member through Private Channels), so the
 * row never offers a working checkbox: without a connected channel it explains why and links
 * to set one up; with one it points there instead.
 */
function PrivateSendOption({ status }: { status: PrivateSendStatus | null }) {
  const t = useTranslations();
  const href = useProjectHref();
  if (status === null || !status.enabled) {
    return null;
  }
  return (
    <div className="flex items-start gap-3">
      {status.connected ? null : (
        <input
          type="checkbox"
          disabled
          aria-describedby="private-send-reason"
          aria-label={t("DashboardPayments.payForm.sendPrivately")}
          className="mt-0.5 size-4 shrink-0 cursor-not-allowed rounded-control-inner border border-border-strong bg-surface-raised"
        />
      )}
      <div className="min-w-0 space-y-1">
        <p className="text-body text-secondary">{t("DashboardPayments.payForm.sendPrivately")}</p>
        <p id="private-send-reason" className="text-meta text-secondary">
          {status.connected
            ? t("DashboardPayments.payForm.privateChannelConnected")
            : t("DashboardPayments.payForm.noPrivateChannel")}
        </p>
        <Link
          href={href(PRIVATE_CHANNELS_OVERVIEW_PATH)}
          className="inline-flex items-center gap-1 text-body font-medium text-primary hover:underline"
        >
          {t("DashboardPayments.payForm.openPrivateChannels")}
          <ArrowUpRightIcon className="size-4" aria-hidden="true" />
        </Link>
      </div>
    </div>
  );
}

/**
 * What the destination picker says while nothing is picked: pick a contact first, the contact
 * has no Solana address yet, or pick one of its addresses.
 */
function destinationPlaceholder(
  hasContact: boolean,
  optionCount: number,
  accountsLoading: boolean,
  t: Translate
): string {
  if (!hasContact) {
    return t("DashboardPayments.payForm.selectContactFirst");
  }
  return optionCount === 0 && !accountsLoading
    ? t("DashboardPayments.payForm.noDestinations")
    : t("DashboardPayments.payForm.selectDestination");
}

/**
 * The links under the destination: add a Solana address (gone while its form is open) and pay
 * by bank instead. The row is left out when neither would show.
 */
function DestinationActions({
  hasContact,
  addingAddress,
  onAddAddress,
  onPayByBank,
}: {
  hasContact: boolean;
  addingAddress: boolean;
  onAddAddress: () => void;
  onPayByBank?: () => void;
}) {
  const t = useTranslations();
  if (addingAddress && !onPayByBank) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
      {addingAddress ? null : (
        <button
          type="button"
          disabled={!hasContact}
          onClick={onAddAddress}
          className="inline-flex items-center gap-2 text-body font-medium text-secondary transition-colors hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
        >
          <PlusIcon className="size-4" aria-hidden="true" />
          {t("DashboardPayments.payForm.addSolanaAddress")}
        </button>
      )}
      {onPayByBank ? (
        <button
          type="button"
          onClick={onPayByBank}
          className="inline-flex items-center gap-2 text-body font-medium text-secondary transition-colors hover:text-primary"
        >
          <LandmarkIcon className="size-4" aria-hidden="true" />
          {t("DashboardPayments.payForm.payByBank")}
        </button>
      ) : null}
    </div>
  );
}

/** The contact and the account to pay, with the ways to add an address or pay by bank instead. */
function DestinationFields({
  wizard,
  contact,
  onPayByBank,
}: {
  wizard: OnchainSendWizard;
  contact?: OnchainSendContactControls;
  onPayByBank?: () => void;
}) {
  const t = useTranslations();
  const {
    fields,
    setField,
    accountsLoading,
    counterpartyId,
    addAccountOpen,
    setAddAccountOpen,
    handleAccountAdded,
  } = wizard;
  const destinationOptions = DestinationOptions(wizard);
  const hasContact = counterpartyId !== "";
  // The new address opens under the destination, as the design does, in place of its button.
  const addingAddress = addAccountOpen && hasContact;
  const payByBank = hasContact ? onPayByBank : undefined;

  return (
    <>
      {contact ? <ContactCombobox {...contact} value={counterpartyId} /> : null}
      <div className="space-y-3">
        <Combobox
          label={t("DashboardPayments.payForm.destination")}
          value={fields.accountId === "" ? null : fields.accountId}
          onChange={(id) => setField("accountId", id)}
          options={destinationOptions}
          placeholder={destinationPlaceholder(
            hasContact,
            destinationOptions.length,
            accountsLoading,
            t
          )}
          searchPlaceholder={t("DashboardPayments.ramps.searchAccounts")}
          isLoading={hasContact && accountsLoading}
          disabled={!hasContact || destinationOptions.length === 0}
        />
        {addingAddress ? (
          <NewSolanaAddressForm
            key={counterpartyId}
            className="mt-4"
            counterpartyId={counterpartyId}
            idPrefix="pay-add"
            onAdded={handleAccountAdded}
            onCancel={() => setAddAccountOpen(false)}
          />
        ) : null}
        <DestinationActions
          hasContact={hasContact}
          addingAddress={addingAddress}
          onAddAddress={() => setAddAccountOpen(true)}
          onPayByBank={payByBank}
        />
      </div>
    </>
  );
}

/** The wallet the payment leaves from, and why it may not be able to sign. */
function PaySourceWalletField({ wizard }: { wizard: OnchainSendWizard }) {
  const t = useTranslations();
  const { liveWallets, walletsLoading, fields, selectWallet, sourceWalletHint } = wizard;
  const walletOptions = useMemo(
    () =>
      walletComboboxOptions(liveWallets, t("DashboardPayments.restricted"), {
        disableRestricted: true,
      }),
    [liveWallets, t]
  );
  return (
    <SourceWalletField
      value={fields.walletId}
      onChange={selectWallet}
      options={walletOptions}
      isLoading={walletsLoading}
    >
      <p hidden={!sourceWalletHint} className="text-meta text-warning">
        {sourceWalletHint}
      </p>
    </SourceWalletField>
  );
}

/** The amount, its Max, the token, and the balance the amount is checked against. */
function PayAmountFields({ wizard }: { wizard: OnchainSendWizard }) {
  const t = useTranslations();
  const locale = useLocale();
  const { assetOptions, availableAmount, selectedAsset, exceedsBalance, fields, setField } = wizard;
  const assetSelectOptions = useMemo(
    () => assetOptions.map((asset) => ({ value: asset.value, label: asset.label })),
    [assetOptions]
  );
  const assetLabel = selectedAsset === null ? fields.asset : selectedAsset.label;
  const canMax = availableAmount !== null && compareDecimalAmounts(availableAmount, "0") > 0;
  return (
    <AmountFields
      id="onchain-send-amount"
      label={t("DashboardPayments.onchainSend.amount")}
      value={fields.amount}
      onChange={(amount) => setField("amount", amount)}
      onMax={() => {
        if (availableAmount !== null) setField("amount", availableAmount);
      }}
      maxDisabled={!canMax}
      token={{
        value: fields.asset,
        onChange: (value) => setField("asset", value),
        options: assetSelectOptions,
        placeholder: t("DashboardPayments.onchainSend.selectAsset"),
        disabled: fields.walletId === "" || assetSelectOptions.length === 0,
      }}
    >
      {availableAmount === null ? null : (
        <p className={cn("text-meta", exceedsBalance ? "text-error" : "text-tertiary")}>
          {t("DashboardPayments.payForm.available", {
            amount: formatTokenAmount(availableAmount, locale),
            asset: WELL_KNOWN_TOKEN_BY_MINT.get(assetLabel)?.symbol ?? assetLabel,
          })}
        </p>
      )}
      <NoAssetsHint walletId={fields.walletId} assetCount={assetSelectOptions.length} />
    </AmountFields>
  );
}

function AnchoragePurposeField({ wizard }: { wizard: OnchainSendWizard }) {
  const t = useTranslations();
  if (wizard.selectedWallet?.provider !== "anchorage") return null;
  return (
    <div className="space-y-2">
      <Combobox
        label={t("DashboardPayments.onchainSend.anchoragePurpose")}
        required
        value={wizard.fields.anchoragePurpose ?? ""}
        options={ANCHORAGE_WITHDRAWAL_PURPOSES.map((value) => ({
          value,
          label: t(`DashboardPayments.onchainSend.anchoragePurposes.${value}`),
        }))}
        onChange={(value) => {
          const purpose = ANCHORAGE_WITHDRAWAL_PURPOSES.find((item) => item === value);
          wizard.setField("anchoragePurpose", purpose ?? "");
        }}
      />
      <p className="text-sm text-tertiary">{t("DashboardPayments.onchainSend.anchorageReview")}</p>
    </div>
  );
}

function MemoField({ wizard }: { wizard: OnchainSendWizard }) {
  const t = useTranslations();
  const { fields, setField } = wizard;
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor="onchain-send-memo">{t("DashboardPayments.payForm.memo")}</Label>
      <Input
        id="onchain-send-memo"
        value={fields.memo}
        onChange={(event) => setField("memo", event.currentTarget.value)}
        placeholder={t("DashboardPayments.payForm.memoPlaceholder")}
        size="xl"
      />
    </div>
  );
}

function DetailsStep({ wizard, contact, privateSend, onPayByBank }: StepProps) {
  return (
    <div className="space-y-6">
      <DestinationFields wizard={wizard} contact={contact} onPayByBank={onPayByBank} />
      <PaySourceWalletField wizard={wizard} />
      <PayAmountFields wizard={wizard} />
      <AnchoragePurposeField wizard={wizard} />
      <MemoField wizard={wizard} />
      <PrivateSendOption status={privateSend ?? null} />
      <FireblocksTransferPolicy
        enabled={
          isFireblocksByokWallet(wizard.selectedWallet) && !wizard.submitting && !wizard.finished
        }
      />
    </div>
  );
}

function ReviewSummary({ wizard, counterpartyName }: StepProps) {
  const t = useTranslations();
  const { selectedWallet, destinationAddress, selectedAsset, fields } = wizard;
  const memo = fields.memo.trim();
  return (
    <>
      <div className="flex flex-col gap-0.5 border-b border-border-default items-start pb-6">
        <p className="tracking-tight text-primary text-amount font-medium">
          {fields.amount === "" ? "0" : fields.amount}{" "}
          {selectedAsset === null ? fields.asset : selectedAsset.label}
        </p>
        <p className="text-body text-secondary">
          {t("DashboardPayments.onchainSend.toCounterparty", {
            counterparty:
              counterpartyName === ""
                ? t("DashboardPayments.onchainSend.counterparty")
                : counterpartyName,
          })}
        </p>
      </div>
      <DetailList variant="summary">
        <DetailRow label={t("DashboardPayments.onchainSend.to")}>
          {counterpartyName === "" ? "—" : counterpartyName}
        </DetailRow>
        <DetailRow label={t("DashboardPayments.onchainSend.destination")}>
          {destinationAddress === null ? "—" : shortenAddress(destinationAddress)}
        </DetailRow>
        <DetailRow label={t("DashboardPayments.onchainSend.sourceWallet")}>
          {sourceWalletName(selectedWallet)}
        </DetailRow>
        {memo === "" ? null : (
          <DetailRow label={t("DashboardPayments.onchainSend.memo")}>{memo}</DetailRow>
        )}
      </DetailList>
      {selectedWallet?.provider === "anchorage" ? (
        <p className="text-sm text-tertiary">
          {t("DashboardPayments.onchainSend.anchorageReview")}{" "}
          {fields.anchoragePurpose
            ? t(`DashboardPayments.onchainSend.anchoragePurposes.${fields.anchoragePurpose}`)
            : ""}
        </p>
      ) : null}
      {isFireblocksByokWallet(selectedWallet) ? (
        <p className="text-sm text-secondary">
          {t("DashboardPayments.onchainSend.fireblocksReview")}
        </p>
      ) : null}
    </>
  );
}

function ReviewStep({ wizard, counterpartyName }: StepProps) {
  const { transferResult } = wizard;
  const summary = (
    <section className="w-full space-y-4 rounded-none bg-transparent p-0">
      <ReviewSummary wizard={wizard} counterpartyName={counterpartyName} />
    </section>
  );
  // A finished transfer's outcome is the frame heading (the rail's
  // completionTitle); the step body adds only what that heading does not say.
  if (transferResult === null) {
    return summary;
  }
  return <OnchainSendResult transferResult={transferResult} summary={summary} />;
}

export function OnchainSendStepContent(props: StepProps) {
  const { wizard, counterpartyName } = props;
  switch (wizard.currentStepId) {
    case "DETAILS":
      return <DetailsStep {...props} />;
    case "REVIEW":
      return <ReviewStep wizard={wizard} counterpartyName={counterpartyName} />;
  }
}
