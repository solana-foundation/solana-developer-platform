"use client";

import type { CounterpartyAccount, CounterpartyAccountResponse } from "@sdp/types/counterparties";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { useState } from "react";
import { toast } from "sonner";
import { SOLANA_ADDRESS } from "@/app/(session)/dashboard/[projectId]/payments/counterparty/counterparty-create-schemas";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { useTranslations } from "@/i18n/provider";
import { dashboardFetch } from "@/lib/dashboard-fetch";
import { fetchResultAnswer } from "@/lib/idempotency";
import { useOutcomeUnknownNotice } from "@/lib/use-outcome-unknown";

type Phase = "idle" | "adding";

interface NewSolanaAddressFormProps {
  counterpartyId: string;
  /** Prefixes the fields' ids, so each form a page opens keeps its own. */
  idPrefix: string;
  /** Called with the saved address; the caller picks it and closes the form. */
  onAdded: (account: CounterpartyAccount) => void;
  onCancel: () => void;
  className?: string;
}

/**
 * "New Solana address", opened under the field that needs one, as the design does rather than in
 * a dialog: a label, the address, and one action that saves it.
 */
export function NewSolanaAddressForm({
  counterpartyId,
  idPrefix,
  onAdded,
  onCancel,
  className,
}: NewSolanaAddressFormProps) {
  const t = useTranslations();
  const notice = useOutcomeUnknownNotice(paymentsQueryKeys.isCounterpartyListKey);
  const [label, setLabel] = useState("");
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const trimmedAddress = address.trim();
  const busy = phase === "adding";
  const hasAddress = trimmedAddress !== "";
  const canSubmit = hasAddress && !busy;

  async function save() {
    if (!SOLANA_ADDRESS.test(trimmedAddress)) {
      setError(t("DashboardPayments.counterparty.validation.invalidAddress"));
      return;
    }
    setError(null);
    setPhase("adding");
    const result = await dashboardFetch<{ data: CounterpartyAccountResponse }>(
      `/api/dashboard/counterparty/${encodeURIComponent(counterpartyId)}/accounts`,
      {
        method: "POST",
        body: {
          accountKind: "crypto_wallet",
          label: label.trim() || undefined,
          details: { network: "solana", address: trimmedAddress },
        },
      }
    );
    if (!result.ok) {
      setPhase("idle");
      if (notice(fetchResultAnswer(result))) return;
      setError(result.error);
      return;
    }
    const account = result.data?.data?.account;
    toast.success(t("DashboardPayments.counterparty.addressAdded"));
    if (account) {
      onAdded(account);
    } else {
      onCancel();
    }
  }

  return (
    <div
      data-slot="new-solana-address"
      className={cn(
        "flex flex-col gap-4 rounded-[var(--corner-card)] border border-border-default p-4",
        className
      )}
    >
      <p className="mb-1 text-body font-medium text-primary">
        {t("DashboardPayments.counterparty.newSolanaAddress")}
      </p>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${idPrefix}-label`}>{t("DashboardPayments.counterparty.label")}</Label>
        <Input
          id={`${idPrefix}-label`}
          size="xl"
          autoComplete="off"
          placeholder={t("DashboardPayments.counterparty.addressLabelPlaceholder")}
          value={label}
          disabled={busy}
          onChange={(event) => setLabel(event.currentTarget.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${idPrefix}-address`}>{t("DashboardPayments.counterparty.address")}</Label>
        <Input
          id={`${idPrefix}-address`}
          size="xl"
          autoComplete="off"
          spellCheck={false}
          inputClassName="font-mono text-body! placeholder:font-sans"
          placeholder={t("DashboardPayments.counterparty.addressPlaceholder")}
          value={address}
          disabled={busy}
          aria-invalid={error ? true : undefined}
          onChange={(event) => {
            setAddress(event.currentTarget.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && canSubmit) {
              event.preventDefault();
              void save();
            }
          }}
        />
        {error ? <p className="text-body text-error">{error}</p> : null}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-3 [--button-height-md:1.875rem]">
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
          {t("DashboardPayments.counterparty.cancel")}
        </Button>
        {/* An action that cannot run yet is the design's outline on the control wash, not a
            faded primary. */}
        <Button
          type="button"
          variant={hasAddress ? "default" : "outline"}
          size="sm"
          disabled={!hasAddress}
          loading={busy}
          className={cn(!hasAddress && "opacity-100 text-tertiary bg-fill")}
          onClick={() => void save()}
        >
          {t("DashboardPayments.counterparty.addAddress")}
        </Button>
      </div>
    </div>
  );
}
