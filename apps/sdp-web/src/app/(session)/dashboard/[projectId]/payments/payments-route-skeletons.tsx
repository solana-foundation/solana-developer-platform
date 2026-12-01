import { cn } from "@sdp/ui/cn";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { TableCell } from "@sdp/ui/table";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import type { ReactNode } from "react";
import { RECENT_DEPOSIT_COLUMN_WIDTHS } from "@/app/(session)/dashboard/[projectId]/payments/ramps/components/recent-deposit-columns";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";

const TABLE_ROW_IDS = [
  "payments-loading-row-1",
  "payments-loading-row-2",
  "payments-loading-row-3",
  "payments-loading-row-4",
  "payments-loading-row-5",
];
const DETAIL_ROW_IDS = [
  "payments-loading-detail-1",
  "payments-loading-detail-2",
  "payments-loading-detail-3",
  "payments-loading-detail-4",
  "payments-loading-detail-5",
  "payments-loading-detail-6",
  "payments-loading-detail-7",
  "payments-loading-detail-8",
];
const RECORD_COLUMN_IDS = ["payments-loading-record-1", "payments-loading-record-2"];
interface ListSkeletonColumn {
  id: string;
  headerClassName?: string;
  cellSkeletonClassName: string;
  /** The settled list drops the column below md, so the skeleton does too. */
  fromMd?: true;
}

type ListSkeletonVariant =
  | "payments-transactions"
  | "counterparty-directory"
  | "payment-requests"
  | "recurring-payments";

/** The Payments lists' columns, in order, so a loading list lines up with the settled one. */
const LIST_SKELETON_COLUMNS: Record<ListSkeletonVariant, readonly ListSkeletonColumn[]> = {
  "payments-transactions": [
    { id: "status", cellSkeletonClassName: "h-4 w-20" },
    { id: "type", cellSkeletonClassName: "h-4 w-24" },
    { id: "amount", headerClassName: "text-right", cellSkeletonClassName: "ml-auto h-4 w-24" },
    { id: "contact", cellSkeletonClassName: "h-4 w-28", fromMd: true },
    { id: "wallet", cellSkeletonClassName: "h-4 w-24", fromMd: true },
    { id: "created", cellSkeletonClassName: "h-4 w-24", fromMd: true },
  ],
  "counterparty-directory": [
    { id: "name", cellSkeletonClassName: "h-4 w-32" },
    { id: "type", cellSkeletonClassName: "h-4 w-16" },
    { id: "external-id", cellSkeletonClassName: "h-4 w-20" },
    { id: "address", cellSkeletonClassName: "h-4 w-28" },
    { id: "created", cellSkeletonClassName: "h-4 w-20" },
    {
      id: "actions",
      headerClassName: "w-12",
      cellSkeletonClassName: "ml-auto size-8 rounded-control",
    },
  ],
  "payment-requests": [
    { id: "status", cellSkeletonClassName: "h-4 w-20" },
    { id: "amount", headerClassName: "text-right", cellSkeletonClassName: "ml-auto h-4 w-24" },
    { id: "from", cellSkeletonClassName: "h-4 w-28" },
    { id: "to", cellSkeletonClassName: "h-4 w-28" },
    { id: "created", cellSkeletonClassName: "h-4 w-20" },
    { id: "actions", headerClassName: "w-px", cellSkeletonClassName: "ml-auto h-4 w-16" },
  ],
  "recurring-payments": [
    { id: "status", cellSkeletonClassName: "h-4 w-24" },
    { id: "schedule", cellSkeletonClassName: "h-4 w-48" },
    { id: "repeats", cellSkeletonClassName: "h-4 w-24" },
    { id: "next-run", cellSkeletonClassName: "h-4 w-24" },
  ],
};

type ListToolbarSkeletonBlock = "refresh" | "rows-per-page" | "search";

interface ListToolbarSkeletonSpec {
  blocks: readonly ListToolbarSkeletonBlock[];
  className: string | null;
}

/**
 * Each list's toolbar controls right of its filter, in order, and the class its `ListToolbar`
 * takes, so every block sits where its control will.
 */
const LIST_TOOLBAR_SKELETONS = {
  "payments-transactions": { blocks: ["refresh", "rows-per-page", "search"], className: null },
  "counterparty-directory": { blocks: ["rows-per-page", "search"], className: null },
  "payment-requests": { blocks: ["search"], className: "[--input-height-lg:1.875rem]" },
  "recurring-payments": { blocks: ["search"], className: "[--input-height-lg:1.875rem]" },
} as const satisfies Record<ListSkeletonVariant, ListToolbarSkeletonSpec>;

function ListToolbarSkeletonBlockView({ block }: { block: ListToolbarSkeletonBlock }) {
  switch (block) {
    case "refresh":
      // The refresh button alone on a phone; with the last-read time beside it from `sm`.
      return <SkeletonBlock className="h-7 w-6 shrink-0 rounded-control sm:w-38" />;
    case "rows-per-page":
      return (
        <SkeletonBlock className="h-[var(--input-height-lg)] w-[4.625rem] shrink-0 rounded-control" />
      );
    case "search":
      return (
        <SkeletonBlock className="h-[var(--input-height-lg)] min-w-0 flex-1 rounded-control sm:w-56 sm:flex-none" />
      );
    default:
      return block satisfies never;
  }
}

function ListToolbarSkeleton({ variant }: { variant: ListSkeletonVariant }) {
  const toolbar: ListToolbarSkeletonSpec = LIST_TOOLBAR_SKELETONS[variant];
  return (
    <div
      className={cn("flex items-center gap-3 sm:flex-wrap sm:justify-between", toolbar.className)}
      data-loading-list-toolbar
    >
      <SkeletonBlock className="h-control-sm w-[5.0625rem] shrink-0 rounded-control" />
      <div className="flex min-w-0 flex-1 items-center gap-3 sm:justify-end">
        {toolbar.blocks.map((block) => (
          <ListToolbarSkeletonBlockView key={block} block={block} />
        ))}
      </div>
    </div>
  );
}

function ListTableSkeleton({ variant }: { variant: ListSkeletonVariant }) {
  const columns = LIST_SKELETON_COLUMNS[variant];
  return (
    <div className="overflow-x-auto -mx-3" data-loading-table data-loading-table-variant={variant}>
      <Table
        className={cn(
          "rounded-none border-0",
          columns.some((column) => column.fromMd) ? "md:min-w-[47.5rem]" : "min-w-[47.5rem]"
        )}
      >
        <TableHeader>
          <TableRow>
            {columns.map((column) => (
              <TableHead
                key={column.id}
                className={cn(column.headerClassName, column.fromMd && "hidden md:table-cell")}
                data-loading-column={column.id}
              >
                {column.id === "actions" ? null : (
                  <SkeletonBlock
                    className={
                      column.headerClassName === "text-right" ? "ml-auto h-3 w-14" : "h-3 w-14"
                    }
                  />
                )}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {TABLE_ROW_IDS.map((rowId) => (
            <TableRow key={`${variant}-${rowId}`} data-loading-table-row>
              {columns.map((column) => (
                <TableCell key={column.id} className={cn(column.fromMd && "hidden md:table-cell")}>
                  <SkeletonBlock className={`${column.cellSkeletonClassName} max-w-full`} />
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

/** A Payments list page: the filter and search row over the list, both in the title's column. */
function ListPageSkeleton({
  layout,
  children,
}: {
  layout: ListSkeletonVariant;
  children?: ReactNode;
}) {
  return (
    <DashboardWorkspaceOverviewPanel
      className="flex flex-col gap-5"
      data-loading-layout={layout}
      aria-busy="true"
    >
      <ListToolbarSkeleton variant={layout} />
      {children ?? <ListTableSkeleton variant={layout} />}
    </DashboardWorkspaceOverviewPanel>
  );
}

function UnderlineFieldSkeleton({ value = "w-48" }: { value?: string }) {
  return (
    <div className="space-y-1.5" data-loading-field>
      <SkeletonBlock className="h-3.5 w-24" />
      <div className="flex h-9 items-center border-b border-border-default">
        <SkeletonBlock className={`h-4 max-w-full ${value}`} />
      </div>
    </div>
  );
}

/**
 * A flow's first step: the step name and bar, its fields, and the footer band pinned
 * to the bottom of the viewport, as WizardFrame lays them out.
 */
function FlowPageSkeleton({
  layout,
  stepper = true,
  children,
}: {
  layout: "payments-pay" | "recurring-payment-create" | "payment-request-create";
  /** A single-page form has no step bar, and its fields sit 24px apart instead of 32. */
  stepper?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className="flex h-full min-h-0 w-full flex-col"
      data-loading-layout={layout}
      data-loading-wizard
      aria-busy="true"
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-9 pb-10 md:px-6">
        <div className="mx-auto w-full max-w-flow">
          {stepper ? (
            <div className="mb-12 space-y-2" data-loading-stepper>
              <div className="flex items-center justify-between gap-3">
                <SkeletonBlock className="h-4 w-24" />
                <SkeletonBlock className="h-4 w-20" />
              </div>
              <SkeletonBlock className="h-1 w-full rounded-full" />
            </div>
          ) : null}
          <div className={stepper ? "space-y-8" : "space-y-6"}>{children}</div>
        </div>
      </div>
      <div className="shrink-0 border-t border-border-subtle bg-surface px-4 py-4 pb-[calc(1rem+env(safe-area-inset-bottom))] md:px-6">
        <div className="mx-auto flex w-full max-w-flow items-center justify-end gap-3">
          <SkeletonBlock className="h-control-lg w-20 rounded-control" />
          <SkeletonBlock className="h-control-lg w-40 rounded-control" />
        </div>
      </div>
    </div>
  );
}

export function PaymentRequestsPageSkeleton() {
  return <ListPageSkeleton layout="payment-requests" />;
}

export function CounterpartyDirectorySkeleton() {
  return <ListPageSkeleton layout="counterparty-directory" />;
}

/** Pay's details step: contact, destination, source wallet, then amount beside token. */
export function PaymentsPayPageSkeleton() {
  return (
    <FlowPageSkeleton layout="payments-pay">
      <UnderlineFieldSkeleton value="w-40" />
      <UnderlineFieldSkeleton value="w-56" />
      <UnderlineFieldSkeleton value="w-36" />
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,10rem)] gap-6">
        <UnderlineFieldSkeleton value="w-24" />
        <UnderlineFieldSkeleton value="w-16" />
      </div>
    </FlowPageSkeleton>
  );
}

// Each bar sits on its cell's text line, so a row is as tall as a settled one, and gives way to
// its column, so the table is no wider.
const RECENT_DEPOSIT_CELL_SKELETONS = [
  "inline-block h-4 w-full max-w-20 align-middle",
  "inline-block h-4 w-full max-w-24 align-middle",
  "inline-block h-4 w-full max-w-28 align-middle",
  "inline-block h-4 w-full max-w-20 align-middle",
] as const;

/** A wallet's recent deposits while they load: the settled table's columns, header and rows. */
export function RecentDepositsTableSkeleton() {
  return (
    <Table className="table-fixed rounded-none border-0 -mx-3" data-loading-recent-deposits>
      <colgroup>
        {RECENT_DEPOSIT_COLUMN_WIDTHS.map((width) => (
          <col key={width} className={width} />
        ))}
      </colgroup>
      <TableHeader>
        <TableRow>
          {RECENT_DEPOSIT_COLUMN_WIDTHS.map((width) => (
            <TableHead key={width}>
              <SkeletonBlock className="inline-block h-3 w-full max-w-14 align-middle" />
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {TABLE_ROW_IDS.map((rowId) => (
          <TableRow key={rowId}>
            {RECENT_DEPOSIT_CELL_SKELETONS.map((cell, index) => (
              <TableCell key={RECENT_DEPOSIT_COLUMN_WIDTHS[index]}>
                <SkeletonBlock className={cell} />
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/**
 * Deposit's address tab while its wallets load, block for block: the address card (the code on
 * top on a phone, on the right from sm), the facts, the watching line and the recent deposits,
 * each at the settled panel's height. The route skeleton and the panel's own loading pass both
 * draw it, so Deposit settles without a jump.
 */
export function DepositAddressSkeleton() {
  return (
    <div data-loading-deposit-address aria-busy="true">
      <div className="flex flex-col gap-4 rounded-card border border-border-default bg-fill-subtle p-4 sm:flex-row sm:items-stretch">
        <SkeletonBlock className="size-44 shrink-0 self-center rounded-control sm:order-last sm:size-32 sm:self-auto" />
        <div className="flex min-w-0 flex-1 flex-col sm:justify-between sm:gap-4">
          <div className="flex min-w-0 flex-col gap-1.5">
            <SkeletonBlock className="h-6 w-28" />
            {/* The address: two 24px lines on a phone, one from sm. */}
            <div className="flex h-12 flex-col justify-center gap-2 sm:h-6">
              <SkeletonBlock className="h-4 w-full sm:w-[26.375rem] sm:max-w-full" />
              <SkeletonBlock className="h-4 w-1/2 sm:hidden" />
            </div>
          </div>
          {/* The phone's copy button draws at the design system's 40px whatever its class asks. */}
          <SkeletonBlock className="mt-4 h-10 w-full rounded-control sm:hidden" />
          <SkeletonBlock className="mt-4 h-4 w-80 max-w-full sm:mt-0" />
        </div>
      </div>
      <div className="mt-6 divide-y divide-border-subtle">
        {DETAIL_ROW_IDS.slice(0, 3).map((id) => (
          <div key={id} className="flex items-center justify-between gap-4 py-2.5">
            <SkeletonBlock className="h-5 w-20" />
            <SkeletonBlock className="h-5 w-32" />
          </div>
        ))}
      </div>
      <div className="mt-5 flex min-h-[var(--button-height-md)] items-center">
        <SkeletonBlock className="h-4 w-56 max-w-full" />
      </div>
      <section className="mt-16 flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <SkeletonBlock className="h-6 w-56" />
          <SkeletonBlock className="h-[1.875rem] w-40 rounded-control" />
        </div>
        <RecentDepositsTableSkeleton />
      </section>
    </div>
  );
}

/**
 * Deposit opens on its address tab, in the column the tab lays out itself: the shell's gutter,
 * 36px under the tabs (32px on a phone) and the flow's width.
 */
export function PaymentsDepositPageSkeleton() {
  return (
    <div
      className="h-full min-h-0 overflow-y-auto px-4 pt-8 pb-16 md:px-6 md:pt-9"
      data-loading-layout="payments-deposit"
    >
      <div className="mx-auto w-full max-w-flow">
        <DepositAddressSkeleton />
      </div>
    </div>
  );
}

/** New schedule's payment step: the step's question, contact, source wallet, amount beside token. */
export function RecurringPaymentCreateSkeleton() {
  return (
    <FlowPageSkeleton layout="recurring-payment-create">
      <SkeletonBlock className="h-6 w-56 max-w-full" />
      <UnderlineFieldSkeleton value="w-40" />
      <UnderlineFieldSkeleton value="w-56" />
      <div className="grid grid-cols-2 gap-6">
        <UnderlineFieldSkeleton value="w-24" />
        <UnderlineFieldSkeleton value="w-16" />
      </div>
    </FlowPageSkeleton>
  );
}

/** New request: amount and token side by side, the wallet, who pays, the expiry, the sentence. */
export function PaymentRequestCreateSkeleton() {
  return (
    <FlowPageSkeleton layout="payment-request-create" stepper={false}>
      <div className="grid gap-6 sm:grid-cols-2">
        <UnderlineFieldSkeleton value="w-16" />
        <UnderlineFieldSkeleton value="w-14" />
      </div>
      <UnderlineFieldSkeleton value="w-28" />
      <UnderlineFieldSkeleton value="w-44" />
      <UnderlineFieldSkeleton value="w-24" />
      <div className="space-y-2 pt-2">
        <SkeletonBlock className="h-3.5 w-16" />
        <SkeletonBlock className="h-4 w-80 max-w-full" />
      </div>
    </FlowPageSkeleton>
  );
}

/** One block of the contact page loading: its heading, then a few table rows under a header. */
function ContactBlockSkeleton({ rows }: { rows: number }) {
  return (
    <section className="flex flex-col gap-4 pt-4 md:pt-7.5">
      <SkeletonBlock className="h-6 w-36" />
      <div className="flex flex-col">
        <div className="flex h-[30px] items-center gap-8 border-b border-border-default">
          <SkeletonBlock className="h-3 w-14" />
          <SkeletonBlock className="h-3 w-20" />
          <SkeletonBlock className="h-3 w-16" />
        </div>
        {TABLE_ROW_IDS.slice(0, rows).map((id) => (
          <div key={id} className="flex h-11 items-center gap-8 border-b border-border-subtle">
            <SkeletonBlock className="h-4 w-28" />
            <SkeletonBlock className="h-4 w-32" />
            <SkeletonBlock className="h-4 w-20" />
          </div>
        ))}
      </div>
    </section>
  );
}

/** The contact page loading: the record's two columns, then the addresses and payments blocks. */
export function CounterpartyDetailSkeleton() {
  return (
    <DashboardWorkspaceOverviewPanel data-loading-layout="counterparty-detail" aria-busy="true">
      <div className="flex flex-col gap-6">
        <div className="grid gap-x-6 md:grid-cols-2" data-loading-detail-rows>
          {RECORD_COLUMN_IDS.map((column) => (
            <div key={column}>
              {DETAIL_ROW_IDS.slice(0, 3).map((id) => (
                <div
                  key={id}
                  className="flex h-10 items-center justify-between gap-4 border-b border-border-subtle last:border-b-0"
                >
                  <SkeletonBlock className="h-4 w-20" />
                  <SkeletonBlock className="h-4 w-28" />
                </div>
              ))}
            </div>
          ))}
        </div>
        <ContactBlockSkeleton rows={1} />
        <ContactBlockSkeleton rows={3} />
      </div>
    </DashboardWorkspaceOverviewPanel>
  );
}

/**
 * A record page (a transaction, a payment request) while it loads: the state band, the amount,
 * and two columns of rows, in the page's 32px rhythm.
 */
function RecordPageSkeleton({
  layout,
}: {
  layout: "payment-transaction-detail" | "payment-request-detail";
}) {
  return (
    <DashboardWorkspaceOverviewPanel data-loading-layout={layout} aria-busy="true">
      <div className="flex flex-col gap-8">
        <SkeletonBlock className="h-16 w-full rounded-[var(--corner-card)]" />
        <div className="flex flex-col gap-2">
          <SkeletonBlock className="h-4 w-16" />
          <SkeletonBlock className="h-10 w-56" />
        </div>
        <div className="grid gap-x-12 @2xl:grid-cols-2" data-loading-detail-rows>
          {RECORD_COLUMN_IDS.map((column) => (
            <div key={column}>
              {DETAIL_ROW_IDS.slice(0, 3).map((id) => (
                <div
                  key={id}
                  className="flex h-10 items-center justify-between gap-4 border-b border-border-subtle last:border-b-0"
                >
                  <SkeletonBlock className="h-4 w-20" />
                  <SkeletonBlock className="h-4 w-28" />
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </DashboardWorkspaceOverviewPanel>
  );
}

export function PaymentTransactionDetailSkeleton() {
  return <RecordPageSkeleton layout="payment-transaction-detail" />;
}

export function PaymentRequestDetailSkeleton() {
  return <RecordPageSkeleton layout="payment-request-detail" />;
}

export function RecurringPaymentsPageSkeleton() {
  return <ListPageSkeleton layout="recurring-payments" />;
}

/**
 * A schedule's page loading: the state band, the plan's rows in their label column, then the
 * run history.
 */
export function RecurringPaymentDetailSkeleton() {
  return (
    <DashboardWorkspaceOverviewPanel
      data-loading-layout="recurring-payment-detail"
      aria-busy="true"
    >
      <div className="flex flex-col gap-6">
        <div className="flex flex-col gap-2 rounded-card bg-surface-tile px-4 py-3">
          <SkeletonBlock className="h-5 w-24" />
          <SkeletonBlock className="h-4 w-80 max-w-full" />
        </div>
        <section className="flex flex-col gap-4">
          <SkeletonBlock className="h-6 w-40" />
          <div data-loading-detail-rows>
            {DETAIL_ROW_IDS.slice(0, 7).map((id) => (
              <div
                key={id}
                className="flex h-11 items-center gap-3 border-b border-border-subtle last:border-b-0"
              >
                <SkeletonBlock className="h-4 w-20 shrink-0 md:me-13" />
                <SkeletonBlock className="h-4 w-40" />
              </div>
            ))}
          </div>
        </section>
        <ContactBlockSkeleton rows={3} />
      </div>
    </DashboardWorkspaceOverviewPanel>
  );
}

export function TransactionsResultsSkeleton() {
  return (
    <section data-loading-transaction-results aria-busy="true">
      <ListTableSkeleton variant="payments-transactions" />
    </section>
  );
}

export function PaymentsTransactionsPageSkeleton() {
  return (
    <ListPageSkeleton layout="payments-transactions">
      <TransactionsResultsSkeleton />
    </ListPageSkeleton>
  );
}

function WizardProgressSkeleton({ steps }: { steps: number }) {
  return (
    <div className="flex items-center gap-4">
      <div className="flex items-center gap-1.5">
        {Array.from({ length: steps }, (_, index) => index).map((index) => (
          <SkeletonBlock
            key={index}
            className={index === 0 ? "h-1.5 w-5 rounded-full" : "h-1.5 w-2.5 rounded-full"}
          />
        ))}
      </div>
      <SkeletonBlock className="h-3 w-16" />
    </div>
  );
}

export function CounterpartyCreateSkeleton() {
  return (
    <div
      className="flex h-full min-h-0 w-full flex-col"
      data-loading-layout="counterparty-create"
      data-loading-wizard
      aria-busy="true"
    >
      <div className="shrink-0 px-4 pt-8 pb-6 md:px-6">
        <div className="mx-auto w-full max-w-xl">
          <WizardProgressSkeleton steps={4} />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden px-4 md:px-6">
        <div className="mx-auto w-full max-w-xl space-y-6 pb-8">
          <div className="space-y-2">
            <SkeletonBlock className="h-8 w-52 max-w-full" />
            <SkeletonBlock className="h-4 w-full max-w-md" />
          </div>
          <div className="space-y-5">
            <SkeletonBlock className="h-14 w-full rounded-xl" />
            <SkeletonBlock className="h-14 w-full rounded-xl" />
            <SkeletonBlock className="h-24 w-full rounded-xl" />
          </div>
        </div>
      </div>
      <div className="shrink-0 border-t border-border-default px-4 pt-4 pb-[calc(1rem+env(safe-area-inset-bottom))] md:px-6">
        <div className="mx-auto flex w-full max-w-xl items-center justify-between gap-3">
          <SkeletonBlock className="h-10 w-24 rounded-lg" />
          <SkeletonBlock className="h-10 w-24 rounded-lg" />
        </div>
      </div>
    </div>
  );
}
