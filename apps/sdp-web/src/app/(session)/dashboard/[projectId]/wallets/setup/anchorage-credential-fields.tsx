"use client";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { useTranslations } from "@/i18n/provider";

/** Secret inputs live only in the current form, never in browser storage. */
export function AnchorageCredentialFields({ disabled = false }: { disabled?: boolean }) {
  const t = useTranslations();
  return (
    <div className="space-y-4">
      <p className="text-sm text-tertiary">{t("DashboardCustody.anchorageCredentialHint")}</p>
      {(
        [
          ["apiKey", "DashboardCustody.providerAnchorageApiKey", "password"],
          ["signingKeyHex", "DashboardCustody.providerAnchorageSigningKey", "password"],
          ["walletId", "DashboardCustody.providerAnchorageWalletId", "text"],
        ] as const
      ).map(([name, label, type]) => (
        <div key={name} className="space-y-2">
          <Label htmlFor={`anchorage-${name}`}>{t(label)}</Label>
          <Input
            id={`anchorage-${name}`}
            name={name}
            type={type}
            required
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            {...(name === "signingKeyHex"
              ? { pattern: "[0-9a-fA-F]{64}", minLength: 64, maxLength: 64 }
              : {})}
          />
        </div>
      ))}
    </div>
  );
}
