"use client";
import { WALLET_SIGNING_MODES } from "@sdp/types/custody";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { Select, SelectItem } from "@sdp/ui/select";
import { z } from "zod";
import { walletSigningSchema } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-signing-schema";
import { useTranslations } from "@/i18n/provider";
import { useZodForm } from "@/lib/use-zod-form";

const mode = z.enum(WALLET_SIGNING_MODES);
export function useWalletSigningForm() {
  const t = useTranslations();
  return useZodForm(walletSigningSchema, { signingMode: "automated", privyOwnerId: "" }, () =>
    t("DashboardCustody.signingQuorumInvalid")
  );
}

export function WalletSigningFields({ form }: { form: ReturnType<typeof useWalletSigningForm> }) {
  const t = useTranslations();
  const approval = form.values.signingMode === "approval_required";
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="signing-mode">{t("DashboardCustody.signingMode")}</Label>
        <Select
          id="signing-mode"
          name="signingMode"
          ariaLabel={t("DashboardCustody.signingMode")}
          size="xl"
          value={form.values.signingMode}
          onValueChange={(value) =>
            form.setFields({ signingMode: mode.parse(value), privyOwnerId: "" })
          }
        >
          <SelectItem value="automated">{t("DashboardCustody.signingAutomated")}</SelectItem>
          <SelectItem value="approval_required">{t("DashboardCustody.signingApproval")}</SelectItem>
        </Select>
        <p className="text-body text-secondary">
          {approval
            ? t("DashboardCustody.signingReviewHint")
            : t("DashboardCustody.signingAutomaticHint")}
        </p>
      </div>
      {approval && (
        <div className="space-y-2">
          <Label htmlFor="privy-owner">{t("DashboardCustody.signingQuorum")}</Label>
          <Input
            size="xl"
            name="privyOwnerId"
            id="privy-owner"
            autoComplete="off"
            spellCheck={false}
            value={form.values.privyOwnerId}
            onChange={(event) => form.setField("privyOwnerId", event.target.value)}
            aria-required
            aria-invalid={!!form.errors.privyOwnerId}
            aria-describedby={form.errors.privyOwnerId && "privy-owner-error"}
          />
          {form.errors.privyOwnerId && (
            <p id="privy-owner-error" role="alert" className="text-body text-critical">
              {form.errors.privyOwnerId}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
