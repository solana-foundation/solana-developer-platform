import { stubProviderFetch } from "@sdp/custody/testing/provider-fetch";
import { generateKeyPairSigner } from "@solana/kit";
import { aroundEach, describe, expect, it } from "vitest";
import { createManagedSigner } from "@/services/custody/signing/provider-adapter-factory";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { env as testEnv } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";
import type { Env } from "@/types/env";

const env: Env = {
  ...testEnv,
  DFNS_AUTH_TOKEN: "dfns-auth-token",
  DFNS_CREDENTIAL_ID: "dfns-credential-id",
  DFNS_PRIVATE_KEY: "dfns-test-private-key",
  SDP_RELEASE_CHANNEL: "beta",
};

aroundEach((runTest) => inSandboxScope(runTest));

describe("Managed Dfns signer", () => {
  it("builds a signer from the deployment's credentials that reads the wallet from Dfns", async () => {
    const { address } = await generateKeyPairSigner();
    const fetch = stubProviderFetch().mockResolvedValueOnce(
      Response.json({ id: "wa_managed_1", address, signingKey: { id: "key-managed-1" } })
    );

    const makeSigner = await createManagedSigner(env, "dfns", "earn.deposit");
    const signer = await makeSigner({
      wallet: { walletId: "wa_managed_1", address },
      admit: async () => {},
      timeoutMs: 1_000,
    });

    expect(signer.address).toBe(address);
    const request = new Request(...required(fetch.mock.calls[0]));
    expect(`${request.method} ${request.url}`).toBe("GET https://api.dfns.io/wallets/wa_managed_1");
  });
});
