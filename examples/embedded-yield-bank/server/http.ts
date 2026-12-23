import "server-only";

import { z } from "zod";
import type { ApiErrorBody } from "../src/types";
import { SdpApiError } from "./sdp-client";

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" } as const;

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

/**
 * Only the browser's own input answers 400. A reply we can't read from SDP or
 * the RPC is never a refusal, so the browser keeps its saved submission.
 */
export function readInput<T>(parsed: z.ZodSafeParseResult<T>): T {
  if (parsed.success) return parsed.data;
  throw invalidRequest(parsed.error.issues[0]?.message ?? "Invalid request");
}

export async function readBody<T>(
  request: Request,
  schema: z.ZodType<T>
): Promise<T> {
  const body = await request.json().catch(() => {
    throw invalidRequest("Request body must be valid JSON");
  });
  return readInput(schema.safeParse(body));
}

function invalidRequest(message: string): ApiRequestError {
  return new ApiRequestError(400, "INVALID_REQUEST", message);
}

export function apiSuccessResponse<T>(data: T): Response {
  return Response.json({ data }, { headers: NO_STORE_HEADERS });
}

export function apiErrorResponse(error: unknown): Response {
  console.error(
    error instanceof SdpApiError
      ? `SDP ${error.status} ${error.code ?? ""}: ${error.message}`
      : error
  );

  const status = errorStatus(error);
  const body: ApiErrorBody = {
    error: {
      code:
        error instanceof ApiRequestError
          ? error.code
          : error instanceof SdpApiError
            ? (error.code ?? "SDP_REQUEST_FAILED")
            : "DEMO_REQUEST_FAILED",
      message: errorMessage(error),
    },
  };

  const headers = new Headers(NO_STORE_HEADERS);
  if (error instanceof SdpApiError && error.status === 429) {
    // Let the browser back off for exactly as long as SDP asked.
    headers.set("Retry-After", String(error.retryAfterSeconds ?? 10));
  }
  return Response.json(body, { status, headers });
}

function errorStatus(error: unknown): number {
  if (error instanceof ApiRequestError) return error.status;
  if (error instanceof SdpApiError) {
    return error.status >= 400 && error.status <= 599 ? error.status : 502;
  }
  return 500;
}

function errorMessage(error: unknown): string {
  if (error instanceof z.ZodError || error instanceof SyntaxError) {
    return "The demo couldn't read a reply from SDP or the RPC";
  }
  return error instanceof Error ? error.message : "Unexpected demo error";
}
