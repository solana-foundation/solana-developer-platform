"use client";

import { buttonClassName } from "@sdp/ui/button-class";
import * as Sentry from "@sentry/nextjs";
import { useEffect, useState } from "react";
import { ErrorPanel } from "@/components/error-panel";
import { ThemeProvider } from "@/contexts/theme-context";
import { type AppLocale, defaultLocale, isAppLocale, localeCookieName } from "@/i18n/config";
import type { Messages } from "@/i18n/messages";
import { translate } from "@/i18n/translate";
import english from "@/messages/en.json";
import { APP_FONT_VARIABLES } from "./fonts";
// Next renders this page as its own document, without the root layout's styles, faces or theme,
// so it brings each of them itself. Every other page loads it up front, so it takes no more than
// it draws: the `Error` copy without the rest of the catalog, a button's classes without `Button`.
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
  // English paints first (locale state starts at the default). The resolved
  // locale's catalog swaps in once loaded, and `locale` (the rendered lang)
  // flips only together with it, so the document never claims a language the
  // rendered copy doesn't speak, even while loading or if the catalog fails
  // to load.
  const [messages, setMessages] = useState<Pick<Messages, "Error">>(english);

  useEffect(() => {
    const id = Sentry.captureException(error);
    setEventId(id);
    const resolvedLocale = resolveClientLocale();
    if (resolvedLocale === defaultLocale) return;
    let cancelled = false;
    import("@/i18n/messages")
      .then(({ loadMessages }) => loadMessages(resolvedLocale))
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
          <main className="flex min-h-dvh items-center justify-center p-6 text-primary">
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
              <button className={buttonClassName()} onClick={() => retry()} type="button">
                {translate(messages, "Error.tryAgain")}
              </button>
              {eventId ? (
                <button
                  className={buttonClassName({ variant: "secondary" })}
                  onClick={() => Sentry.showReportDialog({ eventId })}
                  type="button"
                >
                  {translate(messages, "Error.reportIssue")}
                </button>
              ) : null}
            </ErrorPanel>
          </main>
        </ThemeProvider>
      </body>
    </html>
  );
}
