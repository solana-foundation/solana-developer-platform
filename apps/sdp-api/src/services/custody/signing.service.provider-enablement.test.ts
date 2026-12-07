import { afterEach, describe, expect, it, vi } from "vitest";
import { forbidden } from "@/lib/errors";
import type { SigningConfigRecord } from "@/services/adapters/signing";
import { SigningService } from "@/services/custody/signing.service";
import * as providerAvailability from "@/services/provider-availability.service";
import type { ProviderConfigRecorder } from "@/services/stores/custody-config.store";
import { env as testEnv } from "@/test/helpers/env";

type ConfigStore = ConstructorParameters<typeof SigningService>[0];

const ORGANIZATION_ID = "org_signing_provider_disabled";
const PROJECT_ID = "prj_signing_provider_disabled";
const CONFIG: SigningConfigRecord = {
  id: "cust_privy_disabled",
  organizationId: ORGANIZATION_ID,
  projectId: PROJECT_ID,
  provider: "privy",
  config: JSON.stringify({ provider: "privy" }),
  encryptionVersion: "sdp-custody-encryption-v1",
  status: "active",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("signing.service custody provider enablement", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("refuses a Managed custody operation through the organization-level provider check", async () => {
    const createWallet = vi.fn<ConfigStore["createWallet"]>();
    const configStore: ConfigStore = {
      listActive: vi.fn<ConfigStore["listActive"]>(),
      findActiveByProvider: vi.fn<ConfigStore["findActiveByProvider"]>(async () => CONFIG),
      getById: vi.fn<ConfigStore["getById"]>(),
      saveProviderConfig: vi.fn<ConfigStore["saveProviderConfig"]>(),
      createWallet,
      getWallets: vi.fn<ConfigStore["getWallets"]>(),
      deactivateWallet: vi.fn<ConfigStore["deactivateWallet"]>(),
      deactivateWalletIfNotLast: vi.fn<ConfigStore["deactivateWalletIfNotLast"]>(),
      reactivateWallet: vi.fn<ConfigStore["reactivateWallet"]>(),
    };
    const service = new SigningService(configStore, {
      DATABASE_URL: testEnv.DATABASE_URL,
      CUSTODY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
      ENVIRONMENT: "development",
      API_VERSION: "v1",
      SDP_RELEASE_CHANNEL: "experimental",
    });
    vi.spyOn(providerAvailability, "assertManagedCustodyUseAllowed").mockResolvedValue();
    const assertCustodyProviderEnabled = vi
      .spyOn(providerAvailability, "assertCustodyProviderEnabled")
      .mockRejectedValue(forbidden("Privy is turned off for this organization."));

    await expect(
      service.createWallet(ORGANIZATION_ID, PROJECT_ID, {
        provider: "privy",
        purpose: "transfer",
        recordProviderConnected: vi.fn<ProviderConfigRecorder>(),
      })
    ).rejects.toMatchObject({
      name: "SigningError",
      code: "INVALID_REQUEST",
      message: "Privy is turned off for this organization.",
    });
    expect(assertCustodyProviderEnabled).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.anything(),
      ORGANIZATION_ID,
      "privy"
    );
    expect(createWallet).not.toHaveBeenCalled();
  });
});
