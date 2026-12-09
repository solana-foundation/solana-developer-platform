"use client";

import type { Action } from "@sdp/types/actions";
import type { ApiKeyWalletScope } from "@sdp/types/api-keys";
import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { Button } from "@sdp/ui/button";
import { Label } from "@sdp/ui/label";
import { Textarea } from "@sdp/ui/textarea";
import { type ReactNode, useState } from "react";
import { useTranslations } from "@/i18n/provider";
import {
  ApiKeyAllowedIpsField,
  ApiKeyExpiryField,
  ApiKeyNameField,
  ApiKeyWalletAccessFields,
} from "./api-key-fields";
import { ApiKeyGrantPicker } from "./api-key-grant-picker";
import type { ApiKeySectionPatch } from "./api-key-mutations";
import type { ApiKeyDetail } from "./api-keys.data";

export type SectionFormStage = { kind: "editing"; error: string | null } | { kind: "saving" };

type SectionFormProps = {
  apiKey: ApiKeyDetail;
  stage: SectionFormStage;
  onSave: (patch: ApiKeySectionPatch) => void;
  onCancel: () => void;
};

function toLocalDateTime(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function SectionForm({
  stage,
  canSave,
  onSave,
  onCancel,
  children,
}: {
  stage: SectionFormStage;
  canSave: boolean;
  onSave: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  const t = useTranslations();
  const saving = stage.kind === "saving";
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) onSave();
      }}
    >
      {children}
      <div className="flex flex-wrap items-center justify-end gap-3">
        {stage.kind === "editing" && stage.error !== null ? (
          <p role="alert" className="min-w-0 flex-1 text-sm text-error">
            {stage.error}
          </p>
        ) : null}
        <Button type="button" variant="secondary" size="sm" onClick={onCancel} disabled={saving}>
          {t("DashboardCustody.cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={!canSave} loading={saving}>
          {t("DashboardCustody.save")}
        </Button>
      </div>
    </form>
  );
}

export function DetailsSectionForm({ apiKey, stage, onSave, onCancel }: SectionFormProps) {
  const t = useTranslations();
  const [name, setName] = useState(apiKey.name);
  const [expiresAt, setExpiresAt] = useState(() => toLocalDateTime(apiKey.expiresAt));
  const [description, setDescription] = useState(apiKey.description ?? "");
  return (
    <SectionForm
      stage={stage}
      canSave={name.trim().length > 0}
      onSave={() => onSave({ section: "details", name, expiresAt, description })}
      onCancel={onCancel}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <ApiKeyNameField className="sm:col-span-2" value={name} onChange={setName} />
        <ApiKeyExpiryField value={expiresAt} onChange={setExpiresAt} />
        <div className="sm:col-span-2">
          <Label htmlFor="api-key-note">{t("DashboardCustody.apiKeyDetail.note")}</Label>
          <Textarea
            id="api-key-note"
            className="mt-2"
            rows={3}
            value={description}
            onChange={(event) => setDescription(event.currentTarget.value)}
          />
        </div>
      </div>
    </SectionForm>
  );
}

export function AccessSectionForm({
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
  apiKey,
  wallets,
  stage,
  onSave,
  onCancel,
}: SectionFormProps & { wallets: readonly PaymentsDashboardWallet[] }) {
  const [access, setAccess] = useState<{
    walletScope: ApiKeyWalletScope;
    selectedWalletIds: string[];
  }>({ walletScope: apiKey.walletScope, selectedWalletIds: apiKey.walletIds });
  return (
    <SectionForm
      stage={stage}
      canSave
      onSave={() => onSave({ section: "wallets", ...access })}
      onCancel={onCancel}
    >
      <ApiKeyWalletAccessFields
        walletScope={access.walletScope}
        selectedWalletIds={access.selectedWalletIds}
        wallets={wallets}
        onChange={(change) => setAccess((current) => ({ ...current, ...change }))}
      />
    </SectionForm>
  );
}

export function AllowedIpsSectionForm({ apiKey, stage, onSave, onCancel }: SectionFormProps) {
  const [allowedIps, setAllowedIps] = useState((apiKey.allowedIps ?? []).join("\n"));
  return (
    <SectionForm
      stage={stage}
      canSave
      onSave={() => onSave({ section: "allowedIps", allowedIps })}
      onCancel={onCancel}
    >
      <ApiKeyAllowedIpsField value={allowedIps} onChange={setAllowedIps} />
    </SectionForm>
  );
}
