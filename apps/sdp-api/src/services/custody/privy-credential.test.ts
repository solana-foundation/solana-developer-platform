import { stubProviderFetch } from "@sdp/custody/testing/provider-fetch";
import { aroundEach, describe, expect, it } from "vitest";
import { PrivyCheckError, privyCredentialRefusal } from "@/services/custody/privy-credential";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { env } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";
import { fromProvider } from "@/test/helpers/safe-proxy";

const VERSION_REF =
  "projects/sdp-test/secrets/sdp-provider-credentials-pcred_6f1c2a9e-4b7d-4e2a-9c1d-8f3b5a7e2d10/versions/2";

aroundEach((runTest) => inSandboxScope(runTest));

describe("privyCredentialRefusal", () => {
  it("accepts a stored version Privy authenticates, checking it through Safe Proxy by its ref", async () => {
    const fetch = stubProviderFetch().mockResolvedValueOnce(fromProvider({ data: [] }));

    await expect(privyCredentialRefusal(env, VERSION_REF)).resolves.toBeNull();

    const sent = new Request(...required(fetch.mock.calls[0]));
    expect(`${sent.method} ${new URL(sent.url).origin}`).toBe("GET http://127.0.0.1:47901");
    expect(new URL(sent.url).pathname.startsWith("/privy/devnet/")).toBe(true);
    expect(sent.headers.get("sdp-credential-ref")).toBe(VERSION_REF);
  });

  it.each([
    [
      "Privy refuses",
      fromProvider({ code: "missing_or_invalid_privy_app_id" }, { status: 400 }),
      "The provider rejected these credentials. Check the credential fields, then connect again.",
      "invalid_credentials",
    ],
    [
      "Privy does not confirm",
      fromProvider({ error: "unavailable" }, { status: 503 }),
      "Privy did not confirm these credentials, so nothing was saved. Try again.",
      "provider_unconfirmed",
    ],
  ])("answers a 400 when %s", async (_case, answer, message, reason) => {
    stubProviderFetch().mockResolvedValueOnce(answer);

    await expect(privyCredentialRefusal(env, VERSION_REF)).resolves.toMatchObject({
      statusCode: 400,
      code: "BAD_REQUEST",
      message,
      details: { reason },
    });
  });

  it("throws a check failure, not a refusal, when the check cannot be sent", async () => {
    const fetch = stubProviderFetch();

    await expect(
      privyCredentialRefusal({ ...env, SDP_SAFE_PROXY_PORT: undefined }, VERSION_REF)
    ).rejects.toBeInstanceOf(PrivyCheckError);
    expect(fetch).not.toHaveBeenCalled();
  });
});
