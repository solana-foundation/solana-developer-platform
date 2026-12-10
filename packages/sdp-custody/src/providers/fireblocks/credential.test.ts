import { generateKeyPairSigner } from "@solana/kit";
import { aroundEach, describe, expect, it } from "vitest";
import { type ProviderCallFault, UnattributedCallError } from "#/outcome";
import { checkFireblocksCredential } from "#/providers/fireblocks/credential";
import { inClusterScope } from "#/test/cluster-scope";
import { stubProviderFetch } from "#/test/provider-fetch";
import { wireSender } from "#/test/wire-sender";

/** Checks vault 7 with a credential whose requests reach Fireblocks. */
const checkOverWire = () => checkFireblocksCredential(wireSender("fireblocks"), "7");
const [{ address: VAULT_ADDRESS }, { address: OTHER_ADDRESS }] = await Promise.all([
  generateKeyPairSigner(),
  generateKeyPairSigner(),
]);

describe("checkFireblocksCredential outside a cluster scope", () => {
  it("rejects instead of reporting a retryable result", async () => {
    stubProviderFetch();

    await expect(checkOverWire()).rejects.toMatchObject({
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

    await expect(checkOverWire()).resolves.toEqual({
      status: "success",
      address: VAULT_ADDRESS,
    });
  });

  it.each([401, 403, 404])("fails a credential Fireblocks answers with %i", async (status) => {
    stubProviderFetch().mockResolvedValueOnce(Response.json({ code: -1 }, { status }));

    await expect(checkOverWire()).resolves.toEqual({ status: "failed" });
  });

  it.each<[string, ProviderCallFault, "failed" | "retry_unknown"]>([
    [
      "fails a credential Safe Proxy cannot use",
      { kind: "refused_by_proxy", proxyCode: "sdp_safe_proxy_credential_unusable" },
      "failed",
    ],
    [
      "keeps a Safe Proxy refusal naming no code retryable",
      { kind: "refused_by_proxy" },
      "retry_unknown",
    ],
  ])("%s", async (_case, fault, status) => {
    const refused = async () => {
      throw new UnattributedCallError(fault, 404);
    };

    await expect(checkFireblocksCredential(refused, "7")).resolves.toEqual({ status });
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

    await expect(checkOverWire()).resolves.toEqual({
      status: "retry_unknown",
    });
  });

  it("keeps a transport failure retryable", async () => {
    stubProviderFetch().mockRejectedValueOnce(new TypeError("fetch failed"));

    await expect(checkOverWire()).resolves.toEqual({
      status: "retry_unknown",
    });
  });
});
