import { ProviderCallError } from "#/outcome";
import type { ProviderResponse, Sender } from "#/provider";

const MAX_RESPONSE_BYTES = 256 * 1024;

export interface HttpSenderTarget {
  /** Read per request, so it follows the call's cluster. */
  origin: () => string;
  /** `body` is the exact text sent ("" when none), for auth that signs the body. */
  headers: (sent: { path: string; body: string }) => Promise<Record<string, string>>;
  idempotencyKeyHeader: string;
}

// A body that is not JSON reads as null, so provider text never reaches a caller.
export function createHttpSender(target: HttpSenderTarget): Sender {
  return async (request, signal) => {
    const body = request.body === undefined ? "" : JSON.stringify(request.body);
    const headers = { ...(await target.headers({ path: request.path, body })) };
    if (request.body !== undefined) headers["Content-Type"] = "application/json";
    if (request.idempotencyKey !== undefined)
      headers[target.idempotencyKeyHeader] = request.idempotencyKey;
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
