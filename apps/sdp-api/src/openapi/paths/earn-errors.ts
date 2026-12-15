import {
  EARN_DEPOSIT_INELIGIBLE,
  EARN_DEPOSIT_INELIGIBLE_MESSAGE,
} from "@sdp/types/earn-deposit-eligibility";
import { errorResponseSchema, withOpenApi } from "@/openapi/schemas/base";
import { earnNotImplementedErrorResponseSchema } from "@/openapi/schemas/earn";
import { EARN_OWNER_ADDRESS_EXAMPLE } from "@/openapi/schemas/earn-examples";
import { errorResponses, jsonContent } from "./helpers";

export const earnDepositConflictResponse = {
  description: `When error.code is CONFLICT and details.reason is ${EARN_DEPOSIT_INELIGIBLE}, the wallet cannot receive shares of this fund. Retry only after eligibility changes.`,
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

/** Unsupported Earn capabilities use the shared NOT_IMPLEMENTED error code. */
export function earnErrorResponses(codes: number[]) {
  const responses = errorResponses(errorResponseSchema, codes);
  if (codes.includes(501)) {
    responses[501] = {
      description: "The provider does not support this operation.",
      content: jsonContent(earnNotImplementedErrorResponseSchema),
    };
  }
  return responses;
}
