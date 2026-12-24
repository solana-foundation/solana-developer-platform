import { scrubTelemetry, scrubTelemetryString } from "@sdp/redaction/scrub";
import type { EarnProviderId } from "@sdp/types/provider-access";
import { SdpEarnError, type SdpEarnErrorCode } from "./errors";

export interface ProviderRequestInit<TBody> {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: HeadersInit;
  body?: TBody;
  /** Refuse redirects when a request carries a provider-specific credential header. */
  redirect?: "error";
  /**
   * Optional per-call normalizer that lifts fields out of an ERROR response
   * body into `SdpEarnError.details`.
   *
   * Exists because the useful half of some provider errors is structured, not
   * prose — e.g. an over-withdrawal answered with `409 insufficient_funds` and
   * the lane's actual balance breakdown — and keeping only the message throws
   * away the one number the caller needs (PRO-1675).
   *
   * The hook is the seam that keeps this file provider-NEUTRAL — every wire
   * shape stays in the provider client that understands it. Return `undefined`
   * for anything unrecognized; it must never be the reason a call fails, so a
   * throw from here is swallowed and the original provider error stands.
   *
   * Whatever it returns is run through the telemetry denylist before it lands
   * on `details`: the fields it lifts come straight from the provider's body,
   * and `details` is returned to API callers and logged as-is.
   */
  errorDetails?: (parsed: unknown, status: number) => Record<string, unknown> | undefined;
  /**
   * Abort the call — headers AND body — after this many milliseconds, surfacing
   * as `PROVIDER_UNAVAILABLE` like any other unreachable provider.
   *
   * OPT-IN, because the right bound is a property of the CALLER's deadline, not
   * of HTTP: a request inside a scheduled cron slot and a request inside a
   * customer's API call cannot share one number. Undici's default is 300s on
   * headers alone and unbounded on the body, which is another way of saying
   * "however long the caller had".
   *
   * Any call made from a scheduled cron should set this. A cron awaits its
   * steps in sequence, so an unbounded read there does not merely fail slowly —
   * it holds the slot, the Worker skips every later slot as an overlap, and the
   * later steps never run at all.
   */
  timeoutMs?: number;
}

export interface ProviderResponse {
  response: Response;
  raw: string;
  parsed: unknown;
}

function serializeProviderBody(body: unknown): BodyInit | undefined {
  if (body === undefined) {
    return undefined;
  }
  if (typeof body === "string") {
    return body;
  }
  if (body instanceof URLSearchParams || body instanceof FormData) {
    return body;
  }
  return JSON.stringify(body);
}

export function classifyProviderStatus(status: number): SdpEarnErrorCode {
  if (status === 409) return "CONFLICT";
  if (status === 429) return "RATE_LIMITED";
  if (status >= 500) return "PROVIDER_UNAVAILABLE";
  return "BAD_REQUEST";
}

/**
 * The provider's own explanation, from whichever field it puts it in, scrubbed.
 *
 * Providers echo request fields back in a refusal ("owner <address> already
 * registered for <email>"). That sentence becomes `SdpEarnError.message`, which
 * is both logged and returned to the API caller, and the API envelope redacts
 * credentials only. So the telemetry denylist runs here, at the one place every
 * provider's error passes through, the same as the ramps twin of this helper.
 *
 * `error` is read BOTH as an object carrying `message` and as a bare string,
 * because providers disagree: a rejected write answered with
 * `{"error":"Invalid query params: unknown parameter(s)","code":"…"}` is a
 * bare string, and reading only `error.message` there yields `undefined` —
 * every such 4xx degraded to the caller's fallback ("provider request failed
 * with status 400"), which names the status and explains nothing. The reason a
 * write was refused is the most useful sentence on this path; do not narrow
 * these shapes again.
 */
export function extractProviderErrorMessage(payload: unknown, fallback: string): string {
  if (!payload || typeof payload !== "object") return fallback;
  const record = payload as {
    error?: { message?: unknown } | string;
    message?: unknown;
    reason?: unknown;
  };
  const error = typeof record.error === "string" ? record.error : record.error?.message;
  // The first NON-BLANK candidate, not merely the first PRESENT one: a body
  // carrying `error: ""` beside a real `message` would otherwise select the
  // blank and degrade to the fallback, discarding the explanation it did send.
  const message = [error, record.message, record.reason].find(
    (candidate): candidate is string => typeof candidate === "string" && candidate.trim() !== ""
  );
  return message === undefined ? fallback : scrubTelemetryString(message);
}

export async function providerFetch<TBody = never>(
  provider: EarnProviderId,
  url: string,
  init: ProviderRequestInit<TBody>
): Promise<ProviderResponse> {
  // One signal for the whole exchange. Reading the body is covered too, and has
  // to be: a provider that answers headers promptly and then stalls mid-stream
  // would otherwise hang exactly as long as no timeout at all.
  const signal = init.timeoutMs === undefined ? undefined : AbortSignal.timeout(init.timeoutMs);

  const headers = new Headers(init.headers);
  if (!headers.has("Content-Type") && !(init.body instanceof FormData))
    headers.set("Content-Type", "application/json");
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  let response: Response;
  let raw: string;
  try {
    response = await fetch(url, {
      method: init.method,
      headers: Object.fromEntries(headers),
      body: serializeProviderBody(init.body),
      redirect: init.redirect,
      signal,
    });
    raw = await response.text();
  } catch {
    // A timeout is a provider we could not reach in the time we had, which is
    // the same fact as a refused connection to every caller of this module.
    throw new SdpEarnError(
      "PROVIDER_UNAVAILABLE",
      signal?.aborted
        ? `Timed out reaching the ${provider} API after ${init.timeoutMs}ms`
        : `Failed to reach the ${provider} API`,
      { provider }
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }

  return { response, raw, parsed };
}

export async function providerFetchJson<TResponse, TBody = never>(
  provider: EarnProviderId,
  url: string,
  init: ProviderRequestInit<TBody>
): Promise<TResponse> {
  return readProviderJson(provider, await providerFetch(provider, url, init), init.errorDetails);
}

/**
 * Reads an answer `providerFetch` returned, as `providerFetchJson` does, for a
 * client that first checks the answer's own status.
 */
export function readProviderJson<TResponse>(
  provider: EarnProviderId,
  { response, parsed }: Pick<ProviderResponse, "response" | "parsed">,
  errorDetails?: ProviderRequestInit<never>["errorDetails"]
): TResponse {
  if (!response.ok) {
    // The normalizer is a nicety on an already-failing path: a provider client
    // that mis-reads an unfamiliar body must not turn a clean 409 into an
    // unhandled crash, so its own failure is discarded. Its output is scrubbed
    // inside the same guard: a scrub failure drops the details rather than
    // passing an unscrubbed body fragment through.
    let extra: Record<string, unknown> | undefined;
    try {
      extra = scrubTelemetry(errorDetails?.(parsed, response.status));
    } catch {
      extra = undefined;
    }
    throw new SdpEarnError(
      classifyProviderStatus(response.status),
      extractProviderErrorMessage(
        parsed,
        `${provider} request failed with status ${response.status}`
      ),
      // Spread FIRST: `provider` and `providerStatus` are this layer's facts and
      // a normalizer may not overwrite them.
      { ...extra, provider, providerStatus: response.status }
    );
  }

  if (parsed === undefined) {
    throw new SdpEarnError("PROVIDER_UNAVAILABLE", `${provider} returned an unparseable response`, {
      provider,
    });
  }

  return parsed as TResponse;
}
