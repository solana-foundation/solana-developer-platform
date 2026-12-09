"use client";

import { Button } from "@sdp/ui/button";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { Modal } from "@sdp/ui/modal";
import { useState } from "react";
import { useTranslations } from "@/i18n/provider";
import type { IssuedApiKey } from "./api-key-mutations";
import { GeneratedApiKeyInput } from "./generated-key-input";

interface GeneratedApiKeyModalProps {
  apiKey: IssuedApiKey;
  message: string;
  /** Any close is Done: the secret is never shown again. */
  onDone: () => void;
}

function GeneratedApiKeyModal({ apiKey, message, onDone }: GeneratedApiKeyModalProps) {
  const t = useTranslations();
  const [copyLabel, setCopyLabel] = useState(() => t("DashboardCustody.copyValue"));

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(apiKey.key);
      setCopyLabel(t("DashboardCustody.copied"));
      window.setTimeout(() => setCopyLabel(t("DashboardCustody.copyValue")), 1200);
    } catch {
      setCopyLabel(t("DashboardCustody.unableToCopy", { label: "" }));
      window.setTimeout(() => setCopyLabel(t("DashboardCustody.copyValue")), 1600);
    }
  };

  return (
    <Modal
      isOpen
      onClose={onDone}
      ariaLabel={t("DashboardCustody.apiKeyGenerated")}
      closeLabel={t("DashboardCustody.closeGeneratedKeyModal")}
      contentClassName="p-6 text-left"
      size="md"
    >
      <p className="pr-12 text-sm font-semibold text-primary">
        {t("DashboardCustody.apiKeyGenerated")}
      </p>
      <p className="mt-2 text-sm text-secondary">{message}</p>

      <div className="mt-4 space-y-2">
        <Label htmlFor="generated-key-prefix">{t("DashboardCustody.keyPrefix")}</Label>
        <Input
          id="generated-key-prefix"
          readOnly
          value={apiKey.keyPrefix}
          className="h-9 font-mono text-xs"
        />
      </div>

      <div className="mt-4 space-y-2">
        <Label htmlFor="generated-key">{t("DashboardCustody.fullKeyShownOnce")}</Label>
        <GeneratedApiKeyInput value={apiKey.key} />
      </div>

      <div className="mt-5 flex items-center justify-end gap-2">
        <Button type="button" onClick={copy} variant="outline">
          {copyLabel}
        </Button>
        <Button type="button" onClick={onDone}>
          {t("Shared.SharedComponents.done")}
        </Button>
      </div>
    </Modal>
  );
}

export { GeneratedApiKeyModal };
