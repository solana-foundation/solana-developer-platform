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
import { useMemo, useState } from "react";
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
import { useClientNow } from "@/lib/use-client-now";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { grantModuleRows, heldGrantsNotOffered } from "./api-key-authoring";
import { API_KEY_DETAIL_TABS } from "./api-key-detail-tabs";
import { grantModuleLabel, grantVerbLabel } from "./api-key-grant-labels";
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

function EditLink({ keyId, t }: { keyId: string; t: Translate }) {
  const href = useProjectHref();
  return (
    <Button asChild variant="outline" size="sm" iconLeft={<PencilIcon className="size-4" />}>
      <Link href={href(`${API_KEYS_PAGE_PATH}/${encodeURIComponent(keyId)}/edit`)}>
        {t("DashboardCustody.apiKeyDetail.edit")}
      </Link>
    </Button>
  );
}

type KeyWallet =
  | { kind: "listed"; id: string; wallet: PaymentsDashboardWallet }
  | { kind: "unlisted"; id: string };

function WalletsSection({
  apiKey,
  walletsById,
  canEdit,
  t,
}: {
  apiKey: ApiKeyDetail;
  walletsById: ReadonlyMap<string, PaymentsDashboardWallet>;
  canEdit: boolean;
  t: Translate;
}) {
  const href = useProjectHref();
  const aside = canEdit ? <EditLink keyId={apiKey.id} t={t} /> : undefined;
  const body = (() => {
    switch (apiKey.walletScope) {
      case "all":
        return (
          <div className="flex flex-col gap-1">
            <p className="text-body font-medium text-primary">{t("DashboardCustody.allWallets")}</p>
            <p className="text-meta text-secondary">
              {t("DashboardCustody.apiKeyAllWalletsHelper")}
            </p>
          </div>
        );
      case "selected": {
        if (apiKey.walletIds.length === 0) {
          return (
            <p className="text-body text-secondary">
              {t("DashboardCustody.apiKeyDetail.noWallets")}
            </p>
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
  })();

  return (
    <RecordSection title={t("DashboardCustody.apiKeyDetail.walletsTitle")} aside={aside}>
      {body}
    </RecordSection>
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
  const activeTab = selectActiveDashboardTab(API_KEY_DETAIL_TABS, useDashboardTab());

  const { data: apiKey } = useSWR(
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
  const walletsById = useMemo(
    () => new Map(wallets.map((wallet) => [wallet.id, wallet])),
    [wallets]
  );

  const badge = useMemo(
    () => <Badge variant={STATUS_BADGE[status]}>{statusLabel(status, t)}</Badge>,
    [status, t]
  );
  const actions = useMemo(
    () =>
      controls.rotate ? (
        <Button
          variant="outline"
          onClick={() => setOpenDialog("rotate")}
          iconLeft={<RefreshCwIcon className="size-4" />}
        >
          {t("DashboardCustody.apiKeyDetail.rotate")}
        </Button>
      ) : undefined,
    [controls.rotate, t]
  );

  const lastUsed = lastUsedFact(formatLastUsed(apiKey.lastUsedAt, now, locale, timeZone), t);
  const environment = t(`DashboardCustody.${apiKey.environment}`);
  const subline = useMemo(
    () => <RecordFacts facts={[apiKey.keyPrefix, environment, lastUsed]} />,
    [apiKey.keyPrefix, environment, lastUsed]
  );

  return (
    <DashboardWorkspaceOverviewPanel className="flex flex-col">
      <DashboardPageTitle title={apiKey.name} badge={badge} actions={actions} subline={subline} />
      {/* Every tab opens on a titled section: its heading sits 36px under the tabs, without the
          section's own 22px above it or the shell's 24px between the header and the panel. */}
      <div
        className="@container -mt-6 flex min-w-0 flex-col gap-8 [&>section:first-child]:pt-0"
        data-api-key-detail={apiKey.id}
      >
        {(() => {
          switch (activeTab.id) {
            case "details":
              return (
                <RecordSection
                  title={t("DashboardCustody.apiKeyDetail.detailsTitle")}
                  aside={controls.edit ? <EditLink keyId={apiKey.id} t={t} /> : undefined}
                >
                  <RecordList>
                    <RecordRow label={t("DashboardCustody.apiKeyDetail.prefix")}>
                      {apiKey.keyPrefix}
                    </RecordRow>
                    <RecordRow label={t("DashboardCustody.apiKeyDetail.keyId")} copy={apiKey.id}>
                      {apiKey.id}
                    </RecordRow>
                    <RecordRow label={t("DashboardCustody.apiKeyDetail.expires")}>
                      {apiKey.expiresAt === null
                        ? t("DashboardCustody.apiKeysPage.expiryNone")
                        : formatKeyDateTime(locale, timeZone, apiKey.expiresAt)}
                    </RecordRow>
                    <RecordRow label={t("DashboardCustody.created")}>
                      {formatKeyDateTime(locale, timeZone, apiKey.createdAt)}
                    </RecordRow>
                    {apiKey.description === null ? null : (
                      <RecordRow label={t("DashboardCustody.apiKeyDetail.note")}>
                        {apiKey.description}
                      </RecordRow>
                    )}
                  </RecordList>
                </RecordSection>
              );
            case "access":
              return (
                <RecordSection title={t("DashboardCustody.apiKeyDetail.accessTitle")}>
                  <AccessGrid grants={apiKey.grants} offeredActions={offeredActions} t={t} />
                </RecordSection>
              );
            case "configuration":
              return (
                <>
                  <WalletsSection
                    apiKey={apiKey}
                    walletsById={walletsById}
                    canEdit={controls.edit}
                    t={t}
                  />

                  <RecordSection title={t("DashboardCustody.apiKeyDetail.allowedIpsTitle")}>
                    {apiKey.allowedIps === null ? (
                      <p className="text-body text-secondary">
                        {t("DashboardCustody.apiKeyDetail.anyIp")}
                      </p>
                    ) : (
                      <RecordList>
                        {apiKey.allowedIps.map((address, index) => (
                          <RecordRow
                            key={address}
                            label={t("DashboardCustody.apiKeyDetail.allowedIpRow", {
                              index: index + 1,
                            })}
                            copy={address}
                          >
                            {address}
                          </RecordRow>
                        ))}
                      </RecordList>
                    )}
                  </RecordSection>

                  {controls.revoke ? (
                    <RecordSection title={t("DashboardCustody.dangerZoneTitle")}>
                      <RecordActionRow
                        label={t("DashboardCustody.apiKeyDetail.revokeTitle")}
                        hint={t("DashboardCustody.apiKeyDetail.revokeDescription")}
                        control={
                          <Button
                            variant="destructive"
                            size="sm"
                            onClick={() => setOpenDialog("revoke")}
                          >
                            {t("DashboardCustody.apiKeyDetail.revokeAction")}
                          </Button>
                        }
                      />
                    </RecordSection>
                  ) : null}
                </>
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
