import { Button } from "@sdp/ui/button";
import { DashboardTabLink } from "@/components/dashboard-tab-link";
import { RecordBlock } from "@/components/refresh-record";

/** The rows a Needs you block lists before it links to the rest. */
const NEEDS_YOU_LIMIT = 5;

/**
 * The rows a Needs you block shows, in the order it lists them: a page that defers to Needs you
 * defers only to these, since a row past them has nothing on screen to open.
 *
 * @param rows - Every waiting row, oldest first.
 * @returns The rows the block shows.
 */
export function shownNeedsYouRows<Row>(rows: readonly Row[]): readonly Row[] {
  return rows.slice(0, NEEDS_YOU_LIMIT);
}

/** One row of a Needs you block: what waits, why, its amount, how long, and where it opens. */
export interface NeedsYouRow {
  id: string;
  name: string;
  reason: string;
  amount: string;
  /** How long it has waited, as the design writes it ("22d"). */
  waited: string;
  /** When the wait began (ISO 8601), for the wait's `<time>`. */
  since: string;
  /** What the row waits on; a link to another tab of this page switches in place. */
  href: string;
}

/**
 * What waits on a person, oldest first: five rows at most, each naming the thing, why it waits,
 * its amount and how long, and opening what it waits on; beyond five, a link to the rest. The
 * heading reads "Needs you <n> waiting" to a screen reader. Nothing renders while nothing waits.
 *
 * @param props - The block's props.
 * @param props.rows - Every waiting row, oldest first.
 * @param props.title - The block's heading ("Needs you").
 * @param props.waiting - The word a screen reader hears after the count ("waiting").
 * @param props.more - Where every row is, linked once there are more than the block lists.
 * @returns The block, or null while nothing waits.
 */
export function NeedsYouBlock({
  rows,
  title,
  waiting,
  more,
}: {
  rows: readonly NeedsYouRow[];
  title: string;
  waiting: string;
  more?: { label: string; href: string };
}) {
  if (rows.length === 0) return null;
  return (
    <RecordBlock
      title={
        <>
          {title} <span className="text-secondary tabular-nums">{rows.length}</span>{" "}
          <span className="sr-only">{waiting}</span>
        </>
      }
    >
      <ul className="flex min-w-0 flex-col">
        {shownNeedsYouRows(rows).map((row) => (
          <li key={row.id} className="border-b border-border-subtle last:border-b-0">
            <DashboardTabLink
              className="-mx-3 flex items-start justify-between gap-4 rounded-control px-3 py-3 transition-colors hover:bg-primary/4"
              href={row.href}
            >
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="truncate text-body font-medium text-primary">{row.name}</span>
                <span className="text-pretty text-meta text-secondary">{row.reason}</span>
              </span>
              <span className="flex shrink-0 flex-col items-end gap-0.5 text-right">
                <span className="text-body text-primary tabular-nums">{row.amount}</span>
                <time className="text-meta text-tertiary tabular-nums" dateTime={row.since}>
                  {row.waited}
                </time>
              </span>
            </DashboardTabLink>
          </li>
        ))}
      </ul>
      {more && rows.length > NEEDS_YOU_LIMIT ? (
        <Button asChild className="self-start" size="sm" variant="ghost">
          <DashboardTabLink href={more.href}>{more.label}</DashboardTabLink>
        </Button>
      ) : null}
    </RecordBlock>
  );
}
