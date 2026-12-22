import { EARN_PREPARATION_REFUSAL } from "@sdp/types/earn";
import {
  EARN_DEPOSIT_INELIGIBLE,
  EARN_DEPOSIT_INELIGIBLE_MESSAGE,
} from "@sdp/types/earn-deposit-eligibility";
import { errorResponseSchema, withOpenApi } from "@/openapi/schemas/base";
import { earnNotImplementedErrorResponseSchema } from "@/openapi/schemas/earn";
import { EARN_DEVNET_USDC_MINT, EARN_OWNER_ADDRESS_EXAMPLE } from "@/openapi/schemas/earn-examples";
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

function preparationExample(message: string, details: Record<string, string>) {
  return {
    value: { error: { code: "BAD_REQUEST", message, details }, meta: { requestId: "req_example" } },
  };
}

export function earnPreparationErrors(direction: "deposit" | "withdraw") {
  const reasons = EARN_PREPARATION_REFUSAL;
  const fees = preparationExample(
    "The wallet needs more SOL for rent. Send SOL to the wallet and retry.",
    { reason: reasons.sol, payer: "owner" }
  );
  const examples: Record<string, ReturnType<typeof preparationExample>> = direction === "deposit"
    ? {
        fees,
        missingAccount: preparationExample(
          "The wallet has no USDC funding account. Send USDC to the wallet and retry.",
          {
            reason: reasons.tokens,
            mint: EARN_DEVNET_USDC_MINT,
            cause: "missing_token_account",
          }
        ),
        balance: preparationExample(
          "The wallet has too little USDC. Fund the wallet or deposit a smaller amount.",
          {
            reason: reasons.tokens,
            mint: EARN_DEVNET_USDC_MINT,
          }
        ),
        capacity: preparationExample(
          "This deposit exceeds the vault cap. Try a smaller amount or wait for capacity.",
          {
            reason: reasons.depositLimit,
          }
        ),
      }
    : {
        fees,
        balance: preparationExample(
          "Withdrawal exceeds the live strategy token value. Withdraw less or choose all.",
          {
            reason: reasons.withdrawalLimit,
          }
        ),
      };
  return { "application/json": { schema: errorResponseSchema, examples } };
}

export const preparationRefusals =
  " For `insufficient_sol`, check `details.payer` and fund the owner or `details.feePayer`. For `provider_refused`, show `error.message`. See [preparation errors](/docs/earn/api-overview#preparation-errors).";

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
