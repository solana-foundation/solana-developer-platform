"use client";

import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { Button } from "@sdp/ui/button";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { type ReactNode, useId } from "react";
import type { FundManagementModalAction } from "@/app/(session)/dashboard/[projectId]/issuance/[tokenId]/token-management-workspace.types";
import {
  getSignerWalletUnavailableReason,
  isValidSolanaAddressInput,
} from "@/app/(session)/dashboard/[projectId]/issuance/[tokenId]/token-management-workspace.utils";
import { TokenSignerSelect } from "@/app/(session)/dashboard/[projectId]/issuance/[tokenId]/token-signer-select";
import { formatReviewDecimalAmount } from "@/app/(session)/dashboard/[projectId]/payments/payments-presentation";
import { useLocale, useTranslations } from "@/i18n/provider";
import type { TokenTabProps } from "./token-page.shared";

type Ops = TokenTabProps["ops"];
type Translate = ReturnType<typeof useTranslations>;
type SupplyPatch = { address?: string; amount?: string; memo?: string };

/** What the open mint or burn form shows and allows, read from the token's operations. */
function readSupplyOperation(ops: Ops, action: FundManagementModalAction, t: Translate) {
  const mint = action === "mint";
  const form = mint ? ops.mintForm : ops.burnForm;
  const address = mint ? ops.mintForm.destination : ops.burnForm.source;
  const errors = mint ? ops.mintValidationErrors : ops.burnValidationErrors;
  const addressError = mint
    ? ops.mintValidationErrors.destination
    : ops.burnValidationErrors.source;
  const signer = ops.getActionSignerProps(action);
  const signerWallets = signer.signerWallets;
  // With several possible signers the form asks which one signs and keeps the picker once one
  // is chosen, so the choice stays readable and changeable; the action waits for a choice.
  const chooseSigner = signerWallets.length > 1;
  const blocked =
    !address.trim() ||
    !form.amount.trim() ||
    Boolean(ops.fundManagementDisabledReasons[action]) ||
    Boolean(signer.signerUnavailableReason) ||
    Boolean(getSignerWalletUnavailableReason(signerWallets, form.signingWalletId, t)) ||
    (chooseSigner && !form.signingWalletId);
  return {
    mint,
    form,
    address,
    errors,
    addressError,
    signer,
    signerWallets,
    chooseSigner,
    blocked,
  };
}

/** Writes a field of the mint form (its destination) or the burn form (its source). */
function updateSupplyForm(ops: Ops, mint: boolean, patch: SupplyPatch) {
  if (mint) {
    ops.setMintForm((previous) => ({
      ...previous,
      ...(patch.address !== undefined && { destination: patch.address }),
      ...(patch.amount !== undefined && { amount: patch.amount }),
      ...(patch.memo !== undefined && { memo: patch.memo }),
    }));
  } else {
    ops.setBurnForm((previous) => ({
      ...previous,
      ...(patch.address !== undefined && { source: patch.address }),
      ...(patch.amount !== undefined && { amount: patch.amount }),
      ...(patch.memo !== undefined && { memo: patch.memo }),
    }));
  }
}

/**
 * Mint or burn opened in place under the issued supply, as the design draws it: the address,
 * the amount and a memo, then the action and Cancel. The only possible signer signs; with
 * several, a picker asks which and keeps showing the choice. Burning says it cannot be undone.
 */
export function SupplyOperationForm({
  token,
  ops,
  action,
}: Pick<TokenTabProps, "token" | "ops"> & { action: FundManagementModalAction }) {
  const t = useTranslations();
  const locale = useLocale();
  const id = useId();
  const {
    mint,
    form,
    address,
    errors,
    addressError,
    signer,
    signerWallets,
    chooseSigner,
    blocked,
  } = readSupplyOperation(ops, action, t);
  const update = (patch: SupplyPatch) => updateSupplyForm(ops, mint, patch);
  const walletsListId = `${id}-wallets`;

  return (
    <form
      data-supply-operation={action}
      className="flex max-w-lg flex-col gap-4 pt-1 pb-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!blocked) ops.submitFundManagementAction(action);
      }}
    >
      {chooseSigner ? (
        <TokenSignerSelect
          signerWallets={signerWallets}
          signerWalletId={form.signingWalletId}
          signerUnavailableReason={signer.signerUnavailableReason}
          onSignerWalletIdChange={signer.onSignerWalletIdChange}
          disabled={ops.isPending}
        />
      ) : null}
      <FormField
        id={`${id}-address`}
        label={t(mint ? "DashboardIssuance.forms.destination" : "DashboardIssuance.forms.source")}
        error={addressError}
      >
        <Input
          id={`${id}-address`}
          size="xl"
          autoComplete="off"
          list={walletsListId}
          placeholder={t("DashboardIssuance.newDesign.operations.addressPlaceholder")}
          value={address}
          aria-invalid={Boolean(addressError)}
          onChange={(event) => update({ address: event.currentTarget.value })}
        />
        {/* The project's wallets as suggestions; any Solana address can still be typed. */}
        <WalletSuggestions id={walletsListId} wallets={ops.authorityWallets} />
      </FormField>
      <FormField
        id={`${id}-amount`}
        label={t("DashboardIssuance.forms.amount")}
        error={errors.amount}
      >
        <Input
          id={`${id}-amount`}
          size="xl"
          autoComplete="off"
          inputMode="decimal"
          placeholder={t("DashboardIssuance.newDesign.operations.amountPlaceholder")}
          value={form.amount}
          aria-invalid={Boolean(errors.amount)}
          onChange={(event) => update({ amount: event.currentTarget.value.replace(/[\s,]/g, "") })}
        />
      </FormField>
      <FormField id={`${id}-memo`} label={t("DashboardIssuance.forms.memo")}>
        <Input
          id={`${id}-memo`}
          size="xl"
          autoComplete="off"
          placeholder={t("DashboardIssuance.newDesign.operations.memoPlaceholder")}
          value={form.memo}
          onChange={(event) => update({ memo: event.currentTarget.value })}
        />
      </FormField>
      {mint ? null : (
        <p className="text-body text-warning">
          {t("DashboardIssuance.newDesign.operations.burnWarning")}
        </p>
      )}
      <div className="flex items-center gap-4 [--button-height-md:2.125rem] @xl:[--button-height-md:1.75rem]">
        <Button
          type="submit"
          size="sm"
          variant={mint ? "default" : "destructive"}
          disabled={ops.isPending || blocked}
        >
          <SubmitLabel mint={mint} amount={form.amount} symbol={token.symbol} locale={locale} />
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={ops.isPending}
          onClick={ops.closeFundManagementModal}
        >
          {t("DashboardIssuance.workspace.cancel")}
        </Button>
      </div>
    </form>
  );
}

/** What the open lock form shows and allows, read from the token's operations. */
function readLockSupply(ops: Ops, t: Translate) {
  const remaining = ops.lockSupplyRemaining ?? "";
  const needsMint = !ops.lockSupplyMinted && /[1-9]/.test(remaining);
  const { destination, signingWalletId } = ops.lockSupplyForm;
  const signer = ops.lockSupplySignerSelection;
  // As for mint and burn, the picker stays once a signer is chosen.
  const chooseSigner = signer.wallets.length > 1;
  const destinationInvalid =
    needsMint && destination.trim().length > 0 && !isValidSolanaAddressInput(destination);
  const blocked =
    (needsMint && !destination.trim()) ||
    destinationInvalid ||
    !signingWalletId ||
    Boolean(signer.unavailableReason) ||
    Boolean(getSignerWalletUnavailableReason(signer.wallets, signingWalletId, t));
  return {
    needsMint,
    destination,
    signingWalletId,
    signer,
    chooseSigner,
    destinationInvalid,
    blocked,
  };
}

/** The lock's action: a retry of the lock alone, Mint and lock, or the bare lock. */
function lockSupplyLabel(ops: Ops, needsMint: boolean, t: Translate) {
  if (ops.lockSupplyRevokeFailed) return t("DashboardIssuance.management.lockSupplyRetryRevoke");
  return needsMint
    ? t("DashboardIssuance.newDesign.operations.mintAndLock")
    : t("DashboardIssuance.management.lockSupplyConfirm");
}

/**
 * Lock supply opened in place under the supply cap, as the design draws it: where the rest of
 * the supply goes, what locking means, then Mint and lock and Cancel. With nothing left to mint
 * it is a bare lock. If the mint landed and the lock did not, it says so and retries the lock.
 */
export function LockSupplyForm({ ops }: Pick<TokenTabProps, "ops">) {
  const t = useTranslations();
  const id = useId();
  const {
    needsMint,
    destination,
    signingWalletId,
    signer,
    chooseSigner,
    destinationInvalid,
    blocked,
  } = readLockSupply(ops, t);
  const walletsListId = `${id}-wallets`;

  return (
    <form
      data-supply-operation="lock"
      className="flex max-w-lg flex-col gap-4 pt-1 pb-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!blocked) void ops.handleLockSupply();
      }}
    >
      {chooseSigner ? (
        <TokenSignerSelect
          signerWallets={signer.wallets}
          signerWalletId={signingWalletId}
          signerUnavailableReason={signer.unavailableReason}
          onSignerWalletIdChange={(value) =>
            ops.setLockSupplyForm((previous) => ({ ...previous, signingWalletId: value }))
          }
          disabled={ops.isPending}
        />
      ) : null}
      {needsMint ? (
        <FormField
          id={`${id}-destination`}
          label={t("DashboardIssuance.forms.destination")}
          error={destinationInvalid ? t("DashboardIssuance.forms.enterSolanaAddress") : null}
        >
          <Input
            id={`${id}-destination`}
            size="xl"
            autoComplete="off"
            list={walletsListId}
            placeholder={t("DashboardIssuance.newDesign.operations.addressPlaceholder")}
            value={destination}
            aria-invalid={destinationInvalid}
            disabled={ops.isPending}
            onChange={(event) => {
              const next = event.currentTarget.value;
              ops.setLockSupplyForm((previous) => ({ ...previous, destination: next }));
            }}
          />
          <WalletSuggestions id={walletsListId} wallets={ops.authorityWallets} />
        </FormField>
      ) : null}
      <LockSupplyNotice revokeFailed={ops.lockSupplyRevokeFailed} />
      <div className="flex items-center gap-4 [--button-height-md:2.125rem] @xl:[--button-height-md:1.75rem]">
        <Button type="submit" size="sm" variant="destructive" disabled={ops.isPending || blocked}>
          {lockSupplyLabel(ops, needsMint, t)}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={ops.isPending}
          onClick={ops.closeLockSupplyModal}
        >
          {t("DashboardIssuance.workspace.cancel")}
        </Button>
      </div>
    </form>
  );
}

/** What locking means, or, when the mint landed and the lock did not, that the lock failed. */
function LockSupplyNotice({ revokeFailed }: { revokeFailed: boolean }) {
  const t = useTranslations();
  return revokeFailed ? (
    <p className="text-body text-error">
      {t("DashboardIssuance.management.lockSupplyPartialTitle")}.{" "}
      {t("DashboardIssuance.management.lockSupplyPartialBody")}
    </p>
  ) : (
    <p className="text-body text-warning">
      {t("DashboardIssuance.newDesign.operations.lockWarning")}
    </p>
  );
}

/** The project's wallets offered under an address field, by label where they have one. */
function WalletSuggestions({ id, wallets }: { id: string; wallets: PaymentsDashboardWallet[] }) {
  return (
    <datalist id={id}>
      {wallets.map((wallet) => (
        <option key={wallet.id} value={wallet.publicKey}>
          {wallet.label?.trim() || wallet.publicKey}
        </option>
      ))}
    </datalist>
  );
}

/**
 * "Mint tokens" until an amount is entered, then the amount with the token's symbol in a chip
 * a shade darker than the button ("Mint 5.00 vUSD"), as the design labels the action.
 */
function SubmitLabel({
  mint,
  amount,
  symbol,
  locale,
}: {
  mint: boolean;
  amount: string;
  symbol: string;
  locale: string;
}) {
  const t = useTranslations();
  const value = Number(amount);
  if (!amount.trim() || !Number.isFinite(value) || value <= 0) {
    return t(
      mint ? "DashboardIssuance.management.mintTokens" : "DashboardIssuance.management.burnTokens"
    );
  }
  const formatted = formatReviewDecimalAmount(amount, locale);
  return (
    <>
      {t(
        mint
          ? "DashboardIssuance.newDesign.operations.mintAmount"
          : "DashboardIssuance.newDesign.operations.burnAmount",
        { amount: formatted }
      )}
      <span className="ml-1.5 inline-flex h-5 items-center rounded-control bg-current/15 px-1.5">
        {symbol}
      </span>
    </>
  );
}

function FormField({
  id,
  label,
  error,
  children,
}: {
  id: string;
  label: string;
  error?: string | null;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id} className="flex h-4 items-center text-meta font-normal text-secondary">
        {label}
      </Label>
      {children}
      {error ? <p className="text-meta text-error">{error}</p> : null}
    </div>
  );
}
