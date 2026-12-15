"use client";

import { Button } from "@sdp/ui/button";
import * as Sentry from "@sentry/nextjs";
import { useEffect, useState } from "react";
import { ErrorPanel } from "@/components/error-panel";
import { ThemeProvider } from "@/contexts/theme-context";
import { type AppLocale, defaultLocale, isAppLocale, localeCookieName } from "@/i18n/config";
import { englishSourceMessages } from "@/i18n/locales/en";
import { loadMessages, type Messages } from "@/i18n/messages";
import { translate } from "@/i18n/translate";
import { APP_FONT_VARIABLES } from "./fonts";
// Next renders this page as its own document, without the root layout's styles, faces or theme,
// so it brings each of them itself.
import "./globals.css";

function resolveClientLocale(): AppLocale {
  const cookieLocale = document.cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${localeCookieName}=`))
    ?.slice(localeCookieName.length + 1);
  if (isAppLocale(cookieLocale)) return cookieLocale;

  const documentLocale = document.documentElement.lang;
  if (isAppLocale(documentLocale)) return documentLocale;

  if (isAppLocale(navigator.language)) return navigator.language;

  const browserBaseLocale = navigator.language.split("-", 1)[0];
  return isAppLocale(browserBaseLocale) ? browserBaseLocale : defaultLocale;
}

export default function GlobalError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  /** Fetches the failed segments again and re-renders them; `reset` would replay the failure. */
  retry: () => void;
}) {
  const [eventId, setEventId] = useState<string | null>(null);
  const [locale, setLocale] = useState<AppLocale>(defaultLocale);
  // English paints first, exactly as before (locale state starts at the
  // default). Localized catalogs live in their own async chunks rather than
  // the main bundle, so the resolved locale's catalog swaps in once loaded —
  // and `locale` (the rendered lang) flips only together with it, so the
  // document never claims a language the rendered copy doesn't speak, even
  // while loading or if the catalog fails to load.
  const [messages, setMessages] = useState<Messages>(englishSourceMessages);

  useEffect(() => {
    const id = Sentry.captureException(error);
    setEventId(id);
    const resolvedLocale = resolveClientLocale();
    let cancelled = false;
    loadMessages(resolvedLocale)
      .then((localized) => {
        if (!cancelled) {
          setLocale(resolvedLocale);
          setMessages(localized);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [error]);

  return (
    <html className={APP_FONT_VARIABLES} lang={locale} suppressHydrationWarning>
      <body>
        <ThemeProvider>
          <main className="flex min-h-dvh items-center justify-center p-6">
            <ErrorPanel
              description={translate(messages, "Error.viewDescription")}
              headingLevel="h1"
              reference={
                error.digest
                  ? translate(messages, "Error.reference", { digest: error.digest })
                  : undefined
              }
              title={translate(messages, "Error.viewTitle")}
            >
              <Button onClick={() => retry()} type="button">
                {translate(messages, "Error.tryAgain")}
              </Button>
              {eventId ? (
                <Button
                  onClick={() => Sentry.showReportDialog({ eventId })}
                  type="button"
                  variant="secondary"
                >
                  {translate(messages, "Error.reportIssue")}
                </Button>
              ) : null}
            </ErrorPanel>
          </main>
        </ThemeProvider>
      </body>
    </html>
  );
}
