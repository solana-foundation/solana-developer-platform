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
import { forbidden } from "@/lib/errors";
import {
  decideEarnJurisdiction,
  type EarnJurisdictionVerdict,
} from "@/routes/earn/handlers/jurisdictions";
import { logEvent } from "@/runtime/money-path-events";

/** What the jurisdiction gate reads about an organization, fresh per request. */
export interface EarnJurisdictionFacts {
  countryCode: string | null;
  overrides: readonly EarnJurisdictionOverride[];
}

const storedOverridesSchema = z.object({
  earnJurisdictionOverrides: z.array(earnJurisdictionOverrideSchema).optional(),
});

/**
 * One primary-key read of the declared jurisdiction and the Clerk-synced
 * overrides. Read fresh at every money-in admission, the worker's re-admission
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
  const parsed =
    row?.settings == null
      ? null
      : storedOverridesSchema.safeParse(parsePostgresJson<unknown>(row.settings) ?? {});
  return {
    countryCode: row?.jurisdiction_country_code ?? null,
    overrides: parsed?.success ? (parsed.data.earnJurisdictionOverrides ?? []) : [],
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
  route: { provider: EarnProviderId; providerReference: string }
): EarnJurisdictionVerdict {
  if (environment !== "production") return { available: true, override: false };
  return decideEarnJurisdiction({ ...route, ...facts });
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
 */
export async function assertEarnJurisdictionAdmits(
  db: DatabaseExecutor,
  scope: { organizationId: string; projectId: string },
  strategy: { id: string; provider: EarnProviderId; provider_reference: string }
): Promise<void> {
  const { environment } = currentClusterScope();
  if (environment !== "production") return;
  const facts = await loadEarnJurisdictionFacts(db, scope.organizationId);
  const route = { provider: strategy.provider, providerReference: strategy.provider_reference };
  const verdict = earnJurisdictionVerdict(facts, environment, route);
  if (verdict.available) {
    if (verdict.override) {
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
    reason: verdict.reason,
  });
  throw forbidden(REFUSAL_COPY[verdict.reason], {
    reason: "region_unavailable",
    jurisdictionReason: verdict.reason,
    strategyId: strategy.id,
    provider: strategy.provider,
  });
}
