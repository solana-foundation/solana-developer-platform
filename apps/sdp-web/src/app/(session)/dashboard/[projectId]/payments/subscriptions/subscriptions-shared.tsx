"use client";

import { Button } from "@sdp/ui/button";
import { useEffect, useRef } from "react";
import { useTranslations } from "@/i18n/provider";

/**
 * The inline question a lasting action asks before it acts: what it means, then Keep and the
 * action. It takes focus as it opens.
 */
export function ConfirmPanel({
  head,
  body,
  confirmLabel,
  busy,
  held = false,
  onKeep,
  onConfirm,
}: {
  head: string;
  body: string;
  confirmLabel: string;
  /** This confirmation's own request is running: the confirm button spins. */
  busy: boolean;
  /** Another request on the page is running: both buttons wait for it. */
  held?: boolean;
  onKeep: () => void;
  onConfirm: () => void;
}) {
  const t = useTranslations();
  const panelRef = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    panelRef.current?.querySelector<HTMLButtonElement>("button:not([disabled])")?.focus();
    panelRef.current?.scrollIntoView({ block: "nearest" });
  }, []);
  return (
    <fieldset
      ref={panelRef}
      aria-label={head}
      className="min-w-0 rounded-card border border-error/32 bg-error/8 p-4 text-body"
    >
      <p className="max-w-[40em] text-secondary">
        <b className="mb-1 block font-medium text-error">{head}</b>
        {body}
      </p>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-4">
        <Button type="button" variant="ghost" size="sm" disabled={busy || held} onClick={onKeep}>
          {t("DashboardPayments.subscriptions.keep")}
        </Button>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          loading={busy}
          disabled={held && !busy}
          onClick={onConfirm}
        >
          {confirmLabel}
        </Button>
      </div>
    </fieldset>
  );
}
