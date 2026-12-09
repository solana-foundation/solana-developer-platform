"use client";

import { Button } from "@sdp/ui/button";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { Modal } from "@sdp/ui/modal";
import { useState } from "react";
import { toast } from "sonner";
import { z } from "zod";
import { useTranslations } from "@/i18n/provider";
import { useZodForm } from "@/lib/use-zod-form";
import { type RevokedRecurringPayments, revokeApiKey } from "./api-key-mutations";

type RevokeStage =
  | { kind: "confirming" }
  | { kind: "submitting" }
  | { kind: "failed"; error: string };

const deleteApiKeyFormSchema = z.object({
  confirmation: z.string(),
  cancelRecurringPayments: z.boolean(),
});

function revokedMessage(
  keyName: string,
  recurring: RevokedRecurringPayments,
  t: ReturnType<typeof useTranslations>
): string {
  const deactivated = t("DashboardCustody.apiKeyDeactivated", { name: keyName.trim() });
  // The key is revoked either way; a payment that could not be canceled is reported so it can
  // be canceled on its own.
  return recurring === null
    ? deactivated
    : `${deactivated} ${t("DashboardCustody.apiKeyRecurringCanceled", recurring)}`;
}

/** Revokes a key once its name is typed. Mount it only while open: each mount starts empty. */
export function DeleteApiKeyModal({
  keyId,
  keyName,
  onCancel,
  onRevoked,
}: {
  keyId: string;
  keyName: string;
  onCancel: () => void;
  onRevoked: () => void;
}) {
  const t = useTranslations();
  const [stage, setStage] = useState<RevokeStage>({ kind: "confirming" });
  const submitting = stage.kind === "submitting";
  const form = useZodForm(deleteApiKeyFormSchema, {
    confirmation: "",
    cancelRecurringPayments: false,
  });
  const canSubmit = form.values.confirmation.trim() === keyName.trim();

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = form.validate();
    if (!parsed.ok || !canSubmit || submitting) return;

    setStage({ kind: "submitting" });
    const result = await revokeApiKey({
      keyId,
      confirmation: parsed.data.confirmation,
      cancelRecurringPayments: parsed.data.cancelRecurringPayments,
    });
    if (!result.ok) {
      setStage({ kind: "failed", error: result.failure.error });
      return;
    }
    toast.success(revokedMessage(keyName, result.value, t), { position: "bottom-right" });
    onRevoked();
  };

  return (
    <Modal
      isOpen
      onClose={onCancel}
      ariaLabel={t("DashboardCustody.apiKeyDetail.revokeTitle")}
      closeLabel={t("DashboardCustody.closeConfirmationModal")}
      closeDisabled={submitting}
      contentClassName="rounded-xl p-5 text-left"
      size="sm"
    >
      <p className="pr-10 text-sm font-medium text-primary">
        {t("DashboardCustody.apiKeyDetail.revokeTitle")}
      </p>
      <p className="mt-2 text-sm text-secondary">
        {t("DashboardCustody.apiKeyDetail.revokeDescription")}
      </p>
      <p className="mt-2 text-sm">
        {t("DashboardCustody.typeKeyNameToConfirm", { name: keyName })}
      </p>

      <form onSubmit={handleSubmit} className="mt-4 space-y-3">
        <Label htmlFor={`confirm-${keyId}`} className="text-sm">
          {t("DashboardCustody.confirmKeyName")}
        </Label>
        <Input
          id={`confirm-${keyId}`}
          name="confirmation"
          value={form.values.confirmation}
          onChange={(event) => form.setField("confirmation", event.currentTarget.value)}
          placeholder={t("DashboardCustody.deleteApiKeyPlaceholder")}
          autoFocus
          autoComplete="off"
          disabled={submitting}
        />

        <label className="flex items-start gap-2 text-sm text-secondary">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={form.values.cancelRecurringPayments}
            onChange={(event) =>
              form.setField("cancelRecurringPayments", event.currentTarget.checked)
            }
            disabled={submitting}
          />
          <span>
            <span className="block text-primary">
              {t("DashboardCustody.apiKeyCancelRecurringPayments")}
            </span>
            {t("DashboardCustody.apiKeyCancelRecurringPaymentsHelp")}
          </span>
        </label>

        {stage.kind === "failed" ? (
          <p role="alert" className="text-sm text-error">
            {stage.error}
          </p>
        ) : null}

        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onCancel} disabled={submitting}>
            {t("DashboardCustody.cancel")}
          </Button>
          <Button
            type="submit"
            variant="destructive"
            disabled={!canSubmit || submitting}
            loading={submitting}
          >
            {t("DashboardCustody.apiKeyDetail.revokeConfirm")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
