"use client";

import { ACTIONS, type Action } from "@sdp/types/actions";
import { API_KEY_WALLET_SCOPES } from "@sdp/types/api-keys";
import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { utcTimestampSchema } from "@sdp/types/timestamps";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { Label } from "@sdp/ui/label";
import { CircleCheck, FileText, Globe, KeyRound, Layers, Wallet } from "lucide-react";
import { useRouter } from "next/navigation";
import { type ReactNode, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { z } from "zod";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { invalidateQuickStartStatus } from "@/lib/dashboard-quick-start";
import {
  dateTimePickerValue,
  formatDateTimeWithZone,
  parseBrowserDateTimePickerValue,
} from "@/lib/date-format";
import { parseAllowedIps } from "@/lib/ip-allowlist-input";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { useOutcomeUnknownNotice } from "@/lib/use-outcome-unknown";
import { useStepFade } from "@/lib/use-step-fade";
import { useZodForm } from "@/lib/use-zod-form";
import {
  API_KEY_AUTHORING_STEPS,
  type ApiKeyAuthoringDraft,
  type ApiKeyAuthoringStep,
  createApiKeyAuthoringDraft,
  defaultWalletScopeForGrants,
  isAuthoringStepComplete,
} from "./api-key-authoring";
import {
  ApiKeyAllowedIpsField,
  ApiKeyExpiryField,
  ApiKeyNameField,
  ApiKeyWalletAccessFields,
} from "./api-key-fields";
import { grantSummaryLines, grantsSummaryLabel } from "./api-key-grant-labels";
import { ApiKeyGrantPicker } from "./api-key-grant-picker";
import { type ApiKeyDraftFailure, createApiKey, type IssuedApiKey } from "./api-key-mutations";
import { walletDisplayName } from "./api-key-presentation";
import { API_KEYS_PAGE_PATH, fetchApiKeyWalletsClient } from "./api-keys.data";
import { apiKeysQueryKeys, evictApiKeys } from "./api-keys-query-key";
import { GeneratedApiKeyModal } from "./generated-key-modal";

const apiKeyFormSchema = z.object({
  name: z.string(),
  expiresAt: z.union([z.literal(""), utcTimestampSchema]),
  expiryWallTime: z.string().nullable(),
  walletScope: z.enum(API_KEY_WALLET_SCOPES),
  selectedWalletIds: z.array(z.string()),
  grants: z.array(z.enum(ACTIONS)),
  allowedIps: z.string(),
});

function apiKeyAuthoringStepSchema(
  step: ApiKeyAuthoringStep,
  t: ReturnType<typeof useTranslations>
) {
  return apiKeyFormSchema.transform(({ expiryWallTime, ...draft }, ctx) => {
    if (step !== "details" || expiryWallTime === null) return draft;
    if (expiryWallTime === "") return { ...draft, expiresAt: "" };

    const expiresAt = parseBrowserDateTimePickerValue(expiryWallTime);
    if (expiresAt !== null) return { ...draft, expiresAt };
    ctx.addIssue({
      code: "custom",
      path: ["expiryWallTime"],
      message: t("DashboardCustody.invalidExpirationDate"),
    });
    return z.NEVER;
  });
}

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

type ApiKeyAuthoringWorkspaceProps = {
  initialWallets: PaymentsDashboardWallet[];
  /** The actions this deployment's release channel lets a key hold. */
  offeredActions: Action[];
};

function WorkSection({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section className="rounded-lg border border-border-default bg-surface-raised p-5">
      <div>
        <h3 className="text-base font-medium text-primary">{title}</h3>
        {description ? <p className="mt-1 text-sm text-secondary">{description}</p> : null}
      </div>
      <div className="mt-4">{children}</div>
    </section>
  );
}

/** The key's grants, one module per line. */
function GrantSummaryList({ grants }: { grants: readonly Action[] }) {
  const t = useTranslations();
  const lines = grantSummaryLines(grants, t);
  if (lines.length === 0) {
    return <p className="text-sm text-secondary">{t("DashboardCustody.apiKeyGrantsNone")}</p>;
  }
  return (
    <ul className="space-y-1">
      {lines.map((line) => (
        <li key={line} className="text-sm text-primary">
          {line}
        </li>
      ))}
    </ul>
  );
}

function WizardProgress({ currentStep }: { currentStep: ApiKeyAuthoringStep }) {
  const t = useTranslations();
  const currentIndex = API_KEY_AUTHORING_STEPS.indexOf(currentStep);
  const labels = [
    t("DashboardCustody.apiKeyStepDetails"),
    t("DashboardCustody.apiKeyStepPermissions"),
    t("DashboardCustody.apiKeyStepWalletAccess"),
    t("DashboardCustody.apiKeyStepReview"),
  ];

  return (
    <div className="flex items-center gap-3">
      <div className="flex items-center gap-1.5" aria-hidden="true">
        {API_KEY_AUTHORING_STEPS.map((step, index) => (
          <span
            key={step}
            className={cn(
              "h-1.5 rounded-full transition-all",
              index === currentIndex
                ? "w-4 bg-primary"
                : index < currentIndex
                  ? "w-1.5 bg-primary"
                  : "w-1.5 bg-fill-strong"
            )}
          />
        ))}
      </div>
      <span className="text-xs text-muted">
        {t("DashboardCustody.stepOf", {
          current: currentIndex + 1,
          total: API_KEY_AUTHORING_STEPS.length,
        })}
        <span className="sr-only">: {labels[currentIndex]}</span>
      </span>
    </div>
  );
}

function DetailsStep({
  draft,
  environment,
  expiryInput,
  expiryError,
  onExpiryChange,
  update,
}: {
  draft: ApiKeyAuthoringDraft;
  environment: string;
  expiryInput: string;
  expiryError: string | undefined;
  onExpiryChange: (value: string) => void;
  update: (patch: Partial<ApiKeyAuthoringDraft>) => void;
}) {
  const t = useTranslations();
  return (
    <div>
      <h2 className="text-2xl font-medium text-primary">
        {t("DashboardCustody.apiKeyDetailsTitle")}
      </h2>
      <p className="mt-1.5 text-sm text-secondary">
        {t("DashboardCustody.apiKeyDetailsDescription")}
      </p>
      <div className="mt-5 space-y-4">
        <WorkSection title={t("DashboardCustody.apiKeyIdentity")}>
          <div className="grid gap-4 sm:grid-cols-2">
            <ApiKeyNameField
              className="sm:col-span-2"
              value={draft.name}
              onChange={(name) => update({ name })}
            />
            <div>
              <Label htmlFor="api-key-environment">{t("DashboardCustody.environment")}</Label>
              <div
                id="api-key-environment"
                className="mt-2 flex h-10 items-center rounded-lg border border-border-default bg-fill-subtle px-3 text-sm text-primary"
              >
                {environment}
              </div>
            </div>
            <ApiKeyExpiryField value={expiryInput} error={expiryError} onChange={onExpiryChange} />
          </div>
        </WorkSection>
        <WorkSection
          title={t("DashboardCustody.apiKeyNetworkAccess")}
          description={t("DashboardCustody.apiKeyNetworkAccessDescription")}
        >
          <ApiKeyAllowedIpsField
            value={draft.allowedIps}
            onChange={(allowedIps) => update({ allowedIps })}
          />
        </WorkSection>
      </div>
    </div>
  );
}

/** The draft's allowlist for a summary: its entries, or "any address". */
function allowedIpsLabel(draft: ApiKeyAuthoringDraft, t: ReturnType<typeof useTranslations>) {
  const entries = parseAllowedIps(draft.allowedIps);
  return entries.length > 0 ? entries.join(", ") : t("DashboardCustody.apiKeyAllowedIpsAny");
}

function PermissionsStep({
  draft,
  offeredActions,
  touched,
  update,
}: {
  draft: ApiKeyAuthoringDraft;
  offeredActions: Action[];
  touched: boolean;
  update: (patch: Partial<ApiKeyAuthoringDraft>) => void;
}) {
  const t = useTranslations();
  return (
    <div>
      <h2 className="text-2xl font-medium text-primary">
        {t("DashboardCustody.apiKeyPermissionsTitle")}
      </h2>
      <p className="mt-1.5 text-sm text-secondary">
        {t("DashboardCustody.apiKeyPermissionsDescription")}
      </p>
      <div className="mt-5 space-y-4">
        <WorkSection title={t("DashboardCustody.apiKeyGrantsReviewTitle")}>
          <ApiKeyGrantPicker
            offered={offeredActions}
            grants={draft.grants}
            touched={touched}
            onChange={(grants) => update({ grants })}
          />
        </WorkSection>
      </div>
    </div>
  );
}

function AccessStep({
  draft,
  wallets,
  update,
}: {
  draft: ApiKeyAuthoringDraft;
  wallets: PaymentsDashboardWallet[];
  update: (patch: Partial<ApiKeyAuthoringDraft>) => void;
}) {
  const t = useTranslations();
  return (
    <div>
      <h2 className="text-2xl font-medium text-primary">
        {t("DashboardCustody.apiKeyAccessTitle")}
      </h2>
      <p className="mt-1.5 text-sm text-secondary">
        {t("DashboardCustody.apiKeyAccessDescription")}
      </p>
      <div className="mt-5 space-y-4">
        <WorkSection title={t("DashboardCustody.walletAccess")}>
          <ApiKeyWalletAccessFields
            walletScope={draft.walletScope}
            selectedWalletIds={draft.selectedWalletIds}
            wallets={wallets}
            onChange={update}
          />
        </WorkSection>
      </div>
    </div>
  );
}

function ReviewLine({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-border-subtle py-2.5 last:border-b-0">
      <span className="text-sm text-secondary">{label}</span>
      <span className="max-w-[65%] text-right text-sm font-medium text-primary">{value}</span>
    </div>
  );
}

function ReviewStep({
  draft,
  wallets,
}: {
  draft: ApiKeyAuthoringDraft;
  wallets: PaymentsDashboardWallet[];
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const selectedWallets = wallets.filter((wallet) => draft.selectedWalletIds.includes(wallet.id));

  return (
    <div>
      <h2 className="text-2xl font-medium text-primary">
        {t("DashboardCustody.apiKeyReviewTitle")}
      </h2>
      <p className="mt-1.5 text-sm text-secondary">
        {t("DashboardCustody.apiKeyReviewDescription")}
      </p>
      <div className="mt-5 space-y-4">
        <WorkSection title={t("DashboardCustody.apiKeyReviewIdentity")}>
          <ReviewLine label={t("DashboardCustody.name")} value={draft.name} />
          <ReviewLine
            label={t("DashboardCustody.expirationOptional")}
            value={
              formatDateTimeWithZone(locale, timeZone, draft.expiresAt) ??
              t("DashboardCustody.none")
            }
          />
          <ReviewLine
            label={t("DashboardCustody.apiKeyAllowedIps")}
            value={allowedIpsLabel(draft, t)}
          />
        </WorkSection>
        <WorkSection title={t("DashboardCustody.apiKeyReviewPermissions")}>
          <GrantSummaryList grants={draft.grants} />
        </WorkSection>
        <WorkSection title={t("DashboardCustody.apiKeyReviewWalletAccess")}>
          <ReviewLine
            label={t("DashboardCustody.walletAccess")}
            value={
              draft.walletScope === "all"
                ? t("DashboardCustody.allWallets")
                : t("DashboardCustody.selected", { count: selectedWallets.length })
            }
          />
          {draft.walletScope === "selected" ? (
            <ReviewLine
              label={t("DashboardCustody.selectedWallets")}
              value={
                selectedWallets.map(walletDisplayName).join(", ") || t("DashboardCustody.none")
              }
            />
          ) : null}
        </WorkSection>
      </div>
    </div>
  );
}

function SummaryRow({ icon, label, value }: { icon: ReactNode; label: string; value: string }) {
  return (
    <div className="flex items-start gap-2.5 border-b border-border-subtle py-2.5 last:border-b-0">
      <span className="mt-0.5 shrink-0 text-muted">{icon}</span>
      <span className="text-sm text-tertiary">{label}</span>
      <span className="ml-auto min-w-0 max-w-[58%] break-words text-right text-sm font-medium text-primary">
        {value}
      </span>
    </div>
  );
}

function KeySummary({
  draft,
  wallets,
  environment,
}: {
  draft: ApiKeyAuthoringDraft;
  wallets: PaymentsDashboardWallet[];
  environment: string;
}) {
  const t = useTranslations();
  const selectedWallets = wallets.filter((wallet) => draft.selectedWalletIds.includes(wallet.id));

  return (
    <aside className="lg:sticky lg:top-4">
      <div className="rounded-lg border border-border-default bg-surface-raised p-5">
        <h2 className="text-base font-medium text-primary">
          {t("DashboardCustody.apiKeySummaryTitle")}
        </h2>
        <div className="mt-3">
          <SummaryRow
            icon={<FileText className="size-4" />}
            label={t("DashboardCustody.name")}
            value={draft.name || t("DashboardCustody.none")}
          />
          <SummaryRow
            icon={<Layers className="size-4" />}
            label={t("DashboardCustody.environment")}
            value={environment}
          />
          <SummaryRow
            icon={<Globe className="size-4" />}
            label={t("DashboardCustody.apiKeyAllowedIps")}
            value={allowedIpsLabel(draft, t)}
          />
          <SummaryRow
            icon={<KeyRound className="size-4" />}
            label={t("DashboardCustody.apiKeySummaryPermissions")}
            value={grantsSummaryLabel(draft.grants, t)}
          />
          <SummaryRow
            icon={<Wallet className="size-4" />}
            label={t("DashboardCustody.walletAccess")}
            value={
              draft.walletScope === "all"
                ? t("DashboardCustody.allWallets")
                : t("DashboardCustody.selectedWallets")
            }
          />
          <SummaryRow
            icon={<CircleCheck className="size-4" />}
            label={t("DashboardCustody.apiKeySummarySelectedWallets")}
            value={
              draft.walletScope === "all"
                ? t("DashboardCustody.apiKeyAllReachableWallets")
                : t("DashboardCustody.selected", { count: selectedWallets.length })
            }
          />
        </div>
      </div>
    </aside>
  );
}

/** The footer's forward action: Continue until the review, then the create it commits to. */
function primaryActionLabel(
  step: ApiKeyAuthoringStep,
  t: ReturnType<typeof useTranslations>
): string {
  return step === "review" ? t("DashboardCustody.createKey") : t("DashboardCustody.continue");
}

export function ApiKeyAuthoringWorkspace({
  initialWallets,
  offeredActions,
}: ApiKeyAuthoringWorkspaceProps) {
  const t = useTranslations();
  const timeZone = useTimeZone();
  const router = useRouter();
  const href = useProjectHref();
  const { mutate } = useSWRConfig();
  const { data: wallets } = useSWR(apiKeysQueryKeys.wallets(), fetchApiKeyWalletsClient, {
    fallbackData: initialWallets,
  });
  const notice = useOutcomeUnknownNotice(apiKeysQueryKeys.isApiKeysKey);
  const { sdpEnvironment, selectedProjectId } = useDashboardWorkspace();
  const [currentStep, setCurrentStep] = useState<ApiKeyAuthoringStep>("details");
  const form = useZodForm(apiKeyAuthoringStepSchema(currentStep, t), {
    ...createApiKeyAuthoringDraft(),
    expiryWallTime: null,
  });
  const draft = form.values;
  // A new key's wallet scope follows its grants until the person picks one:
  // an execute grant starts it on Selected wallets (HOO-2099).
  const [walletScopeChosen, setWalletScopeChosen] = useState(false);
  const [grantsTouched, setGrantsTouched] = useState(false);
  const [stage, setStage] = useState<SubmitStage>({ kind: "editing" });
  const isPending = submitLocked(stage);
  const environment =
    sdpEnvironment === "production"
      ? t("DashboardCustody.production")
      : t("DashboardCustody.sandbox");
  const currentStepIndex = API_KEY_AUTHORING_STEPS.indexOf(currentStep);
  const canContinue = isAuthoringStepComplete(currentStep, draft);
  const stepRef = useStepFade<HTMLDivElement>(currentStep);

  const update = (patch: Partial<ApiKeyAuthoringDraft>) => {
    if ("grants" in patch) {
      setGrantsTouched(true);
    }
    if ("walletScope" in patch) {
      setWalletScopeChosen(true);
    }
    form.setFields(
      patch.grants !== undefined && !walletScopeChosen && !("walletScope" in patch)
        ? { ...patch, walletScope: defaultWalletScopeForGrants(patch.grants) }
        : patch
    );
  };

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

  const submit = async (validatedDraft: ApiKeyAuthoringDraft) => {
    setStage({ kind: "submitting" });
    const created = await createApiKey(validatedDraft);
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

  const handlePrimary = () => {
    if (!canContinue || isPending) return;
    const result = form.validate();
    if (!result.ok) return;
    if (currentStep === "details" && draft.expiryWallTime !== null) {
      form.setFields({ expiresAt: result.data.expiresAt, expiryWallTime: null });
    }
    if (currentStep !== "review") {
      setCurrentStep(API_KEY_AUTHORING_STEPS[currentStepIndex + 1]);
      return;
    }
    void submit(result.data);
  };

  const handleBack = () => {
    if (currentStepIndex === 0) {
      router.push(href(API_KEYS_PAGE_PATH));
      return;
    }
    setCurrentStep(API_KEY_AUTHORING_STEPS[currentStepIndex - 1]);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 px-4 pt-2 pb-5 md:px-6">
        <div className="mx-auto w-full max-w-6xl">
          <WizardProgress currentStep={currentStep} />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 md:px-6">
        <div className="mx-auto grid w-full max-w-6xl gap-8 pb-8 lg:grid-cols-[minmax(0,1fr)_360px]">
          <div ref={stepRef} className="min-w-0">
            {currentStep === "details" ? (
              <DetailsStep
                draft={draft}
                environment={environment}
                expiryInput={draft.expiryWallTime ?? dateTimePickerValue(draft.expiresAt, timeZone)}
                expiryError={form.errors.expiryWallTime}
                onExpiryChange={(value) => form.setField("expiryWallTime", value)}
                update={update}
              />
            ) : null}
            {currentStep === "permissions" ? (
              <PermissionsStep
                draft={draft}
                offeredActions={offeredActions}
                touched={grantsTouched}
                update={update}
              />
            ) : null}
            {currentStep === "wallets" ? (
              <AccessStep draft={draft} wallets={wallets} update={update} />
            ) : null}
            {currentStep === "review" ? <ReviewStep draft={draft} wallets={wallets} /> : null}
          </div>
          <KeySummary draft={draft} wallets={wallets} environment={environment} />
        </div>
      </div>
      <div className="shrink-0 border-t border-border-default px-4 py-4 md:px-6">
        <div className="mx-auto flex w-full max-w-6xl items-center justify-between gap-3">
          <Button type="button" variant="secondary" onClick={handleBack} disabled={isPending}>
            {currentStepIndex === 0 ? t("DashboardCustody.cancel") : t("DashboardCustody.back")}
          </Button>
          <div className="flex min-w-0 items-center justify-end gap-3">
            {stage.kind === "failed" ? (
              <p role="alert" className="min-w-0 text-sm text-error">
                {stage.error}
              </p>
            ) : null}
            <Button
              type="button"
              onClick={handlePrimary}
              disabled={!canContinue}
              loading={isPending}
              className="shrink-0"
            >
              {primaryActionLabel(currentStep, t)}
            </Button>
          </div>
        </div>
      </div>
      {stage.kind === "showingSecret" ? (
        <GeneratedApiKeyModal
          apiKey={stage.apiKey}
          message={t("DashboardCustody.apiKeyCreated", { name: stage.apiKey.name })}
          onDone={() => finishCreate(stage.apiKey)}
        />
      ) : null}
    </div>
  );
}
