import { assert, describe, expect, it } from "vitest";
import { createHttpSender } from "#/http-sender";
import { ProviderCallError } from "#/outcome";
import type { ProviderRequest } from "#/provider";
import { stubProviderFetch } from "#/test/provider-fetch";

const send = createHttpSender({
  origin: () => "https://provider.example",
  headers: async () => ({}),
  idempotencyKeyHeader: "Idempotency-Key",
});
const REQUEST: ProviderRequest = { method: "GET", path: "/wallets/wallet-1" };

describe("createHttpSender", () => {
  it("asks fetch to refuse a redirect rather than follow it", async () => {
    const fetch = stubProviderFetch().mockResolvedValueOnce(Response.json({}));

    await send(REQUEST, new AbortController().signal);

    const call = fetch.mock.calls[0];
    assert.isDefined(call);
    expect(new Request(...call).redirect).toBe("error");
  });

  it("refuses an answer body past the size cap as unreadable", async () => {
    stubProviderFetch().mockResolvedValueOnce(new Response("x".repeat(1024 * 1024)));

    const sending = send(REQUEST, new AbortController().signal);

    await expect(sending).rejects.toBeInstanceOf(ProviderCallError);
    await expect(sending).rejects.toMatchObject({ kind: "unreadable_answer", httpStatus: 200 });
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
