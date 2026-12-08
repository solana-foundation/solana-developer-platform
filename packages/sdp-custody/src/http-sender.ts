import { getAbortablePromise } from "@solana/kit";
import { UnattributedCallError } from "#/outcome";
import type { ProviderResponse, Sender } from "#/provider";

const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;

export interface HttpSenderTarget {
  origin: () => string;
  headers: (sent: { path: string; body: string }) => Promise<Record<string, string>>;
  idempotencyKeyHeader: string;
  /**
   * The error for an answer that is not the provider's own (one the service in between gave), or
   * null for the provider's answer, which it leaves unread. It may read the body of an answer
   * that is not the provider's; one it leaves unread is discarded.
   */
  refusal: (response: Response) => Promise<UnattributedCallError | null>;
}

export function createHttpSender(target: HttpSenderTarget): Sender {
  return async (request, signal) => {
    const body = request.body === undefined ? "" : JSON.stringify(request.body);
    // Bounded like the request itself: fetching the headers (an identity token) can hang too.
    const headers = {
      ...(await getAbortablePromise(target.headers({ path: request.path, body }), signal)),
    };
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
    const refusal = await target.refusal(response);
    if (refusal !== null) {
      if (!response.bodyUsed) await response.body?.cancel();
      throw refusal;
    }
    return {
      status: response.status,
      body: await readJsonBody(response, request.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES),
    };
  };
}

/** Reads a JSON body up to `maxBytes`; a body that is not JSON reads as null. */
export async function readJsonBody(
  response: Response,
  maxBytes: number
): Promise<ProviderResponse["body"]> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new UnattributedCallError({ kind: "unreadable_answer" }, response.status);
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
