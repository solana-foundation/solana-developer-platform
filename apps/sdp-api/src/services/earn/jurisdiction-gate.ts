import { currentClusterScope } from "@sdp/rpc/scope";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  type EarnJurisdictionOverride,
  earnJurisdictionOverrideSchema,
} from "@sdp/types/organization-entitlements";
import type { EarnProviderId } from "@sdp/types/provider-access";
import { z } from "zod";
import type { DatabaseExecutor } from "@/db/client";
import { parsePostgresJson } from "@/db/postgres-utils";
import type { ApiKeyContext } from "@/lib/auth";
import { forbidden } from "@/lib/errors";
import type { MoneyPrincipal } from "@/lib/money-principal";
import {
  decideEarnJurisdiction,
  type EarnJurisdictionVerdict,
} from "@/routes/earn/handlers/jurisdictions";
import { logEvent } from "@/runtime/money-path-events";

/** What the jurisdiction gate reads about an organization, fresh per request. */
export interface EarnJurisdictionFacts {
  countryCode: string | null;
  overrides: readonly EarnJurisdictionOverride[];
  /** The organization is a vetted business whose API keys skip the gate (`earnApiJurisdictionExempt`). */
  apiExempt: boolean;
}

/**
 * Who is acting on the deposit: an API key, or anything else (a dashboard
 * member session). Only an API key can use the organization's API exemption.
 */
export type EarnJurisdictionCredential = "api_key" | "dashboard";

const storedOverridesSchema = z.object({
  earnJurisdictionOverrides: z.array(earnJurisdictionOverrideSchema).optional(),
});

/** Read on its own, so a malformed override list never withdraws the exemption or vice versa. */
const storedApiExemptionSchema = z.object({ earnApiJurisdictionExempt: z.literal(true) });

/**
 * One primary-key read of the declared jurisdiction and the Clerk-synced
 * overrides and API exemption. Read fresh at every money-in admission, the worker's re-admission
 * included, so a corrected jurisdiction or a withdrawn override applies to the
 * next new effect. Overrides that do not parse grant nothing (fail closed).
 */
export async function loadEarnJurisdictionFacts(
  db: DatabaseExecutor,
  organizationId: string
): Promise<EarnJurisdictionFacts> {
  const row = await db
    .prepare("SELECT jurisdiction_country_code, settings FROM organizations WHERE id = ?")
    .bind(organizationId)
    .first<{ jurisdiction_country_code: string | null; settings: string | null }>();
  const settings = row?.settings == null ? null : (parsePostgresJson<unknown>(row.settings) ?? {});
  const parsed = settings === null ? null : storedOverridesSchema.safeParse(settings);
  return {
    countryCode: row?.jurisdiction_country_code ?? null,
    overrides: parsed?.success ? (parsed.data.earnJurisdictionOverrides ?? []) : [],
    apiExempt: settings !== null && storedApiExemptionSchema.safeParse(settings).success,
  };
}

/**
 * The verdict for one route. Only production projects are gated: a sandbox
 * project moves no real value and its organization may never have declared a
 * jurisdiction.
 */
export function earnJurisdictionVerdict(
  facts: EarnJurisdictionFacts,
  environment: SdpEnvironment,
  route: { provider: EarnProviderId; providerReference: string },
  credential: EarnJurisdictionCredential
): EarnJurisdictionVerdict {
  if (environment !== "production") return { available: true, override: false };
  return decideEarnJurisdiction({
    ...route,
    countryCode: facts.countryCode,
    overrides: facts.overrides,
    apiExempt: facts.apiExempt && credential === "api_key",
  });
}

/** The credential kind of an authenticated request or a recorded money principal. */
export function earnJurisdictionCredentialOf(
  principal: Pick<ApiKeyContext, "authType"> | Pick<MoneyPrincipal, "kind">
): EarnJurisdictionCredential {
  if ("authType" in principal) return principal.authType === "api_key" ? "api_key" : "dashboard";
  switch (principal.kind) {
    case "api_key":
      return "api_key";
    case "member":
    case "mandate":
    case "subscription_mandate":
    case "payment_request":
      return "dashboard";
    default: {
      const exhaustive: never = principal.kind;
      throw new Error(`Unknown money principal kind: ${String(exhaustive)}`);
    }
  }
}

const REFUSAL_COPY = {
  jurisdiction_undeclared:
    "This organization has not declared a jurisdiction, so Earn deposits are unavailable.",
  jurisdiction_sanctioned: "Earn deposits are not available in your region.",
  jurisdiction_prohibited: "This strategy is not available in your region.",
  terms_unreviewed: "This strategy is not yet available in your region.",
} as const satisfies Record<
  Exclude<EarnJurisdictionVerdict, { available: true }>["reason"],
  string
>;

/**
 * Money-in only (ADR 0002): refuses a NEW deposit through a route the
 * organization's declared jurisdiction does not admit. Withdrawals and exits
 * never call this. The environment comes from the open cluster scope.
 * `credential` is who acts on the deposit at this admission: the request's
 * caller, or the worker's recorded attempt principal.
 */
export async function assertEarnJurisdictionAdmits(
  db: DatabaseExecutor,
  scope: { organizationId: string; projectId: string },
  strategy: { id: string; provider: EarnProviderId; provider_reference: string },
  credential: EarnJurisdictionCredential
): Promise<void> {
  const { environment } = currentClusterScope();
  if (environment !== "production") return;
  const facts = await loadEarnJurisdictionFacts(db, scope.organizationId);
  const route = { provider: strategy.provider, providerReference: strategy.provider_reference };
  const verdict = earnJurisdictionVerdict(facts, environment, route, credential);
  if (verdict.available) {
    if (verdict.apiExemption) {
      logEvent("info", {
        event: "sdp_api_earn_jurisdiction_api_exemption_used",
        organization_id: scope.organizationId,
        project_id: scope.projectId,
        provider: strategy.provider,
        strategy_id: strategy.id,
        country_code: facts.countryCode,
      });
    } else if (verdict.override) {
      logEvent("info", {
        event: "sdp_api_earn_jurisdiction_override_used",
        organization_id: scope.organizationId,
        project_id: scope.projectId,
        provider: strategy.provider,
        strategy_id: strategy.id,
        country_code: facts.countryCode,
      });
    }
    return;
  }
  logEvent("warn", {
    event: "sdp_api_earn_jurisdiction_refused",
    organization_id: scope.organizationId,
    project_id: scope.projectId,
    provider: strategy.provider,
    strategy_id: strategy.id,
    country_code: facts.countryCode,
    credential,
    reason: verdict.reason,
  });
  throw forbidden(REFUSAL_COPY[verdict.reason], {
    reason: "region_unavailable",
    jurisdictionReason: verdict.reason,
    strategyId: strategy.id,
    provider: strategy.provider,
  });
}
