import { type Action, actionVerbOf } from "@sdp/types/actions";
import type { ApiKeyStatus } from "@sdp/types/api-keys";
import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import type { useTranslations } from "@/i18n/provider";
import { formatDate, formatDateTime } from "@/lib/date-format";
import type { ApiKeyExpiryResolution } from "./api-key-authoring";
import { grantSummaryLines, grantsSummaryLabel } from "./api-key-grant-labels";
import type { ApiKeyListItem } from "./api-keys.data";

type Translate = ReturnType<typeof useTranslations>;

export const CLOCK_TICK_MS = 30_000;

const MINUTE_MS = 60 * 1000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
const EXPIRES_SOON_MS = 7 * DAY_MS;

export type ApiKeyExpiry =
  | { kind: "none" }
  | { kind: "expired"; at: string | null }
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
  const remainingMs = parseStoredTimestamp(expiresAt) - now;
  if (!Number.isFinite(remainingMs)) return { kind: "expired", at: null };
  if (remainingMs <= 0) return { kind: "expired", at: expiresAt };
  if (remainingMs <= EXPIRES_SOON_MS) return { kind: "soon", at: expiresAt, remainingMs };
  return { kind: "later", at: expiresAt };
}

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

export function formatKeyDate(locale: string, timeZone: string, iso: string): string {
  const formatted = formatDate(locale, timeZone, iso);
  if (formatted === null) throw new Error(`Unreadable timestamp: ${iso}`);
  return formatted;
}

export function formatKeyDateTime(locale: string, timeZone: string, iso: string): string {
  const formatted = formatDateTime(locale, timeZone, iso);
  if (formatted === null) throw new Error(`Unreadable timestamp: ${iso}`);
  return formatted;
}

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
      if (names.length === 0) {
        return { label: t("DashboardCustody.apiKeyWalletsNone"), names: null };
      }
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

export function apiKeyExpiryError(
  expiry: ApiKeyExpiryResolution | null,
  t: Translate
): string | null {
  if (expiry === null) return null;
  switch (expiry.kind) {
    case "invalid":
      return t("DashboardCustody.invalidExpirationDate");
    case "notInFuture":
      return t("DashboardCustody.apiKeyExpiryNotInFuture");
    case "at":
    case "never":
    case "unset":
      return null;
    default: {
      const unknownExpiry: never = expiry;
      throw new Error(`Unknown API key expiry: ${JSON.stringify(unknownExpiry)}`);
    }
  }
}
