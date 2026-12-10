import { type Address, getAddressDecoder } from "@solana/kit";
import { aroundEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createManagedSigner } from "@/services/custody/signing/provider-adapter-factory";
import { custodyProviderNotInReleaseChannel } from "@/services/provider-availability.service";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { custodyReleaseChannel } from "@/test/helpers/custody-release-channel";
import { generateTestLocalCustodyKey } from "@/test/helpers/local-custody-key";
import type { Env } from "@/types/env";

vi.mock("@sdp/types/release-channels", async (importOriginal) => {
  const { mockCustodyReleaseChannels } = await import("@/test/helpers/custody-release-channel");
  return mockCustodyReleaseChannels(
    await importOriginal<typeof import("@sdp/types/release-channels")>()
  );
});

aroundEach((runTest) => inSandboxScope(runTest));

const LOCAL_KEY = await generateTestLocalCustodyKey();
const OTHER_ADDRESS = getAddressDecoder().decode(crypto.getRandomValues(new Uint8Array(32)));

const LOCAL_ENV: Env = {
  ENVIRONMENT: "development",
  API_VERSION: "v1",
  SDP_RELEASE_CHANNEL: "beta",
  SDP_DEPLOYMENT_MODE: "local",
  CUSTODY_PRIVATE_KEY: LOCAL_KEY.privateKeyBase58,
};

function signerInput(address: Address) {
  return { wallet: { walletId: address, address }, admit: async () => {}, timeoutMs: 1_000 };
}

describe("createManagedSigner", () => {
  beforeEach(() => {
    custodyReleaseChannel.outOfChannelMode = null;
  });

  it("refuses a Managed provider out of the release channel, and builds it while only BYOK is out", async () => {
    custodyReleaseChannel.outOfChannelMode = "managed";
    await expect(createManagedSigner(LOCAL_ENV, "local", "earn.deposit")).rejects.toEqual(
      custodyProviderNotInReleaseChannel("local", "managed")
    );

    custodyReleaseChannel.outOfChannelMode = "byok";
    await expect(createManagedSigner(LOCAL_ENV, "local", "earn.deposit")).resolves.toBeTypeOf(
      "function"
    );
  });

  it("signs a local wallet only at the deployment key's address", async () => {
    const makeSigner = await createManagedSigner(LOCAL_ENV, "local", "earn.deposit");

    await expect(makeSigner(signerInput(OTHER_ADDRESS))).rejects.toMatchObject({
      code: "CONFLICT",
      statusCode: 409,
      details: { reason: "runtime_execution_unavailable" },
    });
    await expect(makeSigner(signerInput(LOCAL_KEY.address))).resolves.toMatchObject({
      address: LOCAL_KEY.address,
    });
  });
});
