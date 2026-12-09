import { generateKeyPairSync } from "node:crypto";
import { stubProviderFetch } from "@sdp/custody/testing/provider-fetch";
import { aroundEach, describe, expect, it } from "vitest";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { env } from "@/test/helpers/env";
import { syntheticAddress } from "@/test/helpers/parsed-transactions";
import { required } from "@/test/helpers/required";
import { fromProvider } from "@/test/helpers/safe-proxy";
import { checkByokCredential, credentialFingerprint, credentialPayload } from "./byok-credential";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const fields = {
  apiKey: "tenant-api-key",
  apiSecretPem: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
  vaultAccountId: "0",
};
const address = syntheticAddress(1);
const CREDENTIAL = { mode: "byok", ref: "projects/sdp-test/secrets/pcred_1/versions/1" } as const;
const VAULT_0 = { provider: "fireblocks", vaultAccountId: "0" } as const;

aroundEach((runTest) => inSandboxScope(runTest));

describe("credentialFingerprint", () => {
  it.each([
    [
      "the Privy app",
      { provider: "privy", fields: { appId: " app-1 ", appSecret: "secret" } },
      "sha256:5eb7e725e6bac43f2a906437aa7be080081de786a7d12f7b9649be47b69d6ca0",
    ],
    [
      "the Fireblocks API user",
      {
        provider: "fireblocks",
        fields: {
          apiKey: " key-1 ",
          vaultAccountId: "0",
          signingKeyId: "fbcsr_6f1c2a9e-4b7d-4e2a-9c1d-8f3b5a7e2d10",
        },
      },
      "sha256:be2974546978e3739e6d6da85c4be9f334ce32df2b9fd4b6ff1b55c0d57e9d44",
    ],
  ] as const)(
    "names %s the submitted fields authenticate as",
    async (_case, registration, fingerprint) => {
      await expect(credentialFingerprint(registration)).resolves.toBe(fingerprint);
    }
  );
});

describe("Fireblocks BYOK credentials", () => {
  it("stores an RSA key in PKCS#8 form and refuses anything else", () => {
    expect(credentialPayload("fireblocks", fields)).toMatchObject({
      apiKey: fields.apiKey,
      vaultAccountId: fields.vaultAccountId,
      apiSecretPem: expect.stringContaining("BEGIN PRIVATE KEY"),
    });
    expect(() => credentialPayload("fireblocks", { ...fields, apiSecretPem: "invalid" })).toThrow();
    expect(() => credentialPayload("fireblocks", { appId: "app", appSecret: "secret" })).toThrow();
  });

  it("checks with one address read through Safe Proxy under the stored credential, proposing nothing", async () => {
    const fetch = stubProviderFetch().mockResolvedValueOnce(
      fromProvider({ addresses: [{ address }] })
    );

    await expect(checkByokCredential(env, CREDENTIAL, VAULT_0)).resolves.toEqual({
      status: "success",
      fingerprint: "sha256:2ad1fb2fecd513e00e046118b2069d8e807867ec2319342b3bf72cc20e2c18b0",
      wallet: { walletId: "fb_0", address },
    });
    const sent = new Request(...required(fetch.mock.calls[0]));
    expect(`${sent.method} ${sent.url}`).toBe(
      "GET http://127.0.0.1:47901/fireblocks/devnet/v1/vault/accounts/0/SOL_TEST/addresses_paginated"
    );
    expect(sent.headers.get("sdp-credential-ref")).toBe(CREDENTIAL.ref);
  });

  it("binds continuity to the vault and its address, not the credential", async () => {
    const answering = (answer: string) =>
      stubProviderFetch().mockImplementation(async () =>
        fromProvider({ addresses: [{ address: answer }] })
      );
    answering(address);
    const first = await checkByokCredential(env, CREDENTIAL, VAULT_0);
    expect(first.status).toBe("success");
    const rotated = { mode: "byok", ref: "projects/sdp-test/secrets/pcred_2/versions/1" } as const;
    expect(await checkByokCredential(env, rotated, VAULT_0)).toEqual(first);
    expect(
      await checkByokCredential(env, CREDENTIAL, { ...VAULT_0, vaultAccountId: "1" })
    ).not.toEqual(first);
    answering(syntheticAddress(2));
    expect(await checkByokCredential(env, CREDENTIAL, VAULT_0)).not.toEqual(first);
  });
});
