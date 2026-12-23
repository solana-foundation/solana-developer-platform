import { prepareCoreWithdrawal } from "@server/embedded-yield";
import {
  ApiRequestError,
  apiErrorResponse,
  apiSuccessResponse,
  readBody,
} from "@server/http";
import { assertTrustedJsonRequest } from "@server/request-security";
import { z } from "zod";

export const runtime = "nodejs";

const inputSchema = z.strictObject({ amount: z.string().min(1).max(128) });

/** Savings to checking. */
export async function POST(request: Request) {
  try {
    assertTrustedJsonRequest(request);
    const input = await readBody(request, inputSchema);
    const key = request.headers.get("Idempotency-Key");
    if (!key)
      throw new ApiRequestError(
        400,
        "IDEMPOTENCY_KEY_REQUIRED",
        "Idempotency-Key is required"
      );
    return apiSuccessResponse({
      operation: await prepareCoreWithdrawal(input, key),
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
