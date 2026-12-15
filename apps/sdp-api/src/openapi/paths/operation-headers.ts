import { OPERATION_FEATURES, OPERATION_FEATURES_HEADER } from "@sdp/types/operations";
import { z } from "zod";
import { declaredIdempotencyHeaders, type IdempotencyDocumentation } from "./helpers";

/** API keys already receive quote details. Only dashboard sessions negotiate them. */
export function operationWriteHeaders(publicOnly: boolean, declared: IdempotencyDocumentation) {
  const headers = declaredIdempotencyHeaders(declared);
  if (publicOnly) return headers;
  return headers.extend({
    [OPERATION_FEATURES_HEADER]: z
      .literal(OPERATION_FEATURES.quoteDetails)
      .optional()
      .describe(
        "Dashboard sessions request terms.providerFee and terms.minimumRemainingShares when available, including on retries."
      ),
  });
}

export function operationReadHeaders(publicOnly: boolean) {
  const features = publicOnly
    ? z
        .literal(OPERATION_FEATURES.custodyDeadline)
        .optional()
        .describe(
          "Include nextAction.expiresAt for pending async custody approvals. Omit for compatibility with older strict readers."
        )
    : z
        .string()
        .optional()
        .describe(
          "Comma-separated features. custody-deadline adds nextAction.expiresAt for pending approvals. Dashboard sessions include quote-details for terms.providerFee and terms.minimumRemainingShares when available."
        );
  return z.object({ [OPERATION_FEATURES_HEADER]: features });
}
