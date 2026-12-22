import {
  EARN_DEPOSIT_INELIGIBLE,
  EARN_DEPOSIT_INELIGIBLE_MESSAGE,
} from "@sdp/types/earn-deposit-eligibility";
import { errorResponseSchema, withOpenApi } from "@/openapi/schemas/base";
import { earnNotImplementedErrorResponseSchema } from "@/openapi/schemas/earn";
import { EARN_OWNER_ADDRESS_EXAMPLE } from "@/openapi/schemas/earn-examples";
import type { EarnQuota } from "@/routes/earn/quotas";
import { errorResponses, jsonContent } from "./helpers";

/** Preparation and submission both check the organization's declared jurisdiction. */
export const depositRegionRefusal =
  "For `region_unavailable`, check `details.jurisdictionReason` against the [deposit rules](/docs/earn/strategies#pick-one-that-accepts-deposits).";

/** The issuer's reason for blocking a wallet stays private. */
export const earnDepositConflictResponse = {
  description: `For \`${EARN_DEPOSIT_INELIGIBLE}\`, retry only after the wallet becomes eligible.`,
  content: jsonContent(
    withOpenApi(errorResponseSchema, {
      example: {
        error: {
          code: "CONFLICT",
          message: EARN_DEPOSIT_INELIGIBLE_MESSAGE,
          details: {
            reason: EARN_DEPOSIT_INELIGIBLE,
            owner: EARN_OWNER_ADDRESS_EXAMPLE,
            provider: "<provider>",
          },
        },
        meta: { requestId: "req_example" },
      },
    })
  ),
};

/** Describe the operation's metered quota alongside the general rate limit. */
export function earnErrorResponses(codes: number[], quota?: EarnQuota) {
  const responses = errorResponses(errorResponseSchema, codes);
  if (quota && codes.includes(429)) {
    responses[429].description = `${quota.operation} have a combined limit of ${quota.actorMax} requests per minute per key or member and ${quota.orgMax} per organization. General [rate limits](/docs/reference/conventions/rate-limits) also apply. Follow \`Retry-After\`.`;
  }
  if (codes.includes(501)) {
    responses[501] = {
      description: "The provider does not support this operation.",
      content: jsonContent(earnNotImplementedErrorResponseSchema),
    };
  }
  return responses;
}
