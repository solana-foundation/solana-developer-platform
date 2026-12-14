import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { earnDepositEligibilitySchema } from "@sdp/types/earn-deposit-eligibility";
import { successResponseSchema } from "@/openapi/schemas/base";
import { earnDepositEligibilityQuerySchema } from "@/routes/earn/core/read-schemas";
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
      "Checks the selected custody wallet and strategy in the authenticated project and environment. Requires earn.read and the caller's wallet binding. Returns an uncached advisory verdict without preparing, signing or submitting a transaction. For funds that require an on-chain credential, an issuer-reported freeze on the selected fund for that wallet or a frozen fund token account returns eligible=false even if the credential is active. The refusal reason stays generic. Unavailable or malformed issuer or chain state returns 503. SDP checks again at preparation and before initial broadcast, including after custody approval. Withdrawals and settlement skip this check.",
    tags: ["Earn"],
    [DOCS_GROUP]: EARN_GROUPS.onboarding,
    security: [{ apiKeyAuth: [] }, { clerkBearerAuth: [] }],
    request: { query: earnDepositEligibilityQuerySchema },
    responses: {
      200: {
        description: "Advisory wallet eligibility",
        content: jsonContent(successResponseSchema(earnDepositEligibilitySchema)),
      },
      ...earnErrorResponses([400, 401, 403, 404, 429, 500, 503]),
    },
  });
}
