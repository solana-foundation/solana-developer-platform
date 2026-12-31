import { EARN_PREPARATION_REFUSAL } from "@sdp/types/earn";
import {
  EARN_DEPOSIT_INELIGIBLE,
  EARN_DEPOSIT_INELIGIBLE_MESSAGE,
} from "@sdp/types/earn-deposit-eligibility";
import { z } from "zod";
import { FIELD_ERROR_REASONS } from "@/lib/field-errors";
import { errorResponseSchema, errorSchema, withOpenApi } from "@/openapi/schemas/base";
import { earnNotImplementedErrorResponseSchema } from "@/openapi/schemas/earn";
import { EARN_DEVNET_USDC_MINT, EARN_OWNER_ADDRESS_EXAMPLE } from "@/openapi/schemas/earn-examples";
import type { EarnQuota } from "@/routes/earn/quotas";
import { errorResponses, jsonContent } from "./helpers";

const fieldErrorDescription =
  "For field errors, check each `path` and `reason` in [`error.details.errors`](/docs/earn/integration-details#field-errors).";

const invalidAddress = {
  reason: "invalid_address",
  message: "Use a base58 Solana address",
} as const;
const fieldExamples = {
  depositMint: invalidAddress,
  ownerAddress: invalidAddress,
  positionId: { reason: "too_big", message: "Use a position ID of at most 1024 characters" },
  operationId: { reason: "too_big", message: "Use an operation ID of at most 256 characters" },
  walletId: { reason: "too_big", message: "Use a wallet ID of at most 128 characters" },
  "amount.value": { reason: "invalid_format", message: "Use a decimal amount such as 10.5" },
  signedTransaction: {
    reason: "invalid_format",
    message: "Use a base64-encoded signed transaction",
  },
} satisfies Record<string, { reason: (typeof FIELD_ERROR_REASONS)[number]; message: string }>;

// Other 400s carry domain-specific details, including withdrawal route choices.
const badRequestSchema = errorResponseSchema.extend({
  error: errorSchema.extend({
    details: z
      .looseObject({
        errors: z
          .array(
            z.object({
              path: z.string().describe("Dot-separated request field, or $ for the whole request."),
              reason: z.enum(FIELD_ERROR_REASONS).describe("Stable reason for this field."),
              message: z.string().describe("Human-readable explanation."),
            })
          )
          .optional(),
      })
      .optional(),
  }),
});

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

function preparationExample(message: string, details: Record<string, unknown>) {
  return {
    value: { error: { code: "BAD_REQUEST", message, details }, meta: { requestId: "req_example" } },
  };
}

export function earnPreparationExamples(direction: "deposit" | "withdraw") {
  const reasons = EARN_PREPARATION_REFUSAL;
  const action = direction === "deposit" ? "deposit" : "withdrawal";
  const fees = preparationExample(
    `Vault ${action} simulation failed: the wallet holds no SOL, so it cannot pay the network fee. Send SOL to the wallet and retry.`,
    { reason: reasons.sol, payer: "owner", simulation: JSON.stringify("AccountNotFound") }
  );
  const examples: Record<string, ReturnType<typeof preparationExample>> = direction === "deposit"
    ? {
        fees,
        missingAccount: preparationExample(
          "This wallet has no USDC token account. Send USDC to the wallet and try again.",
          {
            reason: reasons.tokens,
            mint: EARN_DEVNET_USDC_MINT,
            cause: "missing_token_account",
            simulation: JSON.stringify({ InstructionError: [0, { Custom: 3012 }] }),
          }
        ),
        balance: preparationExample(
          "This wallet doesn't have enough USDC. Deposit a smaller amount or add more USDC.",
          {
            reason: reasons.tokens,
            mint: EARN_DEVNET_USDC_MINT,
            simulation: JSON.stringify({ InstructionError: [0, { Custom: 1 }] }),
          }
        ),
        capacity: preparationExample(
          "This deposit exceeds the vault cap. Try a smaller amount or wait for capacity.",
          {
            reason: reasons.depositLimit,
            simulation: JSON.stringify({ InstructionError: [0, { Custom: 7062 }] }),
          }
        ),
      }
    : {
        fees,
        balance: preparationExample(
          "This amount exceeds your current position value. Enter a smaller amount or withdraw all your shares.",
          {
            reason: reasons.withdrawalLimit,
          }
        ),
      };
  return examples;
}

export const preparationRefusals =
  " For other refusals, look up `error.details.reason` in [preparation errors](/docs/earn/api-overview#preparation-errors), or show `error.message`.";

/** The way past a 503 from a call that prepares a transaction. Nothing was signed or sent. */
export const outageRetry =
  " Retry with the same key and body, unless `error.code` is `PROVIDER_NOT_CONFIGURED`.";

/** Unsupported Earn capabilities use the shared NOT_IMPLEMENTED error code. */
export function earnErrorResponses(
  codes: number[],
  path: keyof typeof fieldExamples,
  quota?: EarnQuota
) {
  const responses = errorResponses(errorResponseSchema, codes, {
    413: "The request body exceeds 1 MiB.",
    422: "For `IDEMPOTENCY_KEY_REUSED`, [retry the original request](/docs/earn/integration-details#retries-and-idempotency) or use a new key for a different request.",
    502: "SDP couldn't read from Solana. Retry the same request.",
  });
  if (codes.includes(400)) {
    const { reason, message } = fieldExamples[path];
    responses[400] = {
      description: fieldErrorDescription,
      content: jsonContent(
        withOpenApi(badRequestSchema, {
          example: {
            error: {
              code: "BAD_REQUEST",
              message: `Invalid ${path}. ${message}`,
              details: { errors: [{ path, reason, message }] },
            },
            meta: { requestId: "req_example" },
          },
        })
      ),
    };
  }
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
