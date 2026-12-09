"use client";

import { Button } from "@sdp/ui/button";
import { Modal } from "@sdp/ui/modal";
import { useState, useTransition } from "react";
import { useTranslations } from "@/i18n/provider";
import { rotateApiKeyAction } from "./actions";

/**
 * Confirms a rotation. On success the caller moves to the new key, whose page shows the new
 * secret once; a refusal (the key was already rotated) stays here with the API's message.
 */
export function RotateApiKeyModal({
  keyId,
  keyName,
  open,
  onClose,
  onRotated,
}: {
  keyId: string;
  keyName: string;
  open: boolean;
  onClose: () => void;
  onRotated: (newKeyId: string) => void;
}) {
  const t = useTranslations();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    if (isPending) return;
    setError(null);
    onClose();
  };

  const rotate = () => {
    startTransition(async () => {
      const result = await rotateApiKeyAction(keyId);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setError(null);
      onRotated(result.keyId);
    });
  };

  return (
    <Modal
      isOpen={open}
      onClose={close}
      ariaLabel={t("DashboardCustody.rotateApiKeyTitle", { name: keyName })}
      closeLabel={t("DashboardCustody.closeConfirmationModal")}
      closeDisabled={isPending}
      contentClassName="rounded-xl p-5 text-left"
      size="sm"
    >
      <p className="pr-10 text-sm font-medium text-primary">
        {t("DashboardCustody.rotateApiKeyTitle", { name: keyName })}
      </p>
      <p className="mt-2 text-sm text-secondary">{t("DashboardCustody.rotateApiKeyDescription")}</p>
      {error === null ? null : (
        <p role="alert" className="mt-3 text-sm text-error">
          {error}
        </p>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <Button type="button" variant="secondary" onClick={close} disabled={isPending}>
          {t("DashboardCustody.cancel")}
        </Button>
        <Button type="button" onClick={rotate} loading={isPending}>
          {t("DashboardCustody.rotateApiKeyConfirm")}
        </Button>
      </div>
    </Modal>
  );
}
