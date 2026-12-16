import { PRIVY_INTENT_STATUSES } from "@sdp/types/custody-proposals";
import { z } from "zod";
import { parseAnswer, UnattributedCallError } from "#/outcome";
import type { Send } from "#/provider";

export function mismatch(): never {
  throw new UnattributedCallError({ kind: "conflict", reason: "other_request" }, 200);
}

export const intentIdentity = z.object({
  intent_id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  resource_id: z.string(),
  status: z.enum(PRIVY_INTENT_STATUSES),
});

const page = z.object({ data: z.array(z.unknown()), next_cursor: z.string().nullish() });
const summary = z.object({
  request_details: z.object({ body: z.object({ reference_id: z.string() }) }),
});

// Only an unanswered create needs discovery. A missing reference never permits another POST.
export async function findIntent<T>(
  send: Send,
  schema: z.ZodType<T>,
  type: "RPC" | "TRANSFER",
  walletId: string,
  reference: string,
  id: string | null | undefined
): Promise<T | null> {
  if (id) {
    const response = await send({ method: "GET", path: `/intents/${encodeURIComponent(id)}` });
    if (response.status === 404) return null;
    return parseAnswer(schema, response);
  }
  const query = new URLSearchParams({ intent_type: type, resource_id: walletId });
  const seen = new Set<string>();
  while (true) {
    const response = await send({ method: "GET", path: `/intents?${query}` });
    const data = parseAnswer(page, response);
    const matches = data.data.filter(
      (item) => summary.safeParse(item).data?.request_details.body.reference_id === reference
    );
    if (matches.length > 1) mismatch();
    if (matches.length === 1)
      return parseAnswer(schema, { status: response.status, body: matches[0] });
    const cursor = data.next_cursor;
    if (!cursor) return null;
    if (seen.has(cursor))
      throw new UnattributedCallError({ kind: "unreadable_answer" }, response.status);
    seen.add(cursor);
    query.set("cursor", cursor);
  }
}

export async function rejectIntent(send: Send, id: string, type: "TRANSFER" | "RPC") {
  const result = parseAnswer(
    z.object({
      intent_type: z.literal(type),
      intent_id: z.literal(id),
      status: z.enum(PRIVY_INTENT_STATUSES),
    }),
    await send({ method: "POST", path: `/intents/${encodeURIComponent(id)}/reject` })
  );
  return result.status === "rejected";
}
