import type { OrganizationTerms } from "@sdp/types/mainnet-access";
import { getDb } from "@/db/client";
import { forbidden } from "@/lib/errors";
import { success } from "@/lib/response";
import { requireHumanActor } from "@/middleware/human-session";
import type { ValidatedBodyContext } from "@/middleware/validate";
import { logEvent } from "@/runtime/money-path-events";
import { AuditService } from "@/services/audit.service";
import { recordTermsAcceptance } from "@/services/organization-terms.service";
import type { acceptTermsSchema } from "./schemas";

/**
 * Records the acceptance and its audit entry in one transaction. Accepting again answers the same
 * and records nothing, so a retry or a second admin is safe.
 */
export const acceptTerms = async (c: ValidatedBodyContext<typeof acceptTermsSchema>) => {
  const { orgId } = c.req.param();
  const actor = requireHumanActor(c);
  if (actor.organizationId !== orgId) throw forbidden("Access denied to this organization");
  const { termsVersion } = c.req.valid("json");

  const recorded = await new AuditService(getDb(c.env)).logWithin(c, async (tx) => {
    const isNew = await recordTermsAcceptance(tx, {
      organizationId: orgId,
      userId: actor.userId,
      termsVersion,
    });
    return {
      result: isNew,
      entry: isNew
        ? {
            action: "create",
            resourceType: "organization",
            resourceId: orgId,
            metadata: { event: "terms_accepted", termsVersion },
          }
        : null,
    };
  });
  if (recorded) {
    logEvent("info", {
      event: "sdp_api_terms_accepted",
      organization_id: orgId,
      user_id: actor.userId,
      terms_version: termsVersion,
    });
  }
  return success(c, {
    version: termsVersion,
    acceptanceRequired: false,
  } satisfies OrganizationTerms);
};
