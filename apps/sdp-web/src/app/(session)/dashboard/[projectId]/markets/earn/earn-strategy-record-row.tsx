"use client";

import { cn } from "@sdp/ui/cn";
import { TableCell } from "@sdp/ui/table";
import { TableRow } from "@solana/design-system/table";
import Link from "next/link";
import type { ReactNode } from "react";
import { DASHBOARD_TABLE_ROW_LINK } from "@/components/dashboard-table-row-link";
import { earnStrategyHref } from "@/lib/earn-routes";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { EarnRowIdentity } from "./earn-page-blocks";

/**
 * Lifts a row's own control (Deposit, Withdraw, an (i)) over the record link stretched across
 * the row, so it keeps its action.
 */
export const EARN_ROW_CONTROL = "relative z-10";

/**
 * A table row that opens a strategy's record: the strategy's name in its first cell is the link,
 * stretched over the row (`DASHBOARD_TABLE_ROW_LINK`), so a pointer opens it anywhere and a
 * keyboard reaches it once. Controls in its other cells take `EARN_ROW_CONTROL`. Without a record
 * to open (`strategyId` undefined), it stays a plain row.
 *
 * @param props.strategyId - The strategy whose record the row opens.
 * @param props.identityClassName - The first cell's classes.
 * @param props.children - The row's other cells.
 */
export function EarnStrategyRecordRow({
  asset,
  children,
  detail,
  identityClassName,
  name,
  strategyId,
}: {
  asset?: { mint: string; symbol: string };
  children: ReactNode;
  detail: ReactNode;
  identityClassName: string;
  name: string;
  strategyId: string | undefined;
}) {
  const href = useProjectHref();
  const identity = <EarnRowIdentity asset={asset} detail={detail} name={name} />;
  return (
    <TableRow className={strategyId === undefined ? undefined : DASHBOARD_TABLE_ROW_LINK.row}>
      <TableCell className={identityClassName}>
        {strategyId === undefined ? (
          identity
        ) : (
          <Link
            className={cn(DASHBOARD_TABLE_ROW_LINK.link, "block min-w-0")}
            href={href(earnStrategyHref(strategyId))}
            prefetch={false}
          >
            {identity}
          </Link>
        )}
      </TableCell>
      {children}
    </TableRow>
  );
}
