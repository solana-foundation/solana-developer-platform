import { ProviderCallError } from "#/outcome";
import type { ProviderResponse, Sender } from "#/provider";

const MAX_RESPONSE_BYTES = 256 * 1024;

export interface HttpSenderTarget {
  /** The provider's API origin, fixed in code. Read per request, so it follows the call's cluster. */
  origin: () => string;
  /**
   * The provider's auth and any other headers a request carries. `body` is the exact text sent,
   * empty for a request without one, for a provider whose auth covers the body.
   */
  headers: (sent: {
    method: "GET" | "POST";
    path: string;
    body: string;
  }) => Promise<Record<string, string>>;
  /** The header the provider reads a request's idempotency key from. */
  idempotencyKeyHeader: string | null;
}

/**
 * Sends provider requests over HTTPS from this process. A redirect is refused rather than
 * followed, the caller's signal bounds the whole exchange including the body read, and a body
 * past the size cap is refused. The answer is the status and the parsed JSON body; a body that is
 * not JSON reads as null, so provider text never travels further.
 */
export function createHttpSender(target: HttpSenderTarget): Sender {
  return async (request, signal) => {
    const body = request.body === undefined ? "" : JSON.stringify(request.body);
    const headers = {
      ...(await target.headers({ method: request.method, path: request.path, body })),
    };
    if (request.body !== undefined) headers["Content-Type"] = "application/json";
    if (request.idempotencyKey !== undefined) {
      if (target.idempotencyKeyHeader === null)
        throw new Error("This provider uses body idempotency");
      headers[target.idempotencyKeyHeader] = request.idempotencyKey;
    }
    const response = await fetch(`${target.origin()}${request.path}`, {
      method: request.method,
      headers,
      body: request.body === undefined ? undefined : body,
      redirect: "error",
      signal,
    });
    return { status: response.status, body: await readJsonBody(response) };
  };
}

async function readJsonBody(response: Response): Promise<ProviderResponse["body"]> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new ProviderCallError("unreadable_answer", response.status);
    }
    chunks.push(value);
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks));
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
