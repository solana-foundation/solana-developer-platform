"use client";

import { Button } from "@sdp/ui/button";
import * as Sentry from "@sentry/nextjs";
import { useRouter } from "next/navigation";
import { useEffect, useTransition } from "react";
import { ErrorPanel } from "@/components/error-panel";
import { useTranslations } from "@/i18n/provider";

// Without a boundary here, a throw in any dashboard page escapes all the way to
// app/global-error.tsx — which renders its own <html>/<body> and so replaces the
// whole document, taking the shell, the sidebar, and every client effect mounted
// inside it with it.
//
// Sitting under the [projectId] layout means the chrome survives and only the
// content slot is replaced, so the rest of the dashboard stays navigable. An
// error in that layout itself (the Project list failing to load) is caught one
// level up by app/(session)/dashboard/error.tsx, which re-exports this boundary.
//
// Project selection is not a reason to land here: the `[projectId]` layout
// redirects a Project the user cannot list to the Sandbox before any page
// renders. What still arrives is a genuine failure, such as the API being down.
export default function DashboardError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const t = useTranslations();
  const router = useRouter();
  const [isRetrying, startRetry] = useTransition();

  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  // The failure is usually server-side, so reset() alone would re-render the same
  // failed payload: refresh re-runs the server components, reset clears the
  // boundary once fresh output arrives.
  const retry = () => {
    startRetry(() => {
      router.refresh();
      reset();
    });
  };

  return (
    <div className="flex h-full items-center justify-center p-6">
      {/* h2, not h1: the shell above this boundary already owns the page title. */}
      <ErrorPanel
        description={t("Error.viewDescription")}
        headingLevel="h2"
        reference={error.digest ? t("Error.reference", { digest: error.digest }) : undefined}
        title={t("Error.viewTitle")}
      >
        <Button disabled={isRetrying} onClick={retry} type="button">
          {t("Error.tryAgain")}
        </Button>
      </ErrorPanel>
    </div>
  );
}
