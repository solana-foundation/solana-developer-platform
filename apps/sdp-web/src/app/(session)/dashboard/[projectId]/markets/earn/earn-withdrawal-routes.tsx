"use client";

import {
  type EarnWithdrawalExitRouteId,
  earnWithdrawalRouteOf,
  earnWithdrawalRouteRank,
} from "@sdp/types/earn-withdrawal-routes";
import {
  type Operation,
  type OperationOption,
  preparedWithdrawalOption,
} from "@sdp/types/operations";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { DetailRow } from "@sdp/ui/detail-list";
import { HeightReveal } from "@sdp/ui/height-reveal";
import { ChevronRightIcon } from "lucide-react";
import { AnimatePresence } from "motion/react";
import { useId, useState } from "react";
import { useLocale, useTranslations } from "@/i18n/provider";
import {
  earnUnbrokenDetailLine,
  formatBasisPoints,
  formatDurationSeconds,
  formatReviewAmount,
} from "./earn-format";
import { EARN_WITHDRAWAL_ROUTE_COPY, earnWithdrawalRouteCopy } from "./earn-withdrawal-route-copy";

type Translate = ReturnType<typeof useTranslations>;

/** When a route pays: now, after about the provider's stated wait, or later. */
function routeTiming(option: OperationOption, locale: string, t: Translate): string {
  if (earnWithdrawalRouteOf(option)?.purpose === "recovery")
    return t("DashboardEarn.core.routeReturnsHeld");
  if (option.settlement === "instant") return t("DashboardEarn.core.routePaysNow");
  const duration =
    option.estimatedSeconds === null
      ? undefined
      : formatDurationSeconds(option.estimatedSeconds, locale);
  return duration === undefined
    ? t("DashboardEarn.core.routePaysLater")
    : t("DashboardEarn.core.routePaysAfter", { duration });
}

/** A queued route's own terms: the discount a solver takes and how long solvers have to fill it. */
function routeTerms(option: OperationOption, locale: string, t: Translate): string[] {
  const terms: string[] = [];
  if (option.discountBps !== undefined)
    terms.push(
      t("DashboardEarn.core.routeDiscount", {
        discount: formatBasisPoints(option.discountBps, locale),
      })
    );
  const window =
    option.fillWindowSeconds === undefined
      ? undefined
      : formatDurationSeconds(option.fillWindowSeconds, locale);
  if (window !== undefined) terms.push(t("DashboardEarn.core.routeFillWindow", { window }));
  return terms;
}

/**
 * The route a prepared withdrawal takes, as one summary row: its name, when it pays, then a
 * queue's own terms.
 *
 * @param props.operation - A withdrawal operation; anything else renders nothing.
 */
export function EarnWithdrawalRouteRow({ operation }: { operation: Operation }) {
  const t = useTranslations();
  const locale = useLocale();
  if (operation.kind !== "earn.withdraw") return null;
  const prepared = preparedWithdrawalOption(operation);
  if (prepared === null) return null;
  return (
    <DetailRow label={t("DashboardEarn.core.route")} fit="wrap">
      {earnUnbrokenDetailLine([
        earnWithdrawalRouteCopy(prepared, t).title,
        routeTiming(prepared, locale, t),
        ...routeTerms(prepared, locale, t),
      ])}
    </DetailRow>
  );
}

/**
 * Where a withdrawal's route can change before anything is signed. While SDP waits for a
 * choice (`select_option`, a recovery on record), every route is listed open. Once SDP has
 * prepared its own pick, the others sit behind one quiet disclosure, and only for an SDP
 * custody wallet: an owner wallet already holds its transaction, which SDP can't replace.
 * Choosing a route re-prepares the same operation in place; nothing is signed or submitted.
 *
 * @param props.operation - The withdrawal under review.
 * @param props.busy - Whether one of the review's requests is running.
 * @param props.shareMint - The strategy's share mint, so a recovery's shares read as shares.
 * @param props.onChoose - Prepares the chosen route's terms through a version-bound refresh.
 */
export function EarnWithdrawalRoutePicker({
  operation,
  busy,
  shareMint,
  onChoose,
}: {
  operation: Operation;
  busy: boolean;
  shareMint?: string;
  onChoose: (optionId: string) => void;
}) {
  const t = useTranslations();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  if (operation.kind !== "earn.withdraw" || operation.status !== "prepared") return null;
  const { options } = operation.terms;
  const choosing = operation.nextAction?.type === "select_option";
  if (choosing)
    return (
      <EarnWithdrawalRouteOptions
        legend={t("DashboardEarn.core.chooseRoute")}
        hideLegend={false}
        options={options}
        selected={null}
        busy={busy}
        shareMint={shareMint}
        onChoose={onChoose}
      />
    );
  if (operation.nextAction?.type !== "submit" || options.length < 2) return null;
  const selected = preparedWithdrawalOption(operation)?.id ?? null;
  const routes = (
    <EarnWithdrawalRouteOptions
      legend={t("DashboardEarn.core.otherRoutes")}
      hideLegend
      options={options}
      estimate={operation.terms.estimate}
      selected={selected}
      busy={busy}
      shareMint={shareMint}
      onChoose={onChoose}
    />
  );
  return (
    <div>
      <button
        type="button"
        className="flex items-center gap-1.5 text-body text-secondary transition-colors hover:text-primary"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        {t("DashboardEarn.core.otherRoutes")}
        {/* The panel's own duration and token curve, so the chevron turns as it opens. */}
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            "size-4 transition-transform duration-(--motion-duration-slow) ease-reveal",
            open && "rotate-90"
          )}
        />
      </button>
      <div id={panelId}>
        <AnimatePresence initial={false}>
          {open ? (
            <HeightReveal key="routes">
              <div className="pt-3">{routes}</div>
            </HeightReveal>
          ) : null}
        </AnimatePresence>
      </div>
    </div>
  );
}

/** A card's place in the group: the route table's order, which a choice never reshuffles. */
function routeOrder(option: OperationOption): number {
  const route = earnWithdrawalRouteOf(option);
  return route === null ? Number.POSITIVE_INFINITY : earnWithdrawalRouteRank(route.id);
}

/**
 * Routes as one group of rows, as the design's "How to withdraw" draws them: the name and its
 * promise, the quoted amount beside the name, a delayed route's timing and terms under it, and
 * the dot on the right. Each row is a toggle button, not a radio: taking a route re-prepares the
 * withdrawal, so only an explicit press commits one, never an arrow key passing over it. Rows
 * keep the route table's order whichever is prepared (the API lists the prepared one first), so
 * taking another only moves the dot.
 */
function EarnWithdrawalRouteOptions({
  legend,
  hideLegend,
  options,
  estimate,
  selected,
  busy,
  shareMint,
  onChoose,
}: {
  legend: string;
  hideLegend: boolean;
  options: readonly OperationOption[];
  estimate?: Operation["terms"]["estimate"];
  selected: string | null;
  busy: boolean;
  shareMint?: string;
  onChoose: (optionId: string) => void;
}) {
  const t = useTranslations();
  const locale = useLocale();
  return (
    <fieldset className="min-w-0" disabled={busy} aria-busy={busy || undefined}>
      <legend className={hideLegend ? "sr-only" : "mb-2 text-meta text-secondary"}>{legend}</legend>
      <div className="flex flex-col divide-y divide-border-default overflow-hidden rounded-lg border border-border-default">
        {options
          .toSorted((left, right) => routeOrder(left) - routeOrder(right))
          .map((option) => {
            const checked = option.id === selected;
            const amount = checked ? (estimate ?? option.amount) : option.amount;
            const copy = earnWithdrawalRouteCopy(option, t);
            const timing =
              option.settlement === "instant"
                ? []
                : [routeTiming(option, locale, t), ...routeTerms(option, locale, t)];
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={checked}
                onClick={() => {
                  // Pressing the route already prepared has nothing to re-prepare.
                  if (!checked) onChoose(option.id);
                }}
                className={cn(
                  "group/route flex w-full items-center gap-3 px-4 py-3 text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-strong",
                  busy ? "cursor-not-allowed" : "cursor-pointer hover:bg-fill-subtle"
                )}
              >
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <span className="text-body font-medium text-primary">{copy.title}</span>
                    {amount ? (
                      <span className="min-w-0 text-body wrap-anywhere text-primary tabular-nums">
                        {earnWithdrawalRouteOf(option)?.purpose === "recovery"
                          ? formatReviewAmount(amount, shareMint, locale, t)
                          : t("DashboardEarn.core.estimatedAmount", {
                              amount: formatReviewAmount(amount, shareMint, locale, t),
                            })}
                      </span>
                    ) : null}
                  </span>
                  <span className="text-meta text-pretty text-secondary">{copy.note}</span>
                  {timing.length > 0 ? (
                    <span className="text-meta text-secondary tabular-nums">
                      {earnUnbrokenDetailLine(timing)}
                    </span>
                  ) : null}
                </span>
                <span
                  aria-hidden="true"
                  className={cn(
                    "relative flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
                    checked
                      ? "border-primary bg-primary"
                      : "border-border-strong bg-surface group-hover/route:border-secondary"
                  )}
                >
                  <span
                    className={cn(
                      "size-2 rounded-full bg-on-primary transition-opacity duration-(--motion-duration-fast)",
                      checked ? "opacity-100" : "opacity-0"
                    )}
                  />
                </span>
              </button>
            );
          })}
      </div>
    </fieldset>
  );
}

/**
 * One button per route still open after the route a preparation tried couldn't pay. Pressing
 * one prepares the same withdrawal on that route, for review before anything is signed.
 */
export function EarnWithdrawalOpenRoutes({
  routes,
  busy,
  onChoose,
}: {
  routes: readonly EarnWithdrawalExitRouteId[];
  busy: boolean;
  onChoose: (route: EarnWithdrawalExitRouteId) => void;
}) {
  const t = useTranslations();
  return (
    <fieldset className="space-y-3">
      <legend className="text-body text-secondary">{t("DashboardEarn.core.openRoutesLead")}</legend>
      <div className="flex flex-wrap gap-3">
        {routes.map((route) => (
          <Button
            key={route}
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => onChoose(route)}
          >
            {t(EARN_WITHDRAWAL_ROUTE_COPY[route].title)}
          </Button>
        ))}
      </div>
    </fieldset>
  );
}
