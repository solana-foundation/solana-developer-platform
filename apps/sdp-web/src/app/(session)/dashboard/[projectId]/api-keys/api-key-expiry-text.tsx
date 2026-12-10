"use client";

import { StatusText } from "@sdp/ui/status-text";
import type { useTranslations } from "@/i18n/provider";
import { type ApiKeyExpiry, DAY_MS, formatKeyDate, HOUR_MS } from "./api-key-presentation";

type Translate = ReturnType<typeof useTranslations>;

function expiresSoonLabel(remainingMs: number, t: Translate): string {
  if (remainingMs < DAY_MS) {
    return t("DashboardCustody.apiKeysPage.expiresInHours", {
      count: Math.max(1, Math.ceil(remainingMs / HOUR_MS)),
    });
  }
  const days = Math.floor(remainingMs / DAY_MS);
  return days === 1
    ? t("DashboardCustody.apiKeysPage.expiresInDaysOne")
    : t("DashboardCustody.apiKeysPage.expiresInDays", { count: days });
}

export function ApiKeyExpiryText({
  expiry,
  locale,
  timeZone,
  t,
  prefixed = false,
}: {
  expiry: ApiKeyExpiry;
  locale: string;
  timeZone: string;
  t: Translate;
  prefixed?: boolean;
}) {
  switch (expiry.kind) {
    case "none":
      return <span>{t("DashboardCustody.apiKeysPage.expiryNone")}</span>;
    case "later": {
      const date = formatKeyDate(locale, timeZone, expiry.at);
      return <span>{prefixed ? t("DashboardCustody.expiresOn", { date }) : date}</span>;
    }
    case "soon":
      return (
        <StatusText tone="attention" className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />
          {expiresSoonLabel(expiry.remainingMs, t)}
        </StatusText>
      );
    case "expired":
      return (
        <StatusText tone="neutral" className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full border border-current"
          />
          {expiry.at === null
            ? t("DashboardCustody.apiKeysPage.expiryExpired")
            : t("DashboardCustody.apiKeysPage.expiredOn", {
                date: formatKeyDate(locale, timeZone, expiry.at),
              })}
        </StatusText>
      );
    default: {
      const unknownExpiry: never = expiry;
      throw new Error(`Unknown API key expiry: ${JSON.stringify(unknownExpiry)}`);
    }
  }
}
