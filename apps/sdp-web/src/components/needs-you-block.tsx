import { cn } from "@sdp/ui/cn";
import { StatusText, type StatusTone } from "@sdp/ui/status-text";
import { ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import { DashboardTabLink } from "@/components/dashboard-tab-link";
import { NEEDS_YOU_LIMIT, shownNeedsYouRows } from "@/components/needs-you-rows";
import { QuietTabLink } from "@/components/quiet-action";
import { RecordBlock } from "@/components/refresh-record";

/**
 * One row of a Needs action block: what waits, what kind of wait it is, why, its amount, how
 * long, and where it opens.
 */
export interface NeedsYouRow {
  id: string;
  name: string;
  /** The kind of wait ("Withdrawal not paid") and its tone, stated where the block lists kinds. */
  kind: { word: string; tone: StatusTone };
  reason: string;
  amount: ReactNode;
  /** How long it has waited, as the design writes it ("22d"). */
  waited: string;
  /** When the wait began (ISO 8601), for the wait's `<time>`. */
  since: string;
  /** What the row waits on; a link to another tab of this page switches in place. */
  href: string;
}

/**
 * How a block reads: an overview's title followed by the count, which a screen reader hears as
 * "<title> <n> <waiting>", over plain rows (Markets); or a heading that states the count itself
 * over rows that name their kind and lead on to what they open (Strategies).
 */
export type NeedsYouHeading =
  | { kind: "overview"; title: string; waiting: string }
  | { kind: "actions"; heading: string };

/**
 * The design's list row: a hover wash 12px wider than the row, under its content. The row's
 * kind, reason and wait are 12px (`text-xs`), a step under the dashboard's meta size.
 */
const ROW =
  "relative isolate grid w-full items-start gap-x-6 gap-y-1 text-left outline-none before:pointer-events-none before:absolute before:-inset-x-3 before:-z-10 before:rounded-control-inner before:transition-colors hover:before:bg-surface-tile focus-visible:before:outline-2 focus-visible:before:-outline-offset-2 focus-visible:before:outline-border-strong";

/**
 * A row's kind, in the row's small type and the kind's tone. The design sets a kind as a badge
 * word, whose neutral ink is the tertiary one, quieter than a neutral status word's.
 */
function NeedsYouKind({ className, kind }: { className?: string; kind: NeedsYouRow["kind"] }) {
  const type = cn("text-xs font-normal", className);
  return kind.tone === "neutral" ? (
    <span className={cn("text-tertiary", type)}>{kind.word}</span>
  ) : (
    <StatusText className={type} tone={kind.tone}>
      {kind.word}
    </StatusText>
  );
}

/**
 * What waits on a person, oldest first: five rows at most, each naming the thing, why it waits,
 * its amount and how long, and opening what it waits on; beyond five, a link to the rest. Where
 * the heading states the count (`actions`), each row also names its kind and ends in a chevron;
 * in a narrow container the kind moves under the amount, in the wait's place. Nothing renders
 * while nothing waits.
 *
 * @param props - The block's props.
 * @param props.rows - Every waiting row, oldest first.
 * @param props.heading - How the block reads (`NeedsYouHeading`).
 * @param props.more - Where every row is, linked once there are more than the block lists.
 * @returns The block, or null while nothing waits.
 */
export function NeedsYouBlock({
  rows,
  heading,
  more,
}: {
  rows: readonly NeedsYouRow[];
  heading: NeedsYouHeading;
  more?: { label: string; href: string; clears?: readonly string[] };
}) {
  if (rows.length === 0) return null;
  const actions = heading.kind === "actions";
  const shown = shownNeedsYouRows(rows);
  return (
    <RecordBlock
      title={
        heading.kind === "actions" ? (
          heading.heading
        ) : (
          <>
            {heading.title}{" "}
            <span className="ms-0.5 text-meta font-normal text-secondary tabular-nums">
              {rows.length} <span className="sr-only">{heading.waiting}</span>
            </span>
          </>
        )
      }
    >
      {/* The design starts the rows 24px under the heading, 8px past the block's own gap. */}
      <div className="mt-2 flex min-w-0 flex-col">
        <ul className="flex min-w-0 flex-col">
          {shown.map((row, index) => (
            <li key={row.id} className="border-b border-border-subtle last:border-b-0">
              <DashboardTabLink
                className={cn(
                  ROW,
                  actions
                    ? "grid-cols-[minmax(0,1fr)_auto_auto]"
                    : "grid-cols-[minmax(0,1fr)_auto]",
                  // The first row has no space above it and the last none below, so the list
                  // starts and ends where the block puts it; the first and last washes reach as
                  // far past their row as the others do.
                  index === 0 ? "pt-0 before:-top-3" : "pt-3 before:-top-px",
                  index === shown.length - 1 ? "pb-0 before:-bottom-3" : "pb-3 before:-bottom-px"
                )}
                href={row.href}
              >
                <span className="col-start-1 row-start-1 flex min-w-0 flex-wrap items-center gap-x-2 text-body font-medium text-primary">
                  {row.name}
                  {actions ? <NeedsYouKind className="@max-2xl:hidden" kind={row.kind} /> : null}
                </span>
                {actions ? (
                  <span className="col-start-2 row-start-2 hidden justify-end @max-2xl:flex">
                    <NeedsYouKind kind={row.kind} />
                  </span>
                ) : null}
                <span className="col-start-2 row-start-1 text-right text-body font-medium text-primary tabular-nums">
                  {row.amount}
                </span>
                <span className="col-start-1 row-start-2 max-w-sm text-pretty text-xs text-secondary">
                  {row.reason}
                </span>
                <time
                  className={cn(
                    "col-start-2 row-start-2 text-right text-xs text-secondary tabular-nums",
                    actions && "@max-2xl:hidden"
                  )}
                  dateTime={row.since}
                >
                  {row.waited}
                </time>
                {actions ? (
                  <ChevronRightIcon
                    aria-hidden="true"
                    className="col-start-3 row-span-2 row-start-1 size-4 self-center text-tertiary"
                  />
                ) : null}
              </DashboardTabLink>
            </li>
          ))}
        </ul>
        {more && rows.length > NEEDS_YOU_LIMIT ? (
          <div className="mt-3 flex flex-wrap gap-x-6 gap-y-1 border-t border-border-subtle pt-3 text-meta">
            <QuietTabLink href={more.href} clears={more.clears}>
              {more.label}
            </QuietTabLink>
          </div>
        ) : null}
      </div>
    </RecordBlock>
  );
}
