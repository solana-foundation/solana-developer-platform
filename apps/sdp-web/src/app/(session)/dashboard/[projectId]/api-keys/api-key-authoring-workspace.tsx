"use client";

import type { Action } from "@sdp/types/actions";
import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { Button } from "@sdp/ui/button";
import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { WizardFrame } from "@/components/wizard-frame";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useTranslations } from "@/i18n/provider";
import { invalidateQuickStartStatus } from "@/lib/dashboard-quick-start";
import { selectActiveDashboardTab, useDashboardTab } from "@/lib/dashboard-url-state";
import { invalidAllowedIps } from "@/lib/ip-allowlist-input";
import { useClientNow } from "@/lib/use-client-now";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { useOutcomeUnknownNotice } from "@/lib/use-outcome-unknown";
import {
  type ApiKeyAuthoringDraft,
  type ApiKeyCreateForm,
  apiKeyCreateDraft,
  createApiKeyCreateForm,
  resolveApiKeyExpiry,
  walletScopeOf,
} from "./api-key-authoring";
import {
  ApiKeyAccessSection,
  ApiKeyExpirySection,
  ApiKeyNameSection,
  ApiKeySecuritySection,
  ApiKeyWalletsSection,
} from "./api-key-create-sections";
import { API_KEY_NEW_TABS } from "./api-key-detail-tabs";
import { type ApiKeyDraftFailure, createApiKey, type IssuedApiKey } from "./api-key-mutations";
import { apiKeyExpiryError } from "./api-key-presentation";
import { API_KEYS_PAGE_PATH, fetchApiKeyWalletsClient } from "./api-keys.data";
import { apiKeysQueryKeys, evictApiKeys } from "./api-keys-query-key";
import { GeneratedApiKeyModal } from "./generated-key-modal";

type SubmitStage =
  | { kind: "editing" }
  | { kind: "submitting" }
  | { kind: "failed"; error: string }
  | { kind: "showingSecret"; apiKey: IssuedApiKey }
  | { kind: "leaving" };

function submitLocked(stage: SubmitStage): boolean {
  switch (stage.kind) {
    case "editing":
    case "failed":
      return false;
    case "submitting":
    case "showingSecret":
    case "leaving":
      return true;
    default: {
      const unknownStage: never = stage;
      throw new Error(`Unknown submit stage: ${String(unknownStage)}`);
    }
  }
}

function footerNotice(
  stage: SubmitStage,
  expiryError: string | null,
  allowedIpsInvalidOffTab: boolean,
  t: ReturnType<typeof useTranslations>
): string | null {
  if (stage.kind === "failed") return stage.error;
  if (expiryError !== null) return expiryError;
  if (allowedIpsInvalidOffTab) return t("DashboardCustody.apiKeySecurityAllowedIpsInvalid");
  return null;
}

const EMPTY_STEP = [{ label: "", title: "" }];

const EXPIRY_CLOCK_INTERVAL_MS = 30_000;

type ApiKeyAuthoringWorkspaceProps = {
  initialWallets: PaymentsDashboardWallet[];
  /** The actions this deployment's release channel lets a key hold. */
  offeredActions: Action[];
};

export function ApiKeyAuthoringWorkspace({
  initialWallets,
  offeredActions,
}: ApiKeyAuthoringWorkspaceProps) {
  const t = useTranslations();
  const router = useRouter();
  const href = useProjectHref();
  const formId = useId();
  const { mutate } = useSWRConfig();
  const { data: wallets } = useSWR(apiKeysQueryKeys.wallets(), fetchApiKeyWalletsClient, {
    fallbackData: initialWallets,
  });
  const notice = useOutcomeUnknownNotice(apiKeysQueryKeys.isApiKeysKey);
  const { selectedProjectId } = useDashboardWorkspace();
  const activeTab = selectActiveDashboardTab(API_KEY_NEW_TABS, useDashboardTab());
  const [form, setForm] = useState<ApiKeyCreateForm>(() => createApiKeyCreateForm(offeredActions));
  const [stage, setStage] = useState<SubmitStage>({ kind: "editing" });
  const now = useClientNow(EXPIRY_CLOCK_INTERVAL_MS);
  const expiry = now === null ? null : resolveApiKeyExpiry(form.expiry, now);
  const expiryError = apiKeyExpiryError(expiry, t);
  const canCreate = now !== null && apiKeyCreateDraft(form, now).kind === "ready";
  const isPending = submitLocked(stage);
  const footerMessage = footerNotice(
    stage,
    expiryError,
    activeTab.id !== "security" && invalidAllowedIps(form.allowedIps).length > 0,
    t
  );

  const update = (patch: Partial<ApiKeyCreateForm>) =>
    setForm((current) => ({ ...current, ...patch }));

  const keyHref = (keyId: string) => href(`${API_KEYS_PAGE_PATH}/${encodeURIComponent(keyId)}`);

  const failedStage = (failure: ApiKeyDraftFailure): SubmitStage => {
    switch (failure.kind) {
      case "invalidExpiration":
        return { kind: "failed", error: t("DashboardCustody.invalidExpirationDate") };
      case "refused":
        return {
          kind: "failed",
          error: t("DashboardCustody.apiKeySaveFailed", { error: failure.error }),
        };
      case "outcomeUnknown": {
        void evictApiKeys(mutate, []);
        return notice(failure.answer)
          ? { kind: "editing" }
          : { kind: "failed", error: t("Shared.idempotency.outcomeUnknownCheckList") };
      }
      default: {
        const unknownFailure: never = failure;
        throw new Error(`Unknown API key failure: ${JSON.stringify(unknownFailure)}`);
      }
    }
  };

  const submit = async (draft: ApiKeyAuthoringDraft) => {
    setStage({ kind: "submitting" });
    const created = await createApiKey(draft);
    setStage(
      created.ok ? { kind: "showingSecret", apiKey: created.value } : failedStage(created.failure)
    );
  };

  const finishCreate = (apiKey: IssuedApiKey) => {
    setStage({ kind: "leaving" });
    if (selectedProjectId) {
      invalidateQuickStartStatus();
    }
    void evictApiKeys(mutate, []);
    router.push(keyHref(apiKey.id));
  };

  const handleCreate = () => {
    if (!canCreate || isPending) return;
    const result = apiKeyCreateDraft(form, Date.now());
    switch (result.kind) {
      case "ready":
        void submit(result.draft);
        return;
      case "incomplete":
        setStage({ kind: "failed", error: t("DashboardCustody.apiKeyExpiryNotInFuture") });
        return;
      default: {
        const unknownResult: never = result;
        throw new Error(`Unknown API key draft result: ${JSON.stringify(unknownResult)}`);
      }
    }
  };

  return (
    <>
      <WizardFrame
        steps={EMPTY_STEP}
        currentStep={0}
        progressLabel=""
        hideProgress
        footer={
          <div className="flex items-center justify-end gap-4 [--button-padding-x-lg:1rem]">
            {footerMessage !== null ? (
              <p role="alert" className="mr-auto min-w-0 text-sm text-error">
                {footerMessage}
              </p>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              disabled={isPending}
              onClick={() => router.push(href(API_KEYS_PAGE_PATH))}
            >
              {t("DashboardCustody.cancel")}
            </Button>
            <Button type="submit" form={formId} disabled={!canCreate} loading={isPending}>
              {t("DashboardCustody.createKey")}
            </Button>
          </div>
        }
      >
        <form
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            handleCreate();
          }}
        >
          <fieldset disabled={isPending} className="flex min-w-0 flex-col gap-10">
            {(() => {
              switch (activeTab.id) {
                case "details":
                  return (
                    <>
                      <div className="grid gap-6 sm:grid-cols-[minmax(0,1fr)_16rem] sm:gap-8">
                        <ApiKeyNameSection
                          value={form.name}
                          onChange={(name) => update({ name })}
                        />
                        <ApiKeyExpirySection
                          choice={form.expiry}
                          expiry={expiry}
                          disabled={isPending}
                          onChange={(choice) => update({ expiry: choice })}
                        />
                      </div>
                      <ApiKeyAccessSection
                        offered={offeredActions}
                        grants={form.grants}
                        disabled={isPending}
                        onChange={(grants) => update({ grants })}
                      />
                      <ApiKeyWalletsSection
                        walletScope={walletScopeOf(form.walletScope, form.grants)}
                        selectedWalletIds={form.selectedWalletIds}
                        wallets={wallets}
                        disabled={isPending}
                        onScopeChange={(scope) =>
                          update({ walletScope: { kind: "chosen", scope } })
                        }
                        onSelectedWalletsChange={(selectedWalletIds) =>
                          update({ selectedWalletIds })
                        }
                      />
                    </>
                  );
                case "security":
                  return (
                    <ApiKeySecuritySection
                      allowedIps={form.allowedIps}
                      onChange={(allowedIps) => update({ allowedIps })}
                    />
                  );
                default: {
                  const unknownTab: never = activeTab;
                  throw new Error(`Unknown new API key tab: ${JSON.stringify(unknownTab)}`);
                }
              }
            })()}
          </fieldset>
        </form>
      </WizardFrame>
      {stage.kind === "showingSecret" ? (
        <GeneratedApiKeyModal
          apiKey={stage.apiKey}
          message={t("DashboardCustody.apiKeyCreated", { name: stage.apiKey.name })}
          onDone={() => finishCreate(stage.apiKey)}
        />
      ) : null}
    </>
  );
}
