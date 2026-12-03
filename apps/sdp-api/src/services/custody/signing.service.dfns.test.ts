import { stubProviderFetch } from "@sdp/custody/testing/provider-fetch";
import { generateKeyPairSigner } from "@solana/kit";
import { aroundEach, describe, expect, it } from "vitest";
import type { SigningConfigRecord } from "@/services/adapters/signing";
import { createSignerFromEncryptedConfig } from "@/services/custody/signing/provider-adapter-factory";
import { createEncryptionService } from "@/services/encryption.service";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { TEST_LEGACY_CUSTODY_KEY } from "@/test/helpers/custody-cipher";
import { env as testEnv } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";
import type { Env } from "@/types/env";

const TEST_ORG_ID = "org_dfns_managed";
const TEST_PROJECT_ID = "prj_dfns";

const env: Env = {
  ...testEnv,
  CUSTODY_ENCRYPTION_KEY: TEST_LEGACY_CUSTODY_KEY,
  DFNS_AUTH_TOKEN: "dfns-auth-token",
  DFNS_CREDENTIAL_ID: "dfns-credential-id",
  DFNS_PRIVATE_KEY: "dfns-test-private-key",
  SDP_RELEASE_CHANNEL: "beta",
};

aroundEach((runTest) => inSandboxScope(runTest));

describe("Managed custody config adapters", () => {
  it("builds a signer that reads the wallet from Dfns", async () => {
    const record = createRecord({
      config: await encryptConfig(JSON.stringify({ walletId: "wa_managed_1" })),
    });
    const { address } = await generateKeyPairSigner();
    const fetch = stubProviderFetch().mockResolvedValueOnce(
      Response.json({ id: "wa_managed_1", address, signingKey: { id: "key-managed-1" } })
    );

    const makeSigner = await createSignerFromEncryptedConfig(env, TEST_ORG_ID, record);
    const signer = await makeSigner({
      wallet: { walletId: "wa_managed_1", address },
      admit: async () => {},
      timeoutMs: 1_000,
    });

    expect(signer.address).toBe(address);
    const request = new Request(...required(fetch.mock.calls[0]));
    expect(`${request.method} ${request.url}`).toBe("GET https://api.dfns.io/wallets/wa_managed_1");
  });

  it("rejects an encrypted config that is not a JSON object", async () => {
    const record = createRecord({ config: await encryptConfig("not-a-json-config") });

    await expect(createSignerFromEncryptedConfig(env, TEST_ORG_ID, record)).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONFIGURED",
      message: "Custody configuration must be a valid JSON object",
    });
  });
});

async function encryptConfig(plaintext: string): Promise<string> {
  const encryption = createEncryptionService(env.CUSTODY_ENCRYPTION_KEY);
  const encrypted = await encryption.encrypt(TEST_ORG_ID, plaintext);
  return encrypted.ciphertext;
}

function createRecord(params: { config: string }): SigningConfigRecord {
  return {
    id: "cust_dfns_managed_test",
    organizationId: TEST_ORG_ID,
    projectId: TEST_PROJECT_ID,
    provider: "dfns",
    config: params.config,
    encryptionVersion: "sdp-custody-encryption-v1",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}
