import { generateKeyPairSync } from "node:crypto";
import { runInClusterScope } from "@sdp/rpc/scope";
import { afterEach, aroundEach, describe, expect, it, vi } from "vitest";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { syntheticAddress } from "@/test/helpers/parsed-transactions";
import {
  checkByokCredential,
  credentialFingerprint,
  credentialPayload,
  parseByokCredential,
} from "./byok-credential";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const fields = {
  apiKey: "tenant-api-key",
  apiSecretPem: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
  vaultAccountId: "0",
};
const address = syntheticAddress(1);

afterEach(() => vi.restoreAllMocks());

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

describe("reading a stored Fireblocks credential", () => {
  const stored = { apiKey: fields.apiKey, apiSecretPem: "stored-pem", vaultAccountId: "0" };
  const credential = { provider: "fireblocks", ...stored };
  it.each([
    { environment: "sandbox", native: "SOL_TEST", other: "SOL" },
    { environment: "production", native: "SOL", other: "SOL_TEST" },
  ] as const)(
    "takes the native asset from the $environment cluster",
    ({ environment, native, other }) =>
      runInClusterScope({ projectId: null, environment }, () => {
        expect(parseByokCredential("fireblocks", stored)).toEqual(credential);
        expect(parseByokCredential("fireblocks", { ...stored, assetId: native })).toEqual(
          credential
        );
        expect(() => parseByokCredential("fireblocks", { ...stored, assetId: other })).toThrow(
          "Custody credential does not match this Solana network"
        );
      })
  );
});

describe("Fireblocks BYOK credentials", () => {
  aroundEach((runTest) => inSandboxScope(runTest));

  it("parses only the stored provider's credential variant", () => {
    expect(parseByokCredential("privy", { appId: "app", appSecret: "secret" })).toEqual({
      provider: "privy",
      appId: "app",
      appSecret: "secret",
    });
    expect(() => parseByokCredential("unknown", { appId: "app", appSecret: "secret" })).toThrow();
    expect(() =>
      parseByokCredential("fireblocks", {
        provider: "privy",
        appId: "app",
        appSecret: "secret",
      })
    ).toThrow();
    expect(() =>
      parseByokCredential("privy", {
        appId: "app",
        appSecret: "secret",
        apiKey: fields.apiKey,
      })
    ).toThrow();
    expect(() =>
      parseByokCredential("fireblocks", { appId: "app", appSecret: "secret" })
    ).toThrow();
  });

  it("stores an RSA key in PKCS#8 form and refuses anything else", () => {
    expect(credentialPayload("fireblocks", fields)).toMatchObject({
      apiKey: fields.apiKey,
      vaultAccountId: fields.vaultAccountId,
      apiSecretPem: expect.stringContaining("BEGIN PRIVATE KEY"),
    });
    expect(() => credentialPayload("fireblocks", { ...fields, apiSecretPem: "invalid" })).toThrow();
    expect(() => credentialPayload("fireblocks", { appId: "app", appSecret: "secret" })).toThrow();
  });

  it("keeps the fingerprint of a credential stored with its asset", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ addresses: [{ address }] })
    );
    const payload = credentialPayload("fireblocks", fields);
    for (const stored of [payload, { ...payload, assetId: "SOL_TEST" }]) {
      expect(await checkByokCredential(parseByokCredential("fireblocks", stored))).toMatchObject({
        status: "success",
        fingerprint: "sha256:2ad1fb2fecd513e00e046118b2069d8e807867ec2319342b3bf72cc20e2c18b0",
      });
    }
  });

  it("uses one authenticated keychain read without proposing or broadcasting a transaction", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ addresses: [{ address }] }));
    const credential = parseByokCredential("fireblocks", credentialPayload("fireblocks", fields));
    const result = await checkByokCredential(credential);
    expect(result).toEqual({
      status: "success",
      fingerprint: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      wallet: { walletId: "fb_0", address },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      "https://sandbox-api.fireblocks.io/v1/vault/accounts/0/SOL_TEST/addresses_paginated",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          "X-API-Key": fields.apiKey,
          Authorization: expect.stringMatching(/^Bearer /),
        }),
      })
    );
  });

  it("allows API-user rotation but binds continuity to the vault address and ID", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ addresses: [{ address }] })
    );
    const auth = (overrides = {}) =>
      parseByokCredential("fireblocks", {
        ...credentialPayload("fireblocks", fields),
        ...overrides,
      });
    const first = await checkByokCredential(auth());
    expect(first.status).toBe("success");
    expect(await checkByokCredential(auth({ apiKey: "new-api-user" }))).toEqual(first);
    expect(await checkByokCredential(auth({ vaultAccountId: "1" }))).not.toEqual(first);
    vi.mocked(globalThis.fetch).mockResolvedValue(
      Response.json({ addresses: [{ address: syntheticAddress(2) }] })
    );
    expect(await checkByokCredential(auth())).not.toEqual(first);
  });

  it.each([
    [401, "failed"],
    [403, "failed"],
    [404, "failed"],
    [429, "retry_unknown"],
    [500, "retry_unknown"],
  ] as const)(
    "classifies HTTP %s as %s without exposing provider response bodies",
    async (status, expected) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response("sensitive upstream body", { status })
      );
      const result = await checkByokCredential(
        parseByokCredential("fireblocks", credentialPayload("fireblocks", fields))
      );
      expect(result).toEqual({ status: expected });
    }
  );

  it("fails a stored secret that is not a usable private key without calling Fireblocks", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ addresses: [{ address }] }));
    const credential = parseByokCredential("fireblocks", {
      ...credentialPayload("fireblocks", fields),
      apiSecretPem: "not a private key",
    });

    await expect(checkByokCredential(credential)).resolves.toEqual({ status: "failed" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps malformed or transient responses retryable", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("network unavailable"));
    expect(
      await checkByokCredential(
        parseByokCredential("fireblocks", credentialPayload("fireblocks", fields))
      )
    ).toEqual({ status: "retry_unknown" });
  });
});
