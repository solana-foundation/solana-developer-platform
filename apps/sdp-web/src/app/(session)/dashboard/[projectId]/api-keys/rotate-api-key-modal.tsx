"use client";

import { Button } from "@sdp/ui/button";
import { Modal } from "@sdp/ui/modal";
import { useState } from "react";
import { useSWRConfig } from "swr";
import { useTranslations } from "@/i18n/provider";
import { useOutcomeUnknownNotice } from "@/lib/use-outcome-unknown";
import { type ApiKeyRequestFailure, type IssuedApiKey, rotateApiKey } from "./api-key-mutations";
import { apiKeysQueryKeys, evictApiKeys } from "./api-keys-query-key";
import { GeneratedApiKeyModal } from "./generated-key-modal";

type RotateStage =
  | { kind: "confirming" }
  | { kind: "submitting" }
  | { kind: "failed"; error: string }
  | { kind: "showingSecret"; apiKey: IssuedApiKey }
  | { kind: "leaving" };

/**
 * Confirms a rotation, then shows the replacement's secret from the rotation's own answer.
 * Mount it only while open: each mount starts at the confirmation.
 */
export function RotateApiKeyModal({
  keyId,
  keyName,
  onCancel,
  onDone,
}: {
  keyId: string;
  keyName: string;
  onCancel: () => void;
  onDone: (replacementKeyId: string) => void;
}) {
  const t = useTranslations();
  const { mutate } = useSWRConfig();
  const notice = useOutcomeUnknownNotice(apiKeysQueryKeys.isApiKeysKey);
  const [stage, setStage] = useState<RotateStage>({ kind: "confirming" });

  const failedStage = (failure: ApiKeyRequestFailure): RotateStage => {
    switch (failure.kind) {
      case "refused":
        return { kind: "failed", error: failure.error };
      case "outcomeUnknown":
        // A replacement may exist, so the list is read afresh.
        void evictApiKeys(mutate, []);
        return notice(failure.answer)
          ? { kind: "confirming" }
          : { kind: "failed", error: t("Shared.idempotency.outcomeUnknownCheckList") };
      default: {
        const unknownFailure: never = failure;
        throw new Error(`Unknown API key failure: ${JSON.stringify(unknownFailure)}`);
      }
    }
  };

  const rotate = async () => {
    setStage({ kind: "submitting" });
    const result = await rotateApiKey(keyId);
    if (result.ok) {
      setStage({ kind: "showingSecret", apiKey: result.value });
      return;
    }
    // The key's page is mounted behind the dialog: reading it again shows a key an earlier,
    // unanswered rotation already deactivated.
    void mutate(apiKeysQueryKeys.detail(keyId));
    setStage(failedStage(result.failure));
  };

  switch (stage.kind) {
    case "showingSecret":
      return (
        <GeneratedApiKeyModal
          apiKey={stage.apiKey}
          message={t("DashboardCustody.apiKeyRotatedPreviousStopped")}
          onDone={() => {
            setStage({ kind: "leaving" });
            onDone(stage.apiKey.id);
          }}
        />
      );
    case "leaving":
      return null;
    case "confirming":
    case "submitting":
    case "failed": {
      const submitting = stage.kind === "submitting";
      return (
        <Modal
          isOpen
          onClose={onCancel}
          ariaLabel={t("DashboardCustody.rotateApiKeyTitle", { name: keyName })}
          closeLabel={t("DashboardCustody.closeConfirmationModal")}
          closeDisabled={submitting}
          contentClassName="rounded-xl p-5 text-left"
          size="sm"
        >
          <p className="pr-10 text-sm font-medium text-primary">
            {t("DashboardCustody.rotateApiKeyTitle", { name: keyName })}
          </p>
          <p className="mt-2 text-sm text-secondary">
            {t("DashboardCustody.rotateApiKeyDescription")}
          </p>
          {stage.kind === "failed" ? (
            <p role="alert" className="mt-3 text-sm text-error">
              {stage.error}
            </p>
          ) : null}
          <div className="mt-4 flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={onCancel} disabled={submitting}>
              {t("DashboardCustody.cancel")}
            </Button>
            <Button
              type="button"
              onClick={() => void rotate()}
              disabled={submitting}
              loading={submitting}
            >
              {t("DashboardCustody.rotateApiKeyConfirm")}
            </Button>
          </div>
        </Modal>
      );
    }
    default: {
      const unknownStage: never = stage;
      throw new Error(`Unknown rotate stage: ${String(unknownStage)}`);
    }
  }
}
