import { generateKeyPairSync } from "node:crypto";
import {
  type FireblocksTransferAccess,
  resolveFireblocksTransferAsset,
} from "@sdp/custody/providers/fireblocks/transfers";
import type { CustodyProvisioningRuntime } from "@sdp/custody/shared/runtime";
import { runInClusterScope } from "@sdp/rpc/scope";
import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { aroundEach, describe, expect, it, vi } from "vitest";

const USDC_MINT = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const USDT_MINT = WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address;

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const access = (): FireblocksTransferAccess => ({
  apiKey: crypto.randomUUID(),
  apiSecretPem: rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
});
function runtime(fetch: CustodyProvisioningRuntime["fetch"]): CustodyProvisioningRuntime {
  return {
    fetch,
    now: Date.now,
    sleep: async () => {},
  };
}

describe("Fireblocks transfer asset catalogue", () => {
  aroundEach((runTest) =>
    runInClusterScope({ projectId: null, environment: "production" }, runTest)
  );

  it("shares catalogue reads and resolves the exact Solana issuer mint, never a similarly named asset", async () => {
    const fetch = vi.fn(async () =>
      Response.json([
        {
          id: "wrong-chain",
          type: "SOL_ASSET",
          nativeAsset: "SOL_TEST",
          issuerAddress: USDC_MINT,
          decimals: 6,
        },
        {
          id: "wrong-mint",
          type: "SOL_ASSET",
          nativeAsset: "SOL",
          issuerAddress: USDT_MINT,
          decimals: 6,
        },
        {
          id: "SOL_USDC_PTHX",
          type: "SOL_ASSET",
          nativeAsset: "SOL",
          issuerAddress: USDC_MINT,
          decimals: 6,
        },
      ])
    );
    const credentials = access();
    const rt = runtime(fetch);
    const results = await Promise.all([
      resolveFireblocksTransferAsset(rt, credentials, "SOL", USDC_MINT),
      resolveFireblocksTransferAsset(rt, credentials, "SOL", USDC_MINT),
    ]);
    expect(results).toEqual([
      { id: "SOL_USDC_PTHX", decimals: 6 },
      { id: "SOL_USDC_PTHX", decimals: 6 },
    ]);
    await expect(resolveFireblocksTransferAsset(rt, credentials, "SOL", SOL_MINT)).rejects.toThrow(
      "not uniquely supported"
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not cache catalogue failures", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(
        Response.json([
          {
            id: "usdc",
            type: "SOL_ASSET",
            nativeAsset: "SOL",
            issuerAddress: USDC_MINT,
            decimals: 6,
          },
        ])
      );
    const credentials = access();
    const rt = runtime(fetch);
    await expect(
      resolveFireblocksTransferAsset(rt, credentials, "SOL", USDC_MINT)
    ).rejects.toThrow();
    expect(await resolveFireblocksTransferAsset(rt, credentials, "SOL", USDC_MINT)).toEqual({
      id: "usdc",
      decimals: 6,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
