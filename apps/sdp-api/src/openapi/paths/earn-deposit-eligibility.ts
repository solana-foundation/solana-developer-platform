import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { earnDepositEligibilitySchema } from "@sdp/types/earn-deposit-eligibility";
import { successResponseSchema } from "@/openapi/schemas/base";
import { earnDepositEligibilityQuerySchema } from "@/routes/earn/core/read-schemas";
import { EARN_QUOTAS } from "@/routes/earn/quotas";
import { earnErrorResponses } from "./earn-errors";
import { EARN_GROUPS } from "./earn-groups";
import { DOCS_GROUP, jsonContent } from "./helpers";

/** Internal only; this read does not extend the pinned public Earn contract. */
export function registerEarnDepositEligibilityPath(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: "get",
    path: "/v1/earn/deposit-eligibility",
    operationId: "getEarnDepositEligibility",
    summary: "Check deposit wallet eligibility",
    description:
      "Checks custody wallet eligibility. SDP rechecks at preparation and before broadcast, including after approval. Paused funds return 400 with `provider_refused`. Dashboard sessions can check routes with `swapMints`.",
    tags: ["Earn"],
    [DOCS_GROUP]: EARN_GROUPS.onboarding,
    security: [{ apiKeyAuth: [] }, { clerkBearerAuth: [] }],
    request: { query: earnDepositEligibilityQuerySchema },
    responses: {
      200: {
        description:
          "An ineligible wallet returns `eligible=false`. Only an authorized dashboard session can see `restriction=fund_frozen`. Dashboard route checks return verified mints in `swapMints` and inconclusive checks in `unverifiedSwapMints`. API keys receive the generic reason.",
        content: jsonContent(successResponseSchema(earnDepositEligibilitySchema)),
      },
      ...earnErrorResponses(
        [400, 401, 403, 404, 429, 500, 503],
        "walletId",
        EARN_QUOTAS.eligibility
      ),
    },
  });
}
