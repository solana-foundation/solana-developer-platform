"use client";

import type { Action } from "@sdp/types/actions";
import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { Button } from "@sdp/ui/button";
import { Input } from "@sdp/ui/input";
import { type ReactNode, useId, useState } from "react";
import { RecordSection } from "@/app/(session)/dashboard/[projectId]/payments/payments-record";
import { useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { dateTimePickerValue, parseBrowserDateTimePickerValue } from "@/lib/date-format";
import { invalidAllowedIps } from "@/lib/ip-allowlist-input";
import {
  type ApiKeyWalletAccess,
  resolveWalletAccess,
  walletAccessOfKey,
} from "./api-key-authoring";
import {
  ApiKeyAllowedIpsField,
  ApiKeyExpiryField,
  ApiKeyWalletAccessFields,
} from "./api-key-fields";
import { ApiKeyGrantPicker } from "./api-key-grant-picker";
import type { ApiKeySectionPatch } from "./api-key-mutations";
import type { ApiKeyDetail } from "./api-keys.data";

export type SectionFormStage = { kind: "editing"; error: string | null } | { kind: "saving" };

type EditorProps = {
  apiKey: ApiKeyDetail;
  stage: SectionFormStage;
  onSave: (patch: ApiKeySectionPatch) => void;
  onCancel: () => void;
};

type SectionFormProps = EditorProps & { title: string };

function FormError({ stage }: { stage: SectionFormStage }) {
  switch (stage.kind) {
    case "editing":
      return stage.error === null ? null : (
        <p role="alert" className="text-sm text-error">
          {stage.error}
        </p>
      );
    case "saving":
      return null;
    default: {
      const unknownStage: never = stage;
      throw new Error(`Unknown form stage: ${JSON.stringify(unknownStage)}`);
    }
  }
}

function FormActions({
  formId,
  stage,
  canSave,
  onCancel,
}: {
  formId?: string;
  stage: SectionFormStage;
  canSave: boolean;
  onCancel: () => void;
}) {
  const t = useTranslations();
  const saving = stage.kind === "saving";
  return (
    <>
      <Button type="button" variant="secondary" size="xs" onClick={onCancel} disabled={saving}>
        {t("DashboardCustody.cancel")}
      </Button>
      <Button type="submit" form={formId} size="xs" disabled={!canSave} loading={saving}>
        {t("DashboardCustody.save")}
      </Button>
    </>
  );
}

function SectionForm({
  title,
  stage,
  canSave,
  onSave,
  onCancel,
  children,
}: {
  title: string;
  stage: SectionFormStage;
  canSave: boolean;
  onSave: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  const formId = useId();
  return (
    <RecordSection
      title={title}
      aside={<FormActions formId={formId} stage={stage} canSave={canSave} onCancel={onCancel} />}
    >
      <FormError stage={stage} />
      <form
        id={formId}
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSave) onSave();
        }}
      >
        {children}
      </form>
    </RecordSection>
  );
}

export function ApiKeyNameEditor({ apiKey, stage, onSave, onCancel }: EditorProps) {
  const t = useTranslations();
  const [name, setName] = useState(apiKey.name);
  const canSave = name.trim().length > 0;
  const saving = stage.kind === "saving";
  return (
    <form
      className="flex min-w-0 max-w-xl flex-1 flex-col gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) onSave({ section: "name", name });
      }}
    >
      <div className="flex min-w-0 items-center gap-2">
        <Input
          aria-label={t("DashboardCustody.nameLabel")}
          size="md"
          className="min-w-0 flex-1"
          inputClassName="!text-page-title font-medium"
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || saving) return;
            event.preventDefault();
            onCancel();
          }}
          readOnly={saving}
          autoFocus
        />
        <FormActions stage={stage} canSave={canSave} onCancel={onCancel} />
      </div>
      <FormError stage={stage} />
    </form>
  );
}

export function ApiKeyExpiryEditor({
  apiKey,
  label,
  stage,
  onSave,
  onCancel,
}: EditorProps & { label: string }) {
  const t = useTranslations();
  const timeZone = useTimeZone();
  const [expiryWallTime, setExpiryWallTime] = useState<string | null>(null);
  const [expiryError, setExpiryError] = useState<string>();
  const previousExpiry = apiKey.expiresAt ?? "";
  return (
    <div
      data-slot="record-row"
      className="flex items-center justify-between gap-4 border-b border-border-subtle py-2 last:border-b-0"
    >
      <dt className="shrink-0 text-meta leading-5 text-secondary">{label}</dt>
      <dd className="min-w-0">
        <form
          className="flex flex-col items-end gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            // Keep the original precision and offset choice when the picker is untouched.
            const expiresAt = expiryWallTime
              ? parseBrowserDateTimePickerValue(expiryWallTime)
              : (expiryWallTime ?? previousExpiry);
            if (expiresAt === null) {
              setExpiryError(t("DashboardCustody.invalidExpirationDate"));
              return;
            }
            onSave({ section: "expiry", expiresAt });
          }}
        >
          <div className="flex flex-wrap items-center justify-end gap-2">
            <ApiKeyExpiryField
              hideLabel
              className="w-56 max-w-full"
              value={expiryWallTime ?? dateTimePickerValue(previousExpiry, timeZone)}
              error={expiryError}
              onChange={(value) => {
                setExpiryWallTime(value);
                setExpiryError(undefined);
              }}
            />
            <FormActions stage={stage} canSave onCancel={onCancel} />
          </div>
          <FormError stage={stage} />
        </form>
      </dd>
    </div>
  );
}

export function AccessSectionForm({
  title,
  apiKey,
  offeredActions,
  stage,
  onSave,
  onCancel,
}: SectionFormProps & { offeredActions: readonly Action[] }) {
  const [grants, setGrants] = useState<Action[]>(apiKey.grants);
  const [touched, setTouched] = useState(false);
  return (
    <SectionForm
      title={title}
      stage={stage}
      canSave={grants.length > 0}
      onSave={() => onSave({ section: "access", grants })}
      onCancel={onCancel}
    >
      <ApiKeyGrantPicker
        offered={offeredActions}
        grants={grants}
        touched={touched}
        onChange={(next) => {
          setTouched(true);
          setGrants(next);
        }}
      />
    </SectionForm>
  );
}

export function WalletsSectionForm({
  title,
  apiKey,
  wallets,
  stage,
  onSave,
  onCancel,
}: SectionFormProps & { wallets: readonly PaymentsDashboardWallet[] }) {
  const [access, setAccess] = useState<ApiKeyWalletAccess>(() => walletAccessOfKey(apiKey));
  const resolved = resolveWalletAccess(access);
  return (
    <SectionForm
      title={title}
      stage={stage}
      canSave={resolved.kind === "ready"}
      onSave={() => {
        if (resolved.kind !== "ready") return;
        onSave({
          section: "wallets",
          walletScope: resolved.walletScope,
          selectedWalletIds: resolved.selectedWalletIds,
        });
      }}
      onCancel={onCancel}
    >
      <ApiKeyWalletAccessFields access={access} wallets={wallets} onChange={setAccess} />
    </SectionForm>
  );
}

export function AllowedIpsSectionForm({
  title,
  apiKey,
  stage,
  onSave,
  onCancel,
}: SectionFormProps) {
  const [allowedIps, setAllowedIps] = useState(() => (apiKey.allowedIps ?? []).join("\n"));
  return (
    <SectionForm
      title={title}
      stage={stage}
      canSave={invalidAllowedIps(allowedIps).length === 0}
      onSave={() => onSave({ section: "allowedIps", allowedIps })}
      onCancel={onCancel}
    >
      <ApiKeyAllowedIpsField value={allowedIps} onChange={setAllowedIps} />
    </SectionForm>
  );
}
