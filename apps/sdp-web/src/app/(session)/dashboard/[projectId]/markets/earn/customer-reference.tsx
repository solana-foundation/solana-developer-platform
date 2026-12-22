"use client";

import { organizationRoleMayPerform } from "@sdp/types/actions";
import { customerReferenceSchema, type EarnCorePositionSummary } from "@sdp/types/earn-core";
import { Button } from "@sdp/ui/button";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { useId } from "react";
import { useSWRConfig } from "swr";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useTranslations } from "@/i18n/provider";
import { dashboardFetch } from "@/lib/dashboard-fetch";
import { earnQueryKeys, isEarnFilteredMovementKey } from "./earn-query-key";

export type ReferenceState =
  | { stage: "viewing" }
  | { stage: "editing"; value: string; message?: string }
  | { stage: "saving"; value: string }
  | { stage: "saved"; value: string };

export function CustomerReference({
  address,
  history,
  state,
  onChange,
}: {
  state: ReferenceState;
  onChange: (next: ReferenceState) => void;
  address: string;
  history: EarnCorePositionSummary["customerHistory"];
}) {
  const t = useTranslations();
  const { dashboardAccess } = useDashboardWorkspace();
  const { mutate } = useSWRConfig();
  const id = useId();
  const triggerId = useId();

  const busy = state.stage === "saving";
  const message = state.stage === "editing" ? state.message : undefined;
  const reference =
    history?.references[address] ?? (state.stage === "saved" ? state.value : undefined);
  const canAdd =
    history && !reference && organizationRoleMayPerform(dashboardAccess.role, "earn.manage");

  function close() {
    onChange({ stage: "viewing" });
    requestAnimationFrame(() => document.getElementById(triggerId)?.focus());
  }

  async function save() {
    if (state.stage !== "editing" || !canAdd) return;
    const parsed = customerReferenceSchema.safeParse(state.value);
    if (!parsed.success) {
      onChange({ ...state, message: t("DashboardMarkets.customers.invalidReference") });
      document.getElementById(id)?.focus();
      return;
    }
    onChange({ stage: "saving", value: parsed.data });
    const response = await dashboardFetch<{ data: { reference: string } }>(
      "/api/dashboard/markets/earn/customer-reference",
      {
        method: "PUT",
        body: { ownerAddress: address, reference: parsed.data },
      }
    );
    if (!response.ok || response.data?.data?.reference !== parsed.data) {
      const claimed = !response.ok && response.code === "CONFLICT";
      onChange({
        ...state,
        message: t(
          claimed
            ? "DashboardMarkets.customers.referenceConflict"
            : "DashboardMarkets.customers.referenceFailed"
        ),
      });
      if (claimed) void mutate(earnQueryKeys.customerPositions());
      return;
    }
    onChange({ stage: "saved", value: parsed.data });
    requestAnimationFrame(() => document.getElementById(triggerId)?.focus());
    const { reference: next } = response.data.data;
    void mutate<{ summary: EarnCorePositionSummary; readAt: number }>(
      earnQueryKeys.customerPositions(),
      (current) => {
        const history = current?.summary.customerHistory;
        if (!current || !history) return current;
        const customerHistory = {
          ...history,
          references: { ...history.references, [address]: next },
        };
        return { ...current, summary: { ...current.summary, customerHistory } };
      }
    );
    void mutate(
      (key) => paymentsQueryKeys.isTransactionsKey(key) || isEarnFilteredMovementKey(key),
      undefined,
      { revalidate: true }
    );
  }

  return (
    <div className="min-w-0 space-y-2">
      {canAdd && (state.stage === "editing" || state.stage === "saving") ? (
        <form
          className="space-y-2"
          aria-busy={busy}
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !busy) close();
          }}
        >
          <Label htmlFor={id}>{t("DashboardMarkets.customers.reference")}</Label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id={id}
              className="max-w-sm"
              value={state.value}
              disabled={busy}
              aria-describedby={`${id}-help`}
              aria-invalid={Boolean(message)}
              onChange={(event) => {
                onChange({ stage: "editing", value: event.target.value });
              }}
            />
            <div className="flex gap-2">
              <Button size="sm" type="submit" loading={busy} disabled={!state.value}>
                {t("DashboardMarkets.customers.saveReference")}
              </Button>
              <Button size="sm" variant="outline" type="button" disabled={busy} onClick={close}>
                {t("DashboardMarkets.customers.cancelReference")}
              </Button>
            </div>
          </div>
          <p id={`${id}-help`} className="text-meta text-secondary">
            {t("DashboardMarkets.customers.referenceHint")}
          </p>
          {message && (
            <p className="text-meta text-error" role="alert">
              {message}
            </p>
          )}
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          {reference && (
            <p className="break-all text-body">
              <span className="text-secondary">{t("DashboardMarkets.customers.reference")} · </span>
              {reference}
            </p>
          )}
          {canAdd && (
            <Button
              id={triggerId}
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                onChange({ stage: "editing", value: "" });
                requestAnimationFrame(() => document.getElementById(id)?.focus());
              }}
            >
              {t("DashboardMarkets.customers.addReference")}
            </Button>
          )}
          {state.stage === "saved" && (
            <span id={triggerId} tabIndex={-1} role="status" className="text-meta text-secondary">
              {t("DashboardMarkets.customers.referenceSaved")}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
