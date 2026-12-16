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
      "Checks the selected custody wallet and strategy in the authenticated project and environment. Requires earn.read and the caller's wallet binding. Returns an uncached advisory verdict without preparing, signing or submitting a transaction. An ineligible wallet returns 200 with eligible=false and a generic reason. Only an authorized dashboard session bound to the custody wallet can also receive restriction=fund_frozen. This means the issuer reports a freeze on the selected fund for that wallet or its fund token account is frozen on-chain, even if its credential is active. API key responses omit restriction. Unavailable or malformed issuer or chain state returns 503. SDP checks again at preparation and before initial broadcast, including after custody approval. Withdrawals and settlement skip this check." +
      "\n\nFor eligible dashboard wallets, pass swapMints to check mainnet funding routes. SDP sizes a compact first deposit for 100 units of each supported source with the applicable fee payer, venue restrictions and extra bytes the custody provider adds. Availability is cached for 30 seconds per vault, funding mint, sponsorship mode and provider byte allowance. SDP omits missing, oversized or unverifiable routes. If a lookup table is unreadable, other routes that can be verified remain available. Preparation simulates the actual amount. API key responses omit swapMints.",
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
