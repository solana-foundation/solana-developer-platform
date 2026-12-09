"use client";

import { Button } from "@sdp/ui/button";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { Modal } from "@sdp/ui/modal";
import { toast } from "sonner";
import { useTranslations } from "@/i18n/provider";
import { useCopy } from "@/lib/use-copy";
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
  const { copied, copy } = useCopy(1200);

  const copyKey = async () => {
    try {
      await copy(apiKey.key);
    } catch {
      toast.error(t("DashboardCustody.apiKeyCopyFailed"));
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
        <Button type="button" onClick={() => void copyKey()} variant="outline">
          {copied ? t("DashboardCustody.copied") : t("DashboardCustody.copyValue")}
        </Button>
        <Button type="button" onClick={onDone}>
          {t("Shared.SharedComponents.done")}
        </Button>
      </div>
    </Modal>
  );
}

export { GeneratedApiKeyModal };
