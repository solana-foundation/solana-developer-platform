"use client";

import { type Action, actionVerbOf } from "@sdp/types/actions";
import type { ApiKeyStatus } from "@sdp/types/api-keys";
import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { StatusText } from "@sdp/ui/status-text";
import type { useTranslations } from "@/i18n/provider";
import { formatDate, formatDateTime } from "@/lib/date-format";
import { grantSummaryLines, grantsSummaryLabel } from "./api-key-grant-labels";
import type { ApiKeyListItem } from "./api-keys.data";

type Translate = ReturnType<typeof useTranslations>;

export const CLOCK_TICK_MS = 30_000;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const EXPIRES_SOON_MS = 7 * DAY_MS;

export type ApiKeyExpiry =
  | { kind: "none" }
  | { kind: "expired"; at: string }
  | { kind: "soon"; at: string; remainingMs: number }
  | { kind: "later"; at: string };

export type ApiKeyExpiryKind = ApiKeyExpiry["kind"];

export const API_KEY_EXPIRY_KINDS = [
  "later",
  "soon",
  "expired",
  "none",
] as const satisfies readonly ApiKeyExpiryKind[];

export function apiKeyExpiry(expiresAt: string | null, now: number): ApiKeyExpiry {
  if (expiresAt === null) return { kind: "none" };
  const remainingMs = new Date(expiresAt).getTime() - now;
  // The API refuses a key only once `expiresAt` is past, so the exact instant still works.
  if (remainingMs < 0) return { kind: "expired", at: expiresAt };
  if (remainingMs <= EXPIRES_SOON_MS) return { kind: "soon", at: expiresAt, remainingMs };
  return { kind: "later", at: expiresAt };
}

/** The status a reader sees: an active key past its expiry reads as expired. */
export function apiKeyDisplayStatus(
  status: ApiKeyStatus,
  expiry: ApiKeyExpiry | null
): ApiKeyStatus {
  switch (status) {
    case "active":
      return expiry?.kind === "expired" ? "expired" : "active";
    case "expired":
    case "deactivated":
    case "revoked":
      return status;
    default: {
      const unknownStatus: never = status;
      throw new Error(`Unknown API key status: ${String(unknownStatus)}`);
    }
  }
}

/** A timestamp the API guarantees readable (the schema refuses any other) as the day. */
export function formatKeyDate(locale: string, timeZone: string, iso: string): string {
  const formatted = formatDate(locale, timeZone, iso);
  if (formatted === null) throw new Error(`Unreadable timestamp: ${iso}`);
  return formatted;
}

/** A timestamp the API guarantees readable, as the day and the minute. */
export function formatKeyDateTime(locale: string, timeZone: string, iso: string): string {
  const formatted = formatDateTime(locale, timeZone, iso);
  if (formatted === null) throw new Error(`Unreadable timestamp: ${iso}`);
  return formatted;
}

/** `pending` until the clock is read; `at` is an age under a day ("45m ago") or the day. */
export type ApiKeyLastUsed =
  | { kind: "never" }
  | { kind: "pending" }
  | { kind: "at"; label: string };

function formatUseAge(ageMs: number, locale: string): string {
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "narrow" });
  return ageMs < HOUR_MS
    ? format.format(-Math.floor(ageMs / MINUTE_MS), "minute")
    : format.format(-Math.floor(ageMs / HOUR_MS), "hour");
}

export function formatLastUsed(
  lastUsedAt: string | null,
  now: number | null,
  locale: string,
  timeZone: string
): ApiKeyLastUsed {
  if (lastUsedAt === null) return { kind: "never" };
  if (now === null) return { kind: "pending" };
  // A use stamped ahead of this browser's clock reads as just now.
  const ageMs = Math.max(0, now - new Date(lastUsedAt).getTime());
  return {
    kind: "at",
    label:
      ageMs < DAY_MS ? formatUseAge(ageMs, locale) : formatKeyDate(locale, timeZone, lastUsedAt),
  };
}

export function lastUsedFact(lastUsed: ApiKeyLastUsed, t: Translate): string | null {
  switch (lastUsed.kind) {
    case "never":
      return t("DashboardCustody.apiKeysPage.neverUsed");
    case "pending":
      return null;
    case "at":
      return t("DashboardCustody.apiKeyDetail.lastUsed", { time: lastUsed.label });
    default: {
      const unknownLastUsed: never = lastUsed;
      throw new Error(`Unknown last use: ${JSON.stringify(unknownLastUsed)}`);
    }
  }
}

function expiresSoonLabel(remainingMs: number, t: Translate): string {
  if (remainingMs < DAY_MS) {
    return t("DashboardCustody.apiKeysPage.expiresInHours", {
      // A key at its exact expiry instant still works, so it reads as the last hour.
      count: Math.max(1, Math.ceil(remainingMs / HOUR_MS)),
    });
  }
  const days = Math.floor(remainingMs / DAY_MS);
  return days === 1
    ? t("DashboardCustody.apiKeysPage.expiresInDaysOne")
    : t("DashboardCustody.apiKeysPage.expiresInDays", { count: days });
}

/**
 * The Expires cell: "No expiry", the day, "Expires in 3 days" in the attention tone, or a hollow
 * dot before "Expired <day>". `prefixed` writes the later day as "Expires <day>", for a line that
 * shows it without the column's heading.
 */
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
          {t("DashboardCustody.apiKeysPage.expiredOn", {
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

export function expiryKindLabel(kind: ApiKeyExpiryKind, t: Translate): string {
  switch (kind) {
    case "later":
      return t("DashboardCustody.apiKeysPage.expiryActive");
    case "soon":
      return t("DashboardCustody.apiKeysPage.expirySoon");
    case "expired":
      return t("DashboardCustody.apiKeysPage.expiryExpired");
    case "none":
      return t("DashboardCustody.apiKeysPage.expiryNone");
    default: {
      const unknownKind: never = kind;
      throw new Error(`Unknown API key expiry: ${String(unknownKind)}`);
    }
  }
}

export interface ApiKeyHintLine {
  id: string;
  text: string;
}

export interface ApiKeyGrantsSummary {
  label: string;
  /** Every module's line, when the label only counts them. */
  lines: ApiKeyHintLine[] | null;
}

export function apiKeyGrantsSummary(grants: readonly Action[], t: Translate): ApiKeyGrantsSummary {
  const lines = grantSummaryLines(grants, t);
  if (lines.length === 0) return { label: grantsSummaryLabel(grants, t), lines: null };
  if (grants.every((grant) => actionVerbOf(grant) === "read")) {
    return { label: t("DashboardCustody.readOnly"), lines: null };
  }
  if (lines.length === 1) return { label: lines[0], lines: null };
  return {
    label: grantsSummaryLabel(grants, t),
    lines: lines.map((line) => ({ id: line, text: line })),
  };
}

export function walletDisplayName(wallet: PaymentsDashboardWallet): string {
  return wallet.label?.trim() || wallet.walletId;
}

export interface ApiKeyWalletScopeSummary {
  label: string;
  /** The selected wallets' names, for a selected key that lists any. */
  names: ApiKeyHintLine[] | null;
}

export function apiKeyWalletScopeSummary(
  key: Pick<ApiKeyListItem, "walletScope" | "walletIds">,
  walletsById: ReadonlyMap<string, PaymentsDashboardWallet>,
  t: Translate
): ApiKeyWalletScopeSummary {
  switch (key.walletScope) {
    case "all":
      return { label: t("DashboardCustody.allWallets"), names: null };
    case "selected": {
      const names = key.walletIds.map((walletId) => {
        const wallet = walletsById.get(walletId);
        return {
          id: walletId,
          text:
            wallet === undefined
              ? t("DashboardCustody.apiKeyDetail.walletNotListed")
              : walletDisplayName(wallet),
        };
      });
      const label =
        names.length === 1
          ? t("DashboardCustody.apiKeysPage.walletCountOne")
          : t("DashboardCustody.apiKeysPage.walletCount", { count: names.length });
      return { label, names: names.length > 0 ? names : null };
    }
    default: {
      const unknownScope: never = key.walletScope;
      throw new Error(`Unknown wallet scope: ${String(unknownScope)}`);
    }
  }
}
