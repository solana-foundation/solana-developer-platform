import { aroundEach, describe, expect, it } from "vitest";
import { inClusterScope } from "#/test/cluster-scope";
import { stubProviderFetch } from "#/test/provider-fetch";
import { checkPrivyCredential } from "./credential";

const CREDENTIAL = { appId: "app-123", appSecret: "secret" };

function checkAgainst(answer: Response) {
  stubProviderFetch().mockResolvedValueOnce(answer);
  return checkPrivyCredential(CREDENTIAL);
}

describe("checkPrivyCredential outside a cluster scope", () => {
  it("rejects instead of reporting a retryable result", async () => {
    stubProviderFetch();

    await expect(checkPrivyCredential(CREDENTIAL)).rejects.toMatchObject({
      code: "CLUSTER_SCOPE_MISSING",
    });
  });
});

describe("checkPrivyCredential", () => {
  aroundEach((runTest) => inClusterScope("devnet", runTest));

  it("accepts an empty app without triggering the Privy limit=1 failure", async () => {
    const fetch = stubProviderFetch().mockResolvedValueOnce(Response.json({ data: [] }));

    await expect(checkPrivyCredential(CREDENTIAL)).resolves.toBe("success");

    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://api.privy.io/v1/wallets", {
      method: "GET",
      headers: {
        // Base64 of dummy test credentials "app-123:secret"; fetch is stubbed.
        Authorization: "Basic YXBwLTEyMzpzZWNyZXQ=",
        "privy-app-id": "app-123",
      },
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
  });

  it("classifies a 401 response as a conclusive credential failure", async () => {
    await expect(
      checkAgainst(Response.json({ error: "unauthorized" }, { status: 401 }))
    ).resolves.toBe("failed");
  });

  it.each([
    ["rate limit", () => Response.json({ error: "rate limited" }, { status: 429 })],
    ["provider failure", () => Response.json({ error: "unavailable" }, { status: 503 })],
    ["untrusted success body", () => Response.json({ data: {} })],
  ])("keeps %s retryable", async (_case, response) => {
    await expect(checkAgainst(response())).resolves.toBe("retry_unknown");
  });

  it("keeps a transport failure retryable", async () => {
    stubProviderFetch().mockRejectedValueOnce(new TypeError("network failure"));

    await expect(checkPrivyCredential(CREDENTIAL)).resolves.toBe("retry_unknown");
  });

  it.each([
    [
      "failed",
      "Privy's invalid app credentials code",
      () => Response.json({ code: "missing_or_invalid_privy_app_id" }, { status: 400 }),
    ],
    [
      "retry_unknown",
      "another Privy code",
      () => Response.json({ code: "invalid_data" }, { status: 400 }),
    ],
    [
      "retry_unknown",
      "a body without a code",
      () => Response.json({ error: "bad request" }, { status: 400 }),
    ],
    ["retry_unknown", "a non-JSON body", () => new Response("Bad Request", { status: 400 })],
  ])("classifies a 400 as %s for %s", async (expected, _case, response) => {
    await expect(checkAgainst(response())).resolves.toBe(expected);
  });
});
