"use client";

import {
  ACTION_VERBS,
  type Action,
  type ActionVerb,
  actionVerbOf,
  grantsCoverAction,
} from "@sdp/types/actions";
import { type ApiKeyStatus, apiKeyAllows } from "@sdp/types/api-keys";
import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { Badge } from "@sdp/ui/badge";
import { Button } from "@sdp/ui/button";
import { CheckIcon, PencilIcon, RefreshCwIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { toast } from "sonner";
import useSWR, { useSWRConfig } from "swr";
import {
  RecordActionRow,
  RecordFacts,
  RecordList,
  RecordRow,
  RecordSection,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-record";
import { formatCustodyProviderName } from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import { DashboardPageTitle } from "@/components/dashboard-page-title";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { selectActiveDashboardTab, useDashboardTab } from "@/lib/dashboard-url-state";
import { formatDateTime } from "@/lib/date-format";
import { useClientNow } from "@/lib/use-client-now";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { grantModuleRows, heldGrantsNotOffered } from "./api-key-authoring";
import { API_KEY_DETAIL_TABS } from "./api-key-detail-tabs";
import { grantModuleLabel, grantVerbLabel } from "./api-key-grant-labels";
import {
  type ApiKeyDraftFailure,
  type ApiKeySectionPatch,
  updateApiKey,
} from "./api-key-mutations";
import {
  apiKeyDisplayStatus,
  apiKeyExpiry,
  CLOCK_TICK_MS,
  formatKeyDateTime,
  formatLastUsed,
  lastUsedFact,
  walletDisplayName,
} from "./api-key-presentation";
import {
  AccessSectionForm,
  AllowedIpsSectionForm,
  ApiKeyExpiryEditor,
  ApiKeyNameEditor,
  type SectionFormStage,
  WalletsSectionForm,
} from "./api-key-section-forms";
import {
  API_KEYS_PAGE_PATH,
  type ApiKeyDetail,
  fetchApiKeyClient,
  fetchApiKeyWalletsClient,
} from "./api-keys.data";
import { apiKeysQueryKeys, evictApiKeys } from "./api-keys-query-key";
import { DeleteApiKeyModal } from "./delete-api-key-modal";
import { RotateApiKeyModal } from "./rotate-api-key-modal";

type Translate = ReturnType<typeof useTranslations>;

type OpenDialog = "none" | "rotate" | "revoke";

type EditableSection = ApiKeySectionPatch["section"];

type EditStage =
  | { kind: "viewing" }
  | { kind: "editing"; section: EditableSection; error: string | null }
  | { kind: "saving"; section: EditableSection };

type DetailTabId = (typeof API_KEY_DETAIL_TABS)[number]["id"];

const SECTION_PLACE = {
  name: "header",
  expiry: "details",
  access: "details",
  wallets: "configuration",
  allowedIps: "configuration",
} as const satisfies Record<EditableSection, DetailTabId | "header">;

type SectionView =
  | { kind: "view"; editDisabled: boolean }
  | { kind: "form"; stage: SectionFormStage };

function sectionView(stage: EditStage, section: EditableSection): SectionView {
  switch (stage.kind) {
    case "viewing":
      return { kind: "view", editDisabled: false };
    case "editing":
    case "saving":
      return stage.section === section
        ? { kind: "form", stage }
        : { kind: "view", editDisabled: true };
    default: {
      const unknownStage: never = stage;
      throw new Error(`Unknown edit stage: ${JSON.stringify(unknownStage)}`);
    }
  }
}

function SectionBody({
  view,
  form,
  children,
}: {
  view: SectionView;
  form: (stage: SectionFormStage) => ReactNode;
  children: ReactNode;
}) {
  switch (view.kind) {
    case "form":
      return form(view.stage);
    case "view":
      return children;
    default: {
      const unknownView: never = view;
      throw new Error(`Unknown section view: ${JSON.stringify(unknownView)}`);
    }
  }
}

function EditableRecordSection({
  title,
  view,
  aside,
  form,
  children,
}: {
  title: string;
  view: SectionView;
  aside: ReactNode;
  form: (frame: { title: string; stage: SectionFormStage }) => ReactNode;
  children: ReactNode;
}) {
  return (
    <SectionBody view={view} form={(stage) => form({ title, stage })}>
      <RecordSection title={title} aside={aside}>
        {children}
      </RecordSection>
    </SectionBody>
  );
}

function saveFailureMessage(failure: ApiKeyDraftFailure, t: Translate): string {
  switch (failure.kind) {
    case "invalidExpiration":
      return t("DashboardCustody.invalidExpirationDate");
    case "refused":
    case "outcomeUnknown":
      return t("DashboardCustody.apiKeySaveFailed", { error: failure.error });
    default: {
      const unknownFailure: never = failure;
      throw new Error(`Unknown API key failure: ${JSON.stringify(unknownFailure)}`);
    }
  }
}

const STATUS_BADGE = {
  active: "success",
  expired: "outline",
  deactivated: "outline",
  revoked: "outline",
} as const satisfies Record<ApiKeyStatus, string>;

function statusLabel(status: ApiKeyStatus, t: Translate): string {
  switch (status) {
    case "active":
      return t("DashboardCustody.apiKeyDetail.statusActive");
    case "expired":
      return t("DashboardCustody.apiKeyDetail.statusExpired");
    case "deactivated":
      return t("DashboardCustody.apiKeyDetail.statusDeactivated");
    case "revoked":
      return t("DashboardCustody.apiKeyDetail.statusRevoked");
    default: {
      const unknownStatus: never = status;
      throw new Error(`Unknown API key status: ${String(unknownStatus)}`);
    }
  }
}

interface KeyControls {
  rotate: boolean;
  edit: boolean;
  revoke: boolean;
}

function keyControls(status: ApiKeyStatus, canManage: boolean): KeyControls {
  return {
    rotate: canManage && apiKeyAllows(status, "rotate"),
    edit: canManage && apiKeyAllows(status, "edit"),
    revoke: canManage && apiKeyAllows(status, "revoke"),
  };
}

type AccessCell = "held" | "notHeld" | "notOffered";

function accessCell(grants: readonly Action[], action: Action | undefined): AccessCell {
  if (action === undefined) return "notOffered";
  return grantsCoverAction(grants, action) ? "held" : "notHeld";
}

function AccessCellMark({ cell }: { cell: AccessCell }) {
  switch (cell) {
    case "held":
      return <CheckIcon className="size-4 text-primary" />;
    case "notHeld":
      return <span className="block size-0.5 rounded-full bg-tertiary" />;
    case "notOffered":
      return null;
    default: {
      const unknownCell: never = cell;
      throw new Error(`Unknown access cell: ${String(unknownCell)}`);
    }
  }
}

function AccessGrid({
  grants,
  offeredActions,
  t,
}: {
  grants: readonly Action[];
  offeredActions: readonly Action[];
  t: Translate;
}) {
  const locale = useLocale();
  const rows = grantModuleRows(offeredActions);
  const verbs = ACTION_VERBS.filter((verb) =>
    offeredActions.some((action) => actionVerbOf(action) === verb)
  );
  const columns = { gridTemplateColumns: `minmax(0,1fr) repeat(${verbs.length}, 4rem)` };
  const listFormat = useMemo(() => new Intl.ListFormat(locale, { type: "conjunction" }), [locale]);
  const notOffered = heldGrantsNotOffered(grants, offeredActions);
  const heldVerbs = (moduleActions: readonly Action[]): ActionVerb[] =>
    moduleActions.filter((action) => grantsCoverAction(grants, action)).map(actionVerbOf);

  return (
    <div className="flex min-w-0 flex-col">
      <div aria-hidden="true" className="grid items-center gap-x-1 pb-1 text-meta" style={columns}>
        <span />
        {verbs.map((verb) => (
          <span key={verb} className="text-center text-tertiary">
            {grantVerbLabel(verb, t)}
          </span>
        ))}
      </div>
      <ul aria-label={t("DashboardCustody.apiKeyDetail.accessListLabel")}>
        {rows.map((row) => {
          const held = heldVerbs(row.actions);
          const moduleLabel = grantModuleLabel(row.module, t);
          return (
            <li
              key={row.module}
              className="grid min-h-8 items-center gap-x-1 py-1.5 text-body text-primary"
              style={columns}
            >
              <span className="min-w-0 truncate">
                <span aria-hidden="true">{moduleLabel}</span>
                <span className="sr-only">
                  {held.length === 0
                    ? t("DashboardCustody.apiKeyDetail.accessRowModuleNone", {
                        module: moduleLabel,
                      })
                    : t("DashboardCustody.apiKeyDetail.accessRowModuleVerbs", {
                        module: moduleLabel,
                        verbs: listFormat.format(
                          held.map((verb) => grantVerbLabel(verb, t).toLowerCase())
                        ),
                      })}
                </span>
              </span>
              {verbs.map((verb) => {
                const action = row.actions.find((candidate) => actionVerbOf(candidate) === verb);
                return (
                  <span
                    key={verb}
                    aria-hidden="true"
                    className="flex h-4 items-center justify-center"
                  >
                    <AccessCellMark cell={accessCell(grants, action)} />
                  </span>
                );
              })}
            </li>
          );
        })}
      </ul>
      {notOffered.length > 0 ? (
        <div className="mt-3 flex flex-col gap-2">
          <p className="text-meta text-secondary">
            {t("DashboardCustody.apiKeyDetail.accessNotOffered")}
          </p>
          <ul className="flex flex-wrap gap-2">
            {notOffered.map((action) => (
              <li
                key={action}
                className="rounded-md bg-fill-subtle px-2 py-1 font-mono text-xs text-primary"
              >
                {action}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function EditButton({
  disabled,
  onClick,
  t,
}: {
  disabled: boolean;
  onClick: () => void;
  t: Translate;
}) {
  return (
    <Button
      variant="outline"
      size="xs"
      iconLeft={<PencilIcon />}
      disabled={disabled}
      onClick={onClick}
    >
      {t("DashboardCustody.apiKeyDetail.edit")}
    </Button>
  );
}

function PencilButton({
  label,
  disabled,
  onClick,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      className="-my-0.5"
      disabled={disabled}
      onClick={onClick}
    >
      <PencilIcon />
    </Button>
  );
}

type KeyWallet =
  | { kind: "listed"; id: string; wallet: PaymentsDashboardWallet }
  | { kind: "unlisted"; id: string };

function WalletsBody({
  apiKey,
  walletsById,
  t,
}: {
  apiKey: ApiKeyDetail;
  walletsById: ReadonlyMap<string, PaymentsDashboardWallet>;
  t: Translate;
}) {
  const href = useProjectHref();
  switch (apiKey.walletScope) {
    case "all":
      return (
        <div className="flex flex-col gap-1">
          <p className="text-body font-medium text-primary">{t("DashboardCustody.allWallets")}</p>
          <p className="text-meta text-secondary">{t("DashboardCustody.apiKeyAllWalletsHelper")}</p>
        </div>
      );
    case "selected": {
      if (apiKey.walletIds.length === 0) {
        return (
          <p className="text-body text-secondary">{t("DashboardCustody.apiKeyDetail.noWallets")}</p>
        );
      }
      const wallets: KeyWallet[] = apiKey.walletIds.map((id) => {
        const wallet = walletsById.get(id);
        return wallet === undefined ? { kind: "unlisted", id } : { kind: "listed", id, wallet };
      });
      return (
        <ul>
          {wallets.map((entry) => (
            <li
              key={entry.id}
              className="flex flex-col gap-1 border-b border-border-subtle py-3 first:pt-0 last:border-b-0"
            >
              {entry.kind === "listed" ? (
                <>
                  <Link
                    href={href(`/dashboard/wallets/${encodeURIComponent(entry.wallet.walletId)}`)}
                    className="self-start text-body font-medium text-primary hover:underline"
                  >
                    {walletDisplayName(entry.wallet)}
                  </Link>
                  {entry.wallet.provider === undefined ? null : (
                    <span className="text-meta text-secondary">
                      {formatCustodyProviderName(entry.wallet.provider)}
                    </span>
                  )}
                </>
              ) : (
                <>
                  <span className="text-body text-primary">{entry.id}</span>
                  <span className="text-meta text-secondary">
                    {t("DashboardCustody.apiKeyDetail.walletNotListed")}
                  </span>
                </>
              )}
            </li>
          ))}
        </ul>
      );
    }
    default: {
      const unknownScope: never = apiKey.walletScope;
      throw new Error(`Unknown wallet scope: ${String(unknownScope)}`);
    }
  }
}

function AllowedIpsBody({ allowedIps, t }: { allowedIps: string[] | null; t: Translate }) {
  if (allowedIps === null) {
    return <p className="text-body text-secondary">{t("DashboardCustody.apiKeyDetail.anyIp")}</p>;
  }
  return (
    <RecordList>
      {allowedIps.map((address, index) => (
        <RecordRow
          key={address}
          label={t("DashboardCustody.apiKeyDetail.allowedIpRow", { index: index + 1 })}
          copy={address}
        >
          {address}
        </RecordRow>
      ))}
    </RecordList>
  );
}

type SectionEditorProps = {
  apiKey: ApiKeyDetail;
  stage: SectionFormStage;
  onSave: (patch: ApiKeySectionPatch) => void;
  onCancel: () => void;
};

type SectionControls = {
  views: Record<EditableSection, SectionView>;
  editControl: (
    section: EditableSection,
    render: (disabled: boolean, onClick: () => void) => ReactNode
  ) => ReactNode;
  editAside: (section: EditableSection) => ReactNode;
  formProps: (formStage: SectionFormStage) => SectionEditorProps;
};

function ApiKeyDetailsTab({
  apiKey,
  sections,
  offeredActions,
  t,
}: {
  apiKey: ApiKeyDetail;
  sections: SectionControls;
  offeredActions: Action[];
  t: Translate;
}) {
  const locale = useLocale();
  const timeZone = useTimeZone();
  return (
    <>
      <section className="flex flex-col gap-3.5">
        <RecordList>
          <RecordRow label={t("DashboardCustody.apiKeyDetail.prefix")}>
            {apiKey.keyPrefix}
          </RecordRow>
          <RecordRow label={t("DashboardCustody.apiKeyDetail.keyId")} copy={apiKey.id}>
            {apiKey.id}
          </RecordRow>
          <SectionBody
            view={sections.views.expiry}
            form={(formStage) => (
              <ApiKeyExpiryEditor
                {...sections.formProps(formStage)}
                label={t("DashboardCustody.apiKeyDetail.expires")}
              />
            )}
          >
            <RecordRow
              label={t("DashboardCustody.apiKeyDetail.expires")}
              action={sections.editControl("expiry", (disabled, onClick) => (
                <PencilButton
                  label={t("DashboardCustody.apiKeyDetail.changeExpiry")}
                  disabled={disabled}
                  onClick={onClick}
                />
              ))}
            >
              {apiKey.expiresAt === null
                ? t("DashboardCustody.apiKeysPage.expiryNone")
                : (formatDateTime(locale, timeZone, apiKey.expiresAt) ??
                  t("DashboardCustody.invalidDate"))}
            </RecordRow>
          </SectionBody>
          <RecordRow label={t("DashboardCustody.created")}>
            {formatKeyDateTime(locale, timeZone, apiKey.createdAt)}
          </RecordRow>
        </RecordList>
      </section>

      <EditableRecordSection
        title={t("DashboardCustody.apiKeyDetail.accessTitle")}
        view={sections.views.access}
        aside={sections.editAside("access")}
        form={(frame) => (
          <AccessSectionForm
            {...sections.formProps(frame.stage)}
            title={frame.title}
            offeredActions={offeredActions}
          />
        )}
      >
        <AccessGrid grants={apiKey.grants} offeredActions={offeredActions} t={t} />
      </EditableRecordSection>
    </>
  );
}

function ApiKeyConfigurationTab({
  apiKey,
  sections,
  wallets,
  canRevoke,
  revokeDisabled,
  onRevoke,
  t,
}: {
  apiKey: ApiKeyDetail;
  sections: SectionControls;
  wallets: PaymentsDashboardWallet[];
  canRevoke: boolean;
  revokeDisabled: boolean;
  onRevoke: () => void;
  t: Translate;
}) {
  const walletsById = useMemo(
    () => new Map(wallets.map((wallet) => [wallet.id, wallet])),
    [wallets]
  );
  return (
    <>
      <EditableRecordSection
        title={t("DashboardCustody.apiKeyDetail.walletsTitle")}
        view={sections.views.wallets}
        aside={sections.editAside("wallets")}
        form={(frame) => (
          <WalletsSectionForm
            {...sections.formProps(frame.stage)}
            title={frame.title}
            wallets={wallets}
          />
        )}
      >
        <WalletsBody apiKey={apiKey} walletsById={walletsById} t={t} />
      </EditableRecordSection>

      <EditableRecordSection
        title={t("DashboardCustody.apiKeyDetail.allowedIpsTitle")}
        view={sections.views.allowedIps}
        aside={sections.editAside("allowedIps")}
        form={(frame) => (
          <AllowedIpsSectionForm {...sections.formProps(frame.stage)} title={frame.title} />
        )}
      >
        <AllowedIpsBody allowedIps={apiKey.allowedIps} t={t} />
      </EditableRecordSection>

      {canRevoke ? (
        <RecordSection title={t("DashboardCustody.dangerZoneTitle")}>
          <RecordActionRow
            label={t("DashboardCustody.apiKeyDetail.revokeTitle")}
            hint={t("DashboardCustody.apiKeyDetail.revokeDescription")}
            control={
              <Button variant="destructive" size="sm" disabled={revokeDisabled} onClick={onRevoke}>
                {t("DashboardCustody.apiKeyDetail.revokeAction")}
              </Button>
            }
          />
        </RecordSection>
      ) : null}
    </>
  );
}

export function ApiKeyDetailWorkspace({
  initialKey,
  initialWallets,
  offeredActions,
}: {
  initialKey: ApiKeyDetail;
  initialWallets: PaymentsDashboardWallet[];
  offeredActions: Action[];
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const router = useRouter();
  const href = useProjectHref();
  const now = useClientNow(CLOCK_TICK_MS);
  const { mutate } = useSWRConfig();
  const { dashboardAccess } = useDashboardWorkspace();
  const [openDialog, setOpenDialog] = useState<OpenDialog>("none");
  const [stage, setStage] = useState<EditStage>({ kind: "viewing" });
  const activeTab = selectActiveDashboardTab(API_KEY_DETAIL_TABS, useDashboardTab());
  const [stageTab, setStageTab] = useState<DetailTabId>(activeTab.id);
  if (stageTab !== activeTab.id) {
    setStageTab(activeTab.id);
    if (stage.kind === "editing") {
      const place = SECTION_PLACE[stage.section];
      if (place !== "header" && place !== activeTab.id) setStage({ kind: "viewing" });
    }
  }

  const { data: apiKey, mutate: refreshKey } = useSWR(
    apiKeysQueryKeys.detail(initialKey.id),
    ([, keyId]) => fetchApiKeyClient(keyId),
    { fallbackData: initialKey }
  );
  const { data: wallets } = useSWR(apiKeysQueryKeys.wallets(), fetchApiKeyWalletsClient, {
    fallbackData: initialWallets,
  });

  const expiry = now === null ? null : apiKeyExpiry(apiKey.expiresAt, now);
  const status = apiKeyDisplayStatus(apiKey.status, expiry);
  const controls = keyControls(status, dashboardAccess.capabilities.canManageApiKeys);
  const save = useCallback(
    async (patch: ApiKeySectionPatch) => {
      if (stage.kind !== "editing" || stage.section !== patch.section) return;
      setStage({ kind: "saving", section: patch.section });
      const updated = await updateApiKey(apiKey.id, patch);
      if (!updated.ok) {
        setStage({
          kind: "editing",
          section: patch.section,
          error: saveFailureMessage(updated.failure, t),
        });
        return;
      }
      const name = patch.section === "name" ? patch.name.trim() : apiKey.name;
      toast.success(t("DashboardCustody.apiKeyUpdated", { name }), { position: "bottom-right" });
      await Promise.all([refreshKey(), evictApiKeys(mutate, [])]);
      setStage({ kind: "viewing" });
    },
    [stage, apiKey.id, apiKey.name, t, refreshKey, mutate]
  );

  const badge = useMemo(() => {
    const nameView = sectionView(stage, "name");
    if (nameView.kind === "form") return undefined;
    return (
      <>
        <Badge variant={STATUS_BADGE[status]}>{statusLabel(status, t)}</Badge>
        {controls.edit ? (
          <PencilButton
            label={t("DashboardCustody.apiKeyDetail.renameKey")}
            disabled={nameView.editDisabled}
            onClick={() => setStage({ kind: "editing", section: "name", error: null })}
          />
        ) : null}
      </>
    );
  }, [status, t, controls.edit, stage]);
  const titleEditor = useMemo(() => {
    const nameView = sectionView(stage, "name");
    switch (nameView.kind) {
      case "view":
        return undefined;
      case "form":
        return (
          <ApiKeyNameEditor
            apiKey={apiKey}
            stage={nameView.stage}
            onSave={(patch) => void save(patch)}
            onCancel={() => setStage({ kind: "viewing" })}
          />
        );
      default: {
        const unknownView: never = nameView;
        throw new Error(`Unknown section view: ${JSON.stringify(unknownView)}`);
      }
    }
  }, [stage, apiKey, save]);
  const saving = stage.kind === "saving";
  const actions = useMemo(
    () =>
      controls.rotate ? (
        <Button
          variant="outline"
          size="sm"
          disabled={saving}
          onClick={() => setOpenDialog("rotate")}
          iconLeft={<RefreshCwIcon className="size-4" />}
        >
          {t("DashboardCustody.apiKeyDetail.rotate")}
        </Button>
      ) : undefined,
    [controls.rotate, saving, t]
  );

  const startEditing = (section: EditableSection) =>
    setStage({ kind: "editing", section, error: null });
  const cancelEditing = () => setStage({ kind: "viewing" });

  const views = {
    name: sectionView(stage, "name"),
    expiry: sectionView(stage, "expiry"),
    access: sectionView(stage, "access"),
    wallets: sectionView(stage, "wallets"),
    allowedIps: sectionView(stage, "allowedIps"),
  } satisfies Record<EditableSection, SectionView>;

  const editControl = (
    section: EditableSection,
    render: (disabled: boolean, onClick: () => void) => ReactNode
  ): ReactNode => {
    const view = views[section];
    if (!controls.edit || view.kind === "form") return undefined;
    return render(view.editDisabled, () => startEditing(section));
  };
  const editAside = (section: EditableSection): ReactNode =>
    editControl(section, (disabled, onClick) => (
      <EditButton disabled={disabled} onClick={onClick} t={t} />
    ));

  const formProps = (formStage: SectionFormStage): SectionEditorProps => ({
    apiKey,
    stage: formStage,
    onSave: (patch: ApiKeySectionPatch) => void save(patch),
    onCancel: cancelEditing,
  });

  const sections: SectionControls = { views, editControl, editAside, formProps };

  const lastUsed = lastUsedFact(formatLastUsed(apiKey.lastUsedAt, now, locale, timeZone), t);
  const environment = t(`DashboardCustody.${apiKey.environment}`);
  const subline = useMemo(
    () => <RecordFacts facts={[apiKey.keyPrefix, environment, lastUsed]} />,
    [apiKey.keyPrefix, environment, lastUsed]
  );

  return (
    <DashboardWorkspaceOverviewPanel className="flex flex-col pt-1 md:pt-1">
      <DashboardPageTitle
        title={apiKey.name}
        badge={badge}
        actions={actions}
        subline={subline}
        titleEditor={titleEditor}
      />
      <div
        className="@container flex min-w-0 flex-col gap-8 [&>section]:pt-0"
        data-api-key-detail={apiKey.id}
      >
        {(() => {
          switch (activeTab.id) {
            case "details":
              return (
                <ApiKeyDetailsTab
                  apiKey={apiKey}
                  sections={sections}
                  offeredActions={offeredActions}
                  t={t}
                />
              );
            case "configuration":
              return (
                <ApiKeyConfigurationTab
                  apiKey={apiKey}
                  sections={sections}
                  wallets={wallets}
                  canRevoke={controls.revoke}
                  revokeDisabled={saving}
                  onRevoke={() => setOpenDialog("revoke")}
                  t={t}
                />
              );
            default: {
              const unknownTab: never = activeTab;
              throw new Error(`Unhandled API key tab: ${JSON.stringify(unknownTab)}`);
            }
          }
        })()}
      </div>

      {openDialog === "rotate" ? (
        <RotateApiKeyModal
          keyId={apiKey.id}
          keyName={apiKey.name}
          onCancel={() => setOpenDialog("none")}
          onDone={(replacementKeyId) => {
            void evictApiKeys(mutate, [apiKey.id, replacementKeyId]);
            router.push(href(`${API_KEYS_PAGE_PATH}/${encodeURIComponent(replacementKeyId)}`));
          }}
        />
      ) : null}
      {openDialog === "revoke" ? (
        <DeleteApiKeyModal
          keyId={apiKey.id}
          keyName={apiKey.name}
          onCancel={() => setOpenDialog("none")}
          onRevoked={() => {
            void evictApiKeys(mutate, [apiKey.id]);
            router.push(href(API_KEYS_PAGE_PATH));
          }}
        />
      ) : null}
    </DashboardWorkspaceOverviewPanel>
  );
}
