"use client";

import { organizationRoleMayPerform } from "@sdp/types/actions";
import { customerReferenceSchema, type EarnCorePositionSummary } from "@sdp/types/earn-core";
import { Button } from "@sdp/ui/button";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { useId, useState } from "react";
import { useSWRConfig } from "swr";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useTranslations } from "@/i18n/provider";
import { dashboardFetch } from "@/lib/dashboard-fetch";
import { earnQueryKeys, isEarnFilteredMovementKey } from "./earn-query-key";

export function CustomerReference({
  address,
  history,
}: {
  address: string;
  history: EarnCorePositionSummary["customerHistory"];
}) {
  const t = useTranslations();
  const { dashboardAccess } = useDashboardWorkspace();
  const { mutate } = useSWRConfig();
  const id = useId();
  const triggerId = useId();

  const [edit, setEdit] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [saved, setSaved] = useState<string>();
  const reference = history?.references[address] ?? saved;
  const canAdd =
    history && !reference && organizationRoleMayPerform(dashboardAccess.role, "earn.manage");

  function close() {
    setEdit(undefined);
    setMessage("");
    requestAnimationFrame(() => document.getElementById(triggerId)?.focus());
  }

  async function save() {
    if (edit === undefined || busy || !canAdd) return;
    const parsed = customerReferenceSchema.safeParse(edit);
    if (!parsed.success) {
      setMessage(t("DashboardMarkets.customers.invalidReference"));
      document.getElementById(id)?.focus();
      return;
    }
    setBusy(true);
    setMessage("");
    const response = await dashboardFetch<{
      data: { reference: string };
    }>("/api/dashboard/markets/earn/customer-reference", {
      method: "PUT",
      body: { ownerAddress: address, reference: parsed.data },
    });
    setBusy(false);
    if (!response.ok || response.data?.data?.reference !== parsed.data) {
      const claimed = !response.ok && response.code === "CONFLICT";
      setMessage(
        t(
          claimed
            ? "DashboardMarkets.customers.referenceConflict"
            : "DashboardMarkets.customers.referenceFailed"
        )
      );
      if (claimed) void mutate(earnQueryKeys.customerPositions());
      return;
    }
    close();
    setSaved(parsed.data);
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
      {canAdd && edit !== undefined ? (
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
              value={edit}
              disabled={busy}
              aria-describedby={`${id}-help`}
              aria-invalid={Boolean(message)}
              onChange={(event) => {
                setMessage("");
                setEdit(event.target.value);
              }}
            />
            <div className="flex gap-2">
              <Button size="sm" type="submit" disabled={busy || !edit}>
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
                setEdit("");
                requestAnimationFrame(() => document.getElementById(id)?.focus());
              }}
            >
              {t("DashboardMarkets.customers.addReference")}
            </Button>
          )}
          {saved && (
            <span role="status" className="text-meta text-secondary">
              {t("DashboardMarkets.customers.referenceSaved")}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
