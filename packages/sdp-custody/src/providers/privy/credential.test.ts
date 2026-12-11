import { aroundEach, describe, expect, it } from "vitest";
import { type ProviderCallFault, UnattributedCallError } from "#/outcome";
import type { CredentialCheck } from "#/provider";
import { inClusterScope } from "#/test/cluster-scope";
import { stubProviderFetch } from "#/test/provider-fetch";
import { TEST_PROVIDER_ORIGIN, wireSender } from "#/test/wire-sender";
import { checkPrivyCredential } from "./credential";

const CREDENTIAL = wireSender("privy");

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

    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `${TEST_PROVIDER_ORIGIN}/v1/wallets`,
      expect.objectContaining({ method: "GET" })
    );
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

  it.each<[CredentialCheck, string, ProviderCallFault]>([
    [
      "failed",
      "a credential Safe Proxy cannot use",
      { kind: "refused_by_proxy", proxyCode: "sdp_safe_proxy_credential_unusable" },
    ],
    [
      "retry_unknown",
      "another Safe Proxy refusal",
      { kind: "refused_by_proxy", proxyCode: "sdp_safe_proxy_endpoint_not_allowed" },
    ],
  ])("classifies a check as %s for %s", async (expected, _case, fault) => {
    const refused = async () => {
      throw new UnattributedCallError(fault, 404);
    };

    await expect(checkPrivyCredential(refused)).resolves.toBe(expected);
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
