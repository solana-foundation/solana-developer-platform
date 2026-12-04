import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SigningConfigRecord } from "@/services/adapters/signing";
import { createSignerFromEncryptedConfig } from "@/services/custody/signing/provider-adapter-factory";
import type { CustodyCipher } from "@/services/custody-cipher/cipher-router";
import { custodyProviderNotInReleaseChannel } from "@/services/provider-availability.service";
import { custodyReleaseChannel } from "@/test/helpers/custody-release-channel";
import type { Env } from "@/types/env";

vi.mock("@sdp/types/release-channels", async (importOriginal) => {
  const { mockCustodyReleaseChannels } = await import("@/test/helpers/custody-release-channel");
  return mockCustodyReleaseChannels(
    await importOriginal<typeof import("@sdp/types/release-channels")>()
  );
});

const ORGANIZATION_ID = "org_factory_release_channel";

const LOCAL_RECORD: SigningConfigRecord = {
  id: "cust_factory_release_channel",
  organizationId: ORGANIZATION_ID,
  projectId: "prj_factory_release_channel",
  provider: "local",
  config: JSON.stringify({ provider: "local", encryptedPrivateKey: "local-sealed-key" }),
  encryptionVersion: "v2",
  status: "active",
  createdAt: "2026-10-08T00:00:00.000Z",
  updatedAt: "2026-10-08T00:00:00.000Z",
};

// Self-hosted, so the release channel is the only gate between the record and its decrypt.
function createEnv(): Env {
  return {
    ENVIRONMENT: "development",
    API_VERSION: "v1",
    SDP_RELEASE_CHANNEL: "beta",
    SDP_DEPLOYMENT_MODE: "self_hosted",
  };
}

function createRejectingDecrypt() {
  return vi.fn<CustodyCipher["decrypt"]>().mockRejectedValue(new Error("decrypt reached"));
}

describe("custody adapter factories and the release channel", () => {
  beforeEach(() => {
    custodyReleaseChannel.outOfChannelMode = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("refuses a Managed config out of channel before any decrypt", async () => {
    custodyReleaseChannel.outOfChannelMode = "managed";
    const decrypt = createRejectingDecrypt();

    await expect(
      createSignerFromEncryptedConfig(createEnv(), ORGANIZATION_ID, LOCAL_RECORD, {
        encrypt: vi.fn<CustodyCipher["encrypt"]>(),
        decrypt,
      })
    ).rejects.toEqual(custodyProviderNotInReleaseChannel("local", "managed"));
    expect(decrypt).not.toHaveBeenCalled();
  });

  it("decrypts a Managed config while only BYOK is out of channel", async () => {
    custodyReleaseChannel.outOfChannelMode = "byok";
    const decrypt = createRejectingDecrypt();

    await expect(
      createSignerFromEncryptedConfig(createEnv(), ORGANIZATION_ID, LOCAL_RECORD, {
        encrypt: vi.fn<CustodyCipher["encrypt"]>(),
        decrypt,
      })
    ).rejects.toThrow("decrypt reached");
    expect(decrypt).toHaveBeenCalledExactlyOnceWith(ORGANIZATION_ID, "local-sealed-key");
  });
});
