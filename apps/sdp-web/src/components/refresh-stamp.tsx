import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { RotateCwIcon } from "lucide-react";

/**
 * A tab row's refresh, as Wallets and Earn draw it: an icon button named by what it reads again,
 * its arrow turning while a read runs, and beside it when the data on screen was read.
 *
 * @param props - The stamp's props.
 * @param props.label - The button's name: what a press reads again.
 * @param props.onRefresh - Reads it again.
 * @param props.readAt - When the data on screen was read, as the words shown and the instant
 *   behind them; omitted before the first read.
 * @param props.refreshing - Whether a read is running.
 * @returns The stamp.
 */
export function RefreshStamp({
  label,
  onRefresh,
  readAt,
  refreshing,
}: {
  label: string;
  onRefresh: () => void;
  readAt?: { text: string; dateTime: string };
  refreshing: boolean;
}) {
  return (
    <span className="flex items-center gap-2 text-body text-tertiary">
      <Button
        aria-busy={refreshing || undefined}
        aria-label={label}
        className="-mr-1"
        onClick={onRefresh}
        size="icon-sm"
        type="button"
        variant="ghost"
      >
        <RotateCwIcon
          aria-hidden="true"
          className={cn("size-4", refreshing && "animate-spin motion-reduce:animate-none")}
        />
      </Button>
      {readAt ? <time dateTime={readAt.dateTime}>{readAt.text}</time> : null}
    </span>
  );
}
