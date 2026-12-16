import { cn } from "@sdp/ui/cn";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { TableCell } from "@sdp/ui/table";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import { PAYMENTS_TABLE_CELL } from "@/app/(session)/dashboard/[projectId]/payments/payments-table";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";

// Mirrors the holdings table: a count line, then the token column and three right-aligned
// columns at the widths it shows them. Without this the route fell through to the dashboard
// skeleton, which draws the home page, none of which this page renders.
const HOLDING_ROW_IDS = [
  "holdings-skeleton-1",
  "holdings-skeleton-2",
  "holdings-skeleton-3",
  "holdings-skeleton-4",
  "holdings-skeleton-5",
  "holdings-skeleton-6",
];

const RIGHT_COLUMNS = [
  { id: "amount", className: "", width: "w-24" },
  { id: "share", className: "hidden md:table-cell", width: "w-10" },
  { id: "value", className: "hidden sm:table-cell", width: "w-16" },
];

export default function TokenHoldingsLoading() {
  return (
    <DashboardWorkspaceOverviewPanel
      className="flex flex-col"
      data-loading-layout="token-holdings"
      aria-busy="true"
    >
      <SkeletonBlock className="mb-2 h-4 w-20 rounded-[4px]" />
      <div className="overflow-x-auto -mx-3" data-loading-table>
        <Table className="rounded-none border-0 [&_table]:table-fixed">
          <TableHeader>
            <TableRow>
              <TableHead className="w-[44%] md:w-[40%]">
                <SkeletonBlock className="h-4 w-12" />
              </TableHead>
              {RIGHT_COLUMNS.map((column) => (
                <TableHead key={column.id} className={column.className}>
                  <div className="flex justify-end">
                    <SkeletonBlock className="h-4 w-14" />
                  </div>
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {HOLDING_ROW_IDS.map((id) => (
              <TableRow key={id} data-loading-holdings-row>
                <TableCell className={PAYMENTS_TABLE_CELL}>
                  <div className="flex min-w-0 items-center gap-2">
                    <SkeletonBlock className="size-6 shrink-0 rounded-full" />
                    <SkeletonBlock className="h-4 w-20 max-w-full rounded-[4px]" />
                  </div>
                </TableCell>
                {RIGHT_COLUMNS.map((column) => (
                  <TableCell key={column.id} className={cn(PAYMENTS_TABLE_CELL, column.className)}>
                    <div className="flex justify-end">
                      <SkeletonBlock className={cn("h-4 max-w-full rounded-[4px]", column.width)} />
                    </div>
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </DashboardWorkspaceOverviewPanel>
  );
}
