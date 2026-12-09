"use client";

import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { FilterMenu, FilterMenuChecks } from "@sdp/ui/filter-menu";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { ListToolbar } from "@sdp/ui/list-toolbar";
import { SearchInput } from "@sdp/ui/search-input";
import { TableCell } from "@sdp/ui/table";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@sdp/ui/tooltip";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import { ArrowDownIcon, ArrowUpIcon, ChevronRightIcon } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import useSWR from "swr";
import {
  PAYMENTS_TABLE_CELL,
  PAYMENTS_TABLE_HEAD,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-table";
import { DASHBOARD_TABLE_ROW_LINK } from "@/components/dashboard-table-row-link";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { ReadOnlyEmptyNote } from "@/components/read-only-empty-note";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { useDashboardUrlState } from "@/lib/dashboard-url-state";
import { useClientNow } from "@/lib/use-client-now";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { useUrlSearchInput } from "@/lib/use-url-search-input";
import { ApiKeysTableSkeleton } from "./api-key-page-skeletons";
import {
  API_KEY_EXPIRY_KINDS,
  type ApiKeyExpiry,
  type ApiKeyExpiryKind,
  ApiKeyExpiryText,
  type ApiKeyHintLine,
  type ApiKeyLastUsed,
  apiKeyExpiry,
  apiKeyGrantsSummary,
  apiKeyWalletScopeSummary,
  CLOCK_TICK_MS,
  expiryKindLabel,
  formatLastUsed,
  lastUsedFact,
} from "./api-key-presentation";
import {
  API_KEYS_PAGE_PATH,
  type ApiKeyListItem,
  fetchApiKeysClient,
  fetchApiKeyWalletsClient,
} from "./api-keys.data";
import { apiKeysQueryKeys } from "./api-keys-query-key";

type Translate = ReturnType<typeof useTranslations>;

const SEARCH_PARAM = "q";
const EXPIRY_PARAM = "expiry";

const LAST_USED_COLUMN = "hidden w-36 text-right @2xl/api-keys:table-cell";
const EXPIRES_COLUMN = "hidden w-44 text-right @2xl/api-keys:table-cell";

type SortColumn = "key" | "lastUsed" | "expires";
type SortDirection = "asc" | "desc";
type ApiKeySort = { column: SortColumn; direction: SortDirection } | null;

const FIRST_DIRECTION = {
  key: "asc",
  lastUsed: "desc",
  expires: "asc",
} as const satisfies Record<SortColumn, SortDirection>;

const ARIA_SORT = {
  asc: "ascending",
  desc: "descending",
} as const satisfies Record<SortDirection, "ascending" | "descending">;

function trimSearch(raw: string): string {
  return raw.trim();
}

function parseExpiryKinds(value: string | null): ApiKeyExpiryKind[] {
  if (value === null) return [];
  const requested = value.split(",");
  return API_KEY_EXPIRY_KINDS.filter((kind) => requested.includes(kind));
}

function timeOf(iso: string | null, missing: number): number {
  return iso === null ? missing : new Date(iso).getTime();
}

function sortKeys(
  keys: readonly ApiKeyListItem[],
  sort: ApiKeySort,
  collator: Intl.Collator
): ApiKeyListItem[] {
  if (sort === null) return [...keys];
  const sign = sort.direction === "asc" ? 1 : -1;
  const compare = (a: ApiKeyListItem, b: ApiKeyListItem): number => {
    switch (sort.column) {
      case "key":
        return collator.compare(a.name, b.name);
      case "lastUsed":
        return (
          timeOf(a.lastUsedAt, Number.NEGATIVE_INFINITY) -
          timeOf(b.lastUsedAt, Number.NEGATIVE_INFINITY)
        );
      case "expires":
        return (
          timeOf(a.expiresAt, Number.POSITIVE_INFINITY) -
          timeOf(b.expiresAt, Number.POSITIVE_INFINITY)
        );
      default: {
        const unknownColumn: never = sort.column;
        throw new Error(`Unknown sort column: ${String(unknownColumn)}`);
      }
    }
  };
  return [...keys].sort((a, b) => {
    const order = compare(a, b);
    return Number.isNaN(order) ? 0 : sign * order;
  });
}

function matchesSearch(key: ApiKeyListItem, needle: string): boolean {
  return key.name.toLowerCase().includes(needle) || key.keyPrefix.toLowerCase().includes(needle);
}

function ApiKeysToolbar({
  search,
  onSearchChange,
  expiryKinds,
  onExpiryKindsChange,
}: {
  search: string;
  onSearchChange: (value: string) => void;
  expiryKinds: readonly ApiKeyExpiryKind[];
  onExpiryKindsChange: (kinds: ApiKeyExpiryKind[]) => void;
}) {
  const t = useTranslations();
  return (
    <ListToolbar
      filters={
        <FilterMenu
          label={t("Shared.SharedComponents.filter")}
          searchPlaceholder={t("Shared.SharedComponents.filterBy")}
          sections={[
            {
              id: "expiry",
              label: t("DashboardCustody.apiKeysPage.filterExpiry"),
              value:
                expiryKinds.length === 0
                  ? undefined
                  : expiryKinds.map((kind) => expiryKindLabel(kind, t)).join(", "),
              content: (
                <FilterMenuChecks
                  values={expiryKinds}
                  options={API_KEY_EXPIRY_KINDS.map((kind) => ({
                    value: kind,
                    label: expiryKindLabel(kind, t),
                  }))}
                  onChange={onExpiryKindsChange}
                />
              ),
            },
          ]}
        />
      }
    >
      <SearchInput
        value={search}
        onChange={(event) => onSearchChange(event.target.value)}
        clear={{
          label: t("DashboardCustody.apiKeysPage.clearSearch"),
          onClear: () => onSearchChange(""),
        }}
        placeholder={t("DashboardCustody.apiKeysPage.searchPlaceholder")}
        aria-label={t("DashboardCustody.apiKeysPage.searchPlaceholder")}
        className="min-w-0 flex-1 sm:w-56 sm:flex-none"
      />
    </ListToolbar>
  );
}

function SortableHead({
  column,
  sort,
  onSort,
  label,
  className,
}: {
  column: SortColumn;
  sort: ApiKeySort;
  onSort: (column: SortColumn) => void;
  label: string;
  className?: string;
}) {
  const t = useTranslations();
  const direction = sort?.column === column ? sort.direction : null;
  const Icon = direction === "desc" ? ArrowDownIcon : ArrowUpIcon;
  return (
    <TableHead
      aria-sort={direction === null ? undefined : ARIA_SORT[direction]}
      className={cn(PAYMENTS_TABLE_HEAD, className)}
    >
      <button
        type="button"
        onClick={() => onSort(column)}
        aria-label={t("DashboardCustody.apiKeysPage.sortBy", { column: label })}
        className={cn(
          "group inline-flex items-center gap-1 text-meta text-tertiary outline-none hover:text-primary focus-visible:text-primary",
          direction !== null && "text-secondary"
        )}
      >
        {label}
        <Icon
          aria-hidden="true"
          className={cn(
            "size-3 transition-opacity",
            direction === null ? "opacity-0 group-hover:opacity-60" : "opacity-100"
          )}
        />
      </button>
    </TableHead>
  );
}

/**
 * A short phrase whose full list shows on hover or focus. It sits above the row's stretched
 * link, so a click on it does not open the key; a screen reader reads the list in place.
 */
function HintedPhrase({
  label,
  lines,
}: {
  label: string;
  lines: readonly ApiKeyHintLine[] | null;
}) {
  const locale = useLocale();
  const listFormat = useMemo(() => new Intl.ListFormat(locale, { type: "conjunction" }), [locale]);
  if (lines === null) return <span>{label}</span>;
  const spoken = listFormat.format(lines.map((line) => line.text));
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            // biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus, so a keyboard reaches the list.
            tabIndex={0}
            className="relative z-10 cursor-default rounded-sm underline decoration-border-strong decoration-dotted underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-border-strong"
          >
            {label}
            <span className="sr-only"> {spoken}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-72 text-xs">
          <span aria-hidden="true" className="flex flex-col gap-0.5">
            {lines.map((line) => (
              <span key={line.id}>{line.text}</span>
            ))}
          </span>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function lastUsedCell(lastUsed: ApiKeyLastUsed, t: Translate): string | null {
  switch (lastUsed.kind) {
    case "never":
      return t("DashboardCustody.apiKeysPage.neverUsed");
    case "pending":
      return null;
    case "at":
      return lastUsed.label;
    default: {
      const unknownLastUsed: never = lastUsed;
      throw new Error(`Unknown last use: ${JSON.stringify(unknownLastUsed)}`);
    }
  }
}

function ApiKeyRow({
  apiKey,
  expiry,
  now,
  walletsById,
  t,
}: {
  apiKey: ApiKeyListItem;
  expiry: ApiKeyExpiry | null;
  now: number | null;
  walletsById: ReadonlyMap<string, PaymentsDashboardWallet>;
  t: Translate;
}) {
  const locale = useLocale();
  const timeZone = useTimeZone();
  const href = useProjectHref();
  const grants = apiKeyGrantsSummary(apiKey.grants, t);
  const wallets = apiKeyWalletScopeSummary(apiKey, walletsById, t);
  const lastUsed = formatLastUsed(apiKey.lastUsedAt, now, locale, timeZone);
  const lastUsedPhrase = lastUsedFact(lastUsed, t);
  const expiryText =
    expiry === null ? null : (
      <ApiKeyExpiryText expiry={expiry} locale={locale} timeZone={timeZone} t={t} />
    );

  return (
    <TableRow className={DASHBOARD_TABLE_ROW_LINK.row} data-api-key-id={apiKey.id}>
      <TableCell className={cn(PAYMENTS_TABLE_CELL, "min-w-0 py-3 whitespace-normal")}>
        <span className="flex min-w-0 items-baseline gap-2">
          <Link
            href={href(`${API_KEYS_PAGE_PATH}/${encodeURIComponent(apiKey.id)}`)}
            className={cn(
              "min-w-0 truncate text-body font-medium text-primary",
              DASHBOARD_TABLE_ROW_LINK.link
            )}
          >
            {apiKey.name}
          </Link>
          <span className="hidden shrink-0 text-meta text-secondary @2xl/api-keys:inline">
            {apiKey.keyPrefix}
          </span>
        </span>
        <span className="mt-1 block min-w-0 truncate text-meta text-secondary">
          <HintedPhrase label={grants.label} lines={grants.lines} />
          {" · "}
          <HintedPhrase label={wallets.label} lines={wallets.names} />
          <span className="@2xl/api-keys:hidden">{` · ${apiKey.keyPrefix}`}</span>
        </span>
        <span className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1 text-meta text-secondary @2xl/api-keys:hidden">
          {lastUsedPhrase === null ? null : <span>{lastUsedPhrase}</span>}
          {lastUsedPhrase !== null && expiry !== null ? <span aria-hidden="true">·</span> : null}
          {expiry === null ? null : (
            <ApiKeyExpiryText expiry={expiry} locale={locale} timeZone={timeZone} t={t} prefixed />
          )}
        </span>
      </TableCell>
      <TableCell
        className={cn(
          PAYMENTS_TABLE_CELL,
          LAST_USED_COLUMN,
          "align-top py-3 text-secondary tabular-nums"
        )}
      >
        {lastUsedCell(lastUsed, t)}
      </TableCell>
      <TableCell
        className={cn(PAYMENTS_TABLE_CELL, EXPIRES_COLUMN, "align-top py-3 text-secondary")}
      >
        {expiryText}
      </TableCell>
      <TableCell className="w-10 align-top py-3 text-right text-tertiary">
        <ChevronRightIcon aria-hidden="true" className="ml-auto size-4" />
      </TableCell>
    </TableRow>
  );
}

function ApiKeysTable({
  rows,
  sort,
  onSort,
  now,
  walletsById,
}: {
  rows: readonly { apiKey: ApiKeyListItem; expiry: ApiKeyExpiry | null }[];
  sort: ApiKeySort;
  onSort: (column: SortColumn) => void;
  now: number | null;
  walletsById: ReadonlyMap<string, PaymentsDashboardWallet>;
}) {
  const t = useTranslations();
  return (
    <Table className="-mx-3 min-w-0 rounded-none border-0 [&_table]:table-fixed">
      <TableHeader>
        <TableRow>
          <SortableHead
            column="key"
            sort={sort}
            onSort={onSort}
            label={t("DashboardCustody.apiKeysPage.columnKey")}
          />
          <SortableHead
            column="lastUsed"
            sort={sort}
            onSort={onSort}
            label={t("DashboardCustody.apiKeysPage.columnLastUsed")}
            className={LAST_USED_COLUMN}
          />
          <SortableHead
            column="expires"
            sort={sort}
            onSort={onSort}
            label={t("DashboardCustody.apiKeysPage.columnExpires")}
            className={EXPIRES_COLUMN}
          />
          <TableHead className={cn(PAYMENTS_TABLE_HEAD, "w-10")}>
            <span className="sr-only">{t("DashboardCustody.apiKeysPage.openKey")}</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map(({ apiKey, expiry }) => (
          <ApiKeyRow
            key={apiKey.id}
            apiKey={apiKey}
            expiry={expiry}
            now={now}
            walletsById={walletsById}
            t={t}
          />
        ))}
      </TableBody>
    </Table>
  );
}

/** What the list area shows once the Project has keys. */
type KeysView = "awaitingClock" | "noMatches" | "table";

function keysView(awaitingClock: boolean, rowCount: number): KeysView {
  if (awaitingClock) return "awaitingClock";
  return rowCount === 0 ? "noMatches" : "table";
}

function EmptyApiKeys() {
  const t = useTranslations();
  const { dashboardAccess } = useDashboardWorkspace();
  return (
    <ListEmptyState
      message={t("DashboardCustody.apiKeysPage.emptyTitle")}
      description={t("DashboardCustody.apiKeysPage.emptyDescription")}
      action={dashboardAccess.capabilities.canManageApiKeys ? undefined : <ReadOnlyEmptyNote />}
    />
  );
}

/**
 * The Project's keys, read through one SWR key the server seeds. The endpoint is unpaginated,
 * so search, the expiry filter and sorting run here over the whole list; search and filter
 * live in the URL.
 */
export function ApiKeysWorkspace({
  initialApiKeys,
  initialWallets,
}: {
  initialApiKeys: ApiKeyListItem[];
  initialWallets: PaymentsDashboardWallet[];
}) {
  const t = useTranslations();
  const locale = useLocale();
  const now = useClientNow(CLOCK_TICK_MS);
  const { searchParams, replaceSearchParams } = useDashboardUrlState();
  const { data: apiKeys } = useSWR(apiKeysQueryKeys.list(), fetchApiKeysClient, {
    fallbackData: initialApiKeys,
  });
  const { data: wallets } = useSWR(apiKeysQueryKeys.wallets(), fetchApiKeyWalletsClient, {
    fallbackData: initialWallets,
  });

  const search = useUrlSearchInput(SEARCH_PARAM, 300, trimSearch);
  const rawExpiryKinds = searchParams.get(EXPIRY_PARAM);
  const expiryKinds = useMemo(() => parseExpiryKinds(rawExpiryKinds), [rawExpiryKinds]);
  const expiryKindSet = useMemo(() => new Set(expiryKinds), [expiryKinds]);
  const [sort, setSort] = useState<ApiKeySort>(null);

  const walletsById = useMemo(
    () => new Map(wallets.map((wallet) => [wallet.id, wallet])),
    [wallets]
  );
  const collator = useMemo(() => new Intl.Collator(locale, { sensitivity: "base" }), [locale]);

  // An expiry filter needs the clock: until it is read, the rows wait rather than match none.
  const awaitingClock = now === null && expiryKinds.length > 0;
  const rows = useMemo(() => {
    const needle = search.value.trim().toLowerCase();
    return sortKeys(apiKeys, sort, collator)
      .map((apiKey) => ({
        apiKey,
        expiry: now === null ? null : apiKeyExpiry(apiKey.expiresAt, now),
      }))
      .filter(
        ({ apiKey, expiry }) =>
          (needle === "" || matchesSearch(apiKey, needle)) &&
          (expiryKindSet.size === 0 || (expiry !== null && expiryKindSet.has(expiry.kind)))
      );
  }, [apiKeys, collator, expiryKindSet, now, search.value, sort]);

  const onSort = (column: SortColumn) => {
    setSort((current) =>
      current?.column === column
        ? { column, direction: current.direction === "asc" ? "desc" : "asc" }
        : { column, direction: FIRST_DIRECTION[column] }
    );
  };

  const clearFilters = () => {
    search.clear();
    replaceSearchParams({ [EXPIRY_PARAM]: null });
  };

  return (
    <DashboardWorkspaceOverviewPanel className="flex flex-col gap-6">
      {apiKeys.length === 0 ? (
        <EmptyApiKeys />
      ) : (
        <>
          <ApiKeysToolbar
            search={search.value}
            onSearchChange={search.update}
            expiryKinds={expiryKinds}
            onExpiryKindsChange={(kinds) =>
              replaceSearchParams({ [EXPIRY_PARAM]: kinds.length > 0 ? kinds.join(",") : null })
            }
          />
          <div className="@container/api-keys min-w-0">
            {(() => {
              const view = keysView(awaitingClock, rows.length);
              switch (view) {
                case "awaitingClock":
                  return <ApiKeysTableSkeleton />;
                case "noMatches":
                  return (
                    <ListEmptyState
                      message={t("DashboardCustody.apiKeysPage.noMatches")}
                      action={
                        <Button type="button" variant="outline" size="sm" onClick={clearFilters}>
                          {t("DashboardCustody.apiKeysPage.clearFilters")}
                        </Button>
                      }
                    />
                  );
                case "table":
                  return (
                    <ApiKeysTable
                      rows={rows}
                      sort={sort}
                      onSort={onSort}
                      now={now}
                      walletsById={walletsById}
                    />
                  );
                default: {
                  const unknownView: never = view;
                  throw new Error(`Unknown API keys view: ${String(unknownView)}`);
                }
              }
            })()}
          </div>
        </>
      )}
    </DashboardWorkspaceOverviewPanel>
  );
}
