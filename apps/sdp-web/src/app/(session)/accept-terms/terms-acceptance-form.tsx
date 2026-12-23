"use client";

import { SDP_TERMS } from "@sdp/types/mainnet-access";
import { Button } from "@sdp/ui/button";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { SdpTermsReader } from "@/components/sdp-terms-reader";
import { useTranslations } from "@/i18n/provider";
import { dashboardFetch } from "@/lib/dashboard-fetch";

/** Takes an admin's acceptance, then renders the page again, which the server now lets through. */
export function TermsAcceptanceForm({
  organizationId,
  organizationName,
}: {
  organizationId: string;
  organizationName: string;
}) {
  const t = useTranslations();
  const router = useRouter();
  const [readToEnd, setReadToEnd] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, startSubmit] = useTransition();

  const submit = () => {
    setError(null);
    startSubmit(async () => {
      const result = await dashboardFetch<unknown>(
        `/api/dashboard/organizations/${encodeURIComponent(organizationId)}/terms-acceptance`,
        { method: "POST", body: { termsVersion: SDP_TERMS.version, acceptTerms: true } }
      );
      if (!result.ok) {
        setError(result.error);
        return;
      }
      // Inside the transition, so the button keeps loading until the dashboard replaces this.
      startSubmit(() => router.refresh());
    });
  };

  return (
    <div className="flex flex-col gap-5">
      <SdpTermsReader
        organizationName={organizationName}
        readToEnd={readToEnd}
        onReadToEnd={() => setReadToEnd(true)}
        accepted={accepted}
        onAcceptedChange={setAccepted}
        disabled={submitting}
      />
      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {t("Shared.termsAcceptance.failed", { error })}
        </p>
      ) : null}
      <div>
        <Button type="button" disabled={!accepted} loading={submitting} onClick={submit}>
          {t("Shared.termsAcceptance.accept")}
        </Button>
      </div>
    </div>
  );
}

/** For someone waiting on an admin: asks the server whether the terms are accepted now. */
export function CheckTermsAgainButton() {
  const t = useTranslations();
  const router = useRouter();
  const [checking, startCheck] = useTransition();
  return (
    <Button type="button" loading={checking} onClick={() => startCheck(() => router.refresh())}>
      {t("Shared.termsAcceptance.checkAgain")}
    </Button>
  );
}
