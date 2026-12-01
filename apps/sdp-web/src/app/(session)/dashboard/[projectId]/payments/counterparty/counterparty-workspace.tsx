"use client";

import { ArrowPagination } from "@sdp/ui/arrow-pagination";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@sdp/ui/dropdown-menu";
import { FilterMenu, FilterMenuOptions } from "@sdp/ui/filter-menu";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { ListToolbar, RowsPerPageSelect } from "@sdp/ui/list-toolbar";
import { SearchInput } from "@sdp/ui/search-input";
import { TableCell } from "@sdp/ui/table";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import { MoreHorizontalIcon, Trash2Icon, UserIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { useSWRConfig } from "swr";
import { CounterpartyMenuLoading } from "@/app/(session)/dashboard/[projectId]/payments/counterparty-menu-loading";
import { shortenAddress } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import { formatDate } from "@/app/(session)/dashboard/[projectId]/payments/payments-presentation";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import {
  PAYMENTS_TABLE_CELL,
  PAYMENTS_TABLE_HEAD,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-table";
import { WalletMetadataCopyButton } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-address-copy-button";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { ReadOnlyEmptyNote } from "@/components/read-only-empty-note";
import { useCanWrite } from "@/contexts/dashboard-workspace-context";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { dashboardFetch } from "@/lib/dashboard-fetch";
import { useProjectHref } from "@/lib/use-dashboard-project";
import {
  type AddressFilter,
  type EntityType,
  filterDirectory,
} from "./counterparty-directory-filter";
import type {
  CounterpartyDirectory,
  DirectoryAddresses,
  DirectoryCounterparty,
} from "./counterparty-page.data";
import { DeleteCounterpartyDialog } from "./delete-counterparty-dialog";
import { useContactsChanged, useCounterpartyDirectory } from "./use-counterparty-directory";

type Translate = ReturnType<typeof useTranslations>;

function counterpartyHref(counterpartyId: string): string {
  return `/dashboard/payments/counterparty/${counterpartyId}`;
}

function typeLabel(t: Translate, type: EntityType): string {
  return type === "individual"
    ? t("DashboardPayments.counterparty.individual")
    : t("DashboardPayments.counterparty.business");
}

function addressFilterLabel(t: Translate, value: AddressFilter): string {
  return value === "with"
    ? t("DashboardPayments.counterparty.hasAddress")
    : t("DashboardPayments.counterparty.noAddress");
}

function EmptyDirectory() {
  const t = useTranslations();
  const href = useProjectHref();
  const canWrite = useCanWrite();
  return (
    <DashboardWorkspaceOverviewPanel className="flex flex-col">
      <ListEmptyState
        hidesPageAction={canWrite}
        message={t("DashboardPayments.counterparty.noContacts")}
        description={t("DashboardPayments.counterparty.noContactsDescription")}
        action={
          canWrite ? (
            <Button asChild size="sm">
              <Link href={href("/dashboard/payments/counterparty/create")}>
                {t("DashboardPayments.counterparty.addContact")}
              </Link>
            </Button>
          ) : (
            <ReadOnlyEmptyNote />
          )
        }
      />
    </DashboardWorkspaceOverviewPanel>
  );
}

/** The directory could not be read: say so rather than offer to add a first contact. */
function DirectoryLoadFailed() {
  const t = useTranslations();
  const { mutate } = useSWRConfig();
  const [retrying, setRetrying] = useState(false);
  async function retry() {
    setRetrying(true);
    await mutate(paymentsQueryKeys.counterpartyDirectory());
    setRetrying(false);
  }
  return (
    <DashboardWorkspaceOverviewPanel className="flex flex-col">
      <ListEmptyState
        message={t("DashboardPayments.counterparty.directoryLoadFailed")}
        description={t("DashboardPayments.counterparty.directoryLoadFailedDescription")}
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={retrying}
            onClick={() => void retry()}
          >
            {t("Shared.SharedComponents.retry")}
          </Button>
        }
      />
    </DashboardWorkspaceOverviewPanel>
  );
}

/** Whether every saved address was read, so a contact showing none has none. */
function addressesComplete(addresses: DirectoryAddresses): boolean {
  switch (addresses.status) {
    case "read":
      return addresses.total <= addresses.accounts.length;
    case "failed":
      return false;
    default:
      return addresses satisfies never;
  }
}

/**
 * What the list could not load or refresh: contacts past the directory cap, unread saved
 * addresses, and a refresh that failed, which keeps the rows last read.
 */
function DirectoryNotices({
  loaded,
  total,
  addresses,
  refreshFailed,
}: {
  loaded: number;
  total: number;
  addresses: DirectoryAddresses;
  refreshFailed: boolean;
}) {
  const t = useTranslations();
  const directoryCapped = total > loaded;
  let addressesNotice: string | null;
  switch (addresses.status) {
    case "failed":
      addressesNotice = t("DashboardPayments.counterparty.addressesLoadFailed");
      break;
    case "read":
      addressesNotice =
        addresses.total > addresses.accounts.length
          ? t("DashboardPayments.counterparty.addressesCapped", {
              count: addresses.accounts.length,
              total: addresses.total,
            })
          : null;
      break;
    default:
      addressesNotice = addresses satisfies never;
  }
  if (!directoryCapped && addressesNotice === null && !refreshFailed) return null;
  return (
    <div className="space-y-1 text-meta text-tertiary">
      {refreshFailed ? <p>{t("DashboardPayments.counterparty.directoryRefreshFailed")}</p> : null}
      {directoryCapped ? (
        <p>{t("DashboardPayments.counterparty.directoryCapped", { count: loaded, total })}</p>
      ) : null}
      {addressesNotice === null ? null : <p>{addressesNotice}</p>}
    </div>
  );
}

/**
 * The list's filter menu, rows-per-page select and search. The address filter is offered only
 * while every saved address was loaded: with some unloaded, "No address" would mislabel them.
 */
function DirectoryToolbar({
  query,
  typeFilter,
  addressFilter,
  addressFilterAvailable,
  pageSize,
  onQueryChange,
  onTypeFilterChange,
  onAddressFilterChange,
  onPageSizeChange,
}: {
  query: string;
  typeFilter: EntityType | undefined;
  addressFilter: AddressFilter | undefined;
  addressFilterAvailable: boolean;
  pageSize: number;
  onQueryChange: (value: string) => void;
  onTypeFilterChange: (value: EntityType | undefined) => void;
  onAddressFilterChange: (value: AddressFilter | undefined) => void;
  onPageSizeChange: (value: number) => void;
}) {
  const t = useTranslations();
  const sections = [
    {
      id: "type",
      label: t("DashboardPayments.counterparty.type"),
      value: typeFilter === undefined ? undefined : typeLabel(t, typeFilter),
      content: (
        <FilterMenuOptions
          value={typeFilter}
          anyLabel={t("Shared.SharedComponents.any")}
          options={(["individual", "business"] as const).map((type) => ({
            value: type,
            label: typeLabel(t, type),
          }))}
          onChange={(value) =>
            onTypeFilterChange(value === "individual" || value === "business" ? value : undefined)
          }
        />
      ),
    },
  ];
  if (addressFilterAvailable) {
    sections.push({
      id: "address",
      label: t("DashboardPayments.counterparty.address"),
      value: addressFilter === undefined ? undefined : addressFilterLabel(t, addressFilter),
      content: (
        <FilterMenuOptions
          value={addressFilter}
          anyLabel={t("Shared.SharedComponents.any")}
          options={(["with", "without"] as const).map((value) => ({
            value,
            label: addressFilterLabel(t, value),
          }))}
          onChange={(value) =>
            onAddressFilterChange(value === "with" || value === "without" ? value : undefined)
          }
        />
      ),
    });
  }
  return (
    <ListToolbar
      filters={
        <FilterMenu
          label={t("Shared.SharedComponents.filter")}
          searchPlaceholder={t("Shared.SharedComponents.filterBy")}
          sections={sections}
        />
      }
    >
      <RowsPerPageSelect value={pageSize} onChange={onPageSizeChange} />
      <SearchInput
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        clear={{
          label: t("DashboardPayments.counterparty.clearSearch"),
          onClear: () => onQueryChange(""),
        }}
        placeholder={t("DashboardPayments.counterparty.searchPlaceholder")}
        className="min-w-0 flex-1 sm:w-56 sm:flex-none"
      />
    </ListToolbar>
  );
}

/** The Address column: the first saved address with a copy button and a count of the rest. */
function AddressCell({
  addresses,
  addressesLoaded,
}: {
  addresses: string[];
  /** False when the account load was capped, so an empty list may just be unloaded. */
  addressesLoaded: boolean;
}) {
  const t = useTranslations();
  if (addresses.length === 0) {
    return (
      <span className="text-tertiary">
        {addressesLoaded
          ? t("DashboardPayments.counterparty.noAddress")
          : t("DashboardPayments.counterparty.addressNotLoaded")}
      </span>
    );
  }
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Keeps copy clicks from opening the row.
    // biome-ignore lint/a11y/useKeyWithClickEvents: The copy button inside handles the keyboard.
    <span
      className="inline-flex items-center gap-1.5 whitespace-nowrap text-primary [&_svg]:size-3.5"
      onClick={(event) => event.stopPropagation()}
    >
      <span title={addresses[0]} className="tabular-nums">
        {shortenAddress(addresses[0])}
      </span>
      <WalletMetadataCopyButton
        value={addresses[0]}
        label={t("DashboardPayments.counterparty.address")}
      />
      {addresses.length > 1 ? (
        <span>{t("DashboardPayments.counterparty.andMore", { count: addresses.length - 1 })}</span>
      ) : null}
    </span>
  );
}

function CounterpartyRow({
  counterparty,
  addresses,
  addressesLoaded,
  onDelete,
}: {
  counterparty: DirectoryCounterparty;
  addresses: string[];
  addressesLoaded: boolean;
  onDelete: (counterparty: DirectoryCounterparty) => void;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const router = useRouter();
  const toProjectHref = useProjectHref();
  const href = toProjectHref(counterpartyHref(counterparty.id));
  const canWrite = useCanWrite();
  return (
    <TableRow className="cursor-pointer" onClick={() => router.push(href)}>
      <TableCell className={cn(PAYMENTS_TABLE_CELL, "max-w-64")}>
        <Link
          href={href}
          className="block truncate font-medium text-primary focus-visible:underline focus-visible:outline-none"
          onClick={(event) => event.stopPropagation()}
        >
          {counterparty.displayName}
        </Link>
      </TableCell>
      <TableCell className={cn(PAYMENTS_TABLE_CELL, "text-secondary")}>
        {typeLabel(t, counterparty.entityType)}
      </TableCell>
      <TableCell
        className={cn(
          PAYMENTS_TABLE_CELL,
          counterparty.externalId ? "text-secondary tabular-nums" : "text-tertiary"
        )}
      >
        <span className="block max-w-48 truncate">
          {counterparty.externalId ?? t("Shared.SharedComponents.notSet")}
        </span>
      </TableCell>
      <TableCell className={PAYMENTS_TABLE_CELL}>
        <AddressCell addresses={addresses} addressesLoaded={addressesLoaded} />
      </TableCell>
      <TableCell
        className={cn(PAYMENTS_TABLE_CELL, "whitespace-nowrap text-secondary tabular-nums")}
      >
        {formatDate(counterparty.createdAt, locale, timeZone)}
      </TableCell>
      <TableCell className="text-right">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            {/* 24px, the copy button's size, so the menu never makes a row taller than its
                address does. */}
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="[&_svg]:size-3.5"
              aria-label={t("DashboardPayments.counterparty.counterpartyActions")}
              onClick={(event) => event.stopPropagation()}
            >
              <MoreHorizontalIcon />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent onClick={(event) => event.stopPropagation()}>
            <DropdownMenuItem
              className="text-xs [&_svg]:size-3.5"
              onSelect={() => router.push(href)}
            >
              <UserIcon />
              {t("DashboardPayments.counterparty.manageCounterparty")}
            </DropdownMenuItem>
            {canWrite ? (
              <DropdownMenuItem
                className="text-xs text-error focus:text-error [&_svg]:size-3.5"
                onSelect={() => onDelete(counterparty)}
              >
                <Trash2Icon />
                {t("DashboardPayments.counterparty.deleteCounterparty")}
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </TableCell>
    </TableRow>
  );
}

/**
 * The Contact list, read through its one key. The directory API has no search or filters, so
 * the list reads the directory (up to a cap) with every saved Solana address (up to its own
 * cap) at once, and searches, filters and pages it here.
 */
export function CounterpartyWorkspace() {
  const directory = useCounterpartyDirectory();
  switch (directory.status) {
    case "loading":
      return <CounterpartyMenuLoading overview="counterparty-directory" />;
    case "error":
      return <DirectoryLoadFailed />;
    case "ready":
      return directory.data.counterparties.length === 0 ? (
        <EmptyDirectory />
      ) : (
        <CounterpartyDirectoryList
          directory={directory.data}
          refreshFailed={directory.refreshError !== null}
        />
      );
    default:
      return directory satisfies never;
  }
}

/**
 * The directory's rows, searched, filtered and paged here. When a cap cut the read short, or a
 * refresh failed, the list says so above the rows it last read.
 */
function CounterpartyDirectoryList({
  directory,
  refreshFailed,
}: {
  directory: CounterpartyDirectory;
  refreshFailed: boolean;
}) {
  const t = useTranslations();
  const contactsChanged = useContactsChanged();
  const { counterparties: loadedCounterparties, total, addresses } = directory;
  // Contacts whose delete is in flight or done, hidden until the refreshed directory drops them.
  // The rows themselves always come from the read, so a refresh lands in the list.
  const [deletedIds, setDeletedIds] = useState<ReadonlySet<string>>(() => new Set());
  const counterparties = useMemo(
    () => loadedCounterparties.filter((counterparty) => !deletedIds.has(counterparty.id)),
    [loadedCounterparties, deletedIds]
  );
  const [query, setQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState<EntityType | undefined>();
  const [addressFilter, setAddressFilter] = useState<AddressFilter | undefined>();
  const [pageSize, setPageSize] = useState(25);
  const [page, setPage] = useState(1);
  const [pendingDelete, setPendingDelete] = useState<DirectoryCounterparty | null>(null);
  const addressesLoaded = addressesComplete(addresses);

  const addressesByCounterparty = useMemo(() => {
    const byId = new Map<string, string[]>();
    for (const account of addresses.accounts) {
      const list = byId.get(account.counterpartyId) ?? [];
      list.push(account.address);
      byId.set(account.counterpartyId, list);
    }
    return byId;
  }, [addresses]);

  const filtered = useMemo(
    () =>
      filterDirectory(counterparties, addressesByCounterparty, {
        query,
        typeFilter,
        // A hidden address filter must not keep narrowing the list: the menu no longer offers
        // a way to clear it. It applies again, still selected, once the addresses load.
        addressFilter: addressesLoaded ? addressFilter : undefined,
      }),
    [counterparties, addressesByCounterparty, query, typeFilter, addressFilter, addressesLoaded]
  );

  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(page, pageCount);
  const rows = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  const resetPage =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      set(value);
      setPage(1);
    };

  async function confirmDelete() {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setDeletedIds((current) => new Set(current).add(target.id));
    setPendingDelete(null);
    const result = await dashboardFetch(
      `/api/dashboard/counterparty/${encodeURIComponent(target.id)}`,
      { method: "DELETE" }
    );
    if (!result.ok) {
      // Not deleted: bring the row back.
      setDeletedIds((current) => {
        const next = new Set(current);
        next.delete(target.id);
        return next;
      });
      toast.error(result.error, { position: "bottom-right" });
      return;
    }
    toast.success(t("DashboardPayments.counterparty.deleted", { name: target.displayName }), {
      position: "bottom-right",
    });
    await contactsChanged("on_screen");
  }

  return (
    <DashboardWorkspaceOverviewPanel className="flex flex-col gap-5">
      <DirectoryToolbar
        query={query}
        typeFilter={typeFilter}
        addressFilter={addressFilter}
        addressFilterAvailable={addressesLoaded}
        pageSize={pageSize}
        onQueryChange={resetPage(setQuery)}
        onTypeFilterChange={resetPage(setTypeFilter)}
        onAddressFilterChange={resetPage(setAddressFilter)}
        onPageSizeChange={resetPage(setPageSize)}
      />
      <DirectoryNotices
        loaded={loadedCounterparties.length}
        total={total}
        addresses={addresses}
        refreshFailed={refreshFailed}
      />
      {rows.length === 0 ? (
        <p className="py-12 text-center text-body text-tertiary">
          {t("DashboardPayments.counterparty.noMatches")}
        </p>
      ) : (
        <div className="overflow-x-auto -mx-3">
          <Table className="min-w-[760px] rounded-none border-0" data-counterparty-directory-table>
            <TableHeader>
              <TableRow>
                <TableHead className={PAYMENTS_TABLE_HEAD}>
                  {t("DashboardPayments.counterparty.name")}
                </TableHead>
                <TableHead className={PAYMENTS_TABLE_HEAD}>
                  {t("DashboardPayments.counterparty.type")}
                </TableHead>
                <TableHead className={PAYMENTS_TABLE_HEAD}>
                  {t("DashboardPayments.counterparty.externalId")}
                </TableHead>
                <TableHead className={PAYMENTS_TABLE_HEAD}>
                  {t("DashboardPayments.counterparty.address")}
                </TableHead>
                <TableHead className={PAYMENTS_TABLE_HEAD}>
                  {t("DashboardPayments.recurring.created")}
                </TableHead>
                <TableHead className="w-12">
                  <span className="sr-only">
                    {t("DashboardPayments.counterparty.counterpartyActions")}
                  </span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((counterparty) => (
                <CounterpartyRow
                  key={counterparty.id}
                  counterparty={counterparty}
                  addresses={addressesByCounterparty.get(counterparty.id) ?? []}
                  addressesLoaded={addressesLoaded}
                  onDelete={setPendingDelete}
                />
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {filtered.length > pageSize ? (
        <ArrowPagination page={currentPage} pageCount={pageCount} onPageChange={setPage} />
      ) : null}
      <DeleteCounterpartyDialog
        isOpen={pendingDelete !== null}
        displayName={pendingDelete?.displayName ?? null}
        onConfirm={confirmDelete}
        onClose={() => setPendingDelete(null)}
      />
    </DashboardWorkspaceOverviewPanel>
  );
}
