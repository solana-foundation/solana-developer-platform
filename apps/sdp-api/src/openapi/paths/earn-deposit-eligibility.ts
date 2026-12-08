import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import {
  earnDepositEligibilityQuerySchema,
  earnDepositEligibilitySchema,
} from "@sdp/types/earn-deposit-eligibility";
import { successResponseSchema } from "@/openapi/schemas/base";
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
      "Checks the selected custody wallet and strategy in the authenticated project and environment. Requires earn.read and the caller's wallet binding. Rate limited to 30 reads per actor and 120 per organization per minute. Returns an uncached advisory eligible verdict; never prepares, signs or submits a transaction. WisdomTree requires the mapped customer's live Connect wallet approval and fund entitlement, plus the sender's active one-token credential account for the fund's on-chain compliance mint. Missing, burned or frozen credentials refuse eligibility; unavailable or malformed chain/provider state fails closed with 503. Negative verdicts use one generic reason and reveal no registration, KYC or product details. Preparation and broadcast independently recheck live eligibility, including after custody approval. Withdrawals and settlement never consult this money-in check.",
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
