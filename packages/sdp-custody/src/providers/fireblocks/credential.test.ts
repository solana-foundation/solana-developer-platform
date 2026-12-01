import { generateKeyPairSync } from "node:crypto";
import { generateKeyPairSigner } from "@solana/kit";
import { aroundEach, describe, expect, it } from "vitest";
import { checkFireblocksCredential } from "#/providers/fireblocks/credential";
import { inClusterScope } from "#/test/cluster-scope";
import { stubProviderFetch } from "#/test/provider-fetch";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const CREDENTIAL = {
  apiKey: "api-user-1",
  apiSecretPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  vaultAccountId: "vault-7",
};
const [{ address: VAULT_ADDRESS }, { address: OTHER_ADDRESS }] = await Promise.all([
  generateKeyPairSigner(),
  generateKeyPairSigner(),
]);

describe("checkFireblocksCredential outside a cluster scope", () => {
  it("rejects instead of reporting a retryable result", async () => {
    stubProviderFetch();

    await expect(checkFireblocksCredential(CREDENTIAL)).rejects.toMatchObject({
      code: "CLUSTER_SCOPE_MISSING",
    });
  });
});

describe("checkFireblocksCredential", () => {
  aroundEach((runTest) => inClusterScope("devnet", runTest));

  it("succeeds with the vault's address", async () => {
    stubProviderFetch().mockResolvedValueOnce(
      Response.json({ addresses: [{ address: VAULT_ADDRESS }] })
    );

    await expect(checkFireblocksCredential(CREDENTIAL)).resolves.toEqual({
      status: "success",
      address: VAULT_ADDRESS,
    });
  });

  it.each([401, 403, 404])("fails a credential Fireblocks answers with %i", async (status) => {
    stubProviderFetch().mockResolvedValueOnce(Response.json({ code: -1 }, { status }));

    await expect(checkFireblocksCredential(CREDENTIAL)).resolves.toEqual({ status: "failed" });
  });

  it("fails a secret that is not a usable private key without calling Fireblocks", async () => {
    stubProviderFetch();

    await expect(
      checkFireblocksCredential({ ...CREDENTIAL, apiSecretPem: "not a private key" })
    ).resolves.toEqual({ status: "failed" });
  });

  it.each([
    ["a rejected request", () => Response.json({ code: 1 }, { status: 400 })],
    ["a rate limit", () => Response.json({}, { status: 429 })],
    ["a provider failure", () => Response.json({}, { status: 503 })],
    [
      "an answer naming two addresses",
      () => Response.json({ addresses: [{ address: VAULT_ADDRESS }, { address: OTHER_ADDRESS }] }),
    ],
  ])("keeps %s retryable", async (_case, answer) => {
    stubProviderFetch().mockResolvedValueOnce(answer());

    await expect(checkFireblocksCredential(CREDENTIAL)).resolves.toEqual({
      status: "retry_unknown",
    });
  });

  it("keeps a transport failure retryable", async () => {
    stubProviderFetch().mockRejectedValueOnce(new TypeError("fetch failed"));

    await expect(checkFireblocksCredential(CREDENTIAL)).resolves.toEqual({
      status: "retry_unknown",
    });
  });
});
