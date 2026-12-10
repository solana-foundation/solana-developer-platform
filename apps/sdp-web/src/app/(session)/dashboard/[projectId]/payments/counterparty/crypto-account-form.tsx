"use client";

import type { CounterpartyAccount, CounterpartyAccountResponse } from "@sdp/types/counterparties";
import { Button } from "@sdp/ui/button";
import { Combobox } from "@sdp/ui/combobox";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { PlusIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { toast } from "sonner";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { useTranslations } from "@/i18n/provider";
import { dashboardFetch } from "@/lib/dashboard-fetch";
import { fetchResultAnswer } from "@/lib/idempotency";
import { useOutcomeUnknownNotice } from "@/lib/use-outcome-unknown";
import { CRYPTO_ACCOUNT_NETWORKS, type CryptoAccountNetwork } from "./counterparty-create-schemas";

type AddPhase = "idle" | "submitting";

const NETWORK_LABELS: Record<CryptoAccountNetwork, string> = {
  solana: "Solana",
};

const NETWORK_OPTIONS = CRYPTO_ACCOUNT_NETWORKS.map((value) => ({
  value,
  label: NETWORK_LABELS[value],
}));

interface CryptoAccountFormProps {
  counterpartyId: string;
  onAdded?: (account: CounterpartyAccount) => void;
  /** Rendered at the start of the form's action row (e.g. the phase's Skip/Done button). */
  footerStart?: ReactNode;
}

export function CryptoAccountForm({
  counterpartyId,
  onAdded,
  footerStart,
}: CryptoAccountFormProps) {
  const t = useTranslations();
  const notice = useOutcomeUnknownNotice(paymentsQueryKeys.isCounterpartyListKey);
  const [label, setLabel] = useState("");
  const [network, setNetwork] = useState<CryptoAccountNetwork>("solana");
  const [address, setAddress] = useState("");

  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<AddPhase>("idle");
  const submittingRef = useRef(false);

  const trimmedAddress = address.trim();
  const busy = phase === "submitting";

  async function createAccount() {
    if (!trimmedAddress || submittingRef.current) return;
    submittingRef.current = true;
    setPhase("submitting");
    setError(null);

    const result = await dashboardFetch<{ data: CounterpartyAccountResponse }>(
      `/api/dashboard/counterparty/${encodeURIComponent(counterpartyId)}/accounts`,
      {
        method: "POST",
        body: {
          accountKind: "crypto_wallet",
          label: label.trim() || undefined,
          details: { network, address: trimmedAddress },
        },
      }
    );

    submittingRef.current = false;

    if (!result.ok) {
      setPhase("idle");
      if (notice(fetchResultAnswer(result))) return;
      setError(result.error);
      toast.error(result.error, { position: "bottom-right" });
      return;
    }

    const account = result.data?.data?.account;
    if (account) onAdded?.(account);
    toast.success(t("DashboardPayments.counterparty.cryptoAccountAttached"), {
      position: "bottom-right",
    });
    setLabel("");
    setAddress("");
    setPhase("idle");
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-2">
        <Label htmlFor="account-label">
          {t("DashboardPayments.counterparty.label")}{" "}
          <span className="font-normal text-muted">
            {t("DashboardPayments.counterparty.optional")}
          </span>
        </Label>
        <Input
          id="account-label"
          size="xl"
          placeholder={t("DashboardPayments.counterparty.accountLabelPlaceholder")}
          value={label}
          disabled={busy}
          onChange={(e) => setLabel(e.target.value)}
        />
      </div>

      <Combobox
        label={t("DashboardPayments.counterparty.network")}
        value={network}
        onChange={(next) => {
          const match = CRYPTO_ACCOUNT_NETWORKS.find((n) => n === next);
          if (match) setNetwork(match);
        }}
        options={NETWORK_OPTIONS}
        placeholder={t("DashboardPayments.counterparty.selectNetwork")}
        searchable={false}
        disabled={busy}
      />

      <div className="flex flex-col gap-2">
        <Label htmlFor="account-address">{t("DashboardPayments.counterparty.walletAddress")}</Label>
        <Input
          id="account-address"
          size="xl"
          placeholder={t("DashboardPayments.counterparty.destinationWalletAddress")}
          value={address}
          disabled={busy}
          onChange={(e) => setAddress(e.target.value)}
        />
      </div>

      {error && <p className="text-sm text-error">{error}</p>}

      <div className="flex items-center justify-end gap-3">
        {footerStart ? <div className="mr-auto">{footerStart}</div> : null}
        <Button
          type="button"
          onClick={() => void createAccount()}
          disabled={!trimmedAddress}
          loading={busy}
          iconLeft={<PlusIcon />}
        >
          {t("DashboardPayments.counterparty.addAccount")}
        </Button>
      </div>
    </div>
  );
}
