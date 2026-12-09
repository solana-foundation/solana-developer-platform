import { assert, describe, expect, it } from "vitest";
import { createHttpSender } from "#/http-sender";
import { UnattributedCallError } from "#/outcome";
import type { ProviderRequest } from "#/provider";
import { stubProviderFetch } from "#/test/provider-fetch";

const send = createHttpSender({
  origin: () => "https://provider.example",
  headers: async () => ({}),
  idempotencyKeyHeader: "Idempotency-Key",
  refusal: async () => null,
});
const REQUEST: ProviderRequest = { method: "GET", path: "/wallets/wallet-1" };
/** A JSON string of 262,145 bytes, one past the default cap, in two chunks each under it. */
const PAST_DEFAULT_CAP = [`"${"x".repeat(131_072)}`, `${"x".repeat(131_071)}"`];

function streamed(...chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    })
  );
}

describe("createHttpSender", () => {
  it("asks fetch to refuse a redirect rather than follow it", async () => {
    const fetch = stubProviderFetch().mockResolvedValueOnce(Response.json({}));

    await send(REQUEST, new AbortController().signal);

    const call = fetch.mock.calls[0];
    assert.isDefined(call);
    expect(new Request(...call).redirect).toBe("error");
  });

  it("refuses an answer body past the 256 KiB default cap as unreadable", async () => {
    stubProviderFetch().mockResolvedValueOnce(streamed(...PAST_DEFAULT_CAP));

    const sending = send(REQUEST, new AbortController().signal);

    await expect(sending).rejects.toBeInstanceOf(UnattributedCallError);
    await expect(sending).rejects.toMatchObject({
      fault: { kind: "unreadable_answer" },
      httpStatus: 200,
    });
  });

  it("reads and parses a body up to the cap a request raises", async () => {
    stubProviderFetch().mockResolvedValueOnce(streamed(...PAST_DEFAULT_CAP));

    await expect(
      send({ ...REQUEST, maxResponseBytes: 262_145 }, new AbortController().signal)
    ).resolves.toEqual({ status: 200, body: "x".repeat(262_143) });
  });

  it("refuses a body past the cap a request lowers as unreadable", async () => {
    stubProviderFetch().mockResolvedValueOnce(streamed('"ok"'));

    await expect(
      send({ ...REQUEST, maxResponseBytes: 3 }, new AbortController().signal)
    ).rejects.toMatchObject({ kind: "unreadable_answer", httpStatus: 200 });
  });

  it("ends a send whose headers never arrive when its signal aborts, sending nothing", async () => {
    stubProviderFetch();
    const headersHang = createHttpSender({
      origin: () => "https://provider.example",
      headers: () => new Promise<Record<string, string>>(() => {}),
      idempotencyKeyHeader: "Idempotency-Key",
      refusal: async () => null,
    });
    const controller = new AbortController();

    const sending = headersHang(REQUEST, controller.signal);
    controller.abort(new Error("deadline"));

    await expect(sending).rejects.toThrow("deadline");
  });

  it("reads a body that is not JSON as null, keeping the status", async () => {
    stubProviderFetch().mockResolvedValueOnce(
      new Response("<html>Bad gateway</html>", { status: 502 })
    );

    await expect(send(REQUEST, new AbortController().signal)).resolves.toEqual({
      status: 502,
      body: null,
    });
  });
});
